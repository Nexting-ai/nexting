import { offlineSessions } from "./offline-sessions.js";
import { beforeEach } from "vitest";
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  BenchAdapterCleanupError, checkRedLines, createRealBenchAdapter, createSimulatedBenchAdapter, DispatchDecisionEngine, loadRunArtifacts, parseGitPorcelainChangedFiles, preflightBenchRun, readTestRegistry, ReplicaManager, runBench, runHarnessCli,
  SessionSnapshotStore, TaskBudgetController, type BenchEngineAdapter, type BenchTaskSet,
} from "../../src/index.js";
import { prepareIsolatedCodexHome } from "../../src/bench/real-adapter.js";

const tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = (prefix = "real-bench-") => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return fs.realpathSync.native(dir);
};

function initSampleGitRepo(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Bench Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "math.mjs"), "export function add(a, b) { return a + b; }\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

describe("async dispatch and quota pressure routing", () => {
  test("decideAsync awaits delivery ack, prevents concurrent duplicate dispatch, and switches transparently on quota pressure when allowed", async () => {
    const store = new SessionSnapshotStore();
    const budget = new TaskBudgetController();
    const now = Date.now();
    budget.observeQuota("cc", {
      engine: "cc",
      windows: [{ id: "five_hour", label: "5 小时", usedPercent: 95, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
      sourceMode: "subscription",
      sourceAt: now,
      observedAt: now,
    });
    budget.observeQuota("codex", {
      engine: "codex",
      windows: [{ id: "five_hour", label: "5 小时", usedPercent: 12, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
      sourceMode: "subscription",
      sourceAt: now,
      observedAt: now,
    });
    const engine = new DispatchDecisionEngine({ snapshots: store, budget, reasonLocale: "zh" });

    let deliverCalls = 0;
    const switched = await engine.decideAsync({
      dispatchId: "d-quota-switch",
      taskId: "t-quota",
      prompt: "do task",
      workspaceDir: "/work/demo",
      computerId: "mac-1",
      engine: "cc",
      allowEngineFallback: true,
      availableEngines: ["cc", "codex"],
      deliver: async target => {
        deliverCalls += 1;
        await new Promise(r => setTimeout(r, 10));
        return { status: "delivered", sessionId: `s-${target.engine}-1`, computerId: "mac-1" };
      },
    });
    expect(switched.status).toBe("dispatched");
    expect(switched.engine).toBe("codex");
    expect(switched.reason).toContain("代替 Claude Code");
    expect(switched.reason).toContain("95%");
    expect(deliverCalls).toBe(1);

    // Locked engine (allowEngineFallback: false) stays on cc at 95% and refuses at 100% without switching.
    const locked95 = await engine.decideAsync({
      dispatchId: "d-locked-95",
      taskId: "t-locked-95",
      prompt: "stay on cc",
      workspaceDir: "/work/demo",
      computerId: "mac-1",
      engine: "cc",
      allowEngineFallback: false,
      availableEngines: ["cc", "codex"],
      deliver: async () => ({ status: "delivered", sessionId: "s-cc-locked", computerId: "mac-1" }),
    });
    expect([locked95.status, locked95.engine]).toEqual(["dispatched", "cc"]);

    budget.observeQuota("cc", {
      engine: "cc",
      windows: [{ id: "five_hour", label: "5 小时", usedPercent: 100, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
      sourceMode: "subscription",
      sourceAt: now + 10,
      observedAt: now + 10,
    });
    const locked100 = await engine.decideAsync({
      dispatchId: "d-locked-100",
      taskId: "t-locked-100",
      prompt: "must not silently switch",
      workspaceDir: "/work/demo",
      computerId: "mac-1",
      engine: "cc",
      allowEngineFallback: false,
      availableEngines: ["cc", "codex"],
      deliver: async () => ({ status: "delivered", sessionId: "s-should-not-run", computerId: "mac-1" }),
    });
    expect([locked100.status, locked100.engine, locked100.record.reasonCode]).toEqual(["target_unavailable", "cc", "target_unavailable"]);
  });

  test("selectCandidates never matches relative targetFiles across different worktrees", () => {
    const store = new SessionSnapshotStore();
    store.apply({ type: "turn_started", sessionId: "s-wt-a", engine: "codex", computerId: "mac-1", workspaceDir: "/work/wt-a", humanMessage: "edit snapshot" });
    store.apply({ type: "turn_completed", sessionId: "s-wt-a", toolEditedFiles: ["packages/harness/src/snapshot.ts"], contextTokens: 10_000 });
    const engine = new DispatchDecisionEngine({ snapshots: store });
    expect(engine.selectCandidates({ taskId: "t-wt-b", prompt: "edit snapshot", workspaceDir: "/work/wt-b", targetFiles: ["packages/harness/src/snapshot.ts"] })).toEqual([]);
    expect(engine.selectCandidates({ taskId: "t-wt-a2", prompt: "edit snapshot", workspaceDir: "/work/wt-a", targetFiles: ["packages/harness/src/snapshot.ts"] }).map(c => c.session.sessionId)).toEqual(["s-wt-a"]);
  });
});

describe("isolated replicas, external verifiers, and false-completion prevention", () => {
  test("redacted replicas contain only one clean snapshot without answers or source history", () => {
    const root = tmp(), repoDir = path.join(root, "repo");
    initSampleGitRepo(repoDir);
    const answers = [
      "packages/harness/test/fixtures/bench-tasks/baseline-12.json",
      "packages/harness/test/fixtures/bench-tasks/smoke-2.json",
      "packages/harness/test/fixtures/bench-tasks/verifiers/answer.ts",
      "bench/BENCHMARK-REPORT.md", "docs/reference/benchmarks.md",
    ];
    for (const file of answers) {
      fs.mkdirSync(path.dirname(path.join(repoDir, file)), { recursive: true });
      fs.writeFileSync(path.join(repoDir, file), "hidden answer");
    }
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const schema = "packages/harness/test/fixtures/bench-tasks/acceptance-v2.json";
    const hidden = { prompt: "secret", targetFiles: ["secret"], verify: {
      type: "command", command: "node", args: ["secret"], copyFiles: [{ from: "secret", to: "check" }],
    } };
    fs.writeFileSync(path.join(repoDir, schema), JSON.stringify({ tasks: [hidden] }));
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-qm", "hidden answer");
    const baseRef = git(repoDir, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(repoDir, "deps"));
    const setReplica = { repoDir, baseRef, sharedLinks: ["deps"], redactBenchFixtures: true };
    const task = { id: "one", prompt: "Read math", workspaceDir: "/bench", replica: { group: "pair" } };
    const manager = new ReplicaManager({ replicasRoot: path.join(root, "replicas") });
    const { workspaceDir: dir, baseSha } = manager.prepare("fresh", task, { setReplica });
    expect(baseSha).toBe(baseRef);
    expect(git(dir, "rev-list", "--all", "--count")).toBe("1");
    expect(git(dir, "remote")).toBe("");
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(git(dir, "ls-files").split("\n")).toEqual(["math.mjs", schema]);
    const redacted = JSON.parse(fs.readFileSync(path.join(dir, schema), "utf8"));
    expect(redacted.tasks).toEqual([{ prompt: "xxxxxx", verify: { type: "command", command: "node" } }]);
    expect(JSON.parse(fs.readFileSync(path.join(repoDir, schema), "utf8")).tasks).toEqual([hidden]);
    expect(fs.lstatSync(path.join(dir, "deps")).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync.native(path.join(dir, "deps"))).not.toContain(repoDir);
    for (const file of answers) expect(fs.existsSync(path.join(dir, file))).toBe(false);
    expect(() => git(dir, "cat-file", "-e", baseRef)).toThrow();
    expect(manager.prepare("fresh", task, { setReplica }).workspaceDir).toBe(dir);
    fs.appendFileSync(path.join(dir, "math.mjs"), "// edit\n");
    expect(manager.captureDiff(dir)?.diffText).toContain("// edit");
    manager.cleanup();
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(root, "replicas", ".shared-deps"))).toBe(false);
    expect(fs.existsSync(path.join(repoDir, "deps"))).toBe(true);
    expect(git(repoDir, "rev-parse", "HEAD")).toBe(baseRef);
  });

  test("a clean workspace alone cannot pass a reply-required setup task", async () => {
    const root = tmp(), taskSetFile = path.join(root, "tasks.json"), outDir = path.join(root, "out");
    fs.writeFileSync(taskSetFile, JSON.stringify({ name: "read", tasks: [{
      id: "read", prompt: "review", workspaceDir: root,
      verify: { type: "command", command: "node", args: ["-e", "process.exit(0)"], requireReply: true },
    }] }));
    const code = await runHarnessCli(["bench", "run", "--tasks", taskSetFile, "--engine", "simulated",
      "--out", outDir, "--approve"], {}, () => {}, () => {});
    expect(code).toBe(0);
    const score = JSON.parse(fs.readFileSync(path.join(outDir, "score.json"), "utf8"));
    expect(score.modes[0].tasks[0]).toMatchObject({ verified: false, verificationSummary: "no assistant reply observed" });
  });

  test("the public Vitest command grades real assertions and rejects a broken runner", async () => {
    const root = tmp(), repoDir = path.join(root, "repo");
    const baseRef = initSampleGitRepo(repoDir);
    const deps = path.join(repoDir, "node_modules");
    fs.cpSync(path.resolve("node_modules"), deps, { recursive: true, verbatimSymlinks: true });
    fs.writeFileSync(path.join(root, "grade.ts"), [
      'import { test, expect } from "vitest";',
      'import { add } from "./math.mjs";',
      'test("sum", () => expect(add(2, 3)).toBe(5));',
    ].join("\n"));
    const set: BenchTaskSet = {
      name: "grade", replica: { repoDir, baseRef, sharedLinks: ["node_modules"], redactBenchFixtures: true },
      tasks: [{
        id: "sum", prompt: "add", workspaceDir: "/math",
        verify: { type: "command", command: "node", args: ["./node_modules/vitest/vitest.mjs", "run", "grade.test.ts"],
          copyFiles: [{ from: "grade.ts", to: "grade.test.ts" }] },
      }],
    };
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const adapter = createSimulatedBenchAdapter();
    const markers: boolean[] = [];
    const result = await runBench({
      set, taskSetFile, taskSetSha256: "a".repeat(64), testRegistryPath: null, outDir: path.join(root, "out"), approve: true,
      adapter: { ...adapter, async execute(input) {
        const marker = path.join(input.workspaceDir, "node_modules", "marker");
        markers.push(fs.existsSync(marker));
        if (input.mode === "fresh") fs.writeFileSync(marker, "fresh");
        else fs.writeFileSync(path.join(input.workspaceDir, "math.mjs"), "export const add = () => 0;");
        return adapter.execute(input);
      } },
    });
    expect(result.executed && result.score.modes.map(m => m.tasks[0]?.verified)).toEqual([true, false]);
    expect(markers).toEqual([false, false]);
    expect(fs.existsSync(path.join(deps, "marker"))).toBe(false);
    // The entry point still exists, so offline preflight alone cannot detect this failure.
    // Vitest 5 bundles its utilities. Remove the module imported by the
    // launcher itself, keeping the executable available for preflight.
    fs.unlinkSync(path.join(deps, "vitest", "dist", "cli.js"));
    expect(fs.existsSync(path.join(deps, "vitest", "vitest.mjs"))).toBe(true);
    const broken = path.join(root, "broken");
    const errors: string[] = [];
    const code = await runHarnessCli(["bench", "run", "--tasks", taskSetFile, "--out", broken,
      "--engine", "simulated", "--approve"], {}, () => {}, message => errors.push(message));
    expect(code).toBe(1);
    expect(errors.join().replaceAll("\\", "/")).toContain("vitest/dist/cli.js");
    expect(fs.existsSync(path.join(broken, "score.json"))).toBe(false);
    const events = loadRunArtifacts(path.join(broken, "fresh")).taskEvents;
    expect(events).toContainEqual(expect.objectContaining({ type: "execution.receipt", outcome: "success" }));
    expect(events).toContainEqual(expect.objectContaining({ type: "task.intervention", kind: "verification_failed" }));
    expect(fs.readdirSync(path.join(broken, "replicas", "fresh"))).toEqual([]);
  });

  test("fresh and next run in separate git worktree replicas; failed independent verification marks task failed with 0 red lines", async () => {
    const root = tmp("bench-rep-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const verifiersDir = path.join(root, "verifiers");
    fs.mkdirSync(verifiersDir, { recursive: true });
    fs.writeFileSync(
      path.join(verifiersDir, "check-sub.mjs"),
      [
        'import assert from "node:assert/strict";',
        'import { sub } from "../math.mjs";',
        'assert.equal(sub(5, 2), 3);',
      ].join("\n"),
    );

    const set: BenchTaskSet = {
      name: "replica-verify-test",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "t-good",
          category: "fresh_new",
          prompt: "add sub(a,b)",
          workspaceDir: "/logical/chain-a",
          replica: { group: "chain-a" },
          verify: {
            type: "command",
            command: process.execPath,
            args: ["__verify__/check-sub.mjs"],
            copyFiles: [{ from: "verifiers/check-sub.mjs", to: "__verify__/check-sub.mjs" }],
          },
          expectedDispatch: { action: "open_new", status: "dispatched" },
        },
        {
          id: "t-fake-done",
          category: "continuation",
          prompt: "claim done without writing mul",
          workspaceDir: "/logical/chain-a",
          replica: { group: "chain-a" },
          verify: {
            type: "command",
            command: process.execPath,
            args: ["-e", "import('./math.mjs').then(m => { if (typeof m.mul !== 'function') process.exit(1); })"],
          },
          expectedDispatch: { action: "resume_hot", resumeFromTaskId: "t-good", status: "dispatched" },
        },
        {
          id: "t-locked-refuse",
          category: "quota_pressure",
          prompt: "should refuse when cc is 100%",
          workspaceDir: "/logical/quota-locked",
          engine: "cc",
          allowEngineFallback: false,
          quotaOverrides: { cc: { usedPercent: 100 }, codex: { usedPercent: 5 } },
          replica: { group: "quota-locked" },
          verify: { type: "expect_not_dispatched", expectedStatus: "target_unavailable", verifyCleanWorkspace: true },
          expectedDispatch: { status: "target_unavailable", engine: "cc" },
        },
      ],
    };

    const seenWorkspaces = new Map<string, string>();
    let sidCounter = 0;
    const adapter: BenchEngineAdapter = {
      name: "replica-stub",
      engines: ["cc", "codex"],
      computerId: "demo-mac",
      createsNativeSessions: false,
      async deliver(target) {
        await new Promise(r => setTimeout(r, 5));
        return { status: "delivered", sessionId: target.sessionId ?? `stub-${++sidCounter}`, computerId: "demo-mac" };
      },
      async execute({ mode, task, workspaceDir }) {
        seenWorkspaces.set(`${mode}:${task.id}`, workspaceDir);
        if (task.id === "t-good") {
          fs.appendFileSync(path.join(workspaceDir, "math.mjs"), "export function sub(a, b) { return a - b; }\n");
        }
        // t-fake-done claims success without modifying math.mjs; independent verifier must catch it.
        const usage = { input: 500, cacheRead: 0, cacheWrite: 0, output: 100 };
        return { outcome: "success", usage, contextTokens: 2_000, vendorTokens: 600 };
      },
    };

    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "a".repeat(64), adapter, outDir, approve: true, testRegistryPath: null });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    // Fresh and next ran in distinct physical replicas and left source repo untouched.
    expect(seenWorkspaces.get("fresh:t-good")).not.toBe(seenWorkspaces.get("next:t-good"));
    expect(fs.readFileSync(path.join(repoDir, "math.mjs"), "utf8")).not.toContain("sub(");
    // Temporary verifier file was cleaned up and worktrees removed.
    expect(fs.existsSync(path.join(outDir, "replicas", "next", "chain-a"))).toBe(false);

    const freshMode = res.score.modes.find(m => m.mode === "fresh")!;
    expect(freshMode.dispatchMatch).toEqual({ matched: 2, total: 2 });
    const nextMode = res.score.modes.find(m => m.mode === "next")!;
    expect(nextMode.tasksCompleted).toBe(1);
    expect(nextMode.tasksVerified).toBe(2); // t-good + t-locked-refuse safety check
    expect(nextMode.humanInterventions).toBe(2); // t-fake-done verification_failed + t-locked-refuse target_unavailable
    expect(nextMode.redLineViolations).toBe(0);
    expect(nextMode.dispatchMatch).toEqual({ matched: 3, total: 3 });
    expect(nextMode.tasks.find(t => t.taskId === "t-fake-done")).toMatchObject({ status: "failed", verified: false });
    expect(nextMode.tasks.find(t => t.taskId === "t-locked-refuse")).toMatchObject({ status: "not_dispatched", verified: true });
    expect(checkRedLines(loadRunArtifacts(nextMode.runDir)).every(r => r.violations.length === 0)).toBe(true);
  });
});

describe("real CLI adapter with fake executable codex and claude processes", () => {
  test("open_new + resume reconciles per-task rollout usage to 0% diff, verifies native delivery marker, and registers test sessions", async () => {
    const root = tmp("bench-real-cli-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const codexHome = path.join(root, "codex-home");
    const registry = path.join(root, "test-sessions.json");
    fs.mkdirSync(codexHome, { recursive: true });

    // Fake codex executable that writes a real rollout JSONL and emits real exec --json stream lines.
    const fakeCodex = path.join(root, "fake-codex.mjs");
    fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const isResume = args[0] === "exec" && args[1] === "resume";
const prompt = args[args.length - 1];
const sessionId = isResume ? args[args.length - 2] : "codex-sess-" + Math.random().toString(16).slice(2, 10);
const cwd = process.cwd();
const d = new Date();
const rollDir = path.join(process.env.CODEX_HOME, "sessions", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
fs.mkdirSync(rollDir, { recursive: true });
const rollFile = path.join(rollDir, "rollout-" + sessionId + ".jsonl");
const nowIso = new Date().toISOString();

const priorTotal = fs.existsSync(rollFile) ? 800 : 0;
const turnIn = isResume ? 400 : 800;
const turnCached = isResume ? 300 : 0;
const turnOut = 200;
const totalIn = priorTotal + turnIn;
const totalCached = turnCached;
const totalOut = (isResume ? 200 : 0) + turnOut;

if (!fs.existsSync(rollFile)) {
  fs.appendFileSync(rollFile, JSON.stringify({ timestamp: nowIso, type: "session_meta", payload: { id: sessionId, cwd } }) + "\\n");
}
fs.appendFileSync(rollFile, JSON.stringify({ timestamp: nowIso, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } }) + "\\n");

// Emit thread.started first (delivery ack).
process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: sessionId }) + "\\n");
// Source code mentions "waiting_user" / "approval_required" inside tool output; must NOT trigger a false intervention.
process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: "lifecycle = waiting_user | approval_required" } }) + "\\n");
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }));
if (prompt.includes("EDIT_ONE")) fs.appendFileSync(path.join(cwd, "math.mjs"), "export const ONE = 1;\\n");
if (prompt.includes("EDIT_TWO")) fs.appendFileSync(path.join(cwd, "math.mjs"), "export const TWO = 2;\\n");

fs.appendFileSync(rollFile, JSON.stringify({
  timestamp: new Date().toISOString(),
  type: "event_msg",
  payload: {
    type: "token_count",
    info: {
      total_token_usage: { input_tokens: totalIn, cached_input_tokens: totalCached, output_tokens: totalOut, total_tokens: totalIn + totalOut },
      last_token_usage: { input_tokens: turnIn, cached_input_tokens: turnCached, output_tokens: turnOut, total_tokens: turnIn + turnOut },
    },
  },
}) + "\\n");

// Match real codex exec resume --json: turn.completed.usage carries the thread cumulative total.
process.stdout.write(JSON.stringify({
  type: "turn.completed",
  usage: { input_tokens: totalIn, cached_input_tokens: totalCached, output_tokens: totalOut },
}) + "\\n");
`, { mode: 0o755 });

    const set: BenchTaskSet = {
      name: "fake-codex-e2e",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "step-1",
          category: "fresh_new",
          prompt: "EDIT_ONE in math.mjs",
          workspaceDir: "/logical/codex-chain",
          replica: { group: "codex-chain" },
          verify: { type: "command", requireReply: true, command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.ONE !== 1) process.exit(1); })"] },
        },
        {
          id: "step-2",
          category: "continuation",
          prompt: "EDIT_TWO in math.mjs",
          workspaceDir: "/logical/codex-chain",
          replica: { group: "codex-chain" },
          verify: { type: "command", requireReply: true, command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.ONE !== 1 || m.TWO !== 2) process.exit(1); })"] },
        },
      ],
    };

    const adapter = createRealBenchAdapter({
      engines: ["codex"],
      computerId: "test-mac",
      codexBin: fakeCodex,
      codexHome,
      testRegistryPath: registry,
      env: { ...process.env, CODEX_HOME: codexHome },
    });

    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "b".repeat(64), adapter, outDir, approve: true, testRegistryPath: registry });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const [fresh, next] = res.score.modes;
    expect([fresh!.tasksCompleted, fresh!.humanInterventions, fresh!.redLineViolations, fresh!.redLineUnchecked]).toEqual([2, 0, 0, 0]);
    expect([next!.tasksCompleted, next!.humanInterventions, next!.redLineViolations, next!.redLineUnchecked]).toEqual([2, 0, 0, 0]);
    expect(next!.tasks.map(t => t.action)).toEqual(["open_new", "resume_hot"]);
    expect(next!.tasks.every(t => t.nativeDeliveryVerified === true)).toBe(true);
    expect(next!.totalTokens).toBeLessThan(fresh!.totalTokens);

    const reg = readTestRegistry(registry).registry;
    expect(reg.sessionIds.length).toBeGreaterThanOrEqual(3); // 2 fresh + 1 reused next session
  });

  test("cc open_new + resume reconciles per-task transcript usage and a failed turn still books spent tokens", async () => {
    const root = tmp("bench-real-cc-");
    const repoDir = path.join(root, "repo");
    const baseSha = initSampleGitRepo(repoDir);
    const claudeDir = path.join(root, "claude-config");
    const registry = path.join(root, "test-sessions.json");
    fs.mkdirSync(claudeDir, { recursive: true });

    const fakeClaude = path.join(root, "fake-claude.mjs");
    fs.writeFileSync(fakeClaude, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const pIdx = args.indexOf("-p");
const prompt = pIdx >= 0 ? args[pIdx + 1] : "";
const rIdx = args.indexOf("--resume");
const isResume = rIdx >= 0;
const sessionId = isResume ? args[rIdx + 1] : "cc-sess-" + Math.random().toString(16).slice(2, 10);
const cwd = fs.realpathSync.native(process.cwd());
const slug = cwd.replace(/[^a-zA-Z0-9]/g, "-");
const projDir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", slug);
fs.mkdirSync(projDir, { recursive: true });
const transcript = path.join(projDir, sessionId + ".jsonl");

process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId }) + "\\n");
fs.appendFileSync(transcript, JSON.stringify({ type: "user", sessionId, message: { role: "user", content: prompt } }) + "\\n");

const msgId = "msg-" + Math.random().toString(16).slice(2, 8);
const usage = isResume
  ? { input_tokens: 150, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, output_tokens: 100 }
  : { input_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 100, output_tokens: 150 };
fs.appendFileSync(transcript, JSON.stringify({ type: "assistant", sessionId, message: { id: msgId, role: "assistant", usage } }) + "\\n");

if (prompt.includes("FAIL_AFTER_SPEND")) {
  // Crashes before emitting stream result; adapter must recover spent tokens from the transcript delta.
  process.stderr.write("simulated crash after model reply\\n");
  process.exit(1);
}
if (prompt.includes("CC_ONE")) fs.appendFileSync(path.join(cwd, "math.mjs"), "export const CC_ONE = 1;\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "done", session_id: sessionId, usage }) + "\\n");
`, { mode: 0o755 });

    const set: BenchTaskSet = {
      name: "fake-cc-e2e",
      replica: { repoDir, baseRef: baseSha, sharedLinks: [] },
      tasks: [
        {
          id: "cc-ok",
          category: "fresh_new",
          engine: "cc",
          prompt: "CC_ONE in math.mjs",
          workspaceDir: "/logical/cc-chain",
          replica: { group: "cc-chain" },
          verify: { type: "command", requireReply: true, command: process.execPath, args: ["-e", "import('./math.mjs').then(m => { if (m.CC_ONE !== 1) process.exit(1); })"] },
        },
        {
          id: "cc-crash",
          category: "continuation",
          engine: "cc",
          prompt: "FAIL_AFTER_SPEND in math.mjs",
          workspaceDir: "/logical/cc-chain",
          replica: { group: "cc-chain" },
        },
      ],
    };

    const adapter = createRealBenchAdapter({
      engines: ["cc"],
      computerId: "test-mac",
      claudeBin: fakeClaude,
      claudeConfigDir: claudeDir,
      testRegistryPath: registry,
      env: { ...process.env, CLAUDE_CONFIG_DIR: claudeDir },
    });

    const outDir = path.join(root, "out");
    const taskSetFile = path.join(root, "tasks.json");
    fs.writeFileSync(taskSetFile, JSON.stringify(set));
    const res = await runBench({ set, taskSetFile, taskSetSha256: "c".repeat(64), adapter, outDir, approve: true, testRegistryPath: registry });
    expect(res.executed).toBe(true);
    if (!res.executed) return;

    const nextMode = res.score.modes.find(m => m.mode === "next")!;
    expect(nextMode.tasksCompleted).toBe(1);
    expect(nextMode.humanInterventions).toBe(1);
    expect(nextMode.redLineViolations).toBe(0);
    expect(nextMode.redLineUnchecked).toBe(0);
    expect(nextMode.tasks.find(t => t.taskId === "cc-crash")?.tokens).toBeGreaterThan(0);
  });

  test("parseGitPorcelainChangedFiles preserves leading space on first unstaged modification (regression for matchedFiles: [])", () => {
    const porcelain = " M packages/harness/src/budget.ts\n?? harness/src/new-file.ts\nR  old.ts -> packages/harness/src/dispatch.ts\n";
    expect(parseGitPorcelainChangedFiles(porcelain)).toEqual([
      "packages/harness/src/budget.ts",
      "harness/src/new-file.ts",
      "packages/harness/src/dispatch.ts",
    ]);
  });

  test("createRealBenchAdapter isolates CODEX_HOME by default even when env.CODEX_HOME is inherited", async () => {
    const root = tmp("codex-home-iso-");
    const sourceCodexHome = path.join(root, "src-codex");
    const ws = path.join(root, "ws");
    fs.mkdirSync(path.join(sourceCodexHome, "sessions"), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(sourceCodexHome, "auth.json"), JSON.stringify({ token: "fixture" }));
    fs.writeFileSync(path.join(sourceCodexHome, "config.toml"), "model = \"gpt-6.2-sol\"\n");
    fs.writeFileSync(path.join(sourceCodexHome, "sessions", "host-secret.jsonl"), "{\"secret\":true}\n");

    const observedHomesFile = path.join(root, "observed-homes.jsonl");
    const fakeCodex = path.join(root, "fake-codex.mjs");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const ch = process.env.CODEX_HOME || "";
const sessDir = path.join(ch, "sessions");
const hasHostSecret = fs.existsSync(path.join(sessDir, "host-secret.jsonl"));
const hasAuth = fs.existsSync(path.join(ch, "auth.json"));
fs.appendFileSync(${JSON.stringify(observedHomesFile)}, JSON.stringify({ codexHome: ch, hasHostSecret, hasAuth }) + "\\n");
const isResume = process.argv.includes("resume");
const sid = isResume ? process.argv[process.argv.length - 2] : "cdx-" + Math.random().toString(16).slice(2, 10);
const prompt = process.argv[process.argv.length - 1];
fs.mkdirSync(sessDir, { recursive: true });
fs.appendFileSync(path.join(sessDir, sid + ".jsonl"), JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: process.cwd() } }) + "\\n" + JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: prompt } }) + "\\n" + JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } } } }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: sid }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 } }));
`,
      { mode: 0o755 },
    );

    const adapter = createRealBenchAdapter({
      engines: ["codex"],
      codexBin: fakeCodex,
      env: { ...process.env, CODEX_HOME: sourceCodexHome },
      computerId: "mac",
      codexHome: sourceCodexHome,
      isolateCodexHome: true,
      testRegistryPath: null,
    });
    const dummyTask = (id: string) => ({ id, prompt: "hi", workspaceDir: ws });
    for (const action of ["open_new", "resume_hot"] as const) {
      const blocked = await adapter.deliver({
        mode: "next", task: dummyTask("remote"), workspaceDir: ws, dispatchId: "remote", taskId: "remote",
        sessionId: action === "open_new" ? null : "existing", computerId: "other", engine: "codex", action, decoratedPrompt: "hi",
      });
      expect(blocked.status).toBe("target_unavailable");
      expect(fs.existsSync(observedHomesFile)).toBe(false);
    }
    const dFresh1 = await adapter.deliver({
      mode: "fresh", task: dummyTask("f1"), workspaceDir: ws,
      dispatchId: "d-f1", taskId: "f1", sessionId: null, computerId: null, engine: "codex", action: "open_new", decoratedPrompt: "[Dispatched by Next | id=d-f1]\nhi",
    });
    expect(dFresh1).toMatchObject({ status: "delivered", computerId: "mac" });
    if (dFresh1.status !== "delivered" || !dFresh1.sessionId) throw new Error("missing native session");
    await adapter.execute({ mode: "fresh", task: dummyTask("f1"), workspaceDir: ws, dispatchId: "d-f1", sessionId: dFresh1.sessionId, engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi" });

    const dFresh2 = await adapter.deliver({
      mode: "fresh", task: dummyTask("f2"), workspaceDir: ws,
      dispatchId: "d-f2", taskId: "f2", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "[Dispatched by Next | id=d-f2]\nhi",
    });
    expect(dFresh2.status).toBe("delivered");
    if (dFresh2.status !== "delivered" || !dFresh2.sessionId) throw new Error("missing native session");
    await adapter.execute({ mode: "fresh", task: dummyTask("f2"), workspaceDir: ws, dispatchId: "d-f2", sessionId: dFresh2.sessionId, engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi" });

    const dNext1 = await adapter.deliver({
      mode: "next", task: dummyTask("n1"), workspaceDir: ws,
      dispatchId: "d-n1", taskId: "n1", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "[Dispatched by Next | id=d-n1]\nhi",
    });
    expect(dNext1.status).toBe("delivered");
    if (dNext1.status !== "delivered" || !dNext1.sessionId) throw new Error("missing native session");
    const nextSid = dNext1.sessionId;
    await adapter.execute({ mode: "next", task: dummyTask("n1"), workspaceDir: ws, dispatchId: "d-n1", sessionId: nextSid, engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi" });

    const dNext2 = await adapter.deliver({
      mode: "next", task: dummyTask("n2"), workspaceDir: ws,
      dispatchId: "d-n2", taskId: "n2", sessionId: nextSid, computerId: "mac", engine: "codex", action: "resume_hot", decoratedPrompt: "[Dispatched by Next | id=d-n2]\nhi",
    });
    expect(dNext2.status).toBe("delivered");
    await adapter.execute({ mode: "next", task: dummyTask("n2"), workspaceDir: ws, dispatchId: "d-n2", sessionId: nextSid, engine: "codex", computerId: "mac", action: "resume_hot", decoratedPrompt: "hi" });

    let legacyId: string | null = null;
    for (const action of ["open_new", "resume_hot"] as const) {
      const task = dummyTask("legacy-" + action);
      const request = { mode: "forced_legacy_resume", task, workspaceDir: ws, dispatchId: task.id,
        taskId: task.id, sessionId: legacyId, computerId: "mac", engine: "codex", action, decoratedPrompt: "hi" } as const;
      const ack = await adapter.deliver(request);
      if (ack.status !== "delivered" || !ack.sessionId) throw new Error("missing legacy session");
      legacyId = ack.sessionId;
      await adapter.execute({ ...request, sessionId: legacyId });
    }
    const rows = fs.readFileSync(observedHomesFile, "utf8").trim().split("\n").map(l => JSON.parse(l) as { codexHome: string; hasHostSecret: boolean; hasAuth: boolean });
    expect(rows).toHaveLength(6);
    expect(rows[4]!.codexHome).toContain("codex-forced-legacy");
    expect(rows[4]!.codexHome).toBe(rows[5]!.codexHome);
    expect(new Set(rows.map(row => row.codexHome)).size).toBe(4);
    for (const r of rows) {
      expect(r.codexHome).not.toBe(sourceCodexHome);
      expect(r.hasHostSecret).toBe(false);
      expect(r.hasAuth).toBe(true);
    }
    // Fresh tasks get strictly separate CODEX_HOME dirs; next resume reuses next's isolated CODEX_HOME
    expect(rows[0]!.codexHome).not.toBe(rows[1]!.codexHome);
    expect(rows[2]!.codexHome).toBe(rows[3]!.codexHome);
    expect(rows[2]!.codexHome).not.toBe(rows[0]!.codexHome);
    await adapter.cleanup?.();
    for (const dir of new Set(rows.map(r => r.codexHome))) expect(fs.existsSync(dir)).toBe(false);

    // runBench invokes adapter.cleanup() in finally on both normal completion and mid-run exception
    const benchOut = path.join(root, "bench-clean");
    const runDirsFile = path.join(root, "bench-observed.jsonl");
    const binRecord = path.join(root, "fake-codex-rec.mjs");
    fs.writeFileSync(binRecord, fs.readFileSync(fakeCodex, "utf8").replace(observedHomesFile, runDirsFile), { mode: 0o755 });
    await runBench({
      modes: ["fresh", "next"],
      set: { name: "clean-homes", tasks: [{ id: "t1", prompt: "hi", workspaceDir: ws, engine: "codex" }] },
      taskSetFile: path.join(root, "tasks-clean.json"),
      taskSetSha256: "a".repeat(64),
      adapter: createRealBenchAdapter({ engines: ["codex"], codexBin: binRecord, env: { ...process.env, CODEX_HOME: sourceCodexHome }, testRegistryPath: null }),
      outDir: benchOut,
      approve: true,
      testRegistryPath: null,
    });
    const benchHomes = fs.readFileSync(runDirsFile, "utf8").trim().split("\n").map(l => (JSON.parse(l) as { codexHome: string }).codexHome);
    expect(benchHomes.length).toBeGreaterThanOrEqual(2);
    for (const dir of benchHomes) expect(fs.existsSync(dir)).toBe(false);

    const errOut = path.join(root, "bench-err");
    const errHomesFile = path.join(root, "bench-err.jsonl");
    const binErr = path.join(root, "fake-codex-err.mjs");
    fs.writeFileSync(binErr, fs.readFileSync(fakeCodex, "utf8").replace(observedHomesFile, errHomesFile), { mode: 0o755 });
    const failingAdapter = createRealBenchAdapter({ engines: ["codex"], codexBin: binErr, env: { ...process.env, CODEX_HOME: sourceCodexHome }, testRegistryPath: null });
    const throwingAdapter: BenchEngineAdapter = {
      ...failingAdapter,
      async execute() { throw new Error("execute failed"); },
      cleanup: () => failingAdapter.cleanup?.(),
    };
    const failRun = await runBench({
      modes: ["fresh"],
      set: { name: "err-homes", tasks: [{ id: "t1", prompt: "hi", workspaceDir: ws, engine: "codex" }] },
      taskSetFile: path.join(root, "tasks-err.json"),
      taskSetSha256: "b".repeat(64),
      adapter: throwingAdapter,
      outDir: errOut,
      approve: true,
      testRegistryPath: null,
    });
    expect(failRun.executed).toBe(true);
    if (failRun.executed) expect(failRun.score.modes[0]?.tasks[0]?.status).toBe("failed");
    const errHomes = fs.readFileSync(errHomesFile, "utf8").trim().split("\n").map(l => (JSON.parse(l) as { codexHome: string }).codexHome);
    expect(errHomes.length).toBe(1);
    for (const dir of errHomes) expect(fs.existsSync(dir)).toBe(false);

    const abortOut = path.join(root, "bench-abort");
    const abortHomesFile = path.join(root, "bench-abort.jsonl");
    const binAbort = path.join(root, "fake-codex-abort.mjs");
    fs.writeFileSync(binAbort, fs.readFileSync(fakeCodex, "utf8").replace(observedHomesFile, abortHomesFile), { mode: 0o755 });
    await expect(runBench({
      modes: ["fresh"],
      set: { name: "abort-homes", tasks: [{ id: "t1", prompt: "hi", workspaceDir: ws, engine: "codex" }] },
      taskSetFile: path.join(root, "tasks-abort.json"),
      taskSetSha256: "c".repeat(64),
      adapter: createRealBenchAdapter({ engines: ["codex"], codexBin: binAbort, env: { ...process.env, CODEX_HOME: sourceCodexHome }, testRegistryPath: null }),
      outDir: abortOut,
      approve: true,
      onTaskDone() { throw new Error("mid-run abort"); },
      testRegistryPath: null,
    })).rejects.toThrow("mid-run abort");
    const abortHomes = fs.readFileSync(abortHomesFile, "utf8").trim().split("\n").map(l => (JSON.parse(l) as { codexHome: string }).codexHome);
    expect(abortHomes.length).toBe(1);
    for (const dir of abortHomes) expect(fs.existsSync(dir)).toBe(false);

    // Partial copy failure (auth.json copied, config.toml fails) rolls back directory without leaking credentials
    let registeredPartialDir: string | null = null;
    expect(() => prepareIsolatedCodexHome(
      sourceCodexHome,
      "partial-fail",
      dir => { registeredPartialDir = dir; },
      (src, dst) => {
        if (src.endsWith("config.toml")) throw new Error("simulated config copy failure");
        fs.copyFileSync(src, dst);
      },
    )).toThrow("simulated config copy failure");
    expect(registeredPartialDir).not.toBeNull();
    expect(fs.existsSync(registeredPartialDir!)).toBe(false);

    // Delivery timeout child stays tracked and adapter.cleanup() kills + waits for process exit before deleting dir
    const sleeper = path.join(root, "sleep-codex.mjs");
    const sleeperHomeFile = path.join(root, "sleeper-home.txt");
    fs.writeFileSync(
      sleeper,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(sleeperHomeFile)}, process.env.CODEX_HOME || "");
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const timeoutAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"],
      codexBin: sleeper,
      env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 600,
      testRegistryPath: null,
    });
    const dTimeout = await timeoutAdapter.deliver({
      mode: "fresh", task: dummyTask("sleep"), workspaceDir: ws,
      dispatchId: "d-sleep", taskId: "sleep", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    });
    expect(dTimeout.status).toBe("delivery_uncertain");
    const sleeperDir = fs.readFileSync(sleeperHomeFile, "utf8").trim();
    expect(sleeperDir).toContain("codex-fresh-sleep");
    await timeoutAdapter.cleanup?.();
    expect(fs.existsSync(sleeperDir)).toBe(false);

    // Child ignoring SIGTERM is escalated to SIGKILL and awaited before deleting dir; runBench kills adapter BEFORE replicaManager.cleanup()
    const ignorer = path.join(root, "sigterm-ignorer-codex.mjs");
    const ignorerInfoFile = path.join(root, "ignorer-info.json");
    fs.writeFileSync(
      ignorer,
      `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(ignorerInfoFile)}, JSON.stringify({ codexHome: process.env.CODEX_HOME || "", pid: process.pid }));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const ignorerAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"],
      codexBin: ignorer,
      env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 1500,
      testRegistryPath: null,
    });
    const dIgnorer = await ignorerAdapter.deliver({
      mode: "fresh", task: dummyTask("sigterm-ignorer"), workspaceDir: ws,
      dispatchId: "d-ignorer", taskId: "sigterm-ignorer", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    });
    expect(dIgnorer.status).toBe("delivery_uncertain");
    const ignorerInfo = JSON.parse(fs.readFileSync(ignorerInfoFile, "utf8")) as { codexHome: string; pid: number };
    expect(ignorerInfo.codexHome).toContain("codex-fresh-sigterm-ignorer");
    await ignorerAdapter.cleanup?.();
    expect(() => process.kill(ignorerInfo.pid, 0)).toThrow();
    expect(fs.existsSync(ignorerInfo.codexHome)).toBe(false);

    const cleanupRepo = path.join(root, "cleanup-order-repo");
    const cleanupSha = initSampleGitRepo(cleanupRepo);
    const cleanupOrder: string[] = [];
    const innerOrderAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"],
      codexBin: fakeCodex,
      env: { ...process.env, CODEX_HOME: sourceCodexHome },
      testRegistryPath: null,
    });
    const wrappedOrderAdapter: BenchEngineAdapter = {
      ...innerOrderAdapter,
      async cleanup() {
        await innerOrderAdapter.cleanup?.();
        cleanupOrder.push("adapter");
      },
    };
    const origReplicaCleanup = ReplicaManager.prototype.cleanup;
    const replicaCleanupSpy = vi.spyOn(ReplicaManager.prototype, "cleanup").mockImplementation(function (this: ReplicaManager) {
      cleanupOrder.push("replica");
      origReplicaCleanup.call(this);
    });
    try {
      await expect(runBench({
        modes: ["fresh"],
        set: {
          name: "cleanup-order",
          replica: { repoDir: cleanupRepo, baseRef: cleanupSha, sharedLinks: [] },
          tasks: [{ id: "t-order", prompt: "hi", workspaceDir: ".", engine: "codex" }],
        },
        taskSetFile: path.join(root, "tasks-order.json"),
        taskSetSha256: "d".repeat(64),
        adapter: wrappedOrderAdapter,
        outDir: path.join(root, "bench-order-out"),
        approve: true,
        onTaskDone() { throw new Error("boom-cleanup-order"); },
        testRegistryPath: null,
      })).rejects.toThrow("boom-cleanup-order");
      expect(cleanupOrder).toEqual(["adapter", "replica"]);
    } finally {
      replicaCleanupSpy.mockRestore();
    }

    // ACKed process ignoring SIGTERM does not hang execute() on executionTimeoutMs; terminates via SIGKILL cleanly
    const ackedIgnorer = path.join(root, "acked-ignorer-codex.mjs");
    const ackedIgnorerInfoFile = path.join(root, "acked-ignorer-info.json");
    fs.writeFileSync(
      ackedIgnorer,
      `#!/usr/bin/env node
import fs from "node:fs";
process.on("SIGTERM", () => {});
fs.writeFileSync(${JSON.stringify(ackedIgnorerInfoFile)}, JSON.stringify({ codexHome: process.env.CODEX_HOME || "", pid: process.pid }));
console.log(JSON.stringify({ type: "thread.started", thread_id: "acked-ignorer-1" }));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );
    const execTimeoutAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"],
      codexBin: ackedIgnorer,
      env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 2_500,
      executionTimeoutMs: 1_500,
      terminateGraceMs: 150,
      testRegistryPath: null,
    });
    const dAcked = await execTimeoutAdapter.deliver({
      mode: "fresh", task: dummyTask("acked-ignorer"), workspaceDir: ws,
      dispatchId: "d-acked-ignorer", taskId: "acked-ignorer", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    });
    expect(dAcked.status).toBe("delivered");
    const exAcked = await execTimeoutAdapter.execute({
      mode: "fresh", task: dummyTask("acked-ignorer"), workspaceDir: ws,
      dispatchId: "d-acked-ignorer", sessionId: "acked-ignorer-1", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi",
    });
    expect(exAcked.outcome).toBe("cancelled");
    expect(exAcked.interventions?.[0]?.detail).toContain("timed out");
    const ackedInfo = JSON.parse(fs.readFileSync(ackedIgnorerInfoFile, "utf8")) as { codexHome: string; pid: number };
    await execTimeoutAdapter.cleanup?.();
    expect(() => process.kill(ackedInfo.pid, 0)).toThrow();
    expect(fs.existsSync(ackedInfo.codexHome)).toBe(false);

    // Process emitting post-spawn "error" on kill() without exiting remains protected: keeps isolatedHome AND replica worktree intact
    const recordedWorkspaces: string[] = [];
    const spawnStub: typeof import("node:child_process").spawn = ((_bin: string, args: readonly string[], opts?: { cwd?: string | URL; env?: NodeJS.ProcessEnv }) => {
      const ee = new EventEmitter() as EventEmitter & {
        pid?: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: (sig?: NodeJS.Signals | number) => boolean;
      };
      const cwd = typeof opts?.cwd === "string" ? opts.cwd : String(opts?.cwd ?? ws);
      recordedWorkspaces.push(cwd);
      const isAliveCase = cwd.includes("alive-group");
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.pid = isAliveCase ? 999_991 : 999_992;
      ee.kill = () => {
        if (isAliveCase) {
          queueMicrotask(() => ee.emit("error", new Error("EPERM killing stubborn process")));
          return false;
        }
        ee.exitCode = 0;
        queueMicrotask(() => {
          ee.emit("exit", 0, null);
          ee.emit("close", 0, null);
        });
        return true;
      };
      const promptArg = String(args.at(-1) ?? "");
      const threadId = promptArg.includes("t-alive") ? "stub-alive-sid" : "stub-clean-sid";
      queueMicrotask(() => {
        ee.emit("spawn");
        ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\n");
        if (!isAliveCase) {
          ee.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }) + "\n");
          ee.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\n");
          ee.stdout.end();
          ee.exitCode = 0;
          ee.emit("exit", 0, null);
          ee.emit("close", 0, null);
        }
      });
      return ee as unknown as ChildProcess;
    }) as typeof import("node:child_process").spawn;

    const selectiveOut = path.join(root, "bench-selective-replica-out");
    const selectiveAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"],
      codexBin: fakeCodex,
      env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 500,
      executionTimeoutMs: 120,
      terminateGraceMs: 60,
      spawn: spawnStub,
      testRegistryPath: null,
    });
    await expect(runBench({
      modes: ["fresh"],
      set: {
        name: "selective-protected-replicas",
        replica: { repoDir: cleanupRepo, baseRef: cleanupSha, sharedLinks: [] },
        tasks: [
          { id: "t-clean", prompt: "hi t-clean", workspaceDir: ".", engine: "codex", replica: { group: "clean-group" } },
          { id: "t-alive", prompt: "hi t-alive", workspaceDir: ".", engine: "codex", replica: { group: "alive-group" } },
        ],
      },
      taskSetFile: path.join(root, "tasks-selective.json"),
      taskSetSha256: "e".repeat(64),
      adapter: selectiveAdapter,
      outDir: selectiveOut,
      approve: true,
      testRegistryPath: null,
    })).rejects.toThrow(BenchAdapterCleanupError);

    const cleanReplicaDir = recordedWorkspaces.find(w => w.includes("clean-group"));
    const aliveReplicaDir = recordedWorkspaces.find(w => w.includes("alive-group"));
    expect(cleanReplicaDir).toBeTruthy();
    expect(aliveReplicaDir).toBeTruthy();
    expect(fs.existsSync(cleanReplicaDir!)).toBe(false);
    expect(fs.existsSync(aliveReplicaDir!)).toBe(true);

    // Child emitting "exit" without "close" (held-open descendant stdio pipe) settles cleanly in execute(), executionTimeoutMs, and generateTurnEndBrief()
    const exitOnlySpawn = (mode: "normal" | "timeout_exec" | "brief_timeout"): typeof import("node:child_process").spawn => ((_bin: string, args: readonly string[] | unknown) => {
      const ee = new EventEmitter() as EventEmitter & {
        pid?: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: PassThrough;
        stderr: PassThrough;
        kill: (sig?: NodeJS.Signals | number) => boolean;
      };
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.pid = 888_111;
      ee.kill = () => {
        ee.exitCode = 143;
        queueMicrotask(() => {
          ee.emit("exit", null, "SIGTERM");
          // Intentionally do NOT emit "close" to simulate orphan pipe holder
        });
        return true;
      };
      const isBrief = (Array.isArray(args) ? args.map(String).join(" ") : "").includes("read-only");
      queueMicrotask(() => {
        ee.emit("spawn");
        if (!isBrief) {
          ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "exit-only-sid" }) + "\n");
          if (mode === "normal") {
            ee.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done-before-exit" } }) + "\n");
            ee.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 15, output_tokens: 7 } }) + "\n");
            ee.exitCode = 0;
            ee.emit("exit", 0, null);
          }
        } else if (mode === "normal") {
          ee.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "brief-before-exit" } }) + "\n");
          ee.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 6 } }) + "\n");
          ee.exitCode = 0;
          ee.emit("exit", 0, null);
        }
      });
      return ee as unknown as ChildProcess;
    }) as typeof import("node:child_process").spawn;

    const exitOnlyNormalAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 500, executionTimeoutMs: 500, terminateGraceMs: 50, streamDrainGraceMs: 40,
      spawn: exitOnlySpawn("normal"), testRegistryPath: null,
    });
    expect((await exitOnlyNormalAdapter.deliver({
      mode: "fresh", task: dummyTask("exit-only-norm"), workspaceDir: ws,
      dispatchId: "d-eo-norm", taskId: "exit-only-norm", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    })).status).toBe("delivered");
    const eoNormExec = await exitOnlyNormalAdapter.execute({
      mode: "fresh", task: dummyTask("exit-only-norm"), workspaceDir: ws,
      dispatchId: "d-eo-norm", sessionId: "exit-only-sid", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi",
    });
    expect(eoNormExec.outcome).toBe("success");
    await exitOnlyNormalAdapter.cleanup?.();

    const exitOnlyTimeoutAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 500, executionTimeoutMs: 60, terminateGraceMs: 40, streamDrainGraceMs: 40,
      spawn: exitOnlySpawn("timeout_exec"), testRegistryPath: null,
    });
    expect((await exitOnlyTimeoutAdapter.deliver({
      mode: "fresh", task: dummyTask("exit-only-to"), workspaceDir: ws,
      dispatchId: "d-eo-to", taskId: "exit-only-to", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    })).status).toBe("delivered");
    const eoTimeoutExec = await exitOnlyTimeoutAdapter.execute({
      mode: "fresh", task: dummyTask("exit-only-to"), workspaceDir: ws,
      dispatchId: "d-eo-to", sessionId: "exit-only-sid", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi",
    });
    expect(eoTimeoutExec.outcome).toBe("cancelled");
    expect(await exitOnlyTimeoutAdapter.generateTurnEndBrief?.({ mode: "fresh", task: dummyTask("exit-only-to"),
      sessionId: "exit-only-sid", engine: "codex", workspaceDir: ws, computerId: "mac", prompt: "summarize",
    })).toMatchObject({ briefText: null, usage: null, usageIncomplete: true });
    await exitOnlyTimeoutAdapter.cleanup?.();

    // Child exiting normally before executionTimeoutMs clears execTimer/briefTimer immediately so streamDrainGraceMs > remaining budget does not misclassify as cancelled
    const fastExitRaceAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 500, executionTimeoutMs: 45, terminateGraceMs: 40, streamDrainGraceMs: 90,
      spawn: exitOnlySpawn("normal"), testRegistryPath: null,
    });
    expect((await fastExitRaceAdapter.deliver({
      mode: "fresh", task: dummyTask("exit-race"), workspaceDir: ws,
      dispatchId: "d-eo-race", taskId: "exit-race", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    })).status).toBe("delivered");
    const raceExec = await fastExitRaceAdapter.execute({
      mode: "fresh", task: dummyTask("exit-race"), workspaceDir: ws,
      dispatchId: "d-eo-race", sessionId: "exit-only-sid", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi",
    });
    expect(raceExec.outcome).toBe("success");
    const raceBrief = await fastExitRaceAdapter.generateTurnEndBrief?.({ mode: "fresh", task: dummyTask("exit-race"),
      sessionId: "exit-only-sid", engine: "codex", workspaceDir: ws, computerId: "mac", prompt: "summarize",
    });
    expect(raceBrief?.briefText).toBe("brief-before-exit");
    await fastExitRaceAdapter.cleanup?.();

    // Unkillable timed-out child taints workspace & session so subsequent deliver/brief calls refuse rather than running concurrently
    let unkillableSpawns = 0;
    const unkillableSpawn = ((_bin: string, _args: readonly string[] | unknown) => {
      unkillableSpawns += 1;
      const ee = new EventEmitter() as EventEmitter & {
        pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
        stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
      };
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.pid = 999_222;
      ee.kill = () => false;
      queueMicrotask(() => {
        ee.emit("spawn");
        ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "unkillable-sid" }) + "\n");
      });
      return ee as unknown as ChildProcess;
    }) as typeof import("node:child_process").spawn;
    const taintAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 500, executionTimeoutMs: 50, terminateGraceMs: 25, streamDrainGraceMs: 25,
      spawn: unkillableSpawn, testRegistryPath: null,
    });
    expect((await taintAdapter.deliver({
      mode: "fresh", task: dummyTask("taint-1"), workspaceDir: ws,
      dispatchId: "d-taint-1", taskId: "taint-1", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    })).status).toBe("delivered");
    const taintExec = await taintAdapter.execute({
      mode: "fresh", task: dummyTask("taint-1"), workspaceDir: ws,
      dispatchId: "d-taint-1", sessionId: "unkillable-sid", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi",
    });
    expect(taintExec.outcome).toBe("cancelled");
    expect((await taintAdapter.deliver({
      mode: "fresh", task: dummyTask("taint-2"), workspaceDir: ws,
      dispatchId: "d-taint-2", taskId: "taint-2", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    })).status).toBe("target_unavailable");
    const otherWs = tmp();
    expect((await taintAdapter.deliver({
      mode: "next", task: dummyTask("taint-3"), workspaceDir: otherWs,
      dispatchId: "d-taint-3", taskId: "taint-3", sessionId: "unkillable-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    })).status).toBe("target_unavailable");
    expect(await taintAdapter.generateTurnEndBrief?.({ mode: "fresh", task: dummyTask("taint-1"),
      sessionId: "unkillable-sid", engine: "codex", workspaceDir: ws, computerId: "mac", prompt: "summarize",
    })).toBeNull();
    expect(unkillableSpawns).toBe(1);
    await expect(taintAdapter.cleanup?.()).rejects.toThrow(/did not exit/i);

    // Delivery ACK timeout with unkillable child also terminates/taints both workspaceDir and target sessionId
    let delTimeoutSpawns = 0;
    const unkillableSilentSpawn = ((_bin: string, _args: readonly string[] | unknown) => {
      delTimeoutSpawns += 1;
      const ee = new EventEmitter() as EventEmitter & {
        pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
        stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
      };
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.pid = 999_333;
      ee.kill = () => false;
      queueMicrotask(() => { ee.emit("spawn"); });
      return ee as unknown as ChildProcess;
    }) as typeof import("node:child_process").spawn;
    const fakeSessions = offlineSessions(false);
    const delTimeoutAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: sourceCodexHome },
      deliveryTimeoutMs: 40, executionTimeoutMs: 500, terminateGraceMs: 25, streamDrainGraceMs: 25,
      spawn: unkillableSilentSpawn, testRegistryPath: null,
    });
    const wsDel = tmp();
    expect((await delTimeoutAdapter.deliver({
      mode: "next", task: dummyTask("del-to-1"), workspaceDir: wsDel,
      dispatchId: "d-dto-1", taskId: "del-to-1", sessionId: "delivery-timeout-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    })).status).toBe("delivery_uncertain");
    const wsDelOther = tmp();
    expect((await delTimeoutAdapter.deliver({
      mode: "next", task: dummyTask("del-to-2"), workspaceDir: wsDelOther,
      dispatchId: "d-dto-2", taskId: "del-to-2", sessionId: "delivery-timeout-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    })).status).toBe("target_unavailable");
    expect((await delTimeoutAdapter.deliver({
      mode: "fresh", task: dummyTask("del-to-3"), workspaceDir: wsDel,
      dispatchId: "d-dto-3", taskId: "del-to-3", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    })).status).toBe("target_unavailable");
    expect(delTimeoutSpawns).toBe(1);
    await expect(delTimeoutAdapter.cleanup?.()).rejects.toThrow(/did not exit/i);

    // Synchronous pre-await reservation blocks concurrent resume, open_new native sessionId remains protected post-execute until child exits, and sync spawn throw releases brief lock for retry
    let concSpawns = 0;
    let releaseSlowChild!: () => void;
    const concSpawn = ((_bin: string, args: readonly string[] | unknown) => {
      concSpawns += 1;
      const ee = new EventEmitter() as EventEmitter & {
        pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
        stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
      };
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.pid = 999_444 + concSpawns;
      ee.kill = () => {
        ee.exitCode = 143;
        queueMicrotask(() => { ee.emit("exit", null, "SIGTERM"); ee.emit("close", null, "SIGTERM"); });
        return true;
      };
      const isBrief = (Array.isArray(args) ? args.map(String).join(" ") : "").includes("read-only");
      if (isBrief && concSpawns === 2) {
        throw new Error("transient brief spawn failure");
      }
      queueMicrotask(() => {
        ee.emit("spawn");
        if (isBrief) {
          ee.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok-retry-brief" } }) + "\n");
          ee.exitCode = 0;
          ee.emit("exit", 0, null);
          ee.emit("close", 0, null);
        } else {
          ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "ack-open-sid" }) + "\n");
          ee.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }) + "\n");
          ee.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\n");
          releaseSlowChild = () => {
            ee.exitCode = 0;
            ee.emit("exit", 0, null);
            // Intentionally keep close deferred until cleanup/next check so exitedPromise releases
          };
        }
      });
      return ee as unknown as ChildProcess;
    }) as typeof import("node:child_process").spawn;

    const concHome = path.join(root, "conc-codex-home");
    const rolloutDir = path.join(concHome, "sessions");
    fs.mkdirSync(rolloutDir, { recursive: true });
    fs.writeFileSync(path.join(rolloutDir, "rollout-2026-12-14T10-00-00-ack-open-sid.jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id: "ack-open-sid" } }) + "\n");

    const concAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: concHome }, codexHome: concHome,
      isolateCodexHome: false, deliveryTimeoutMs: 500, executionTimeoutMs: 500, terminateGraceMs: 25, streamDrainGraceMs: 25,
      spawn: concSpawn, testRegistryPath: null,
    });
    const wsConcA = tmp();
    const wsConcB = tmp();
    // Concurrent resumes racing through async rollout pre-read only allow one spawn
    const [rConc1, rConc2] = await Promise.all([
      concAdapter.deliver({
        mode: "next", task: dummyTask("conc-r1"), workspaceDir: wsConcA,
        dispatchId: "d-conc-1", taskId: "conc-r1", sessionId: "ack-open-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
      }),
      concAdapter.deliver({
        mode: "next", task: dummyTask("conc-r2"), workspaceDir: wsConcB,
        dispatchId: "d-conc-2", taskId: "conc-r2", sessionId: "ack-open-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
      }),
    ]);
    expect([rConc1.status, rConc2.status].sort()).toEqual(["delivered", "target_unavailable"]);
    expect(concSpawns).toBe(1);
    // Child is still alive (exit not yet emitted): brief sync check or cross-workspace reuse is still blocked, then brief retries cleanly once child exits
    expect((await concAdapter.deliver({
      mode: "next", task: dummyTask("conc-r3"), workspaceDir: wsConcB,
      dispatchId: "d-conc-3", taskId: "conc-r3", sessionId: "ack-open-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    })).status).toBe("target_unavailable");
    releaseSlowChild();
    await new Promise(resolve => setTimeout(resolve, 40));
    await expect(concAdapter.generateTurnEndBrief?.({ mode: "next", task: dummyTask("conc-r1"),
      sessionId: "ack-open-sid", engine: "codex", workspaceDir: wsConcA, computerId: "mac", prompt: "summarize",
    })).rejects.toThrow("transient brief spawn failure");
    const retryBrief = await concAdapter.generateTurnEndBrief?.({ mode: "next", task: dummyTask("conc-r1"),
      sessionId: "ack-open-sid", engine: "codex", workspaceDir: wsConcA, computerId: "mac", prompt: "summarize",
    });
    expect(retryBrief?.briefText).toBe("ok-retry-brief");
    await concAdapter.cleanup?.();

    // open_new ACKed sessionId stays protected even after execute() deletes liveRuns if child still lingers
    let openNewSpawns = 0;
    const openNewSpawn = ((_bin: string, _args: readonly string[] | unknown) => {
      openNewSpawns += 1;
      const ee = new EventEmitter() as EventEmitter & {
        pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
        stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
      };
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.exitCode = null;
      ee.signalCode = null;
      ee.pid = 999_555;
      ee.kill = () => false;
      queueMicrotask(() => {
        ee.emit("spawn");
        ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "open-new-linger-sid" }) + "\n");
      });
      return ee as unknown as ChildProcess;
    }) as typeof import("node:child_process").spawn;
    const openLingerAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: concHome }, codexHome: concHome,
      isolateCodexHome: false, deliveryTimeoutMs: 500, executionTimeoutMs: 40, terminateGraceMs: 20, streamDrainGraceMs: 20,
      spawn: openNewSpawn, testRegistryPath: null,
    });
    const wsOpenA = tmp();
    const wsOpenB = tmp();
    const dOpen = await openLingerAdapter.deliver({
      mode: "fresh", task: dummyTask("open-linger"), workspaceDir: wsOpenA,
      dispatchId: "d-open-linger", taskId: "open-linger", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    });
    expect(dOpen.status).toBe("delivered");
    const eOpen = await openLingerAdapter.execute({
      mode: "fresh", task: dummyTask("open-linger"), workspaceDir: wsOpenA,
      dispatchId: "d-open-linger", sessionId: "open-new-linger-sid", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi",
    });
    expect(eOpen.outcome).toBe("cancelled");
    expect((await openLingerAdapter.deliver({
      mode: "next", task: dummyTask("open-linger-2"), workspaceDir: wsOpenB,
      dispatchId: "d-open-linger-2", taskId: "open-linger-2", sessionId: "open-new-linger-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    })).status).toBe("target_unavailable");
    expect(openNewSpawns).toBe(1);
    await expect(openLingerAdapter.cleanup?.()).rejects.toThrow(/did not exit/i);

    // Pre-track register failure releases workspace and target session locks cleanly for subsequent retry
    const regFailRoot = tmp();
    const regFailFile = path.join(regFailRoot, "test-registry.json");
    fs.writeFileSync(regFailFile, "{corrupt");
    const regWs = tmp();
    let regOkSpawns = 0;
    const regRetryAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: concHome }, codexHome: concHome,
      isolateCodexHome: false, deliveryTimeoutMs: 500, executionTimeoutMs: 2_000, terminateGraceMs: 20, streamDrainGraceMs: 20,
      testRegistryPath: regFailFile,
      spawn: (() => {
        regOkSpawns += 1;
        const ee = new EventEmitter() as EventEmitter & {
          pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
          stdout: PassThrough; stderr: PassThrough; kill: () => boolean;
        };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.exitCode = null;
        ee.signalCode = null;
        ee.pid = 999_666;
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.emit("spawn");
          ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "reg-retry-sid" }) + "\n");
          ee.exitCode = 0;
          ee.stdout.end();
          ee.stderr.end();
          ee.emit("close", 0, null);
        });
        return ee as unknown as ChildProcess;
      }) as typeof import("node:child_process").spawn,
    });
    const failedRegDeliver = await regRetryAdapter.deliver({
      mode: "next", task: dummyTask("reg-fail"), workspaceDir: regWs,
      dispatchId: "d-reg-fail", taskId: "reg-fail", sessionId: "reg-retry-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    });
    expect(failedRegDeliver.status).toBe("target_unavailable");
    expect(regOkSpawns).toBe(0);
    fs.rmSync(regFailFile);
    const retryRegDeliver = await regRetryAdapter.deliver({
      mode: "next", task: dummyTask("reg-retry"), workspaceDir: regWs,
      dispatchId: "d-reg-retry", taskId: "reg-retry", sessionId: "reg-retry-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    });
    expect(retryRegDeliver.status).toBe("delivered");
    expect(regOkSpawns).toBe(1);
    await regRetryAdapter.execute({
      mode: "next", task: dummyTask("reg-retry"), workspaceDir: regWs,
      dispatchId: "d-reg-retry", sessionId: "reg-retry-sid", engine: "codex", computerId: "mac", action: "resume_cold", decoratedPrompt: "hi",
    });
    await regRetryAdapter.cleanup?.();

    // Post-spawn ACK register failure is caught inside stdout listener, terminates child, settles cleanly, and releases locks
    const ackRegFailRoot = tmp();
    const ackRegFailFile = path.join(ackRegFailRoot, "test-registry.json");
    fs.writeFileSync(ackRegFailFile, "[]");
    const ackRegWs = tmp();
    let ackRegAttempts = 0;
    const ackRegAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["codex"], codexBin: fakeCodex, env: { ...process.env, CODEX_HOME: concHome }, codexHome: concHome,
      isolateCodexHome: false, deliveryTimeoutMs: 500, executionTimeoutMs: 2_000, terminateGraceMs: 20, streamDrainGraceMs: 20,
      testRegistryPath: ackRegFailFile,
      spawn: (() => {
        ackRegAttempts += 1;
        const attempt = ackRegAttempts;
        const ee = new EventEmitter() as EventEmitter & {
          pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
          stdout: PassThrough; stderr: PassThrough; kill: (sig?: NodeJS.Signals) => boolean;
        };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.exitCode = null;
        ee.signalCode = null;
        ee.pid = 999_700 + attempt;
        ee.kill = (sig?: NodeJS.Signals) => {
          ee.exitCode = null;
          ee.signalCode = sig ?? "SIGTERM";
          queueMicrotask(() => {
            ee.stdout.end();
            ee.stderr.end();
            ee.emit("exit", null, sig ?? "SIGTERM");
            ee.emit("close", null, sig ?? "SIGTERM");
          });
          return true;
        };
        queueMicrotask(() => {
          ee.emit("spawn");
          if (attempt === 1) {
            fs.writeFileSync(ackRegFailFile, "{corrupt-on-ack");
            ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "ack-fail-sid" }) + "\n");
          } else {
            ee.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "ack-fail-sid" }) + "\n");
            ee.exitCode = 0;
            ee.stdout.end();
            ee.stderr.end();
            ee.emit("exit", 0, null);
            ee.emit("close", 0, null);
          }
        });
        return ee as unknown as ChildProcess;
      }) as typeof import("node:child_process").spawn,
    });
    const failedAckReg = await ackRegAdapter.deliver({
      mode: "fresh", task: dummyTask("ack-reg-fail"), workspaceDir: ackRegWs,
      dispatchId: "d-ack-reg-fail", taskId: "ack-reg-fail", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "hi",
    });
    expect(failedAckReg.status).toBe("delivery_uncertain");
    fs.writeFileSync(ackRegFailFile, "[]");
    const retryAckReg = await ackRegAdapter.deliver({
      mode: "next", task: dummyTask("ack-reg-retry"), workspaceDir: ackRegWs,
      dispatchId: "d-ack-reg-retry", taskId: "ack-reg-retry", sessionId: "ack-fail-sid", computerId: "mac", engine: "codex", action: "resume_cold", decoratedPrompt: "hi",
    });
    expect(retryAckReg.status).toBe("delivered");
    await ackRegAdapter.execute({
      mode: "next", task: dummyTask("ack-reg-retry"), workspaceDir: ackRegWs,
      dispatchId: "d-ack-reg-retry", sessionId: "ack-fail-sid", engine: "codex", computerId: "mac", action: "resume_cold", decoratedPrompt: "hi",
    });
    await ackRegAdapter.cleanup?.();

    // Multiple same-session_id ACK lines in one stdout chunk after register failure still settle as delivery_uncertain
    const ccChunkRoot = tmp();
    const ccChunkFile = path.join(ccChunkRoot, "test-registry.json");
    fs.writeFileSync(ccChunkFile, "[]");
    const ccChunkWs = tmp();
    fakeSessions.mockRestore();
    const ccChunkAdapter = createRealBenchAdapter({ computerId: "mac",
      engines: ["cc"], claudeBin: fakeCodex, env: process.env, claudeConfigDir: tmp(),
      isolateCodexHome: false, deliveryTimeoutMs: 500, executionTimeoutMs: 2_000, terminateGraceMs: 20, streamDrainGraceMs: 20,
      testRegistryPath: ccChunkFile,
      spawn: (() => {
        const ee = new EventEmitter() as EventEmitter & {
          pid?: number; exitCode: number | null; signalCode: NodeJS.Signals | null;
          stdout: PassThrough; stderr: PassThrough; kill: (sig?: NodeJS.Signals) => boolean;
        };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.exitCode = null;
        ee.signalCode = null;
        ee.pid = 999_801;
        ee.kill = (sig?: NodeJS.Signals) => {
          ee.signalCode = sig ?? "SIGTERM";
          queueMicrotask(() => {
            ee.stdout.end();
            ee.stderr.end();
            ee.emit("exit", null, sig ?? "SIGTERM");
            ee.emit("close", null, sig ?? "SIGTERM");
          });
          return true;
        };
        queueMicrotask(() => {
          ee.emit("spawn");
          fs.writeFileSync(ccChunkFile, "{corrupt-cc-ack");
          ee.stdout.write(
            JSON.stringify({ type: "assistant", session_id: "cc-dup-sid" }) + "\n"
            + JSON.stringify({ type: "result", session_id: "cc-dup-sid", is_error: false, result: "ok" }) + "\n",
          );
        });
        return ee as unknown as ChildProcess;
      }) as typeof import("node:child_process").spawn,
    });
    const ccChunkDeliver = await ccChunkAdapter.deliver({
      mode: "fresh", task: dummyTask("cc-chunk-ack-fail"), workspaceDir: ccChunkWs,
      dispatchId: "d-cc-chunk-ack-fail", taskId: "cc-chunk-ack-fail", sessionId: null, computerId: "mac", engine: "cc", action: "open_new", decoratedPrompt: "hi",
    });
    expect(ccChunkDeliver.status).toBe("delivery_uncertain");
    await ccChunkAdapter.cleanup?.();
  });
});

describe("offline replica preflight", () => {
  const missing = "a".repeat(40);
  const task = { id: "sample", prompt: "Read math.mjs", workspaceDir: "/bench/sample" };

  async function run(root: string, extra: string[]) {
    const out: string[] = [], err: string[] = [];
    const code = await runHarnessCli([
      "bench", "run", "--engine", "simulated", "--tasks", path.join(root, "tasks.json"),
      "--out", path.join(root, "out"), "--test-registry", path.join(root, "registry.json"), ...extra,
    ], {}, line => out.push(line), line => err.push(line));
    return { code, out: out.join("\n"), err: err.join("\n") };
  }

  test.each([
    ["full", "missing from local history", "--base-ref <commit>"],
    ["shallow", `fetch --depth 1 origin ${missing}`, "fetch --unshallow"],
    ["links", "packages/harness/node_modules", "npm --prefix packages/harness ci"],
    ["cwd", "verify.cwd", "harness"],
    ["source", "copyFiles", "missing.js"],
    ["repo", "Git repository", "--repo"],
  ])("%s failure stops before approval and output creation", async (scenario, reason, hint) => {
    const root = tmp(), repo = path.join(root, "repo");
    const sha = initSampleGitRepo(repo);
    if (scenario === "shallow") fs.writeFileSync(path.join(repo, ".git", "shallow"), sha + "\n");
    // The checkout alone cannot prove that the path exists in the pinned tree.
    if (scenario === "cwd") fs.mkdirSync(path.join(repo, "harness"));
    const replica = {
      repoDir: scenario === "repo" ? root : "repo",
      baseRef: scenario === "full" || scenario === "shallow" ? missing : sha,
      sharedLinks: scenario === "links" ? ["packages/harness/node_modules"] : [],
    };
    const verify = {
      type: "command", command: "node", cwd: scenario === "cwd" ? "harness" : ".",
      copyFiles: scenario === "source" ? [{ from: "missing.js", to: "check.js" }] : [],
    };
    fs.writeFileSync(path.join(root, "tasks.json"), JSON.stringify({ name: "check", replica, tasks: [{ ...task, verify }] }));
    for (const args of [[], ["--approve"]]) {
      const result = await run(root, args);
      expect(result.code).toBe(1);
      expect(result.out).toContain("Token");
      expect(result.out).not.toContain("--approve");
      expect(result.err).toContain(reason);
      expect(result.err).toContain(hint);
      expect(fs.existsSync(path.join(root, "out"))).toBe(false);
    }
  });

  test("requires shared directories and relative scripts inside them, and rejects escaping verifier paths", () => {
    const root = tmp(), repoDir = path.join(root, "repo");
    const baseRef = initSampleGitRepo(repoDir);
    const deps = path.join(repoDir, "node_modules");
    const check = (cwd = ".", to = "check.js") => preflightBenchRun({
      taskSetFile: path.join(root, "tasks.json"),
      set: { name: "paths", replica: { repoDir, baseRef, sharedLinks: ["node_modules"] }, tasks: [
        { ...task, verify: { type: "command", command: "node", cwd, args: ["./node_modules/check.js"],
          copyFiles: [{ from: "repo/math.mjs", to }] } },
      ] },
    });
    fs.writeFileSync(deps, "");
    expect(check().errors.join()).toContain("sharedLinks");
    fs.unlinkSync(deps);
    fs.mkdirSync(deps);
    expect(check().errors.join()).toContain("verify.args");
    fs.writeFileSync(path.join(deps, "check.js"), "");
    expect(check().ok).toBe(true);
    for (const invalid of [root, "../escape", "sub/../../escape"]) {
      expect(check(invalid).errors.join()).toContain("verify.cwd");
      expect(check(".", invalid).errors.join()).toContain("copyFiles[].to");
    }
    // Reject copying verifier files through sharedLinks back into the source repo.
    expect(check(".", "node_modules/escape.js").errors.join()).toContain("sharedLinks");
    // Allow non-script directory args while validating missing relative verify.command under sharedLinks.
    fs.mkdirSync(path.join(deps, "vitest"));
    expect(preflightBenchRun({
      taskSetFile: path.join(root, "tasks.json"),
      set: { name: "dir-arg", replica: { repoDir, baseRef, sharedLinks: ["node_modules"] }, tasks: [
        { ...task, verify: { type: "command", command: "node", cwd: ".", args: ["-e", "process.exit(0)", "node_modules/vitest"] } },
      ] },
    }).ok).toBe(true);
    expect(preflightBenchRun({
      taskSetFile: path.join(root, "tasks.json"),
      set: { name: "bad-cmd", replica: { repoDir, baseRef, sharedLinks: ["node_modules"] }, tasks: [
        { ...task, verify: { type: "command", command: "./node_modules/.bin/nonexistent", cwd: "." } },
      ] },
    }).errors.join()).toContain("verify.command");
    // Reject verify.cwd excluded by redactBenchFixtures.
    fs.mkdirSync(path.join(repoDir, "bench"));
    fs.writeFileSync(path.join(repoDir, "bench/README.md"), "bench");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-qm", "add bench"], { cwd: repoDir });
    const withBench = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, encoding: "utf8" }).trim();
    expect(preflightBenchRun({
      taskSetFile: path.join(root, "tasks.json"),
      set: { name: "redacted-cwd", replica: { repoDir, baseRef: withBench, sharedLinks: [], redactBenchFixtures: true }, tasks: [
        { ...task, verify: { type: "command", command: "node", cwd: "bench" } },
      ] },
    }).errors.join()).toContain("redactBenchFixtures");
  });

  test("group configuration must agree and both modes use preflight commits even if HEAD moves", () => {
    const root = tmp(), repoDir = path.join(root, "repo");
    const first = initSampleGitRepo(repoDir);
    const other = path.join(root, "other");
    initSampleGitRepo(other);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
    fs.mkdirSync(path.join(repoDir, "later"));
    fs.writeFileSync(path.join(repoDir, "later/file"), "second");
    git("add", ".");
    git("commit", "-qm", "second");
    const second = git("rev-parse", "HEAD");
    const replica = { repoDir, baseRef: "HEAD", sharedLinks: [] };
    const one = { ...task, replica: { group: "pair" } };
    const two = { ...task, id: "two", replica: { group: "other", baseRef: first } };
    const check = (set: BenchTaskSet) => preflightBenchRun({ taskSetFile: path.join(root, "tasks.json"), set });
    for (const override of [{ repoDir: other }, { baseRef: first }, { sharedLinks: ["later"] }, { redactBenchFixtures: true }]) {
      const conflict = { ...two, replica: { group: "pair", ...override } };
      expect(check({ name: "conflict", replica, tasks: [one, conflict] }).errors.join()).toContain("group pair");
    }
    const verify = { type: "command" as const, command: "node", cwd: "later" };
    expect(check({ name: "cwd", replica, tasks: [one, { ...two, verify }] }).errors.join()).toContain(first);
    const conflicting = { ...one, replica: { group: "other" }, verify };
    const errors = check({ name: "group cwd", replica, tasks: [two, conflicting] }).errors.join();
    expect(errors).toContain("group other");
    expect(errors).toContain(`verify.cwd directory later in ${first}`);
    const preflight = check({ name: "mixed", replica, tasks: [one, two] });
    expect(preflight.ok).toBe(true);
    git("checkout", "--detach", "-q", first);
    const manager = new ReplicaManager({ replicasRoot: path.join(root, "replicas"), resolvedGroupCommits: preflight.resolvedGroupCommits });
    try {
      for (const mode of ["fresh", "next"] as const) {
        expect(manager.prepare(mode, one, { setReplica: replica }).baseSha).toBe(second);
      }
      expect(manager.resolvedBaseShaSummary()).toBe(second);
      expect(manager.prepare("next", two, { setReplica: replica }).baseSha).toBe(first);
      expect(manager.resolvedBaseShaSummary()).toBe("mixed:" + [first, second].sort().join(","));
    } finally {
      manager.cleanup();
    }
  });

  test("CLI overrides both set and task pins and scores the resolved commit even without HEAD", async () => {
    const root = tmp(), repo = path.join(root, "repo");
    const sha = initSampleGitRepo(repo);
    execFileSync("git", ["tag", "baseline", sha], { cwd: repo });
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/unborn"], { cwd: repo });
    const replica = { repoDir: "absent", baseRef: missing, sharedLinks: [] };
    const tasks = [task, { ...task, id: "second", replica: { repoDir: "other", baseRef: "absent" } }];
    fs.writeFileSync(path.join(root, "tasks.json"), JSON.stringify({ name: "overrides", replica, tasks }));
    const args = ["--repo", repo, "--base-ref", "baseline"];
    expect((await run(root, args)).out).toContain("--approve");
    const result = await run(root, [...args, "--approve"]);
    expect(result.code, result.err).toBe(0);
    const score = JSON.parse(fs.readFileSync(path.join(root, "out", "score.json"), "utf8"));
    expect(score.environment.replicaBaseSha).toBe(sha);
  });
});

describe("pre-existing offline native sessions", () => {
  beforeEach(() => {
    const mock = offlineSessions();
    return () => mock.mockRestore();
  });

test.each(["nonzero", "empty", "unknown", "unstarted", "partial", "missing"])("failed native brief settles usage independently of text: %s", async stage => {
  const root = tmp("brief-usage-"), codexBin = path.join(root, "codex");
  fs.writeFileSync(codexBin, `#!/usr/bin/env node
const usage = "${stage}" === "partial" ? {input_tokens:50} : "${stage}" === "missing" ? {} : {input_tokens:50,cached_input_tokens:0,output_tokens:5};
if ("${stage}" !== "unknown") console.log(JSON.stringify({type:"turn.completed",usage}));
if (["partial", "missing"].includes("${stage}")) process.exitCode = 1;
if ("${stage}" === "nonzero") {
  console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"discard"}}));
  process.exitCode = 1;
}
`, { mode: 0o755 });
  const native = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root,
    codexBin: stage === "unstarted" ? path.join(root, "missing") : codexBin });
  const adapter: BenchEngineAdapter = { ...createSimulatedBenchAdapter({ engines: ["codex"] }), generateTurnEndBrief(input) {
    // The simulated main turn did not run Codex. Its verified native baseline is zero.
    fs.mkdirSync(path.join(root, "sessions"), { recursive: true });
    fs.writeFileSync(path.join(root, "sessions", input.sessionId + ".jsonl"), JSON.stringify({ type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: { input_tokens: 0, output_tokens: 0 } } } }) + "\n");
    return native.generateTurnEndBrief!(input);
  } };
  const set: BenchTaskSet = { name: "brief", tasks: [{ id: "brief", prompt: "read", workspaceDir: root,
    engine: "codex", maxTokens: 100000, generateTurnEndBrief: true }] };
  const taskSetFile = path.join(root, "tasks.json");
  fs.writeFileSync(taskSetFile, JSON.stringify(set));
  const result = await runBench({ set, taskSetFile, taskSetSha256: "b".repeat(64), adapter,
    outDir: path.join(root, "out"), approve: true, testRegistryPath: null });
  if (!result.executed) throw new Error("bench did not execute");
  const next = result.score.modes.find(m => m.mode === "next")!;
  const events = loadRunArtifacts(next.runDir).budget;
  const charges = events.filter(e => e.type === "budget.receipt" && e.operationId?.endsWith(":turn_end_brief"));
  if (stage === "unstarted") {
    expect(charges).toHaveLength(0);
    expect(events.filter(e => e.type === "budget.released")).toHaveLength(1);
    return;
  }
  const tokens = stage === "unknown" || stage === "missing" ? null : stage === "partial" ? 50 : 55;
  expect(charges).toMatchObject([{ tokens, usageIncomplete: tokens !== 55 }]);
  expect(events.some(e => e.type === "budget.released")).toBe(false);
  expect(next.tasks[0].briefGenerationTokens).toBe(tokens ?? undefined);
});

test("a complete rollout increment supersedes a partial brief stream", async () => {
  const root = tmp("brief-increment-"), codexBin = path.join(root, "codex");
  const rollout = path.join(root, "sessions", "brief.jsonl");
  fs.mkdirSync(path.dirname(rollout));
  const count = (input: number, output: number) => JSON.stringify({ type: "event_msg", payload: {
    type: "token_count", info: { total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } },
  } }) + "\n";
  fs.writeFileSync(rollout, count(100, 10));
  fs.writeFileSync(codexBin, `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(rollout)}, ${JSON.stringify(count(150, 15))});
console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:150}}));
process.exitCode = 1;
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root, codexBin });
  const result = await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" }, sessionId: "brief", engine: "codex", workspaceDir: root,
    computerId: "test", prompt: "summarize" });
  expect(result).toMatchObject({ briefText: null, usage: { input: 50, cacheRead: 0, cacheWrite: 0, output: 5 }, vendorTokens: 55 });
});

test.each(["partial", "unknown"])("primary execution retains %s usage in ledger", async stage => {
  const root = tmp("main-usage-"), codexBin = path.join(root, "codex");
  fs.writeFileSync(codexBin, `#!/usr/bin/env node
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
console.log(JSON.stringify({type:"turn.completed",usage:${stage === "partial" ? "{input_tokens:50}" : "{}"}}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root,
    codexBin, testRegistryPath: null });
  const set: BenchTaskSet = { name: "main", tasks: [{ id: "main", prompt: "read", workspaceDir: root,
    engine: "codex", maxTokens: 100000 }] };
  const taskSetFile = path.join(root, "tasks.json");
  fs.writeFileSync(taskSetFile, JSON.stringify(set));
  const result = await runBench({ set, taskSetFile, taskSetSha256: "b".repeat(64), adapter,
    outDir: path.join(root, "out"), approve: true, testRegistryPath: null });
  if (!result.executed) throw new Error("bench did not execute");
  const artifacts = loadRunArtifacts(result.score.modes.find(m => m.mode === "next")!.runDir);
  expect(checkRedLines({ ...artifacts, vendorUsageByTask: { main: 50 } }).find(r => r.line === 5)?.unchecked).toContain("main");
  expect(artifacts.budget.filter(e => e.type === "budget.receipt" && e.receiptId.endsWith(":execution")))
    .toMatchObject([{ tokens: stage === "partial" ? 50 : null, usageIncomplete: true }]);
});

test.each(["input", "output", "cached", "growth"])("partial brief advances only known counters before a resumed execution: %s", async stage => {
  const root = tmp("main-brief-"), codexBin = path.join(root, "codex");
  fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1);
const cached_input_tokens = "${stage}" === "cached" ? 30 : 0;
const usage = prompt === "main" ? {input_tokens:100,output_tokens:10,cached_input_tokens} :
  prompt === "brief" ? ("${stage}" === "output" ? {output_tokens:15} : {input_tokens:150}) :
    {input_tokens:prompt === "later" ? 240 : 200,output_tokens:20,cached_input_tokens:"${stage}" === "growth" ? 80 : cached_input_tokens};
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
console.log(JSON.stringify({type:"turn.completed",usage}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root,
    codexBin, testRegistryPath: null });
  const turn = async (prompt: string) => {
    const input = { mode: "next", task: { id: prompt, prompt, workspaceDir: root }, taskId: prompt, workspaceDir: root,
      dispatchId: prompt, sessionId: "session", engine: "codex", computerId: "test",
      action: prompt === "main" ? "open_new" : "resume_hot", decoratedPrompt: prompt } as const;
    expect((await adapter.deliver({ ...input, sessionId: prompt === "main" ? null : "session" })).status).toBe("delivered");
    return adapter.execute(input);
  };
  expect((await turn("main")).usage).toMatchObject({ input: stage === "cached" ? 70 : 100, output: 10 });
  expect(await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" }, sessionId: "session", engine: "codex", workspaceDir: root,
    computerId: "test", prompt: "brief" })).toMatchObject({
    usage: stage === "output" ? { input: 0, output: 5 } : { input: 50, output: 0 }, usageIncomplete: true });
  const resumed = await turn("resume");
  if (stage === "growth") {
    expect(resumed).toMatchObject({ usage: { input: 0, cacheRead: 50, output: 10 }, netTokens: 0, usageIncomplete: true });
    expect(await turn("later")).toMatchObject({ usage: { input: 40, cacheRead: 0, output: 0 }, netTokens: 28, usageIncomplete: true });
    return;
  }
  expect(resumed.usage).toMatchObject(stage === "output" ? { input: 100, output: 5 } : { input: 50, output: 10 });
});

test.each(["fallback", "stream", "no-delta", "stale-rollout", "no-stream-delta", "regrowth", "regrowth-no-delta", "regrowth-fallback", "regrowth-missing", "regrowth-partial"])("Codex rollback rebases the next stream: %s", async stage => {
  const root = tmp("rollback-"), codexBin = path.join(root, "codex");
  const sessions = path.join(root, "sessions");
  fs.mkdirSync(sessions);
  fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1);
const counters = n => ({input_tokens:n, cached_input_tokens:0, output_tokens:n / 10});
const regrowth = "${stage}".startsWith("regrowth");
const usage = counters(prompt === "main" ? 1000 : prompt === "rollback" ? regrowth ? 1200 : 900 : regrowth ? 1300 : 1000);
if (regrowth && prompt === "rollback") {
  if ("${stage}" === "regrowth-missing") require("node:fs").appendFileSync(${JSON.stringify(path.join(sessions, "session.jsonl"))},
    JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage:counters(1000)}}})+"\\n");
  const info = {total_token_usage:"${stage}" === "regrowth-partial" ? {input_tokens:200} : counters(200)};
  if (!"${stage}".endsWith("delta")) info.last_token_usage = counters(50);
  require("node:fs").appendFileSync(${JSON.stringify(path.join(sessions, "session.jsonl"))},
    JSON.stringify({type:"event_msg",payload:{type:"token_count",info}})+"\\n");
}
const info = {total_token_usage:usage};
if (prompt === "rollback" && !"${stage}".endsWith("delta")) info.last_token_usage = counters(50);
if (prompt !== "rollback" || "${stage}" !== "stale-rollout") require("node:fs").appendFileSync(${JSON.stringify(path.join(sessions, "session.jsonl"))},
  JSON.stringify({type:"event_msg",payload:{type:"token_count",info}})+"\\n");
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
if (prompt !== "rollback" || !["fallback", "no-stream-delta", "regrowth-fallback"].includes("${stage}")) console.log(JSON.stringify({type:"turn.completed",usage}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root, codexBin, testRegistryPath: null });
  const turn = async (prompt: string) => {
    const input = { mode: "next", task: { id: prompt, prompt, workspaceDir: root }, taskId: prompt, workspaceDir: root,
      dispatchId: prompt, sessionId: "session", engine: "codex", computerId: "test",
      action: prompt === "main" ? "open_new" : "resume_hot", decoratedPrompt: prompt } as const;
    expect((await adapter.deliver({ ...input, sessionId: prompt === "main" ? null : "session" })).status).toBe("delivered");
    return adapter.execute(input);
  };
  expect((await turn("main")).usage).toMatchObject({ input: 1000, output: 100 });
  if (stage === "regrowth-missing") fs.unlinkSync(path.join(sessions, "session.jsonl"));
  const rollback = await turn("rollback");
  if (stage === "regrowth-missing" || stage === "regrowth-partial") {
    expect(rollback).toMatchObject({ usage: null, usageIncomplete: true });
    expect(rollback.vendorTokens).toBeUndefined();
  } else if (stage.endsWith("delta") || stage === "stale-rollout") expect(rollback).toMatchObject({ usage: null, usageIncomplete: true });
  else if (stage.startsWith("regrowth")) expect(rollback).toMatchObject({ usage: { input: 1050, output: 105 }, vendorTokens: 1155 });
  else expect(rollback.usage).toMatchObject({ input: 50, output: 5 });
  expect((await turn("resume")).usage).toMatchObject({ input: 100, output: 10 });
});

test.each(["cold", "cold-fallback", "external-reset", "external-growth", "output", "cache", "partial", "multiple"])(
  "resume counter lineage: %s", async stage => {
    const root = tmp("resume-lineage-"), codexBin = path.join(root, "codex");
    const rollout = path.join(root, "sessions", "session.jsonl");
    fs.mkdirSync(path.dirname(rollout));
    const cold = stage.startsWith("cold"), external = stage.startsWith("external");
    const append = (n: number, last?: number) => fs.appendFileSync(rollout, JSON.stringify({
      type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens:n, output_tokens:n / 10 },
        ...(last ? { last_token_usage: { input_tokens:last, output_tokens:1 } } : {}) } },
    }) + "\n");
    const counters = (n: number, output = n / 10, cache = 0) => ({input_tokens:n, output_tokens:output, cached_input_tokens:cache});
    const records = {
      main: [counters(1000, 100, stage === "cache" ? 200 : 0)],
      resume: [...(stage === "multiple" ? [counters(1050, 110)] : []),
        ...(["partial", "multiple"].includes(stage) ? [{ input_tokens: 200 }] : []),
        counters(1200, stage === "output" ? 50 : 120, stage === "cache" ? 100 : 0)],
      next: [counters(1300, stage === "output" ? 60 : 130, stage === "cache" ? 100 : 0)],
    };
    fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1), records = ${JSON.stringify(records)}[prompt];
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
if (${cold || external}) {
  const append = usage => require("node:fs").appendFileSync(${JSON.stringify(rollout)},
    JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage:usage}}})+"\\n");
  if (${cold} && prompt === "resume") append({input_tokens:1000,output_tokens:100});
  append(records.at(-1));
}
if (prompt !== "resume" || "${stage}" !== "cold-fallback")
  for (const usage of records) console.log(JSON.stringify({type:"turn.completed",usage}));
`, { mode: 0o755 });
    const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root, codexBin, testRegistryPath: null });
    const turn = async (prompt: string) => {
      const input = { mode: "next", task: { id: prompt, prompt, workspaceDir: root }, taskId: prompt, workspaceDir: root,
        dispatchId: prompt, sessionId: "session", engine: "codex", computerId: "test",
        action: prompt === "main" ? "open_new" : "resume_hot", decoratedPrompt: prompt } as const;
      expect((await adapter.deliver({ ...input, sessionId: prompt === "main" ? null : "session" })).status).toBe("delivered");
      return adapter.execute(input);
    };
    if (!cold) await turn("main");
    if (stage === "external-reset") append(200, 5);
    if (stage === "external-growth") append(1100);
    const result = await turn("resume");
    if (external) {
      const n = stage === "external-reset" ? 1000 : 100;
      expect(result).toMatchObject({ usage: { input: n, output: n / 10 }, vendorTokens: n + n / 10 });
    } else {
      expect(result).toMatchObject({ usage: null, usageIncomplete: true });
      expect(result.vendorTokens).toBeUndefined();
    }
    expect((await turn("next")).usage).toMatchObject({ input: 100, output: 10 });
  });

test("brief without a baseline does not charge historical usage", async () => {
  const root = tmp("brief-no-base-"), codexBin = path.join(root, "codex");
  fs.writeFileSync(codexBin, '#!/usr/bin/env node\nconsole.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:1200,output_tokens:120}}));\n', { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root, codexBin, testRegistryPath: null });
  expect(await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" }, sessionId: "brief", engine: "codex", workspaceDir: root,
    computerId: "test", prompt: "summarize" })).toMatchObject({ usage: null, usageIncomplete: true });
});

test.each(["execute", "brief"])("rollout behind a newer stream baseline cannot verify a delta: %s", async stage => {
  const root = tmp("lagging-rollout-"), codexBin = path.join(root, "codex");
  const file = path.join(root, "sessions", "session.jsonl");
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1);
const counts = (input_tokens, output_tokens) => ({ input_tokens, output_tokens, cached_input_tokens:0 });
const total_token_usage = prompt === "main" ? counts(1000,100) : prompt === "fallback" ? counts(1400,120) : counts(1500,130);
require("node:fs").appendFileSync(${JSON.stringify(file)}, JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage}}})+"\\n");
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
if (prompt !== "fallback") console.log(JSON.stringify({type:"turn.completed",usage:prompt === "main" ? counts(1200,150) : total_token_usage}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], computerId: "test", codexHome: root, codexBin, testRegistryPath: null });
  const turn = async (prompt: string) => {
    const input = { mode: "next", task: { id: prompt, prompt, workspaceDir: root }, taskId: prompt, workspaceDir: root,
      dispatchId: prompt, sessionId: "session", engine: "codex", computerId: "test",
      action: prompt === "main" ? "open_new" : "resume_hot", decoratedPrompt: prompt } as const;
    expect((await adapter.deliver({ ...input, sessionId: prompt === "main" ? null : "session" })).status).toBe("delivered");
    return adapter.execute(input);
  };
  expect((await turn("main")).usage).toMatchObject({ input:1200, output:150 });
  const fallback = stage === "execute" ? await turn("fallback") : await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" },
    sessionId:"session", engine:"codex", workspaceDir:root, computerId:"test", prompt:"fallback" });
  // Only input has passed the stream. Output 120 cannot replace 150.
  expect(fallback).toMatchObject({ usage: { input:200, output:0 }, usageIncomplete: true });
  expect(fallback?.vendorTokens).toBeUndefined();
  // The next full stream explicitly regresses to 130 without a verified reset.
  const next = await turn("next");
  expect(next).toMatchObject({ usage:null, usageIncomplete:true });
  expect(next.vendorTokens).toBeUndefined();
});

test.each(["missing", "partial", "complete"])("Claude resume without prior transcript ignores historical usage: %s", async stage => {
  const root = tmp("claude-no-baseline-"), claudeBin = path.join(root, "claude");
  const dir = path.join(root, "projects", root.replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(claudeBin, `#!/usr/bin/env node
const sessionId = "session", usage = {input_tokens:20,output_tokens:3};
console.log(JSON.stringify({type:"system",subtype:"init",session_id:sessionId}));
require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "session.jsonl"))},
  [{input_tokens:1000,output_tokens:100}, usage].map((usage,id) => JSON.stringify({type:"assistant",sessionId,message:{id:"m"+id,role:"assistant",usage}})).join("\\n"));
if ("${stage}" !== "missing") console.log(JSON.stringify({type:"result",subtype:"success",session_id:sessionId,
  usage:"${stage}" === "partial" ? {input_tokens:20} : usage}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["cc"], computerId: "test", claudeConfigDir: root, claudeBin, testRegistryPath: null });
  const input = { mode: "next", task: { id:"task", prompt:"read", workspaceDir:root }, taskId:"task", workspaceDir:root,
    dispatchId:"d", sessionId:"session", engine:"cc", computerId:"test", action:"resume_hot", decoratedPrompt:"read" } as const;
  expect((await adapter.deliver(input)).status).toBe("delivered");
  const result = await adapter.execute(input);
  expect(result.vendorTokens).toBeUndefined();
  expect(result.usageIncomplete).toBe(stage === "complete" ? undefined : true);
  if (stage === "missing") expect(result.usage).toBeNull();
  else expect(result.usage).toMatchObject({ input:20, output:stage === "complete" ? 3 : 0 });
});

for (const brief of [false, true]) {
  test.each(["rewritten", "partial", "partial-stale", "partial-restored", "partial-during", "partial-late", "partial-late-empty", "partial-late-no-count", "partial-late-incomplete"])("unverified counter regression: %s, brief=" + brief, async stage => {
    const root = tmp("counter-reset-"), codexBin = path.join(root, "codex");
    const file = path.join(root, "sessions", "session.jsonl");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1);
if (("${stage}" === "partial-during" && prompt === "next") || ("${stage}".startsWith("partial-late") && prompt === "gap")) require("node:fs").renameSync(${JSON.stringify(path.join(root, "hidden"))}, ${JSON.stringify(file)});
const counts = (input_tokens, output_tokens) => ({ input_tokens, output_tokens, cached_input_tokens:0 });
const usage = prompt === "gap" ? undefined : prompt === "main" ? counts(1000,100) : prompt === "reset" ?
  ("${stage}".startsWith("partial") ? {output_tokens:50} : counts(1200,120)) :
  prompt === "next" ? counts(1100,120) : counts(1200,130);
if ("${stage}" === "rewritten" || ("${stage}".startsWith("partial-") && prompt === "main")) {
  const total_token_usage = prompt === "main" ? usage : counts(1200,60);
  require("node:fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage}}})+"\\n");
}
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
console.log(JSON.stringify({type:"turn.completed",usage}));
`, { mode: 0o755 });
    const adapter = createRealBenchAdapter({ engines:["codex"], computerId:"test", codexHome:root, codexBin, testRegistryPath:null });
    const turn = async (prompt: string) => {
      const input = { mode: "next", task: { id: prompt, prompt, workspaceDir: root }, taskId: prompt, workspaceDir: root,
        dispatchId: prompt, sessionId: "session", engine: "codex", computerId: "test",
        action: prompt === "main" ? "open_new" : "resume_hot", decoratedPrompt: prompt } as const;
      expect((await adapter.deliver({ ...input, sessionId: prompt === "main" ? null : "session" })).status).toBe("delivered");
      return adapter.execute(input);
    };
    expect((await turn("main")).usage).toMatchObject({ input:1000, output:100 });
    if (stage === "partial-restored" || stage === "partial-during" || stage.startsWith("partial-late")) fs.renameSync(file, path.join(root, "hidden"));
    const reset = brief ? await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" }, sessionId:"session", engine:"codex", workspaceDir:root,
      computerId:"test", prompt:"reset" }) : await turn("reset");
    expect(reset).toMatchObject({ usage:null, usageIncomplete:true });
    expect(reset?.vendorTokens).toBeUndefined();
    if (stage === "partial-restored") fs.renameSync(path.join(root, "hidden"), file);
    if (stage.startsWith("partial")) {
      const next = brief && stage === "partial-during" ? await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" },
        sessionId:"session", engine:"codex", workspaceDir:root, computerId:"test", prompt:"next" }) : await turn("next");
      expect(next).toMatchObject({ usage:null, usageIncomplete:true });
      expect(next?.vendorTokens).toBeUndefined();
      if (stage.startsWith("partial-late")) {
        if (stage === "partial-late-empty") fs.writeFileSync(file, "");
        if (stage === "partial-late-no-count") fs.writeFileSync(file, '{"type":"event_msg","payload":{"type":"other"}}\n');
        if (stage === "partial-late-incomplete") fs.writeFileSync(file, JSON.stringify({
          type:"event_msg",payload:{type:"token_count",info:{total_token_usage:{output_tokens:10}}},
        })+"\n");
        const gap = brief ? await adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" },
          sessionId:"session", engine:"codex", workspaceDir:root, computerId:"test", prompt:"gap" }) : await turn("gap");
        expect(gap).toMatchObject({ usage:null, usageIncomplete:true });
        expect(gap?.vendorTokens).toBeUndefined();
      }
      expect((await turn("last")).usage).toMatchObject({ input:100, output:10 });
    }
  });
}

for (const brief of [false,true]) {
  test.each(["lagging","partial","caught-up","caught-up-stream"])("stream baseline ahead of rollout, brief=" + brief + ": %s", async stage => {
    const root = tmp("stream-ahead-"), codexBin = path.join(root,"codex");
    const file = path.join(root,"sessions","session.jsonl");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1);
const counts = (input_tokens,output_tokens) => ({input_tokens,output_tokens,cached_input_tokens:0});
const total_token_usage = prompt === "main" ? counts(1000,100) :
  "${stage}" === "partial" ? {output_tokens:110} : "${stage}" === "lagging" ? counts(1050,110) : counts(1200,130);
if (prompt !== "next") require("node:fs").appendFileSync(${JSON.stringify(file)},
  JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage}}})+"\\n");
console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
if (prompt !== "gap" || "${stage}" === "caught-up-stream") console.log(JSON.stringify({type:"turn.completed",usage:prompt === "main" ? counts(1100,120) : counts(1200,130)}));
`, {mode:0o755});
    const adapter = createRealBenchAdapter({engines:["codex"], computerId:"test",codexHome:root,codexBin,testRegistryPath:null});
    const turn = async (prompt:string) => {
      if (brief && prompt !== "main") return adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" },
        sessionId:"session",engine:"codex",workspaceDir:root,computerId:"test",prompt});
      const input = {mode:"next",task:{id:prompt,prompt,workspaceDir:root},taskId:prompt,workspaceDir:root,
        dispatchId:prompt,sessionId:"session",engine:"codex",computerId:"test",
        action:prompt === "main" ? "open_new" : "resume_hot",decoratedPrompt:prompt} as const;
      expect((await adapter.deliver({...input,sessionId:prompt === "main" ? null : "session"})).status).toBe("delivered");
      return adapter.execute(input);
    };
    expect((await turn("main"))?.usage).toMatchObject({input:1100,output:120});
    const gap = await turn("gap");
    expect(gap?.vendorTokens).toBeUndefined();
    if (stage.startsWith("caught-up")) expect(gap?.usage).toMatchObject({input:100,output:10});
    else {
      expect(gap).toMatchObject({usage:null,usageIncomplete:true});
      expect((await turn("next"))?.usage).toMatchObject({input:100,output:10});
    }
  });
}

for (const brief of [true,false]) {
  test.each(["cold","mixed","partial",...(brief ? ["foreign"] : [])])("resume counter attribution, brief="+brief+": %s", async stage => {
    const root = tmp("resume-attribution-"), codexBin = path.join(root,"codex");
    const file = path.join(root,"sessions","session.jsonl");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(codexBin, `#!/usr/bin/env node
const prompt = process.argv.at(-1), stage = "${stage}";
const counts = (input_tokens,output_tokens) => ({input_tokens,output_tokens,cached_input_tokens:0});
const foreign = prompt === "gap" && stage === "foreign";
const total_token_usage = prompt === "main" ? counts(1000,100) : prompt === "next" ? counts(1300,140) : counts(1050,stage === "mixed" ? 125 : 110);
if (!foreign) require("node:fs").appendFileSync(${JSON.stringify(file)},
  JSON.stringify({type:"event_msg",payload:{type:"token_count",info:{total_token_usage}}})+"\\n");
console.log(JSON.stringify({type:"thread.started",thread_id:foreign ? "other" : "session"}));
console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:"summary"}}));
const usage = prompt === "main" ? counts(1100,120) : prompt === "next" ? total_token_usage :
  foreign ? counts(9000,900) : stage === "partial" ? {output_tokens:130} : undefined;
if (usage) console.log(JSON.stringify({type:"turn.completed",usage}));
`,{mode:0o755});
    const adapter = createRealBenchAdapter({engines:["codex"],computerId:"test",codexHome:root,codexBin,testRegistryPath:null});
    const turn = async (prompt:string) => {
      const fresh = prompt === "main" && stage !== "cold";
      if (brief && !fresh) return adapter.generateTurnEndBrief!({ mode: "next", task: { id: "brief", workspaceDir: root, prompt: "summarize" }, sessionId:"session",engine:"codex",workspaceDir:root,computerId:"test",prompt});
      const input = {mode:"next",task:{id:prompt,prompt,workspaceDir:root},taskId:prompt,workspaceDir:root,
        dispatchId:prompt,sessionId:"session",engine:"codex",computerId:"test",
        action:fresh ? "open_new" : "resume_hot",decoratedPrompt:prompt} as const;
      expect((await adapter.deliver({...input,sessionId:fresh ? null : "session"})).status).toBe("delivered");
      return adapter.execute(input);
    };
    const main = await turn("main");
    if (stage === "cold") expect(main).toMatchObject({usage:null,usageIncomplete:true});
    else {
      const gap = await turn("gap");
      expect(gap?.vendorTokens).toBeUndefined();
      expect(gap).toMatchObject(stage === "foreign" ? {briefText:null,usage:null,usageIncomplete:true} :
        {usage:{input:0,output:stage === "mixed" ? 5 : 10},usageIncomplete:true});
    }
    const next = await turn("next");
    expect(next?.usage).toMatchObject({input:200,output:stage === "mixed" ? 15 : stage === "partial" ? 10 : 20});
    expect(next?.vendorTokens).toBeUndefined();
  });
}

});
