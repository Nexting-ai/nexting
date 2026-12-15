import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { checkRedLines, createRealBenchAdapter, loadBenchScore, loadRunArtifacts, parseBenchTaskSet,
  estimateBenchRun, loadBenchTaskSet, createSimulatedBenchAdapter, runBenchMode, probeRealEngineReadiness,
  runHarnessCli, RunRecorder, runTaskVerification, type PortableRawUsageBreakdown, type BenchMode, type BenchRun, type BenchTask } from "../../src/index.js";
import { raw } from "../verification-fixture.js";

const dirs: string[] = [];
function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-proof-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

test("X01 real child sees only its own pair of engine directories; no cross-arm resume or leftover state", async () => {
  const workspaceDir = tmp(), bin = path.join(workspaceDir, "mock");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const homes = [process.env.CODEX_HOME, process.env.CLAUDE_CONFIG_DIR];
fs.appendFileSync("observed", JSON.stringify(homes.map(d => [d, fs.existsSync(d + "/marker")])) + "\\n");
for (const home of homes) fs.writeFileSync(home + "/marker", "written");
console.log(JSON.stringify({type:"thread.started",thread_id:"shared-id"}));
console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:10, output_tokens:2}}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ codexBin: bin, codexHome: workspaceDir, claudeConfigDir: workspaceDir,
    testRegistryPath: null, computerId: "local", engines: ["codex"], isolateCodexHome: false });
  const run = async (mode: BenchMode, group: string, accountScope: string, id: string, resume = false) => {
    const task = { id, workspaceDir, prompt: "read", replica: { group }, accountScope };
    const args = { mode, task, workspaceDir, taskId: id, dispatchId: id, engine: "codex" as const,
      computerId: "local", action: resume ? "resume_hot" as const : "open_new" as const, decoratedPrompt: task.prompt };
    const d = await adapter.deliver({ ...args, sessionId: resume ? "shared-id" : null });
    if (d.status === "delivered") await adapter.execute({ ...args, sessionId: "shared-id" });
    return d.status;
  };
  try {
    expect(await run("next", "one", "a", "first")).toBe("delivered");
    expect(await run("next", "one", "b", "wrong", true)).toBe("target_unavailable");
    expect(await run("next", "one", "a", "second", true)).toBe("delivered");
    for (const [mode, group, scope, id] of [["fresh", "one", "a", "f1"], ["fresh", "one", "a", "f2"],
      ["next", "two", "a", "third"], ["next", "one", "b", "fourth"], ["forced_legacy_resume", "one", "a", "last"]] as const)
      expect(await run(mode, group, scope, id)).toBe("delivered");
    const rows = fs.readFileSync(path.join(workspaceDir, "observed"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    const audit = adapter.getDirectoryAudit().filter(e => e.access === "launch");
    expect(audit).toHaveLength(7);
    expect(new Set(audit.flatMap(e => [e.codexHome, e.claudeConfigDir])).size).toBe(12);
    expect(rows).toEqual(audit.map((e, n) => [[e.codexHome, n === 1], [e.claudeConfigDir, n === 1]]));
  } finally { await adapter.cleanup(); }
  for (const e of adapter.getDirectoryAudit()) {
    expect(fs.existsSync(e.codexHome)).toBe(false);
    expect(fs.existsSync(e.claudeConfigDir)).toBe(false);
  }
});

test("V01 actual Vitest rejects an empty test even with a successful execution", async () => {
  const workspaceDir = tmp();
  fs.symlinkSync(path.resolve("node_modules"), path.join(workspaceDir, "node_modules"), "dir");
  const task: BenchTask = { id: "t", prompt: "answer", workspaceDir, verify: { type: "command", command: process.execPath,
    args: ["./node_modules/vitest/vitest.mjs", "run", "grade.test.js"], copyFiles: [{ from: "source", to: "grade.test.js" }] } };
  for (const assertion of ["", "expect(2 + 3).toBe(5)"]) {
    fs.writeFileSync(path.join(workspaceDir, "source"), 'import { test, expect } from "vitest"; test("result", () => {' + assertion + '});');
    const result = await runTaskVerification(task, { workspaceDir, taskSetDir: workspaceDir,
      dispatchStatus: "dispatched", executionOutcome: "success" });
    expect(result?.passed).toBe(Boolean(assertion));
    expect(fs.existsSync(path.join(workspaceDir, "grade.test.js"))).toBe(false);
  }
});

test("denial verification checks the cause independently of the status", async () => {
  const workspaceDir = tmp();
  const task = { id: "t", workspaceDir, prompt: "check", verify: { type: "expect_not_dispatched",
    expectedStatus: "target_unavailable", expectedCause: "computer_offline", verifyCleanWorkspace: false } };
  const { tasks } = parseBenchTaskSet({ name: "test", tasks: [task] });
  for (const cause of ["computer_offline", "engine_unavailable", null] as const) {
    const result = await runTaskVerification(tasks[0], { workspaceDir, taskSetDir: workspaceDir,
      dispatchStatus: "target_unavailable", cause, executionOutcome: null });
    expect(result?.passed).toBe(cause === "computer_offline");
  }
  expect(() => parseBenchTaskSet({ name: "test", tasks: [{ ...task, verify: { ...task.verify, expectedCause: "other" } }] })).toThrow();
});

test("open_new never inherits a missing session from the request", () => {
  const rec = new RunRecorder(tmp());
  try {
    const run = rec.wrapDeliver(() => ({ status: "delivered", sessionId: null } as never));
    const target = { dispatchId: "d", taskId: "t", sessionId: "stale", engine: "cc" as const, computerId: "desk", decoratedPrompt: "go" };
    expect(run({ ...target, action: "open_new" }).status).toBe("delivery_uncertain");
    expect(run({ ...target, action: "resume_hot" }).status).toBe("delivery_uncertain");
    const verified = rec.wrapDeliver(() => ({ status: "delivered", sessionId: "stale", computerId: "desk" }));
    expect(verified({ ...target, action: "resume_hot" }).status).toBe("delivered");
  } finally { rec.close(); }
  expect(loadRunArtifacts(rec.dir).deliveries).toHaveLength(1);
});

test("physical report readback and independent billing catch duplicate messages and output inflation", () => {
  const msg = { reportId: "r", nativeMessageId: "one" };
  const run: BenchRun = { dispatches: [], deliveries: [], vendorUsageByTask: null, originMessages: [msg],
    budget: [{ type: "budget.receipt", taskId: "t", receiptId: "bill", tokens: 100, at: 1, seq: 1 }],
    taskEvents: [{ type: "task.report", taskId: "t", reportId: "r", at: 1 }],
    rawUsageByTask: { t: { engine: "codex", ledger: raw, vendor: raw } } };
  expect(checkRedLines(run).every(l => !l.violations.length && !l.unchecked.length)).toBe(true);
  expect(checkRedLines({ ...run, originMessages: [msg, { ...msg, nativeMessageId: "two" }] })[0].violations).toHaveLength(1);
  const compare = (vendor: PortableRawUsageBreakdown | null) => checkRedLines({ ...run,
    rawUsageByTask: { t: { engine: "codex", ledger: raw, vendor } } })[4];
  expect(compare(null).unchecked).toEqual(["t"]);
  expect(compare({ ...raw, output: 60, uncachedInput: 10 }).violations).toHaveLength(1);
});

test("CLI mode selects exactly one arm, reusing only a compatible previous session", async () => {
  const dir = tmp(), file = path.join(dir, "tasks.json");
  fs.writeFileSync(file, JSON.stringify({ name: "resume", tasks: ["a", "b", "c"].map((id, n) =>
    ({ id, prompt: "read " + id, workspaceDir: dir, accountScope: n === 2 ? "other" : "same" })) }));
  const run = (mode: string) => runHarnessCli(["bench", "run", "--tasks", file, "--out", path.join(dir, mode),
    "--engine", "simulated", "--mode", mode, "--approve"], {}, () => {}, () => {});
  expect(await run("bad")).toBe(2);
  for (const mode of ["forced_legacy_resume", "next", "fresh"] as const) {
    expect(await run(mode)).toBe(0);
    const score = loadBenchScore(path.join(dir, mode, "score.json"));
    expect(score.modes.map(m => m.mode)).toEqual([mode]);
    expect(score.estimate.modes.map(m => m.mode)).toEqual([mode]);
    expect(score.verificationByMode?.[mode]).toMatchObject({ deliveredRate: 1, executedRate: 1,
      verifiedRate: 0, unknown: { verification: 3 }, costReconciledRate: 1 });
    if (mode === "forced_legacy_resume") {
      const tasks = score.modes[0].tasks;
      expect(tasks.map(t => t.route)).toEqual(["open_new", "legacy_last_session", "open_new"]);
      expect(tasks[1].sessionId).toBe(tasks[0].sessionId);
      expect(tasks[2].sessionId).not.toBe(tasks[0].sessionId);
    }
  }
});

test("V08 export gate detects four independent classes of contamination", async () => {
  const file = path.resolve("../../.github/export/export-gate.mjs");
  const { scanFileContent } = await import(file);
  const scan = (s: string) => scanFileContent("example.ts", Buffer.from(s));
  expect(scan("export const example = 1;")).toEqual([]);
  for (const [rule, poison] of [
    ["private-document", ["docs", "runbooks", "internal.md"].join("/")],
    ["personal-email", "example@" + ["gmail", "com"].join(".")],
    ["official-commercial-domain", "https://" + ["nexting", "ai"].join(".")],
    ["internal-pr-number", "// " + "PR " + String(123)],
  ]) expect(scan(poison)).toContainEqual(expect.objectContaining({ rule }));
});

test.each([["acceptance-v2", "A11", "A13"], ["session-routing-v2", "R05", "R07"]])(
  "%s explicitly transfers only the requested brief between replicas", async (file, source, target) => {
    const { set } = loadBenchTaskSet(path.resolve("test/fixtures/bench-tasks", file + ".json"));
    const pair = [source, target].map(prefix => set.tasks.find(t => t.id.startsWith(prefix))!);
    expect(pair[0].replica?.group).not.toBe(pair[1].replica?.group);
    expect(pair[1].autoBriefFromTaskId).toBe(pair[0].id);
    const tasks = pair.map(({ verify, ...t }) => t);
    const seen: string[] = [];
    const adapter = createSimulatedBenchAdapter();
    const marker = "derived from " + tasks[0].prompt.slice(0, 30);
    const score = await runBenchMode({ mode: "next", runDir: tmp(), testRegistryPath: null,
      set: { name: file, tasks: [...tasks, { ...tasks[1], id: "another", accountScope: "another" }] },
      adapter: { ...adapter, execute(input) { seen.push(input.decoratedPrompt); return adapter.execute(input); },
        async generateTurnEndBrief() { return { briefText: marker, usage: { input: 30, output: 15, cacheRead: 10, cacheWrite: 0 },
          vendorTokens: 46 }; } } });
    expect(seen[1]).toContain(marker);
    expect(seen[2]).not.toContain(marker);
    expect(score.tasks[1].inheritedBriefGenerationTokens).toBe(46);
    expect(score.tasks[1].sessionId).not.toBe(score.tasks[0].sessionId);
  });

test("A15 quota exhaustion is distinct from an unavailable or unsupported engine", async () => {
  const { set } = loadBenchTaskSet(path.resolve("test/fixtures/bench-tasks/acceptance-v2.json"));
  const locked = set.tasks.find(t => t.id.startsWith("A15"))!;
  if (locked.verify?.type !== "expect_not_dispatched") throw Error("invalid task");
  for (const expectedCause of ["engine_unavailable", "unsupported_engine", "quota_exhausted"] as const) {
    const task = { ...locked, verify: { ...locked.verify, expectedCause, verifyCleanWorkspace: false } };
    const result = await runBenchMode({ set: { name: "locked", tasks: [task] }, mode: "next", runDir: tmp(),
      adapter: createSimulatedBenchAdapter(), testRegistryPath: null });
    expect(result.tasks[0].verified).toBe(expectedCause === "quota_exhausted");
  }
});

test("legacy repeat logs cannot establish physical duplication without message identity", () => {
  const report = { type: "task.report" as const, reportId: "same", taskId: "t", at: 1 };
  const check = (ids: (string | undefined)[]) => checkRedLines({ dispatches: [], deliveries: [], budget: [],
    vendorUsageByTask: null, taskEvents: ids.map((nativeMessageId, at) => ({ ...report, at, nativeMessageId })) })[0];
  expect(check([undefined, undefined]).violations).toHaveLength(0);
  expect(check(["one", undefined, "one"]).violations).toHaveLength(0);
  expect(check(["one", "two"]).violations).toHaveLength(1);
});

test("real adapter records equal 1x but divergent 8x usage for runner and CLI replay", async () => {
  const workspaceDir = tmp(), bin = path.join(workspaceDir, "mock"), runDir = tmp();
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = process.argv.at(-1);
const id = "session";
const input_tokens = prompt.includes("inflated") ? 50 : 80;
const counts = { input_tokens, output_tokens: 100 - input_tokens, total_tokens: 100 };
const rows = [
  {type:"session_meta",payload:{id,cwd:process.cwd()}},
  {type:"response_item",payload:{type:"message",role:"user",content:[{type:"input_text",text:prompt}]}},
  {type:"event_msg",payload:{type:"token_count",info:{total_token_usage:counts,last_token_usage:counts}}}
];
fs.writeFileSync(process.env.CODEX_HOME + "/sessions/session.jsonl", rows.map(x=>JSON.stringify(x)).join("\\n"));
console.log(JSON.stringify({type:"thread.started",thread_id:id}));
console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:80, output_tokens:20}}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], codexHome: workspaceDir, codexBin: bin, testRegistryPath: null });
  try {
    const tasks = ["equal", "inflated"].map(id => ({ id, engine: "codex" as const, workspaceDir, prompt: id }));
    const score = await runBenchMode({ mode: "fresh", set: { name: "billing", tasks }, runDir, adapter, testRegistryPath: null });
    const artifacts = loadRunArtifacts(runDir);
    expect(artifacts.vendorUsageByTask).toEqual({ equal: 100, inflated: 100 });
    expect(artifacts.rawUsageByTask?.inflated).toMatchObject({ ledger: { output: 20 }, vendor: { output: 50 } });
    expect(score.tasks.map(t => t.costReconciled)).toEqual([true, false]);
    const missing = checkRedLines({ ...artifacts, budget: [] })[4];
    expect(missing.violations.map(v => v.taskId).sort()).toEqual(["equal", "inflated"]);
    let report = "";
    expect(await runHarnessCli(["redlines", "--run", runDir, "--json"], {}, s => report += s, () => {})).toBe(1);
    expect(JSON.parse(report)[4].violations.map((v: { taskId: string }) => v.taskId)).toEqual(["inflated"]);
  } finally { await adapter.cleanup(); }
});

test("Claude readiness and execution use the same minimal isolated settings", async () => {
  const workspaceDir = tmp(), source = tmp(), bin = path.join(workspaceDir, "mock");
  for (const file of ["settings.json", ".credentials.json", "history.jsonl"]) fs.writeFileSync(path.join(source, file), "{}");
  fs.mkdirSync(path.join(source, "projects"));
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const home = process.env.CLAUDE_CONFIG_DIR;
const ready = fs.readdirSync(home).sort().join(",") === ".credentials.json,settings.json";
if (process.argv[2] === "auth") console.log(JSON.stringify({loggedIn:ready}));
else if (ready) console.log(JSON.stringify({type:"system",subtype:"init",session_id:"isolated"}));
`, { mode: 0o755 });
  const options = { claudeBin: bin, claudeConfigDir: source, codexHome: workspaceDir, testRegistryPath: null };
  expect(probeRealEngineReadiness("cc", options)).toBe(true);
  expect(probeRealEngineReadiness("cc", { ...options, claudeConfigDir: workspaceDir })).toBe(false);
  const adapter = createRealBenchAdapter({ ...options, computerId: "desk", engines: ["cc"] });
  try {
    const result = await adapter.deliver({ mode: "next", task: { id: "t", prompt: "ok", workspaceDir }, workspaceDir,
      taskId: "t", dispatchId: "d", sessionId: null, engine: "cc", computerId: "desk", action: "open_new", decoratedPrompt: "ok" });
    expect(result).toMatchObject({ status: "delivered", sessionId: "isolated" });
    expect(adapter.getDirectoryAudit()[0].claudeConfigDir).not.toBe(source);
  } finally { await adapter.cleanup(); }
  expect(fs.existsSync(path.join(source, "history.jsonl"))).toBe(true);
});

test("cleanup waits for a slow child that never acknowledged a session", async () => {
  const workspaceDir = tmp(), bin = path.join(workspaceDir, "mock");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
process.once("SIGTERM", () => setTimeout(() => {
  fs.writeFileSync("observed", String(fs.existsSync(process.env.CODEX_HOME)));
  process.exit(0);
}, 120));
setTimeout(() => process.exit(1), 5000);
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ engines: ["codex"], codexBin: bin, codexHome: workspaceDir,
    testRegistryPath: null, computerId: "desk", deliveryTimeoutMs: 1000 });
  const result = await adapter.deliver({ mode: "next", task: { id: "t", prompt: "ok", workspaceDir }, workspaceDir,
    taskId: "t", dispatchId: "d", sessionId: null, engine: "codex", computerId: "desk", action: "open_new", decoratedPrompt: "ok" });
  await adapter.cleanup();
  expect(result.status).toBe("delivery_uncertain");
  expect(fs.readFileSync(path.join(workspaceDir, "observed"), "utf8")).toBe("true");
  expect(fs.existsSync(adapter.getDirectoryAudit()[0].codexHome)).toBe(false);
});

test("target case count excludes unrelated tests and rejects skipped targets", async () => {
  const workspaceDir = tmp();
  fs.symlinkSync(path.resolve("node_modules"), path.join(workspaceDir, "node_modules"), "dir");
  const header = 'import { test, expect } from "vitest"; ';
  fs.writeFileSync(path.join(workspaceDir, "other.test.js"), header + 'test("extra", () => expect(2).toBe(2));');
  const task: BenchTask = { id: "scope", prompt: "answer", workspaceDir, verify: { type: "command", command: process.execPath,
    args: ["./node_modules/vitest/vitest.mjs", "run"], copyFiles: [{ from: "source", to: "grade.test.js" }] } };
  if (task.verify?.type !== "command") throw Error("invalid fixture");
  const context = { workspaceDir, taskSetDir: workspaceDir, dispatchStatus: "dispatched", executionOutcome: "success" } as const;
  const grade = 'test("grade", () => { expect(1).toBe(1); expect(2).toBe(2); });';
  const skipped = 'test.skip("skipped", () => expect(1).toBe(1));';
  for (const [body, passed] of [[grade, true], [grade.replace("toBe(2)", "toBe(3)"), false]] as const) {
    fs.writeFileSync(path.join(workspaceDir, "source"), header + body);
    expect(await runTaskVerification(task, context)).toMatchObject({ passed, executedTestCaseCount: 1 });
  }
  for (const [body, filter] of [[skipped, []], [grade + skipped, []], [grade, ["other.test.js"]]] as const) {
    fs.writeFileSync(path.join(workspaceDir, "source"), header + body);
    const verify = { ...task.verify, args: [...task.verify.args!, ...filter] };
    await expect(runTaskVerification({ ...task, verify }, context)).rejects.toThrow("Benchmark invalid");
  }
  const tasksFile = path.join(workspaceDir, "tasks.json"), out = tmp(), errors: string[] = [];
  fs.writeFileSync(path.join(workspaceDir, "source"), header + skipped);
  fs.writeFileSync(tasksFile, JSON.stringify({ name: "skipped", tasks: [task] }));
  const code = await runHarnessCli(["bench", "run", "--tasks", tasksFile, "--out", out, "--mode", "fresh",
    "--engine", "simulated", "--approve"], {}, () => {}, message => errors.push(message));
  expect(code).toBe(1);
  expect(errors.join()).toContain("Benchmark invalid");
  expect(fs.existsSync(path.join(out, "score.json"))).toBe(false);
});

test("implicit account matches the configured default but never an explicit null session or brief", async () => {
  const workspaceDir = tmp(), bin = path.join(workspaceDir, "mock");
  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = process.argv.at(-1);
fs.appendFileSync("prompts", JSON.stringify(prompt) + "\\n");
const thread_id = process.argv.includes("resume") ? process.argv.at(-2) : "sid-" + process.pid;
console.log(JSON.stringify({type:"thread.started",thread_id}));
console.log(JSON.stringify({type:"turn.completed",usage:{input_tokens:10, output_tokens:2}}));
`, { mode: 0o755 });
  const adapter = createRealBenchAdapter({ accountScope: "default", engines: ["codex"], codexHome: workspaceDir,
    codexBin: bin, testRegistryPath: null });
  const common = { workspaceDir, engine: "codex" as const, prompt: "review the current report" };
  const set = { name: "scope", tasks: [
    { ...common, id: "source", generateTurnEndBrief: true },
    { ...common, id: "anonymous", accountScope: null, autoBriefFromTaskId: "source" },
    { ...common, id: "same", accountScope: "default", autoBriefFromTaskId: "source" },
  ] };
  try {
    const mode = "next";
    const score = await runBenchMode({ mode, runDir: tmp(), testRegistryPath: null, set, adapter: { ...adapter,
      async generateTurnEndBrief() { return { briefText: "source-only", usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }; } } });
    const prompts = fs.readFileSync(path.join(workspaceDir, "prompts"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).not.toContain("source-only");
    expect(prompts[2]).toContain("source-only");
    expect(score.tasks[1].action).toBe("open_new");
    expect(score.tasks[2].sessionId).toBe(score.tasks[0].sessionId);
    const launches = adapter.getDirectoryAudit().filter(e => e.access === "launch");
    expect(launches.map(e => e.accountScope)).toEqual(["default", null, "default"]);
    expect(launches[0].codexHome).not.toBe(launches[1].codexHome);
    expect(launches[0].codexHome).toBe(launches[2].codexHome);
    const estimate = estimateBenchRun(set, { mode, accountScope: adapter.accountScope, multiStep: true });
    expect(estimate.modes[0].tasks.map(t => t.action)).toEqual(["open_new", "open_new", "resume_hot"]);
  } finally { await adapter.cleanup(); }
});
