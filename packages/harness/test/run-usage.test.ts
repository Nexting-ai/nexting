import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import {
  createEngineStreamUsage, Ledger, readClaudeTranscriptUsage, readCodexRolloutUsage, reconcileTaskUsage, SCHEDULER_ENGINES, SchedulerKernel,
  TaskBudgetController, Tide, tokens, type EngineRunUsage, type QuotaSnapshot, type SchedulerEngineId, type StepRunEvent,
  type StepRunOptions, type StreamUsageEngine, type Usage,
} from "../src/index.js";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/usage/${name}`, import.meta.url));
const CC_SESSION = "00000000-0000-4000-8000-00000000cc01", CX_THREAD = "00000000-0000-4000-8000-0000000c0d01";
const CC_USAGE: Usage = { input: 20, cacheRead: 34_300, cacheWrite: 3_800, output: 510 };
const CX_USAGE: Usage = { input: 1_100, cacheRead: 3_200, cacheWrite: 0, output: 200 };
const NOW = 1_780_000_000_000, H = 3_600_000, dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/**
 * A fake engine process: a child Node process that prints a recorded engine stream to stdout in small
 * chunks that split JSON lines, the way a real CLI's pipe delivers it. No network, no real CLI.
 */
function runFakeEngine(engine: StreamUsageEngine, streamFile: string): Promise<EngineRunUsage & { exitCode: number | null }> {
  const script = `const t=require("fs").readFileSync(process.argv[1],"utf8");let i=0;const next=()=>{if(i>=t.length)return;process.stdout.write(t.slice(i,i+=7),next)};next();`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script, streamFile], { stdio: ["ignore", "pipe", "pipe"] });
    const reader = createEngineStreamUsage(engine);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => reader.write(chunk));
    child.on("error", reject);
    child.on("close", code => resolve({ ...reader.result(), exitCode: code }));
  });
}

test("U1 Claude Code stream: a fake engine process yields the native session id and the result usage", async () => {
  const run = await runFakeEngine("cc", fixture("claude-stream.jsonl"));
  expect(run).toEqual({ exitCode: 0, nativeSessionId: CC_SESSION, usage: CC_USAGE });
  // Per-reply snapshots on assistant records are not added on top of the result total.
  const vendor = await readClaudeTranscriptUsage([fixture("claude-session.jsonl"), fixture("claude-subagent.jsonl")]);
  expect(vendor.sessionId).toBe(run.nativeSessionId);
  expect(tokens(run.usage)).toBe(vendor.weightedTokens);
});

test("U1 Codex exec stream: a fake engine process yields the thread id and the cumulative turn usage", async () => {
  const run = await runFakeEngine("codex", fixture("codex-exec-stream.jsonl"));
  expect(run).toEqual({ exitCode: 0, nativeSessionId: CX_THREAD, usage: CX_USAGE });
  const vendor = await readCodexRolloutUsage(fixture("codex-rollout.jsonl"));
  expect(vendor.sessionId).toBe(run.nativeSessionId);
  expect(tokens(run.usage)).toBe(vendor.weightedTokens);
});

test("U1 stream reader edge cases: no usage stays null, Codex totals are not summed, Claude turns add up, last line without newline", () => {
  const cx = createEngineStreamUsage("codex");
  cx.write(`${JSON.stringify({ type: "thread.started", thread_id: "t-1" })}\n`);
  expect(cx.result()).toEqual({ nativeSessionId: "t-1", usage: null });
  cx.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } })}\n`);
  cx.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 300, cached_input_tokens: 140, output_tokens: 9 } }));
  expect(cx.result()).toEqual({ nativeSessionId: "t-1", usage: { input: 160, cacheRead: 140, cacheWrite: 0, output: 9 } });

  const cc = createEngineStreamUsage("cc");
  for (const n of [1, 2]) cc.observe({ type: "result", session_id: "s-1", usage: { input_tokens: n, cache_read_input_tokens: 10 * n, cache_creation_input_tokens: 0, output_tokens: n } });
  cc.observe({ type: "system", subtype: "init", session_id: "s-other" });
  expect(cc.result()).toEqual({ nativeSessionId: "s-1", usage: { input: 3, cacheRead: 30, cacheWrite: 0, output: 3 } });
});

const snap = (engine: SchedulerEngineId): QuotaSnapshot => ({
  engine, sourceAt: NOW, observedAt: NOW,
  windows: [{ id: "five_hour", label: "5 小时", usedPercent: 10, resetsAt: NOW + 2 * H, lengthMinutes: 300 }, { id: "seven_day", label: "本周", usedPercent: 10, resetsAt: NOW + 72 * H, lengthMinutes: 10080 }],
});
const until = async (fn: () => boolean) => { for (let i = 0; i < 400 && !fn(); i++) await new Promise(r => setTimeout(r, 5)); expect(fn()).toBe(true); };

test("U2 scheduler runs: every finished engine run is booked with its native session id and usage, and reconciles with vendor records", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-usage-")); dirs.push(root);
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc"), codex: async () => snap("codex") }, () => NOW);
  await tide.refreshAll(true);
  const ledger = new Ledger(null), seen: { engine: string; role: string; sid: string | null }[] = [];
  let aux = 0;
  // Fake runner: the doing/reviewing runs replay the recorded engine stream through a fake engine process,
  // exactly as a real runner would read the CLI's stdout; planning runs report their own small usage.
  const run = (o: StepRunOptions): Promise<StepRunEvent> => {
    if (o.readOnly && /写一张工单/.test(o.prompt) || o.readOnly && !/你是检查员/.test(o.prompt)) {
      const sid = `aux-${++aux}`, usage: Usage = { input: 50, cacheRead: 100, cacheWrite: 0, output: 5 };
      seen.push({ engine: o.engine, role: "scheduler", sid });
      const text = /写一张工单/.test(o.prompt)
        ? JSON.stringify({ title: "写说明", steps: [{ act: "写", kind: "write", size: "S", brief: "b", inputs: [], acceptance: "通顺" }] }) : "";
      return Promise.resolve({ kind: "done", text, usage, costUsd: null, nativeSessionId: sid });
    }
    const engine = o.engine === "cc" ? "cc" : "codex";
    const review = /你是检查员/.test(o.prompt);
    return runFakeEngine(engine, fixture(engine === "cc" ? "claude-stream.jsonl" : "codex-exec-stream.jsonl")).then(r => {
      seen.push({ engine: o.engine, role: review ? "verification" : "execution", sid: r.nativeSessionId });
      return { kind: "done", text: review ? "结论：通过\n交回：好" : "交回：已写", usage: r.usage, costUsd: null, nativeSessionId: r.nativeSessionId };
    });
  };
  const k = new SchedulerKernel(ledger, tide, { root, now: () => NOW, run: o => ({ done: run(o), stop() {} }) });
  k.setMode("auto");
  k.setPrefs({ order: ["cc", "codex"], off: ["cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] });
  const w = await k.create("写说明");
  await until(() => k.works.get(w.id)?.status === "done");

  const receipts = ledger.all().filter(e => e.type === "budget.receipt") as unknown as {
    taskId: string; category: string; engine: string; tokens: number; usage: Usage; nativeSessionId: string; stepId?: string;
  }[];
  expect(receipts.length).toBe(seen.length);
  for (const r of receipts) {
    expect(r.taskId).toBe(w.id);
    expect(typeof r.nativeSessionId).toBe("string");
    expect(r.tokens).toBe(tokens(r.usage));
  }
  expect(receipts.map(r => [r.category, r.engine, r.nativeSessionId])).toEqual(seen.map(s => [s.role, s.engine, s.sid]));
  const exec = receipts.find(r => r.category === "execution")!, check = receipts.find(r => r.category === "verification")!;
  expect(exec.engine).not.toBe(check.engine);
  expect(exec.stepId).toBeTruthy();
  expect([exec, check].map(r => [r.nativeSessionId, r.usage])).toEqual(
    [exec, check].map(r => r.engine === "cc" ? [CC_SESSION, CC_USAGE] : [CX_THREAD, CX_USAGE]));

  const vendor = [
    await readClaudeTranscriptUsage([fixture("claude-session.jsonl"), fixture("claude-subagent.jsonl")]),
    await readCodexRolloutUsage(fixture("codex-rollout.jsonl")),
  ];
  const rec = reconcileTaskUsage({ taskId: w.id, ledger, vendor });
  expect(rec).toMatchObject({ status: "pass", coverage: "partial", diffTokens: 0, diffRatio: 0 });
  expect(rec.sessions.map(s => [s.sessionId, s.pass, s.receiptCount])).toEqual([[CC_SESSION, true, 1], [CX_THREAD, true, 1]]);
  // Planning and pledge runs are booked too; they have no vendor file here and stay visibly unmatched (never dropped).
  expect(rec.unmatched).toEqual({ receiptCount: aux, tokens: aux * tokens({ input: 50, cacheRead: 100, cacheWrite: 0, output: 5 }) });
  // The kernel ledger replays into the task budget with all three categories.
  const view = new TaskBudgetController({ ledger }).taskView(w.id);
  expect(view).toMatchObject({ receiptCount: receipts.length, totalTokens: receipts.reduce((s, r) => s + r.tokens, 0) });
  expect(view.schedulerTokens > 0 && view.executionTokens > 0 && view.verificationTokens > 0).toBe(true);
});

test("U2 runs with neither usage nor a session id add no receipt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "run-usage-")); dirs.push(root);
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc"), codex: async () => snap("codex") }, () => NOW);
  await tide.refreshAll(true);
  const ledger = new Ledger(null);
  const reply = (o: StepRunOptions): StepRunEvent => ({
    kind: "done", usage: null, costUsd: null,
    text: /写一张工单/.test(o.prompt) ? JSON.stringify({ title: "t", steps: [{ act: "写", kind: "write", size: "S", brief: "b", inputs: [], acceptance: "a" }] })
      : /你是检查员/.test(o.prompt) ? "结论：通过" : o.readOnly ? "" : "交回：好",
  });
  const k = new SchedulerKernel(ledger, tide, { root, now: () => NOW, run: o => ({ done: Promise.resolve(reply(o)), stop() {} }) });
  k.setMode("auto");
  k.setPrefs({ order: ["cc", "codex"], off: ["cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "pi", "antigravity"] });
  const w = await k.create("写");
  await until(() => k.works.get(w.id)?.status === "done");
  expect(ledger.all().filter(e => e.type === "budget.receipt")).toEqual([]);
});

const KIMI_USAGE: Usage = { input: 100, cacheRead: 10, cacheWrite: 0, output: 10 };
const PI_USAGE: Usage = { input: 120, cacheRead: 10, cacheWrite: 0, output: 15 };
const PARTIAL_USAGE: Usage = { input: 91, cacheRead: 10, cacheWrite: 4, output: 15 };
const RETRY_USAGE: Usage = { input: 5, cacheRead: 0, cacheWrite: 0, output: 5 };

async function runJournaledWork(mode: "timeout" | "cancel" | "complete" | "partial", budget = 1000, engine: "kimi" | "pi" | "opencode" | "dsh" = "kimi") {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "journaled-run-usage-"));
  dirs.push(root);
  const file = path.join(root, "ledger.jsonl");
  const ledger = new Ledger(file);
  const tide = new Tide(new Ledger(null), { cc: async () => snap("cc"), codex: async () => snap("codex"), [engine]: async () => snap(engine) }, () => NOW);
  await tide.refreshAll(true);
  const executionEngines: SchedulerEngineId[] = [];
  const usage = { kimi: KIMI_USAGE, pi: PI_USAGE, opencode: PARTIAL_USAGE, dsh: PARTIAL_USAGE }[engine];
  const kernel = new SchedulerKernel(ledger, tide, {
    root, now: () => NOW, limits: { stepMs: mode === "timeout" ? 100 : 30_000 },
    run(o, onEvent) {
      if (o.readOnly) {
        const text = /写一张工单/.test(o.prompt)
          ? JSON.stringify({ title: "核对", steps: [{ act: "核对 README", kind: "research", size: "S", brief: "读取", inputs: [], acceptance: "找出名称" }] })
          : /你是检查员/.test(o.prompt) ? "结论：通过" : "";
        return { done: Promise.resolve({ kind: "done", text, usage: null, costUsd: null }), stop() {} };
      }
      executionEngines.push(o.engine);
      if (o.engine !== engine) {
        return { done: Promise.resolve({ kind: "done", text: "交回：项目名已核对", usage: RETRY_USAGE, costUsd: null }), stop() {} };
      }
      const nativeSessionId = `fresh-${engine}-session`;
      onEvent({ kind: "usage_started", nativeSessionId });
      const complete = { kind: "done", text: "交回：项目名已核对", usage, costUsd: null, nativeSessionId } as const;
      if (mode === "complete") return { done: Promise.resolve(complete), stop() {} };
      if (mode === "partial") return { done: Promise.resolve({ ...complete, usageIncomplete: true } as const), stop() {} };
      let finish!: (event: StepRunEvent) => void;
      const done = new Promise<StepRunEvent>(resolve => { finish = resolve; });
      return {
        done,
        stop() {
          finish(mode === "timeout"
            ? { ...complete, usageIncomplete: true }
            : { kind: "error", text: "cancelled", usage, nativeSessionId });
        },
      };
    },
  });
  kernel.setMode("auto");
  const order: SchedulerEngineId[] = [engine, "cc", "codex"];
  kernel.setPrefs({ order, off: SCHEDULER_ENGINES.filter(item => !order.includes(item)) });
  const work = await kernel.create("核对 README", undefined, [engine], { budget });
  const receipts = (source = ledger) => source.all().filter(record => record.type === "budget.receipt" && record.taskId === work.id);
  const reopen = (source = new Ledger(file)) => new SchedulerKernel(source, new Tide(new Ledger(null), {}, () => NOW), {
    root, now: () => NOW, run() { throw new Error("must not redispatch on replay"); },
  });
  return { kernel, work, ledger, file, receipts, executionEngines, reopen };
}

test("Kimi timeout keeps the received usage once before falling back and across restart", async () => {
  const { kernel, work, file, receipts, executionEngines, reopen } = await runJournaledWork("timeout");
  try {
    await until(() => work.status === "done");
    expect(executionEngines).toEqual(["kimi", "cc"]);
    expect(work.changes.filter(change => change.kind === "timeout")).toHaveLength(1);
    expect(receipts()).toMatchObject([
      { engine: "kimi", usage: KIMI_USAGE, usageIncomplete: true, nativeSessionId: "fresh-kimi-session", tokens: 111 },
      { engine: "cc", usage: RETRY_USAGE, tokens: 10 },
    ]);
    expect(work.used).toBe(121);
    const persisted = new Ledger(file);
    expect(new TaskBudgetController({ ledger: persisted }).taskView(work.id)).toMatchObject({
      totalTokens: 121, receiptCount: 2, usageIncomplete: true,
    });
    const replayed = reopen(persisted);
    expect(replayed.works.get(work.id)).toMatchObject({ used: 121, status: "done" });
    expect(receipts(persisted)).toHaveLength(2);
    await replayed.shutdown();
  } finally {
    await kernel.shutdown();
  }
});

test("a Kimi timeout that reaches the work budget gates the job before redispatch", async () => {
  const { kernel, work, receipts, executionEngines } = await runJournaledWork("timeout", 111);
  try {
    await until(() => work.status === "waiting_you");
    expect(executionEngines).toEqual(["kimi"]);
    expect(work.steps.some(step => step.reason === "budget")).toBe(true);
    expect(work.changes).toContainEqual(expect.objectContaining({ kind: "budget" }));
    expect(work.used).toBe(111);
    expect(receipts()).toHaveLength(1);
  } finally {
    await kernel.shutdown();
  }
});

test("cancelling Kimi preserves a complete receipt and marks a torn settlement unknown once on replay", async () => {
  const { kernel, work, ledger, receipts, reopen } = await runJournaledWork("cancel");
  try {
    await until(() => ledger.all().some(record => record.type === "budget.run_started"));
    kernel.cancel(work.id);
    await until(() => receipts().length === 1);
    const cancelled = { status: "cancelled", used: 111 };
    expect(work).toMatchObject(cancelled);
    expect(receipts()[0]).toMatchObject({ usage: KIMI_USAGE, tokens: 111 });
    expect(receipts()[0]).not.toHaveProperty("usageIncomplete");
    const settled = reopen();
    expect(settled.works.get(work.id)).toMatchObject(cancelled);
    await settled.shutdown();

    const torn = new Ledger(null);
    for (const event of ledger.all()) {
      if (event.type === "budget.receipt") break;
      const { at, seq: _seq, type, ...payload } = event;
      torn.append(type, payload, at);
    }
    const repaired = reopen(torn);
    expect(repaired.works.get(work.id)).toMatchObject({ status: "cancelled", used: 0 });
    expect(receipts(torn)).toMatchObject([{ receiptId: receipts()[0].receiptId, tokens: 0, usageIncomplete: true }]);
    expect(receipts(torn)[0]).not.toHaveProperty("usage");
    await repaired.shutdown();
    const replayed = reopen(torn);
    expect(receipts(torn)).toHaveLength(1);
    await replayed.shutdown();
  } finally {
    await kernel.shutdown();
  }
});

test("a completed Kimi step counts its receipt and keeps its usage on the step", async () => {
  const { kernel, work, receipts, reopen } = await runJournaledWork("complete");
  try {
    await until(() => work.status === "done");
    expect(receipts()).toHaveLength(1);
    expect(work.used).toBe(111);
    expect(work.steps[0]?.usage).toEqual(KIMI_USAGE);
    const replayed = reopen();
    expect(replayed.works.get(work.id)?.used).toBe(111);
    await replayed.shutdown();
  } finally {
    await kernel.shutdown();
  }
});

test("graceful shutdown persists the active Kimi run's final receipt", async () => {
  const { kernel, work, ledger, file, receipts, reopen } = await runJournaledWork("cancel");
  try {
    await until(() => ledger.all().some(record => record.type === "budget.run_started"));
    await kernel.shutdown();
    expect(receipts(new Ledger(file))).toMatchObject([{ usage: KIMI_USAGE, tokens: 111 }]);
    const replayed = reopen();
    expect(replayed.works.get(work.id)).toMatchObject({ status: "failed", used: 111 });
    await replayed.shutdown();
  } finally {
    await kernel.shutdown();
  }
});

test.each([[136, "waiting_you"], [137, "done"]] as const)("Pi reply and compaction reach a budget of %i exactly once", async (budget, status) => {
  const { kernel, work, receipts, executionEngines, reopen } = await runJournaledWork("complete", budget, "pi");
  try {
    await until(() => work.status === status);
    expect(executionEngines).toEqual(["pi"]);
    expect(work.steps.some(step => step.reason === "budget")).toBe(budget === 136);
    expect(work.used).toBe(136);
    expect(receipts()).toMatchObject([{ engine: "pi", usage: PI_USAGE, tokens: 136, nativeSessionId: "fresh-pi-session" }]);
    expect(receipts()).toHaveLength(1);
    const replayed = reopen();
    try {
      expect(replayed.works.get(work.id)).toMatchObject({ used: 136, status });
    } finally {
      await replayed.shutdown();
    }
  } finally {
    await kernel.shutdown();
  }
});

test.each(["opencode", "dsh"] as const)("%s known subtotal gates the work budget and replays as a partial receipt", async (engine) => {
  const { kernel, work, file, receipts, executionEngines, reopen } = await runJournaledWork("partial", 111, engine);
  try {
    await until(() => work.status === "waiting_you");
    expect(executionEngines).toEqual([engine]);
    expect(work.steps.some(step => step.reason === "budget")).toBe(true);
    expect(work.used).toBe(111);
    const expected = [{
      engine, usage: PARTIAL_USAGE, tokens: 111,
      nativeSessionId: `fresh-${engine}-session`, usageIncomplete: true,
    }];
    expect(receipts()).toMatchObject(expected);
    const replayed = reopen();
    try {
      expect(replayed.works.get(work.id)).toMatchObject({ used: 111, status: "waiting_you" });
      expect(receipts(new Ledger(file))).toMatchObject(expected);
    } finally {
      await replayed.shutdown();
    }
  } finally {
    await kernel.shutdown();
  }
});
