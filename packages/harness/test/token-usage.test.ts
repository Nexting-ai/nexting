import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import {
  createEngineStreamUsage, budgetStopMessage, claudeRateLimitWindows, codexRateLimitWindows, Ledger, observeStepEvent, parseClaudeTranscriptUsage,
  parseCodexRolloutUsage, quotaSnapshotFromEvent, readClaudeTranscriptUsage, readCodexRolloutUsage, reconcileTaskUsage,
  TaskBudgetController, tokens, unsupportedUsage, type Usage,
} from "../src/index.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "usage");
const fixture = (name: string) => path.join(FIXTURES, name);
const CC_SESSION = "00000000-0000-4000-8000-00000000cc01";
const CX_THREAD = "00000000-0000-4000-8000-0000000c0d01";
const T0 = 1_780_000_000_000, tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

function ledgerFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-token-usage-"));
  tmpDirs.push(dir);
  return path.join(dir, "ledger.jsonl");
}
const u = (input: number, cacheRead: number, cacheWrite: number, output: number): Usage => ({ input, cacheRead, cacheWrite, output });

// Per-reply usage the runner would have received for the Claude fixture (main transcript + subagent).
const CC_REPLIES = [u(3, 10_000, 2_000, 120), u(5, 12_000, 300, 250), u(2, 12_300, 0, 80), u(10, 0, 1_500, 60)];
// Per-turn usage for the Codex fixture (input excludes cached, as the runners record it).
const CX_TURNS = [u(600, 400, 0, 50), u(200, 1_400, 0, 80), u(300, 1_400, 0, 70)];

test("C1 budget stop: a 1,000-token cap halts the task, the ledger states why, and the user sees a Chinese sentence", () => {
  const file = ledgerFile();
  const ctrl = new TaskBudgetController({ ledger: new Ledger(file), now: () => T0 });
  ctrl.configureTask("t_low", 1_000);
  const steps = [400, 500, 300].map((n, i) => ctrl.recordReceipt({ receiptId: `r${i}`, taskId: "t_low", tokens: n }).ledger);
  expect(steps.map(v => v.halted)).toEqual([false, false, true]);
  expect(steps[2]).toMatchObject({ totalTokens: 1_200, maxTokens: 1_000, haltReason: "budget_exceeded" });
  expect(ctrl.canDispatch("t_low")).toMatchObject({ allowed: false, reason: "budget_exceeded" });

  const halted = new Ledger(file).all().filter(e => e.type === "budget.halted");
  expect(halted).toHaveLength(1);
  expect(halted[0]).toMatchObject({ taskId: "t_low", reason: "budget_exceeded", trigger: "receipt", usedTokens: 1_200, maxTokens: 1_000 });
  expect(halted[0]!.message).toBe("这件任务已用 1,200 Token，超过上限 1,000，已停下。");
  expect(ctrl.stopMessage("t_low")).toBe("这件任务已用 1,200 Token，超过上限 1,000，已停下。");
  expect(new TaskBudgetController({ ledger: new Ledger(file) }).stopMessage("t_low")).toBe(halted[0]!.message);
});

test("C1 budget stop: pre-dispatch admission refuses an estimate larger than the remaining budget", () => {
  const ledger = new Ledger(null);
  const ctrl = new TaskBudgetController({ ledger, now: () => T0 });
  ctrl.configureTask("t_admit", 1_000);
  ctrl.recordReceipt({ receiptId: "plan", taskId: "t_admit", category: "scheduler", tokens: 600 });
  expect(ctrl.canDispatch("t_admit", 300)).toMatchObject({ allowed: true, remainingTokens: 400 });
  expect(ctrl.canDispatch("t_admit", 500)).toEqual({ allowed: false, reason: "budget_exceeded", remainingTokens: 400, maxTokens: 1_000, usedTokens: 600 });
  const halted = ledger.all().find(e => e.type === "budget.halted")!;
  expect(halted).toMatchObject({ trigger: "admission", usedTokens: 600, maxTokens: 1_000, estimatedTokens: 500 });
  expect(halted.message).toBe("这件任务已用 600 Token，下一步预计还要 500，超过剩余的 400（上限 1,000），已停下，没有派出。");
  expect(ctrl.stopMessage("t_admit")).toBe(halted.message);
  expect(new TaskBudgetController({ ledger }).stopMessage("t_admit")).toBe(halted.message);
  expect(budgetStopMessage({ usedTokens: 1_000, maxTokens: 1_000 })).toBe("这件任务已用 1,000 Token，达到上限 1,000，已停下。");
});

test("C2 last known value: read failure and offline keep the previous value, its time and the reason, also after restart", async () => {
  const file = ledgerFile();
  let now = T0;
  const ctrl = new TaskBudgetController({ ledger: new Ledger(file), now: () => now });
  expect(ctrl.quotaState("codex")).toMatchObject({ status: "unknown", lastValidQuota: null });

  const fresh = observeStepEvent(ctrl, "codex", { kind: "quota", windows: [{ id: "seven_day", usedPercent: 37, resetsAt: T0 + 86_400_000, rejected: false }] }, T0)!;
  expect(fresh).toMatchObject({ status: "fresh", stale: false, observedAt: T0, capturedAt: T0 });

  now = T0 + 60_000;
  const failed = await ctrl.refreshQuota("codex", async () => { throw new Error("quota_read_timeout"); });
  now = T0 + 120_000;
  const offline = ctrl.recordQuotaFailure("codex", "offline");
  for (const [state, reason] of [[failed, "quota_read_timeout"], [offline, "offline"]] as const) {
    expect(state).toMatchObject({ status: "stale", stale: true, staleReason: reason, observedAt: T0, capturedAt: T0 });
    expect(state.lastValidQuota?.windows).toEqual([{ id: "seven_day", label: "本周", usedPercent: 37, resetsAt: T0 + 86_400_000, lengthMinutes: 10_080 }]);
  }
  // An empty or error snapshot is a failure too, never a reset to 0.
  ctrl.observeQuota("codex", { engine: "codex", windows: [], sourceAt: null, observedAt: T0 + 130_000 });
  expect(ctrl.quotaState("codex").lastValidQuota?.windows[0]?.usedPercent).toBe(37);

  const restarted = new TaskBudgetController({ ledger: new Ledger(file), now: () => T0 + 999_000 }).quotaState("codex");
  expect(restarted).toMatchObject({ status: "stale", stale: true, staleReason: "empty_quota_windows", observedAt: T0, capturedAt: T0 });
  expect(restarted.lastValidQuota?.windows[0]?.usedPercent).toBe(37);
});

test("the budget read model keeps balance units and clears a replaced account on replay", async () => {
  const ledger = new Ledger(null);
  const ctrl = new TaskBudgetController({ ledger, now: () => T0 });
  const first = "a".repeat(64), second = "b".repeat(64);
  const pending = { engine: "dsh" as const, windows: [], observedAt: T0, sourceAt: null, error: "offline" };
  expect(ctrl.observeQuota("dsh", {
    engine: "dsh", windows: [], balances: [{ currency: "CNY", amount: "0.00" }],
    sourceAt: T0, observedAt: T0, accountScope: first,
  })).toMatchObject({ status: "fresh", lastValidQuota: { balances: [{ currency: "CNY", amount: "0.00" }] } });
  expect(ctrl.observeQuota("dsh", { ...pending, accountScope: first })).toMatchObject({
    status: "stale", lastValidQuota: { balances: [{ currency: "CNY", amount: "0.00" }] },
  });
  expect(ctrl.observeQuota("dsh", { ...pending, accountScope: second })).toMatchObject({
    status: "unknown", lastValidQuota: null, staleReason: "offline",
  });
  const restored = new TaskBudgetController({ ledger, now: () => T0 }).quotaState("dsh");
  expect(restored).toMatchObject({ status: "unknown", lastValidQuota: null, staleReason: "offline" });
});

test("C3 unsupported: engines without vendor quota or usage data are reported as unsupported, never 0", () => {
  const ctrl = new TaskBudgetController({ now: () => T0 });
  for (const engine of ["cursor", "grok", "opencode", "pi"] as const) {
    const state = ctrl.quotaState(engine);
    expect(state).toMatchObject({ status: "unsupported", staleReason: "vendor_reports_no_quota", lastValidQuota: null });
    ctrl.recordQuotaFailure(engine, "no_source");
    expect(ctrl.quotaState(engine).status).toBe("unsupported");
  }
  expect(ctrl.quotaState("cc").status).toBe("unknown");
  expect(new TaskBudgetController({ quotaReportingEngines: ["cursor"] }).quotaState("cursor").status).toBe("unknown");

  const ledger = new Ledger(null), budget = new TaskBudgetController({ ledger });
  budget.recordReceipt({ receiptId: "x1", taskId: "t_cursor", engine: "cursor", nativeSessionId: "cursor-chat-1", tokens: 900 });
  const rec = reconcileTaskUsage({ taskId: "t_cursor", ledger, vendor: [unsupportedUsage("cursor", "cursor-chat-1")] });
  expect(rec).toMatchObject({ status: "unsupported", coverage: "none", diffRatio: null, sessions: [] });
  expect(rec.unsupported).toEqual([{ engine: "cursor", sessionId: "cursor-chat-1", unsupported: true, reason: "vendor_reports_no_usage" }]);
});

test("C4 Claude Code transcript usage: one count per reply across streaming chunks, content blocks, subagents and forks", async () => {
  const main = fs.readFileSync(fixture("claude-session.jsonl"), "utf8"), sub = fs.readFileSync(fixture("claude-subagent.jsonl"), "utf8");
  const report = await readClaudeTranscriptUsage([fixture("claude-session.jsonl"), fixture("claude-subagent.jsonl")]);
  expect(report).toMatchObject({ engine: "cc", sessionId: CC_SESSION, turns: 4, duplicatesSkipped: 2, usage: u(20, 34_300, 3_800, 510), rawTokens: 38_630 });
  expect(report.weightedTokens).toBe(7_760);
  expect(report.weightedTokens).toBe(CC_REPLIES.reduce((s, x) => s + tokens(x), 0));
  // A forked copy of the same transcript adds nothing; a time window narrows to one task.
  expect(parseClaudeTranscriptUsage([main, sub, main]).weightedTokens).toBe(7_760);
  const window = parseClaudeTranscriptUsage([main, sub], { since: Date.parse("2026-12-01T10:00:04.000Z"), until: Date.parse("2026-12-01T10:00:06.000Z") });
  expect(window).toMatchObject({ turns: 2, usage: u(15, 12_000, 1_800, 310) });
});

test("C4 Codex rollout usage: increments of cumulative totals, repeats and empty events add nothing", async () => {
  const report = await readCodexRolloutUsage(fixture("codex-rollout.jsonl"));
  expect(report).toMatchObject({ engine: "codex", sessionId: CX_THREAD, turns: 3, duplicatesSkipped: 1, usage: u(1_100, 3_200, 0, 200), rawTokens: 4_500 });
  expect(report.weightedTokens).toBe(CX_TURNS.reduce((s, x) => s + tokens(x), 0));
  const text = fs.readFileSync(fixture("codex-rollout.jsonl"), "utf8");
  // Resumed thread: earlier events become the baseline.
  expect(parseCodexRolloutUsage(text, { since: Date.parse("2026-12-02T08:00:05.000Z") })).toMatchObject({ turns: 2, usage: u(500, 2_800, 0, 150) });
  // A total that goes down starts a new lineage; only that event's last usage is added.
  const rewound = `${text}${JSON.stringify({ timestamp: "2026-12-02T08:00:12.000Z", type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: 4_000, cached_input_tokens: 3_000, output_tokens: 190, total_tokens: 4_190 },
    last_token_usage: { input_tokens: 500, cached_input_tokens: 300, output_tokens: 40, total_tokens: 540 } } } })}\n`;
  expect(parseCodexRolloutUsage(rewound).usage).toEqual(u(1_300, 3_500, 0, 240));
});

test("C4 reconciliation: ledger receipts match vendor usage within 5% per task; a >5% mismatch fails", async () => {
  const ledger = new Ledger(ledgerFile());
  const ctrl = new TaskBudgetController({ ledger, now: () => T0 });
  CC_REPLIES.forEach((usage, i) => ctrl.recordReceipt({ receiptId: `cc${i}`, taskId: "t_cc", engine: "cc", usage, nativeSessionId: CC_SESSION }));
  CX_TURNS.forEach((usage, i) => ctrl.recordReceipt({ receiptId: `cx${i}`, taskId: "t_mix", engine: "codex", usage, nativeSessionId: CX_THREAD }));
  ctrl.recordReceipt({ receiptId: "cc-in-mix", taskId: "t_mix", engine: "cc", usage: CC_REPLIES[0], nativeSessionId: CC_SESSION, category: "verification" });

  const cc = await readClaudeTranscriptUsage([fixture("claude-session.jsonl"), fixture("claude-subagent.jsonl")]);
  const cx = await readCodexRolloutUsage(fixture("codex-rollout.jsonl"));
  const exact = reconcileTaskUsage({ taskId: "t_cc", ledger, vendor: [cc] });
  expect(exact).toMatchObject({ status: "pass", coverage: "full", ledgerTokens: 7_760, vendorTokens: 7_760, diffTokens: 0, diffRatio: 0 });

  const vendorMismatch = await readClaudeTranscriptUsage([fixture("claude-session-mismatch.jsonl"), fixture("claude-subagent.jsonl")]);
  const missed = reconcileTaskUsage({ taskId: "t_cc", ledger, vendor: [vendorMismatch] });
  expect(missed).toMatchObject({ status: "fail", ledgerTokens: 7_760, vendorTokens: 10_082, diffTokens: -2_322 });
  expect(missed.diffRatio!).toBeGreaterThan(0.05);
  expect(missed.sessions[0]!.pass).toBe(false);

  const mixed = reconcileTaskUsage({ taskId: "t_mix", ledger: ledger.all(), vendor: [cx] });
  expect(mixed).toMatchObject({ status: "pass", coverage: "partial", ledgerTokens: cx.weightedTokens, unmatched: { receiptCount: 1 } });

  // Within tolerance: ledger 2.6% under the vendor still passes.
  const near = new Ledger(null), nearCtrl = new TaskBudgetController({ ledger: near });
  nearCtrl.recordReceipt({ receiptId: "n1", taskId: "t_near", engine: "cc", tokens: 7_560, nativeSessionId: CC_SESSION });
  expect(reconcileTaskUsage({ taskId: "t_near", ledger: near, vendor: [cc] })).toMatchObject({ status: "pass", diffTokens: -200 });
});

test("C5 overhead counted: execution, scheduler and verification are separate and the total includes all three", () => {
  const file = ledgerFile();
  const ctrl = new TaskBudgetController({ ledger: new Ledger(file), now: () => T0 });
  ctrl.configureTask("t_dispatch", 50_000);
  ctrl.recordReceipt({ receiptId: "plan", taskId: "t_dispatch", category: "scheduler", engine: "cc", usage: u(800, 0, 0, 200) });
  ctrl.recordReceipt({ receiptId: "step1", taskId: "t_dispatch", category: "execution", engine: "codex", usage: u(3_000, 10_000, 0, 1_000), nativeSessionId: CX_THREAD });
  ctrl.recordReceipt({ receiptId: "check", taskId: "t_dispatch", category: "verification", engine: "cc", tokens: 600 });
  ctrl.recordReceipt({ receiptId: "step1", taskId: "t_dispatch", category: "execution", tokens: 99_999 });
  const expected = { executionTokens: 5_000, schedulerTokens: 1_000, verificationTokens: 600, totalTokens: 6_600, remainingTokens: 43_400, receiptCount: 3 };
  expect(ctrl.taskView("t_dispatch")).toMatchObject(expected);
  const receipts = new Ledger(file).all().filter(e => e.type === "budget.receipt");
  expect(receipts.map(e => [e.category, e.tokens])).toEqual([["scheduler", 1_000], ["execution", 5_000], ["verification", 600]]);
  expect(receipts[1]).toMatchObject({ usage: u(3_000, 10_000, 0, 1_000), nativeSessionId: CX_THREAD });
  expect(new TaskBudgetController({ ledger: new Ledger(file) }).taskView("t_dispatch")).toMatchObject(expected);
});

test("C7 no separate polling: quota and usage change only on reply events; no timers or requests are started", async () => {
  const fetchSpy = vi.fn(async () => { throw new Error("unexpected fetch"); });
  vi.stubGlobal("fetch", fetchSpy);
  const timers = [vi.spyOn(globalThis, "setTimeout"), vi.spyOn(globalThis, "setInterval"), vi.spyOn(globalThis, "setImmediate")];
  const file = ledgerFile();
  const ctrl = new TaskBudgetController({ ledger: new Ledger(file), now: () => T0 });
  ctrl.configureTask("t_quiet", 10_000);
  expect(ctrl.quotaState("cc").status).toBe("unknown");

  const claudeEvent = { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: 0.42, resetsAt: Math.floor((T0 + 3_600_000) / 1000), status: "allowed" },
    seven_day: { utilization: 0.1, resetsAt: Math.floor((T0 + 86_400_000) / 1000), status: "allowed" } } } };
  observeStepEvent(ctrl, "cc", { kind: "quota", windows: claudeRateLimitWindows(claudeEvent) }, T0);
  ctrl.recordReceipt({ receiptId: "reply1", taskId: "t_quiet", engine: "cc", usage: u(100, 0, 0, 50), nativeSessionId: CC_SESSION });
  const codexLine = fs.readFileSync(fixture("codex-rollout.jsonl"), "utf8").split("\n").find(l => l.includes("\"total_tokens\":4500"))!;
  ctrl.observeQuota("codex", quotaSnapshotFromEvent("codex", codexRateLimitWindows(JSON.parse(codexLine)), T0));
  expect(observeStepEvent(ctrl, "cc", { kind: "text", text: "hi" }, T0)).toBeNull();
  ctrl.canDispatch("t_quiet", 100);
  reconcileTaskUsage({ taskId: "t_quiet", ledger: new Ledger(file), vendor: [parseClaudeTranscriptUsage(fs.readFileSync(fixture("claude-session.jsonl"), "utf8"))] });

  expect(ctrl.quotaState("cc")).toMatchObject({ status: "fresh" });
  expect(ctrl.quotaState("cc").lastValidQuota?.windows.map(w => [w.id, Math.round(w.usedPercent!), w.lengthMinutes])).toEqual([["five_hour", 42, 300], ["seven_day", 10, 10_080]]);
  expect(ctrl.quotaState("codex").lastValidQuota?.windows.map(w => [w.id, w.usedPercent])).toEqual([["seven_day", 14]]);
  expect(fetchSpy).not.toHaveBeenCalled();
  for (const spy of timers) expect(spy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

test.each(["input", "output", "cache"])("rollout preserves absent cumulative counters across partial %s", stage => {
  const records = [{ input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
    stage === "output" ? { output_tokens: 15 } : { input_tokens: 150 },
    { input_tokens: 200, cached_input_tokens: stage === "cache" ? 80 : 0, output_tokens: 20 }];
  const report = parseCodexRolloutUsage(records.map(total_token_usage => JSON.stringify({
    type: "event_msg", payload: { type: "token_count", info: { total_token_usage } },
  })).join("\n"));
  expect(report.rawTokens).toBe(220);
  expect(report.usage).toEqual(stage === "cache" ? u(120, 80, 0, 20) : u(200, 0, 0, 20));
});

test.each(["partial", "empty"])("Claude stream and transcript flag %s usage", stage => {
  const usage = stage === "partial" ? { input_tokens: 50 } : {};
  const stream = createEngineStreamUsage("cc");
  stream.observe({ type: "result", usage });
  expect(stream.result()).toMatchObject({ usageIncomplete: true, usage: stage === "empty" ? null : u(50, 0, 0, 0) });
  expect(parseClaudeTranscriptUsage(JSON.stringify({ type: "assistant", sessionId: "s", message: { id: "m", usage } })))
    .toMatchObject({ usageIncomplete: true, turns: stage === "empty" ? 0 : 1, rawTokens: stage === "empty" ? 0 : 50 });
});

test.each(["vendor", "ledger", "null", "both"])("incomplete reconciliation cannot pass: %s", stage => {
  const ledger = new Ledger(null);
  ledger.append("budget.receipt", { taskId: "task", receiptId: "r", nativeSessionId: "s", tokens: stage === "null" ? null : 50,
    usageIncomplete: stage === "ledger" || stage === "both" });
  const vendor = parseCodexRolloutUsage(JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: stage === "null" ? 0 : 50, ...(["ledger", "null"].includes(stage) ? { output_tokens: 0 } : {}) },
  } } }));
  const result = reconcileTaskUsage({ taskId: "task", ledger, vendor: [{ ...vendor, sessionId: "s" }] });
  expect(result.status).not.toBe("pass");
  expect(result.coverage).not.toBe("full");
  expect(result.unsupported.map(s => s.sessionId)).toContain("s");
});

test.each(["last-only", "rollback", "refresh"])("rollout without a trustworthy increment: %s", stage => {
  const usage = { input_tokens: 100, output_tokens: 10 };
  const info = stage === "rollback" ? [{ total_token_usage: usage }, { total_token_usage: { input_tokens: 30, output_tokens: 3 } }]
    : stage === "last-only" ? [{ last_token_usage: usage }] : [{}];
  const report = parseCodexRolloutUsage(info.map(value => JSON.stringify({ type: "event_msg", payload: {
    type: "token_count", info: value, rate_limits: {},
  } })).join("\n"));
  if (stage === "refresh") {
    expect(report.usageIncomplete).toBeUndefined();
    return;
  }
  const ledger = new Ledger(null);
  ledger.append("budget.receipt", { taskId: "t", nativeSessionId: "s", receiptId: "r", tokens: report.weightedTokens });
  if (stage === "rollback") {
    expect(report.currentThreadUsage).toEqual(u(30, 0, 0, 3));
    expect(report.usage).toEqual(u(100, 0, 0, 10));
  }
  const rec = reconcileTaskUsage({ taskId: "t", ledger, vendor: [{ ...report, sessionId: "s" }] });
  expect(rec.status).not.toBe("pass");
  expect(report.usageIncomplete).toBe(true);
});

test.each([{input_tokens:20}, {output_tokens:2}, {cached_input_tokens:1}, {cache_write_input_tokens:1}])(
  "partial counter rollback blocks reconciliation: %j", partial => {
    const report = parseCodexRolloutUsage([{input_tokens:100,output_tokens:10,cached_input_tokens:10,cache_write_input_tokens:5}, partial]
      .map(total_token_usage => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage } } })).join("\n"));
    const ledger = new Ledger(null);
    ledger.append("budget.receipt", { taskId: "t", nativeSessionId: "s", receiptId: "r", tokens: report.weightedTokens });
    const result = reconcileTaskUsage({ taskId: "t", ledger, vendor: [{ ...report, sessionId: "s" }] });
    expect(result.status).not.toBe("pass");
    expect(result.coverage).not.toBe("full");
    expect(report.usageIncomplete).toBe(true);
    expect(report.duplicatesSkipped).toBe(0);
    expect(report.rawTokens).toBe(115);
  });

test.each([{cached_input_tokens:1}, {cache_write_input_tokens:1}, {output_tokens:5,input_tokens:110}])(
  "unexplained cache counter decrease fails reconciliation: %j", change => {
    const first = {input_tokens:100, output_tokens:10, cached_input_tokens:10, cache_write_input_tokens:5};
    const report = parseCodexRolloutUsage([first, {...first, ...change}].map(total_token_usage =>
      JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: {total_token_usage} } })).join("\n"));
    expect(report.duplicatesSkipped).toBe(0);
    expect(report.usageIncomplete).toBe(true);
    const ledger = new Ledger(null);
    ledger.append("budget.receipt", { taskId: "t", nativeSessionId: "s", receiptId: "r", tokens: report.weightedTokens });
    const result = reconcileTaskUsage({ taskId: "t", ledger, vendor: [{ ...report, sessionId: "s" }] });
    expect(result.status).not.toBe("pass");
    expect(result.coverage).not.toBe("full");
  });

test.each([false, true])("rollback creates a fresh cache baseline for the next lineage, partial=%s", partial => {
  const report = parseCodexRolloutUsage([
    { total_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 80, cache_write_input_tokens: 5 } },
    { total_token_usage: partial ? { input_tokens: 20 } : { input_tokens: 20, output_tokens: 2 }, last_token_usage: { input_tokens: 5, output_tokens: 1 } },
    { total_token_usage: { input_tokens: 120, output_tokens: 12, cached_input_tokens: 60, cache_write_input_tokens: 3 } },
  ].map(info => JSON.stringify({ type: "event_msg", payload: { type: "token_count", info } })).join("\n"));
  expect(report.usage).toEqual(partial ? u(60, 140, 8, 22) : u(65, 140, 8, 21));
  expect(report.usageIncomplete).toBe(partial ? true : undefined);
  expect(report.currentThreadUsage).toEqual(u(60, 60, 3, 12));
});

test.each([true, false])("rollback distinguishes a partial baseline from missing turn usage: %s", partial => {
  const records = [{ input_tokens:1000, output_tokens:100 },
    partial ? { output_tokens:50 } : { input_tokens:900, output_tokens:50 }];
  const report = parseCodexRolloutUsage(records.map(total_token_usage =>
    JSON.stringify({ type:"event_msg", payload:{ type:"token_count", info:{ total_token_usage } } })).join("\n"));
  expect(report.usageIncomplete).toBe(true);
  expect(report.currentThreadUsageIncomplete).toBe(partial ? true : undefined);
});
