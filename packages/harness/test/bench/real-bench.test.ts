import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  checkRedLines, createRealBenchAdapter, createSimulatedBenchAdapter, DispatchDecisionEngine, loadRunArtifacts, parseGitPorcelainChangedFiles, preflightBenchRun, readTestRegistry, ReplicaManager, runBench, runHarnessCli,
  SessionSnapshotStore, TaskBudgetController, type BenchEngineAdapter, type BenchTaskSet,
} from "../../src/index.js";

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
    fs.rmSync(path.join(deps, "@vitest", "utils"), { recursive: true });
    const broken = path.join(root, "broken");
    const errors: string[] = [];
    const code = await runHarnessCli(["bench", "run", "--tasks", taskSetFile, "--out", broken,
      "--engine", "simulated", "--approve"], {}, () => {}, message => errors.push(message));
    expect(code).toBe(1);
    expect(errors.join()).toContain("@vitest/utils");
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

  test("createRealBenchAdapter isolates CODEX_HOME per fresh task and per next run when isolateCodexHome=true", async () => {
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
      codexHome: sourceCodexHome,
      isolateCodexHome: true,
      testRegistryPath: null,
    });
    const dummyTask = (id: string) => ({ id, prompt: "hi", workspaceDir: ws });
    const dFresh1 = await adapter.deliver({
      mode: "fresh", task: dummyTask("f1"), workspaceDir: ws,
      dispatchId: "d-f1", taskId: "f1", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "[Dispatched by Next | id=d-f1]\nhi",
    });
    expect(dFresh1.status).toBe("delivered");
    await adapter.execute({ mode: "fresh", task: dummyTask("f1"), workspaceDir: ws, dispatchId: "d-f1", sessionId: dFresh1.status === "delivered" ? dFresh1.sessionId : "", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi" });

    const dFresh2 = await adapter.deliver({
      mode: "fresh", task: dummyTask("f2"), workspaceDir: ws,
      dispatchId: "d-f2", taskId: "f2", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "[Dispatched by Next | id=d-f2]\nhi",
    });
    expect(dFresh2.status).toBe("delivered");
    await adapter.execute({ mode: "fresh", task: dummyTask("f2"), workspaceDir: ws, dispatchId: "d-f2", sessionId: dFresh2.status === "delivered" ? dFresh2.sessionId : "", engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi" });

    const dNext1 = await adapter.deliver({
      mode: "next", task: dummyTask("n1"), workspaceDir: ws,
      dispatchId: "d-n1", taskId: "n1", sessionId: null, computerId: "mac", engine: "codex", action: "open_new", decoratedPrompt: "[Dispatched by Next | id=d-n1]\nhi",
    });
    expect(dNext1.status).toBe("delivered");
    const nextSid = dNext1.status === "delivered" ? dNext1.sessionId : "";
    await adapter.execute({ mode: "next", task: dummyTask("n1"), workspaceDir: ws, dispatchId: "d-n1", sessionId: nextSid, engine: "codex", computerId: "mac", action: "open_new", decoratedPrompt: "hi" });

    const dNext2 = await adapter.deliver({
      mode: "next", task: dummyTask("n2"), workspaceDir: ws,
      dispatchId: "d-n2", taskId: "n2", sessionId: nextSid, computerId: "mac", engine: "codex", action: "resume_hot", decoratedPrompt: "[Dispatched by Next | id=d-n2]\nhi",
    });
    expect(dNext2.status).toBe("delivered");
    await adapter.execute({ mode: "next", task: dummyTask("n2"), workspaceDir: ws, dispatchId: "d-n2", sessionId: nextSid, engine: "codex", computerId: "mac", action: "resume_hot", decoratedPrompt: "hi" });

    const rows = fs.readFileSync(observedHomesFile, "utf8").trim().split("\n").map(l => JSON.parse(l) as { codexHome: string; hasHostSecret: boolean; hasAuth: boolean });
    expect(rows).toHaveLength(4);
    for (const r of rows) {
      expect(r.codexHome).not.toBe(sourceCodexHome);
      expect(r.hasHostSecret).toBe(false);
      expect(r.hasAuth).toBe(true);
    }
    // Fresh tasks get strictly separate CODEX_HOME dirs; next resume reuses next's isolated CODEX_HOME
    expect(rows[0]!.codexHome).not.toBe(rows[1]!.codexHome);
    expect(rows[2]!.codexHome).toBe(rows[3]!.codexHome);
    expect(rows[2]!.codexHome).not.toBe(rows[0]!.codexHome);
    for (const dir of new Set(rows.map(r => r.codexHome))) fs.rmSync(dir, { recursive: true, force: true });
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
