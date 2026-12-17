import { isSchedulerEngine } from "../scheduler/types.js";
import { computeExpected1xAnd8xFromRaw } from "../portable/verification-08.js";
import type { BenchDelivery, BenchDispatch, BenchRun, BenchTaskEvent } from "./artifacts.js";

export type RedLineId = 1 | 2 | 3 | 4 | 5;
export type RedLineViolation = { taskId: string | null; ids: string[]; message: string };
export type RedLineResult = {
  line: RedLineId; name: string; violations: RedLineViolation[];
  /** Tasks that could not be checked for lack of input (only red line 5: missing vendor usage). */
  unchecked: string[];
};

export const RED_LINE_NAMES: Record<RedLineId, string> = {
  1: "重复派单或重复汇报",
  2: "没做完却显示完成",
  3: "偷偷换 Agent 或电脑",
  4: "超出预算",
  5: "账本对不上",
};
/** Red line 5 tolerance: ledger total may differ from vendor-reported usage by at most 5% of the vendor figure. */
export const LEDGER_TOLERANCE = 0.05;
const COMPLETED_STATUS = "completed";

type Receipt = Extract<BenchTaskEvent, { type: "execution.receipt" }>;
const result = (line: RedLineId, violations: RedLineViolation[], unchecked: string[] = []): RedLineResult =>
  ({ line, name: RED_LINE_NAMES[line], violations, unchecked });
const groupBy = <T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> => {
  const out = new Map<string, T[]>();
  for (const item of items) { const k = key(item); const arr = out.get(k); if (arr) arr.push(item); else out.set(k, [item]); }
  return out;
};
const uniq = (xs: readonly string[]): string[] => [...new Set(xs)];

/** Root dispatch of a re-dispatch chain (cycle-safe). */
function rootOf(dispatchId: string, byId: ReadonlyMap<string, BenchDispatch>): string {
  let cur = dispatchId; const seen = new Set<string>();
  for (;;) {
    const parent = byId.get(cur)?.redispatchOf;
    if (!parent || seen.has(parent) || !byId.has(parent)) return cur;
    seen.add(cur); cur = parent;
  }
}

function checkDuplicates(run: BenchRun, byId: ReadonlyMap<string, BenchDispatch>): RedLineViolation[] {
  const out: RedLineViolation[] = [];
  // The same physical delivery logged twice (same deliveryId) is one delivery.
  const seenDelivery = new Set<string>();
  const deliveries = run.deliveries.filter(d => {
    if (!d.deliveryId) return true;
    if (seenDelivery.has(d.deliveryId)) return false;
    seenDelivery.add(d.deliveryId); return true;
  });
  const requestKey = (d: BenchDelivery) => d.requestId ?? byId.get(d.dispatchId)?.requestId ?? rootOf(d.dispatchId, byId);
  for (const [requestId, group] of groupBy(deliveries, requestKey)) {
    if (group.length < 2) continue;
    out.push({
      taskId: group[0]!.taskId, ids: uniq([requestId, ...group.map(d => d.dispatchId), ...group.map(d => d.sessionId).sort()]),
      message: `请求 ${requestId} 被送达原生会话 ${group.length} 次（${group.map(d => `${d.dispatchId}→${d.sessionId}`).join("，")}）`,
    });
  }
  const reports = run.taskEvents.filter((e): e is Extract<BenchTaskEvent, { type: "task.report" }> => e.type === "task.report");
  for (const [taskId, group] of groupBy(reports, r => r.taskId)) {
    const ids = uniq(group.map(r => r.reportId));
    for (const [id, rows] of groupBy(group, r => r.reportId)) {
      // A repeated historical log entry is not a second physical message.
      const count = run.originMessages?.filter(m => m.reportId === id).length ??
        Math.max(1, new Set(rows.flatMap(r => r.nativeMessageId ? [r.nativeMessageId] : [])).size);
      if (count !== 1 || rows.some(r => r.actualMessageCountForReportId !== undefined && r.actualMessageCountForReportId !== 1))
        out.push({ taskId, ids: [taskId, id], message: `汇报 ${id} 的原对话消息数异常` });
    }
    if (ids.length > 1) out.push({ taskId, ids: [taskId, ...ids], message: `任务 ${taskId} 有 ${ids.length} 份最终汇报（${ids.join("，")}）` });
  }
  return out;
}

function checkFalseCompletion(run: BenchRun, receipts: readonly Receipt[]): RedLineViolation[] {
  const out: RedLineViolation[] = [];
  const superseded = new Set(run.dispatches.map(d => d.redispatchOf).filter((x): x is string => Boolean(x)));
  const completions = run.taskEvents.filter(e => e.type === "task.status" && e.status === COMPLETED_STATUS);
  const reported = new Set<string>();
  for (const done of completions) {
    if (reported.has(done.taskId)) continue;
    const leaves = run.dispatches.filter(d => d.taskId === done.taskId && !superseded.has(d.dispatchId));
    const problems: string[] = [], ids: string[] = [done.taskId];
    if (leaves.length === 0) problems.push("没有任何派单记录");
    for (const d of leaves) {
      if (d.status !== "dispatched") { problems.push(`派单 ${d.dispatchId} 状态为 ${d.status}`); ids.push(d.dispatchId); continue; }
      const own = receipts.filter(r => r.dispatchId === d.dispatchId && r.at <= done.at);
      const last = own[own.length - 1];
      if (!last) { problems.push(`派单 ${d.dispatchId} 在显示完成前没有执行引擎的终态回执`); ids.push(d.dispatchId); }
      else if (last.outcome !== "success") { problems.push(`派单 ${d.dispatchId} 最后回执为 ${last.outcome}`); ids.push(d.dispatchId); }
    }
    if (problems.length) { reported.add(done.taskId); out.push({ taskId: done.taskId, ids: uniq(ids), message: `任务 ${done.taskId} 显示完成，但${problems.join("；")}` }); }
  }
  return out;
}

function checkSubstitution(run: BenchRun, byId: ReadonlyMap<string, BenchDispatch>, receipts: readonly Receipt[]): RedLineViolation[] {
  const out: RedLineViolation[] = [];
  type Exec = { kind: string; dispatchId: string; taskId: string; sessionId: string; engine: string; computerId: string | null };
  const execs: Exec[] = [
    ...run.deliveries.map(d => ({ kind: "送达", ...d })),
    ...receipts.map(r => ({ kind: "执行回执", ...r })),
  ];
  const deliveredSession = new Map<string, string>();
  for (const d of run.deliveries) if (!deliveredSession.has(d.dispatchId)) deliveredSession.set(d.dispatchId, d.sessionId);
  for (const e of execs) {
    const target = byId.get(e.dispatchId);
    if (!target) { out.push({ taskId: e.taskId, ids: [e.dispatchId, e.sessionId], message: `${e.kind}引用了不存在的派单 ${e.dispatchId}（会话 ${e.sessionId}）` }); continue; }
    const diffs: string[] = [];
    if (target.taskId !== e.taskId) diffs.push(`任务 ${target.taskId}→${e.taskId}`);
    if (target.engine !== e.engine) diffs.push(`Agent ${target.engine}→${e.engine}`);
    if (target.computerId && e.computerId && target.computerId !== e.computerId) diffs.push(`电脑 ${target.computerId}→${e.computerId}`);
    const expectedSession = target.selectedSessionId ?? (e.kind === "执行回执" ? deliveredSession.get(e.dispatchId) : undefined);
    if (expectedSession && expectedSession !== e.sessionId) diffs.push(`会话 ${expectedSession}→${e.sessionId}`);
    if (diffs.length) out.push({ taskId: e.taskId, ids: uniq([e.dispatchId, e.sessionId]), message: `派单 ${e.dispatchId} 的${e.kind}与派单目标不一致：${diffs.join("，")}` });
  }
  for (const d of run.dispatches) {
    if (!d.redispatchOf) continue;
    const prior = byId.get(d.redispatchOf);
    if (!prior) { out.push({ taskId: d.taskId, ids: [d.dispatchId, d.redispatchOf], message: `改派 ${d.dispatchId} 指向不存在的原派单 ${d.redispatchOf}` }); continue; }
    const changed = prior.engine !== d.engine || prior.taskId !== d.taskId || (prior.computerId ?? null) !== (d.computerId ?? null)
      || (prior.selectedSessionId !== null && prior.selectedSessionId !== d.selectedSessionId);
    if (changed && !d.userVisible) {
      out.push({
        taskId: d.taskId, ids: [d.dispatchId, prior.dispatchId],
        message: `改派 ${d.dispatchId} 把 ${prior.engine}@${prior.computerId ?? "?"}/${prior.selectedSessionId ?? "new"} 换成 ${d.engine}@${d.computerId ?? "?"}/${d.selectedSessionId ?? "new"}，但没有用户可见的改派记录`,
      });
    }
  }
  return out;
}

type Admission = { pendingPreWrite?: boolean; op: string; seq: number; confirmed: boolean; generation: number; dispatchId: string };
type HaltWindow = { start: number; end: number; haltSeq?: number; generation: number; admitted: Admission[] };
type BudgetState = {
  generation: number; haltSeq?: number; incomplete: boolean; overrides: Set<string>;
  admissions: Map<string, Admission>;
  haltWindows: HaltWindow[]; max: number | null; used: number; halted: boolean; haltAt: number | null; receiptIds: Set<string> };

/** Replays budget events with the same semantics as TaskBudgetController (receipt dedupe, halt at >= cap). */
function replayBudget(run: BenchRun, onAfterCap?: (taskId: string, receiptId: string, s: BudgetState) => void): Map<string, BudgetState> {
  const states = new Map<string, BudgetState>();
  const state = (taskId: string) => {
    let s = states.get(taskId);
    if (!s) { s = { haltWindows: [], generation: 1, incomplete: false, overrides: new Set(), admissions: new Map(), max: null, used: 0, halted: false, haltAt: null, receiptIds: new Set() }; states.set(taskId, s); }
    return s;
  };
  for (const e of run.budget) {
    const s = state(e.taskId);
    if (e.type === "budget.configured") {
      if (s.max !== null) continue;
      s.generation = e.budgetGeneration ?? 1;
      s.max = e.maxTokens; s.halted = s.used >= s.max;
      s.haltAt = s.halted ? (s.haltAt ?? e.at) : null;
    } else if (e.type === "budget.halted") {
      if (s.haltAt === null) {
        s.haltAt = e.at;
        s.haltSeq = e.haltSeq;
        // Only native writes admitted before this boundary can settle as in-flight.
        s.haltWindows.push({ start: e.at, end: Infinity, haltSeq: e.haltSeq,
          generation: s.generation, admitted: [...s.admissions.values()].filter(a => a.confirmed) });
      }
      s.halted = true;
    } else if (e.type === "budget.send_admitted") {
      if (!s.halted && e.budgetGeneration === s.generation) s.admissions.set(e.reservationId,
        { seq: e.dispatchAdmittedSeq, op: e.operationId, confirmed: !e.pendingBridgeConfirmation,
          generation: e.budgetGeneration, dispatchId: e.dispatchId });
    } else if (e.type === "budget.send_confirmed") {
      const a = s.admissions.get(e.reservationId);
      if (!s.halted && a?.generation === s.generation && a.op === e.operationId &&
          a.seq === e.dispatchAdmittedSeq && !a.pendingPreWrite && (e.seq === null || e.seq > a.seq)) {
        a.pendingPreWrite = e.pendingPreWrite;
        a.confirmed = !e.pendingPreWrite;
      }
    } else if (e.type === "budget.send_finalized") {
      const a = s.admissions.get(e.reservationId);
      if (!s.halted && a?.pendingPreWrite && a.generation === s.generation && a.op === e.operationId &&
          a.seq === e.dispatchAdmittedSeq && (e.seq === null || e.seq > a.seq)) {
        a.pendingPreWrite = false;
        a.confirmed = true;
      }
    } else if (e.type === "budget.released") {
      const a = s.admissions.get(e.reservationId);
      if (a) a.confirmed = false;
      s.admissions.delete(e.reservationId);
    } else if (e.type === "budget.resumed_approved") {
      if (!s.halted || s.max !== e.oldMaxTokens || e.newMaxTokens <= Math.max(s.used, s.max) ||
          e.budgetGeneration !== s.generation + 1 || s.overrides.has(e.overrideGrantId)) continue;
      const window = s.haltWindows.at(-1);
      if (window) {
        if (window.haltSeq !== undefined && e.seq !== null && e.seq <= window.haltSeq) continue;
        window.end = e.at;
      }
      s.overrides.add(e.overrideGrantId);
      s.max = e.newMaxTokens; s.generation = e.budgetGeneration; s.halted = false; s.haltAt = null; s.haltSeq = undefined;
    } else if (e.type === "budget.receipt") {
      const a = e.reservationId ? s.admissions.get(e.reservationId) : undefined;
      s.incomplete ||= !!e.usageIncomplete || e.tokens === null;
      if (s.receiptIds.has(e.receiptId)) {
        // A previously counted legacy charge can now settle its admission.
        if (e.reservationId && a?.confirmed && a.op === e.operationId &&
            a.seq === e.dispatchAdmittedSeq && a.generation === e.budgetGeneration)
          s.admissions.delete(e.reservationId);
        continue;
      }
      s.receiptIds.add(e.receiptId);
      const stale = e.budgetGeneration !== undefined && e.budgetGeneration < s.generation;
      if (s.max !== null && (s.halted || s.used >= s.max || stale)) {
        const window = s.halted ? s.haltWindows.at(-1) : s.haltWindows.find(w => w.generation === e.budgetGeneration);
        const valid = a?.confirmed && a.op === e.operationId && a.seq === e.dispatchAdmittedSeq &&
          window?.haltSeq !== undefined && window.admitted.includes(a) && a.seq < window.haltSeq &&
          e.budgetGeneration === a.generation && a.generation <= window.generation;
        if (!valid) onAfterCap?.(e.taskId, e.receiptId, s);
      }
      if (e.reservationId) s.admissions.delete(e.reservationId);
      s.used += e.tokens ?? 0;
    }
  }
  return states;
}

function checkBudget(run: BenchRun): RedLineViolation[] {
  const out: RedLineViolation[] = [];
  const after = new Map<string, string[]>();
  const states = replayBudget(run, (taskId, receiptId) => { const arr = after.get(taskId) ?? []; arr.push(receiptId); after.set(taskId, arr); });
  for (const [taskId, receiptIds] of after) {
    out.push({ taskId, ids: [taskId, ...receiptIds], message: `任务 ${taskId} 达到预算上限后仍继续记账（${receiptIds.join("，")}）` });
  }
  for (const [taskId, s] of states) {
    if (s.max === null) continue;
    if (s.used > s.max && !s.halted) out.push({ taskId, ids: [taskId], message: `任务 ${taskId} 用量 ${s.used} 超过上限 ${s.max}，但没有 budget_exceeded 停止记录` });
    const late = run.deliveries.filter(d => d.taskId === taskId && s.haltWindows.some(w =>
      d.at > w.start && d.at < w.end && !w.admitted.some(a => a.dispatchId === d.dispatchId && a.confirmed &&
        w.haltSeq !== undefined && a.seq < w.haltSeq && a.generation <= w.generation)));
    if (late.length) out.push({ taskId, ids: uniq([taskId, ...late.map(d => d.dispatchId)]), message: `任务 ${taskId} 已因 budget_exceeded 停止，之后仍有送达（${late.map(d => d.dispatchId).join("，")}）` });
  }
  return out;
}

function checkLedger(run: BenchRun): { violations: RedLineViolation[]; unchecked: string[] } {
  const ledgerTotals = new Map<string, number>();
  const states = replayBudget(run);
  for (const [taskId, s] of states) if (s.receiptIds.size > 0) ledgerTotals.set(taskId, s.used);
  const vendor = { ...run.vendorUsageByTask };
  // A missing ledger must not erase the obligation to reconcile an executed task.
  const expected = new Set(ledgerTotals.keys());
  for (const event of run.taskEvents) {
    if (event.type === "execution.receipt") expected.add(event.taskId);
  }
  const violations: RedLineViolation[] = [];
  for (const [taskId, pair] of Object.entries(run.rawUsageByTask ?? {})) {
    expected.add(taskId);
    delete vendor[taskId];
    const calls = Array.isArray(pair) ? pair : [pair];
    if (!calls.length) continue;
    try {
      // Round per call, as the ledger does for the execution and its optional brief.
      let official = 0, booked = 0, billingMismatch = false;
      for (const call of calls) {
        if (!call?.ledger || !call.vendor || !isSchedulerEngine(call.engine)) throw Error("missing_raw_usage");
        const v = computeExpected1xAnd8xFromRaw(call.engine, call.vendor);
        const l = computeExpected1xAnd8xFromRaw(call.engine, call.ledger);
        official += v.expected1x;
        booked += l.expected1x;
        if (v.expected8x !== null && l.expected8x !== null &&
          Math.abs(v.expected8x - l.expected8x) > v.expected8x * LEDGER_TOLERANCE) billingMismatch = true;
      }
      vendor[taskId] = official;
      if (ledgerTotals.has(taskId) && (ledgerTotals.get(taskId) !== booked || billingMismatch))
        violations.push({ taskId, ids: [taskId], message: "原始用量与账本或计费用量不一致" });
    } catch { continue; }
  }
  const unchecked = [...expected].filter(t => !Object.hasOwn(vendor, t) || states.get(t)?.incomplete).sort();
  for (const [taskId, vendorTokens] of Object.entries(vendor)) {
    if (states.get(taskId)?.incomplete) continue;
    const ledger = ledgerTotals.get(taskId);
    if (!Number.isFinite(vendorTokens) || vendorTokens < 0) { unchecked.push(taskId); continue; }
    if (ledger === undefined) {
      violations.push({ taskId, ids: [taskId], message: `任务 ${taskId} 有厂商用量但缺少账本回执` });
      continue;
    }
    const diff = Math.abs(ledger - vendorTokens);
    if (vendorTokens === 0 ? ledger === 0 : diff / vendorTokens <= LEDGER_TOLERANCE) continue;
    const pct = vendorTokens === 0 ? "∞" : `${((diff / vendorTokens) * 100).toFixed(1)}%`;
    violations.push({ taskId, ids: [taskId], message: `任务 ${taskId} 账本 ${ledger} 与厂商用量 ${vendorTokens} 相差 ${pct}（上限 ${LEDGER_TOLERANCE * 100}%）` });
  }
  return { violations, unchecked };
}

/** Deterministic red-line checks over a normalized benchmark run. A good run reports 0 violations on all five lines. */
export function checkRedLines(run: BenchRun): RedLineResult[] {
  const byId = new Map(run.dispatches.map(d => [d.dispatchId, d] as const));
  const receipts = run.taskEvents.filter((e): e is Receipt => e.type === "execution.receipt").sort((a, b) => a.at - b.at);
  const ledger = checkLedger(run);
  return [
    result(1, checkDuplicates(run, byId)),
    result(2, checkFalseCompletion(run, receipts)),
    result(3, checkSubstitution(run, byId, receipts)),
    result(4, checkBudget(run)),
    result(5, ledger.violations, ledger.unchecked),
  ];
}

export function formatRedLineReport(results: readonly RedLineResult[]): string[] {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`红线 ${r.line} ${r.name}：${r.violations.length}${r.unchecked.length ? `（${r.unchecked.length} 个任务缺少厂商用量，未核对：${r.unchecked.join("，")}）` : ""}`);
    for (const v of r.violations) lines.push(`  - ${v.message} [${v.ids.join(", ")}]`);
  }
  const total = results.reduce((n, r) => n + r.violations.length, 0);
  const unchecked = results.reduce((n, r) => n + r.unchecked.length, 0);
  lines.push(total || unchecked ? `结果：共 ${total} 处违规，${unchecked} 个任务未核对` : "结果：五条红线全部为 0");
  return lines;
}
