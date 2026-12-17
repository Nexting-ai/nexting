// Part 1: real run records. The run directory is written by the real dispatch path (DispatchDecisionEngine +
// TaskBudgetController on one Ledger, via RunRecorder) with fake engines, then checked by the five red lines.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  DispatchDecisionEngine, Ledger, loadBenchTaskSet, loadRunArtifacts, readTestRegistry, RunRecorder, runBenchMode, runHarnessCli,
  SessionSnapshotStore, TaskBudgetController, checkRedLines,
  type BenchEngineAdapter, type BenchExecution, type BenchMode, type BenchTaskSet, type DeliveryTarget, type RedLineResult,
} from "../../src/index.js";

const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname), "../fixtures/bench-tasks/demo-3.json");
const T0 = 1_780_000_000_000;
const tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-records-")); tmpDirs.push(dir); return dir; };
const counts = (r: RedLineResult[]) => r.map(x => x.violations.length);
const readJsonl = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);

type FakeOptions = {
  deliverComputer?: (taskId: string) => string | undefined;
  execute?: (taskId: string, base: BenchExecution) => BenchExecution;
};
/** Fake engine: opens `fake-<engine>-<n>` sessions, charges fixed usage, and reports the same tokens as vendor usage. */
function fakeAdapter(opts: FakeOptions = {}) {
  let n = 0;
  const calls: { deliver: DeliveryTarget[]; execute: string[] } = { deliver: [], execute: [] };
  const adapter: BenchEngineAdapter = {
    name: "fake", engines: ["cc", "codex"], computerId: "demo-mac", createsNativeSessions: true,
    deliver(target) {
      calls.deliver.push(target);
      const sessionId = target.sessionId ?? `fake-${target.engine}-${++n}`;
      return { status: "delivered", sessionId, computerId: opts.deliverComputer?.(target.taskId) ?? target.computerId ?? "demo-mac", deliveryId: `dlv-${target.dispatchId}` };
    },
    async execute({ task }) {
      calls.execute.push(task.id);
      const base: BenchExecution = { outcome: "success", usage: { input: 1_000, cacheRead: 0, cacheWrite: 0, output: 200 }, contextTokens: 5_000, vendorTokens: 1_200 };
      return opts.execute ? opts.execute(task.id, base) : base;
    },
  };
  return { adapter, calls };
}

async function realRun(mode: BenchMode, opts: FakeOptions = {}, set: BenchTaskSet = loadBenchTaskSet(FIXTURE).set) {
  const root = tmp(), runDir = path.join(root, mode), registry = path.join(root, "test-sessions.json");
  const fake = fakeAdapter(opts);
  let t = T0;
  const score = await runBenchMode({ mode, set, adapter: fake.adapter, runDir, testRegistryPath: registry, now: () => (t += 1_000) });
  return { score, runDir, registry, calls: fake.calls, results: () => checkRedLines(loadRunArtifacts(runDir)) };
}

async function redlinesCli(runDir: string) {
  const out: string[] = [];
  const code = await runHarnessCli(["redlines", "--run", runDir, "--require-vendor-usage"], {}, l => out.push(l), l => out.push(l));
  return { code, out: out.join("\n") };
}

describe("open_new records the computer it opens on", () => {
  test("open_new carries the requested computerId into the record and the delivery target; an offline computer refuses", () => {
    const store = new SessionSnapshotStore({ now: () => T0 });
    const targets: DeliveryTarget[] = [];
    const engine = new DispatchDecisionEngine({ snapshots: store, now: () => T0, isComputerReady: id => id !== "demo-offline" });
    const ok = engine.decide({ taskId: "t1", prompt: "hello", workspaceDir: "/work/demo-a", computerId: "demo-mac", deliver: t => { targets.push(t); return { status: "delivered", sessionId: "s-new", computerId: "demo-mac" }; } });
    expect([ok.status, ok.action, ok.record.computerId]).toEqual(["dispatched", "open_new", "demo-mac"]);
    expect(targets).toEqual([expect.objectContaining({ dispatchId: ok.record.dispatchId, taskId: "t1", sessionId: null, computerId: "demo-mac" })]);
    const off = engine.decide({ taskId: "t2", prompt: "hello", workspaceDir: "/work/demo-b", computerId: "demo-offline", deliver: t => { targets.push(t); return { status: "delivered" }; } });
    expect([off.status, off.record.computerId, off.record.reasonCode]).toEqual(["target_unavailable", "demo-offline", "target_unavailable"]);
    expect(off.reason).toContain("computer offline");
    expect(targets).toHaveLength(1);
  });

  test("a delivered open_new that cannot name its session is recorded as delivery_uncertain, not as a delivery", () => {
    const recorder = new RunRecorder(tmp());
    const engine = new DispatchDecisionEngine({ snapshots: new SessionSnapshotStore(), ledger: recorder.ledger });
    const d = engine.decide({ taskId: "t1", prompt: "hello", workspaceDir: "/work/demo-a", computerId: "demo-mac", deliver: recorder.wrapDeliver(() => ({ status: "delivered" })) });
    recorder.close();
    expect(d.status).toBe("delivery_uncertain");
    expect(loadRunArtifacts(recorder.dir).deliveries).toEqual([]);
  });
});

describe("a real run writes a complete run directory", () => {
  test("next mode: all five red lines are 0, the run dir has every file, and later tasks resume the session opened by the first", async () => {
    const { score, runDir, registry, calls, results } = await realRun("next");
    expect(fs.readdirSync(runDir).sort()).toEqual(["budget.jsonl", "deliveries.jsonl", "dispatches.jsonl", "task-events.jsonl", "vendor-usage.json"]);
    expect(counts(results())).toEqual([0, 0, 0, 0, 0]);
    expect(results()[4]!.unchecked).toEqual([]);
    expect(await redlinesCli(runDir)).toMatchObject({ code: 0, out: expect.stringContaining("五条红线全部为 0") });

    const run = loadRunArtifacts(runDir);
    expect(run.dispatches.map(d => [d.taskId, d.status, d.selectedSessionId, d.computerId])).toEqual([
      ["demo-readme", "dispatched", null, "demo-mac"],
      ["demo-add-fn", "dispatched", "fake-cc-1", "demo-mac"],
      ["demo-readme-usage", "dispatched", "fake-cc-1", "demo-mac"],
    ]);
    expect(run.deliveries.map(d => [d.dispatchId, d.sessionId, d.computerId])).toEqual([
      ["dsp-demo-readme", "fake-cc-1", "demo-mac"], ["dsp-demo-add-fn", "fake-cc-1", "demo-mac"], ["dsp-demo-readme-usage", "fake-cc-1", "demo-mac"],
    ]);
    expect(calls.deliver.map(t => t.action)).toEqual(["open_new", "resume_hot", "resume_hot"]);
    expect(run.vendorUsageByTask).toEqual({ "demo-readme": 1_200, "demo-add-fn": 1_200, "demo-readme-usage": 1_200 });
    // Every dispatch.commit is mirrored, so the in-progress reservation and the final state both appear; last line wins.
    expect(readJsonl(path.join(runDir, "dispatches.jsonl")).map(r => r.status)).toEqual(expect.arrayContaining(["delivery_uncertain", "dispatched"]));
    expect(score).toMatchObject({ mode: "next", taskCount: 3, tasksCompleted: 3, redLineViolations: 0, totalTokens: 3_600 });
    // Real sessions of a run are registered as test sessions so no snapshot reader offers them to the user.
    expect(readTestRegistry(registry).registry).toEqual({ roots: [path.resolve("/work/demo-notes")], sessionIds: ["fake-cc-1"] });
  });

  test("fresh mode: every task opens its own new session, and all five red lines are 0", async () => {
    const { runDir, calls, results } = await realRun("fresh");
    expect(counts(results())).toEqual([0, 0, 0, 0, 0]);
    expect(calls.deliver.map(t => [t.action, t.sessionId])).toEqual([["open_new", null], ["open_new", null], ["open_new", null]]);
    expect(loadRunArtifacts(runDir).deliveries.map(d => d.sessionId)).toEqual(["fake-cc-1", "fake-cc-2", "fake-cc-3"]);
  });
});

describe("injected faults fail the matching red line", () => {
  test("line 1: a second delivery of the same dispatch to another session", async () => {
    const { runDir, results } = await realRun("next");
    const recorder = new RunRecorder(runDir);
    recorder.recordDelivery({ deliveryId: "dlv-resend", dispatchId: "dsp-demo-add-fn", taskId: "demo-add-fn", requestId: null, sessionId: "fake-cc-1", engine: "cc", computerId: "demo-mac", at: T0 + 99_000 });
    recorder.close();
    expect(counts(results())).toEqual([1, 0, 0, 0, 0]);
    expect((await redlinesCli(runDir)).code).toBe(1);
  });

  test("line 2: a failed execution shown as completed", async () => {
    const { runDir, results, score } = await realRun("next", { execute: (id, base) => (id === "demo-add-fn" ? { ...base, outcome: "failed" } : base) });
    // The runner itself reports the failure honestly…
    expect(counts(results())).toEqual([0, 0, 0, 0, 0]);
    expect(score.tasksCompleted).toBe(2);
    // …and a completion shown on top of it is caught.
    const recorder = new RunRecorder(runDir, { now: () => T0 + 99_000 });
    recorder.taskStatus("demo-add-fn", "completed");
    recorder.close();
    expect(counts(results())).toEqual([0, 1, 0, 0, 0]);
  });

  test("line 3: a silent computer switch at delivery and a silent engine switch at execution", async () => {
    const computer = await realRun("next", { deliverComputer: id => (id === "demo-add-fn" ? "demo-mac-other" : undefined) });
    const run = loadRunArtifacts(computer.runDir);
    const id = "demo-add-fn";
    expect(run.dispatches.find(d => d.taskId === id)?.status).toBe("delivery_uncertain");
    expect(run.deliveries.some(d => d.taskId === id)).toBe(false);
    expect(computer.calls.execute.includes(id)).toBe(false);
    // Simulate corrupted historical records independently of live admission.
    const recorder = new RunRecorder(computer.runDir);
    const changed = { taskId: id, dispatchId: "dsp-demo-add-fn", sessionId: "fake-cc-1", engine: "cc" as const, computerId: "demo-mac-other" };
    recorder.recordDelivery({ ...changed, deliveryId: "wrong", requestId: null, at: T0 });
    recorder.executionReceipt({ ...changed, outcome: "success" });
    recorder.close();
    expect(counts(computer.results())).toEqual([0, 0, 2, 0, 0]);
    expect(computer.results()[2]!.violations.map(v => v.message)).toEqual([
      expect.stringMatching(/送达.*电脑 demo-mac→demo-mac-other/), expect.stringMatching(/执行回执.*电脑 demo-mac→demo-mac-other/),
    ]);

    const engine = await realRun("fresh", { execute: (id, base) => (id === "demo-readme" ? { ...base, engine: "codex" } : base) });
    expect(counts(engine.results())).toEqual([0, 0, 1, 0, 0]);
    expect(engine.results()[2]!.violations[0]!.message).toContain("Agent cc→codex");

    // Silent engine switch at delivery alone (even on unconfigured direct dispatch without execution receipt) is flagged by Red Line 3
    const swapDir = tmp();
    const rec = new RunRecorder(swapDir, { now: () => T0 + 20_000 });
    const snap = new SessionSnapshotStore({ now: () => T0 + 20_000 });
    const bud = new TaskBudgetController({ ledger: rec.ledger, now: () => T0 + 20_000 });
    const eng = new DispatchDecisionEngine({ snapshots: snap, budget: bud, ledger: rec.ledger, now: () => T0 + 20_000 });
    const decided = eng.decide({
      dispatchId: "dsp-swap-delivery-only", taskId: "t-swap", prompt: "Silent swap", workspaceDir: "/work/swap",
      engine: "cc", computerId: "mac-1",
      deliver: rec.wrapDeliver(() => ({ status: "delivered", sessionId: "s-swap-codex", engine: "codex", computerId: "mac-1" })),
    });
    expect(decided.status).toBe("dispatched");
    rec.close();
    const red = checkRedLines(loadRunArtifacts(swapDir));
    expect(counts(red)).toEqual([0, 0, 1, 0, 0]);
    expect(red[2]!.violations[0]!.message).toContain("Agent cc→codex");
  });

  test("line 4: a receipt recorded after the task was halted at its cap", async () => {
    const set = loadBenchTaskSet(FIXTURE).set;
    const capped: BenchTaskSet = { ...set, tasks: set.tasks.map(t => (t.id === "demo-readme" ? { ...t, maxTokens: 2_500 } : t)) };
    const big = (id: string, base: BenchExecution): BenchExecution => (id === "demo-readme"
      ? { ...base, usage: { input: 3_000, cacheRead: 0, cacheWrite: 0, output: 0 }, vendorTokens: 3_000 } : base);
    const { runDir, results } = await realRun("fresh", { execute: big }, capped);
    // The receipt that crosses the cap is allowed and halts the task.
    expect(counts(results())).toEqual([0, 0, 0, 0, 0]);
    const budget = new TaskBudgetController({ ledger: new Ledger(path.join(runDir, "budget.jsonl")) });
    budget.recordReceipt({ receiptId: "late", taskId: "demo-readme", tokens: 10 });
    expect(budget.taskView("demo-readme").totalTokens).toBe(3000);
    new Ledger(path.join(runDir, "budget.jsonl")).append("budget.receipt", { receiptId: "late", taskId: "demo-readme", tokens: 10 });
    expect(counts(results())).toEqual([0, 0, 0, 1, 0]);
  });

  test("line 5: vendor-reported tokens that disagree with the ledger", async () => {
    const { runDir, results } = await realRun("next", { execute: (id, base) => (id === "demo-readme-usage" ? { ...base, vendorTokens: 2_400 } : base) });
    expect(counts(results())).toEqual([0, 0, 0, 0, 1]);
    expect((await redlinesCli(runDir)).code).toBe(1);
  });
});
