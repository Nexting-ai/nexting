// Legacy routing allows quota reconfiguration. It cannot authorize atomic handoff writes.
import { LIMITS, tokens } from "./scheduler/kernel.js";
import type { Ledger } from "./scheduler/ledger.js";
import { validAccountScope, validBalances } from "./scheduler/tide.js";
import type { QuotaSnapshot, QuotaSource, QuotaWindow, SchedulerEngineId, Usage } from "./scheduler/types.js";

export type TokenCategory = "execution" | "scheduler" | "verification";
export type TokenReceiptInput = {
  receiptId: string; taskId: string; category?: TokenCategory; usage?: Usage | null;
  tokens?: number; engine?: SchedulerEngineId; stepId?: string; at?: number;
  /** Native session (Claude Code session id, Codex thread id) that produced this usage; enables vendor reconciliation. */
  nativeSessionId?: string;
  usageIncomplete?: true;
};

export type TaskLedgerView = {
  taskId: string; maxTokens: number; executionTokens: number; schedulerTokens: number;
  verificationTokens: number; totalTokens: number; remainingTokens: number;
  halted: boolean; haltReason: "budget_exceeded" | null; receiptCount: number;
  /** The totals reflect only known usage when at least one attempt is missing some token counts. */
  usageIncomplete?: true;
};

export type BudgetCheckResult =
  | { allowed: true; remainingTokens: number; maxTokens: number; usedTokens: number }
  | { allowed: false; reason: "budget_exceeded"; remainingTokens: number; maxTokens: number; usedTokens: number };

/**
 * fresh: last read succeeded. stale: a later read failed or the engine went offline; the last valid value is kept.
 * unknown: nothing observed yet. unsupported: the vendor exposes no quota data to this harness (never shown as 0).
 */
export type QuotaStatus = "fresh" | "stale" | "unknown" | "unsupported";
export type ProviderQuotaState = {
  engine: SchedulerEngineId; lastValidQuota: QuotaSnapshot | null; capturedAt: number | null; stale: boolean; staleReason: string | null;
  status?: QuotaStatus; observedAt?: number | null;
};

/** Engines whose quota this harness can read from vendor-written data without extra requests:
 * Claude Code stream `rate_limit_event`, Codex rollout `rate_limits`, Kimi Code membership windows. */
export const QUOTA_REPORTING_ENGINES: readonly SchedulerEngineId[] = ["cc", "codex", "kimi"];

/** Default utilization threshold (%) above which an engine is treated as nearly out of quota for fallback routing. */
export const DEFAULT_QUOTA_PRESSURE_PERCENT = 90;

export type BudgetStopInput = { usedTokens: number; maxTokens: number; estimatedTokens?: number };
/** User-facing sentence explaining why a task stopped on its token ceiling. */
export function budgetStopMessage(input: BudgetStopInput): string {
  const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
  if (input.estimatedTokens !== undefined && input.usedTokens < input.maxTokens) {
    const left = Math.max(0, input.maxTokens - input.usedTokens);
    return `这件任务已用 ${fmt(input.usedTokens)} Token，下一步预计还要 ${fmt(input.estimatedTokens)}，超过剩余的 ${fmt(left)}（上限 ${fmt(input.maxTokens)}），已停下，没有派出。`;
  }
  const verb = input.usedTokens > input.maxTokens ? "超过" : "达到";
  return `这件任务已用 ${fmt(input.usedTokens)} Token，${verb}上限 ${fmt(input.maxTokens)}，已停下。`;
}

export interface TaskTokenLedger {
  configureTask(taskId: string, maxTokens: number): TaskLedgerView;
  recordReceipt(input: TokenReceiptInput): { duplicate: boolean; ledger: TaskLedgerView };
  canDispatch(taskId: string, estimatedTokens?: number): BudgetCheckResult;
  taskView(taskId: string): TaskLedgerView;
}

type TaskBucket = { maxTokens: number; executionTokens: number; schedulerTokens: number; verificationTokens: number; halted: boolean; haltMessage?: string; receiptIds: Set<string>; usageIncomplete?: true };

function requireNonNegFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  return Math.round(val);
}

function requirePosFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) throw new RangeError(`${name} must be a finite positive number`);
  return Math.round(val);
}

export function validateUsageTokens(usage: Usage | null | undefined): number {
  if (usage === undefined || usage === null) return 0;
  requireNonNegFinite(usage.input, "usage.input"); requireNonNegFinite(usage.cacheRead, "usage.cacheRead");
  requireNonNegFinite(usage.cacheWrite, "usage.cacheWrite"); requireNonNegFinite(usage.output, "usage.output");
  return tokens(usage);
}

function isValidWindow(win: unknown): win is QuotaWindow {
  if (!win || typeof win !== "object" || Array.isArray(win)) return false;
  const w = win as QuotaWindow;
  const pctOk = w.usedPercent === null || (typeof w.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 0);
  const resetOk = w.resetsAt === null || (typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt >= 0);
  return typeof w.id === "string" && typeof w.label === "string" && pctOk && resetOk && typeof w.lengthMinutes === "number" && Number.isFinite(w.lengthMinutes) && w.lengthMinutes > 0;
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, idx) => sameJsonValue(v, b[idx]));
  }
  if (typeof a === "object") {
    const oa = a as Record<string, unknown>, ob = b as Record<string, unknown>;
    const ka = Object.keys(oa).filter(k => oa[k] !== undefined);
    const kb = Object.keys(ob).filter(k => ob[k] !== undefined);
    if (ka.length !== kb.length) return false;
    return ka.every(k => Object.prototype.hasOwnProperty.call(ob, k) && sameJsonValue(oa[k], ob[k]));
  }
  return false;
}

const CONTROLLER_COMMITTED_EVENTS = new WeakMap<Ledger, WeakSet<object>>();
type LedgerQuotaCoord = {
  nextQuotaReqSeq: number;
  appliedSeqByEngine: Map<SchedulerEngineId, number>;
  quotaSeqByLedgerEntry: WeakMap<object, number>;
  pendingQuotaAppends: Set<{ lenBefore: number; match: (entry: Record<string, unknown>) => boolean; seq: number }>;
};
const LEDGER_QUOTA_COORDS = new WeakMap<Ledger, LedgerQuotaCoord>();

const cloneQuota = (snap: QuotaSnapshot): QuotaSnapshot => ({
  ...snap, windows: snap.windows.map(w => ({ ...w })),
  ...(snap.balances !== undefined ? { balances: validBalances(snap.balances) } : {}),
});

export class RoutingBudgetController implements TaskTokenLedger {
  private readonly tasks = new Map<string, TaskBucket>();
  private readonly quotas = new Map<SchedulerEngineId, ProviderQuotaState>();
  private readonly quotaScopes = new Map<SchedulerEngineId, string | null>();
  private readonly appliedQuotaSeq = new Map<SchedulerEngineId, number>();
  private readonly taskMutSeq = new Map<string, number>();
  private readonly appliedConfigLedgerSeq = new Map<string, number>();
  private readonly appliedOwnLedgerEvents = new WeakSet<object>();
  private readonly pendingOwnAppends = new Set<{ lenBefore: number; match: (entry: Record<string, unknown>) => boolean }>();
  private ledgerScanPos = 0;
  private quotaReqSeq = 0;
  private taskReqSeq = 0;
  private epoch = 0;
  private readonly defaultMaxTokens: number;
  private readonly ledger: Ledger | null;
  private readonly now: () => number;
  private readonly quotaReporting: ReadonlySet<SchedulerEngineId>;

  stateEpoch(): number {
    this.syncFromLedger(true);
    return this.epoch;
  }
  private bumpEpoch(): void { this.epoch += 1; }

  constructor(options: { defaultMaxTokens?: number; ledger?: Ledger | null; now?: () => number; quotaReportingEngines?: readonly SchedulerEngineId[] } = {}) {
    this.quotaReporting = new Set(options.quotaReportingEngines ?? QUOTA_REPORTING_ENGINES);
    this.defaultMaxTokens = options.defaultMaxTokens === undefined ? LIMITS.budget : requirePosFinite(options.defaultMaxTokens, "defaultMaxTokens");
    this.ledger = options.ledger ?? null;
    this.now = options.now ?? Date.now;
    this.syncFromLedger(false);
  }

  private quotaCoord(): LedgerQuotaCoord | null {
    if (!this.ledger) return null;
    let coord = LEDGER_QUOTA_COORDS.get(this.ledger);
    if (!coord) {
      coord = { nextQuotaReqSeq: 0, appliedSeqByEngine: new Map(), quotaSeqByLedgerEntry: new WeakMap(), pendingQuotaAppends: new Set() };
      LEDGER_QUOTA_COORDS.set(this.ledger, coord);
    }
    return coord;
  }

  private resolveReplayQuotaSeq(entry: Record<string, unknown>, idx: number): number | undefined {
    const coord = this.quotaCoord();
    if (!coord) return undefined;
    const existing = coord.quotaSeqByLedgerEntry.get(entry);
    if (existing !== undefined) return existing;
    for (const pending of coord.pendingQuotaAppends) {
      if (idx >= pending.lenBefore && pending.match(entry)) {
        coord.quotaSeqByLedgerEntry.set(entry, pending.seq);
        return pending.seq;
      }
    }
    const allocated = ++coord.nextQuotaReqSeq;
    coord.quotaSeqByLedgerEntry.set(entry, allocated);
    return allocated;
  }

  private allocQuotaSeq(): number {
    const coord = this.quotaCoord();
    if (coord) return ++coord.nextQuotaReqSeq;
    return ++this.quotaReqSeq;
  }

  private latestAppliedQuotaSeq(engine: SchedulerEngineId): number {
    return Math.max(
      this.appliedQuotaSeq.get(engine) ?? 0,
      this.quotaCoord()?.appliedSeqByEngine.get(engine) ?? 0,
    );
  }

  private setAppliedQuotaSeq(engine: SchedulerEngineId, seq: number | undefined): void {
    if (seq === undefined) this.appliedQuotaSeq.delete(engine);
    else this.appliedQuotaSeq.set(engine, seq);
    const coord = this.quotaCoord();
    if (coord && seq !== undefined) {
      coord.appliedSeqByEngine.set(engine, Math.max(coord.appliedSeqByEngine.get(engine) ?? 0, seq));
    }
  }

  private rollbackAppliedQuotaSeq(
    engine: SchedulerEngineId,
    expectedSeq: number,
    prevSeq: number | undefined,
    prevCoordSeq: number | undefined,
  ): void {
    if (prevSeq === undefined) this.appliedQuotaSeq.delete(engine);
    else this.appliedQuotaSeq.set(engine, prevSeq);
    const coord = this.quotaCoord();
    if (coord && coord.appliedSeqByEngine.get(engine) === expectedSeq) {
      if (prevCoordSeq === undefined) coord.appliedSeqByEngine.delete(engine);
      else coord.appliedSeqByEngine.set(engine, prevCoordSeq);
    }
  }

  private markControllerCommitted(entry: object): void {
    if (!this.ledger) return;
    let set = CONTROLLER_COMMITTED_EVENTS.get(this.ledger);
    if (!set) {
      set = new WeakSet<object>();
      CONTROLLER_COMMITTED_EVENTS.set(this.ledger, set);
    }
    set.add(entry);
  }

  private findPersistedSince(
    lenBefore: number,
    predicate: (entry: Record<string, unknown>) => boolean,
  ): Record<string, unknown> | undefined {
    if (!this.ledger) return undefined;
    const recs = this.ledger.all() as readonly Record<string, unknown>[];
    for (let i = lenBefore; i < recs.length; i++) {
      const rec = recs[i];
      if (rec && predicate(rec)) return rec;
    }
    return undefined;
  }

  private isPendingOwnEvent(idx: number, entry: Record<string, unknown>): boolean {
    for (const pending of this.pendingOwnAppends) {
      if (idx >= pending.lenBefore && pending.match(entry)) return true;
    }
    return false;
  }

  private syncFromLedger(bumpOnChange: boolean): void {
    const entries = this.ledger?.all() ?? [];
    while (this.ledgerScanPos < entries.length) {
      const idx = this.ledgerScanPos++;
      const entry = entries[idx] as Record<string, unknown> | undefined;
      if (!entry) continue;
      if (this.appliedOwnLedgerEvents.has(entry) || this.isPendingOwnEvent(idx, entry)) continue;
      this.replay(entry, bumpOnChange, idx);
      if (bumpOnChange) this.bumpEpoch();
    }
  }

  private appendToLedger(
    type: string,
    payload: Record<string, unknown>,
    stamp: number,
    match: (entry: Record<string, unknown>) => boolean,
    onUnpersistedError?: () => void,
    attachedQuotaSeq?: number,
  ): number | undefined {
    if (!this.ledger) return undefined;
    const lenBefore = this.ledger.all().length;
    const pending = { lenBefore, match };
    this.pendingOwnAppends.add(pending);
    const coord = this.quotaCoord();
    const pendingQuota = attachedQuotaSeq !== undefined && coord ? { lenBefore, match, seq: attachedQuotaSeq } : null;
    if (pendingQuota && coord) coord.pendingQuotaAppends.add(pendingQuota);
    try {
      const appended = this.ledger.append(type, payload, stamp);
      const obj = appended as unknown as object;
      this.appliedOwnLedgerEvents.add(obj);
      this.markControllerCommitted(obj);
      if (attachedQuotaSeq !== undefined) {
        coord?.quotaSeqByLedgerEntry.set(obj, attachedQuotaSeq);
      }
      return typeof appended.seq === "number" && Number.isFinite(appended.seq) ? appended.seq : undefined;
    } catch (err) {
      const persisted = this.findPersistedSince(lenBefore, match);
      if (persisted) {
        this.appliedOwnLedgerEvents.add(persisted);
        this.markControllerCommitted(persisted);
        if (attachedQuotaSeq !== undefined) {
          coord?.quotaSeqByLedgerEntry.set(persisted, attachedQuotaSeq);
        }
      } else {
        // Ignore raw uncoordinated entries injected only inside a failed write mock before disk rollback.
        const siblingSet = CONTROLLER_COMMITTED_EVENTS.get(this.ledger);
        const recs = this.ledger.all() as readonly Record<string, unknown>[];
        for (let i = lenBefore; i < recs.length; i++) {
          const rec = recs[i];
          if (rec && !siblingSet?.has(rec)) this.appliedOwnLedgerEvents.add(rec);
        }
        onUnpersistedError?.();
      }
      throw err;
    } finally {
      this.pendingOwnAppends.delete(pending);
      if (pendingQuota && coord) coord.pendingQuotaAppends.delete(pendingQuota);
    }
  }

  configureTask(taskId: string, maxTokens: number): TaskLedgerView {
    if (typeof taskId !== "string" || !taskId.trim()) throw new RangeError("taskId must be non-empty");
    this.syncFromLedger(true);
    const ceiling = requirePosFinite(maxTokens, "maxTokens");
    const rawStamp = this.now();
    const stamp = Number.isFinite(rawStamp) ? rawStamp : Date.now();
    this.syncFromLedger(true);
    const hadBucket = this.tasks.has(taskId);
    const bucket = this.ensureBucket(taskId);
    const prevMax = bucket.maxTokens, prevHalted = bucket.halted, prevMsg = bucket.haltMessage;
    const seq = ++this.taskReqSeq;
    this.taskMutSeq.set(taskId, seq);
    bucket.maxTokens = ceiling; bucket.halted = this.sumBucket(bucket) >= ceiling; bucket.haltMessage = undefined;
    this.bumpEpoch();
    const appendedSeq = this.appendToLedger(
      "budget.configured",
      { taskId, maxTokens: ceiling },
      stamp,
      e => e.type === "budget.configured" && e.taskId === taskId && e.maxTokens === ceiling && e.at === stamp,
      () => {
        if (this.taskMutSeq.get(taskId) === seq) {
          if (!hadBucket) this.tasks.delete(taskId);
          else { bucket.maxTokens = prevMax; bucket.halted = prevHalted; bucket.haltMessage = prevMsg; }
          this.bumpEpoch();
        }
      },
      seq,
    );
    if (appendedSeq !== undefined) {
      this.appliedConfigLedgerSeq.set(taskId, Math.max(this.appliedConfigLedgerSeq.get(taskId) ?? 0, appendedSeq));
    }
    return this.projectTask(taskId, this.ensureBucket(taskId));
  }

  recordReceipt(input: TokenReceiptInput): { duplicate: boolean; ledger: TaskLedgerView } {
    const taskId = input.taskId;
    const receiptId = input.receiptId;
    if (typeof taskId !== "string" || !taskId.trim() || typeof receiptId !== "string" || !receiptId.trim()) {
      throw new RangeError("taskId and receiptId must be non-empty");
    }
    this.syncFromLedger(true);
    const delta = input.tokens !== undefined ? requireNonNegFinite(input.tokens, "tokens") : validateUsageTokens(input.usage);
    const category: TokenCategory = input.category ?? "execution";
    const usageIncomplete = Boolean(input.usageIncomplete);
    const engine = typeof input.engine === "string" && input.engine ? input.engine : undefined;
    const stepId = typeof input.stepId === "string" && input.stepId ? input.stepId : undefined;
    const nativeSessionId = typeof input.nativeSessionId === "string" && input.nativeSessionId ? input.nativeSessionId : undefined;
    const usageSnapshot = input.usage && input.tokens === undefined
      ? { input: input.usage.input, cacheRead: input.usage.cacheRead, cacheWrite: input.usage.cacheWrite, output: input.usage.output }
      : undefined;
    const rawStamp = input.at ?? this.now();
    if (!Number.isFinite(rawStamp)) throw new RangeError("receipt timestamp must be finite");
    const stamp = rawStamp;
    this.syncFromLedger(true);
    const existing = this.tasks.get(taskId);
    if (existing?.receiptIds.has(receiptId)) return { duplicate: true, ledger: this.projectTask(taskId, existing) };

    const hadBucket = this.tasks.has(taskId);
    const bucket = this.ensureBucket(taskId);
    const prevHalted = bucket.halted, prevMsg = bucket.haltMessage, prevIncomplete = bucket.usageIncomplete;
    const seq = ++this.taskReqSeq;
    this.taskMutSeq.set(taskId, seq);
    bucket.receiptIds.add(receiptId);
    if (usageIncomplete) bucket.usageIncomplete = true;
    this.addCategoryTokens(bucket, category, delta);
    const totalAfter = this.sumBucket(bucket);
    let newlyHalted = false;
    if (totalAfter >= bucket.maxTokens && !bucket.halted) {
      bucket.halted = true;
      bucket.haltMessage = budgetStopMessage({ usedTokens: totalAfter, maxTokens: bucket.maxTokens });
      newlyHalted = true;
    }
    this.bumpEpoch();
    this.appendToLedger(
      "budget.receipt",
      {
        receiptId, taskId, category, tokens: delta,
        ...(engine ? { engine } : {}), ...(stepId ? { stepId } : {}),
        ...(usageSnapshot ? { usage: usageSnapshot } : {}),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(usageIncomplete ? { usageIncomplete: true } : {}),
      },
      stamp,
      e =>
        e.type === "budget.receipt" && e.taskId === taskId && e.receiptId === receiptId
        && e.tokens === delta && e.category === category && e.at === stamp
        && e.engine === engine && e.stepId === stepId && e.nativeSessionId === nativeSessionId
        && (e.usageIncomplete === true) === usageIncomplete
        && (usageSnapshot ? sameJsonValue(e.usage, usageSnapshot) : e.usage === undefined),
      () => {
        if (this.taskMutSeq.get(taskId) === seq) {
          if (!hadBucket) this.tasks.delete(taskId);
          else {
            bucket.receiptIds.delete(receiptId);
            this.addCategoryTokens(bucket, category, -delta);
            bucket.halted = prevHalted; bucket.haltMessage = prevMsg; bucket.usageIncomplete = prevIncomplete;
          }
          this.bumpEpoch();
        }
      },
      seq,
    );
    this.syncFromLedger(true);
    const latestBucket = this.ensureBucket(taskId);
    const usedNow = this.sumBucket(latestBucket), maxNow = latestBucket.maxTokens;
    if (newlyHalted && latestBucket.halted && usedNow >= maxNow) {
      const freshMsg = budgetStopMessage({ usedTokens: usedNow, maxTokens: maxNow });
      latestBucket.haltMessage = freshMsg;
      this.appendToLedger(
        "budget.halted",
        { taskId, reason: "budget_exceeded", trigger: "receipt", usedTokens: usedNow, maxTokens: maxNow, message: freshMsg },
        stamp,
        e => e.type === "budget.halted" && e.taskId === taskId && e.trigger === "receipt" && e.usedTokens === usedNow && e.maxTokens === maxNow && e.message === freshMsg && e.at === stamp,
      );
    }
    return { duplicate: false, ledger: this.projectTask(taskId, this.ensureBucket(taskId)) };
  }

  canDispatch(taskId: string, estimatedTokens = 0): BudgetCheckResult {
    this.syncFromLedger(true);
    const est = requireNonNegFinite(estimatedTokens, "estimatedTokens");
    const rawStamp = this.now();
    const stamp = Number.isFinite(rawStamp) ? rawStamp : Date.now();
    this.syncFromLedger(true);
    const hadBucket = this.tasks.has(taskId);
    const bucket = this.ensureBucket(taskId), usedTokens = this.sumBucket(bucket);
    const remainingTokens = Math.max(0, bucket.maxTokens - usedTokens);
    if (bucket.halted || usedTokens >= bucket.maxTokens || (est > 0 && usedTokens + est > bucket.maxTokens)) {
      if (!bucket.halted) {
        const stop = usedTokens >= bucket.maxTokens ? { usedTokens, maxTokens: bucket.maxTokens } : { usedTokens, maxTokens: bucket.maxTokens, estimatedTokens: est };
        const message = budgetStopMessage(stop);
        const prevHalted = bucket.halted;
        const prevMessage = bucket.haltMessage;
        const seq = ++this.taskReqSeq;
        this.taskMutSeq.set(taskId, seq);
        bucket.halted = true; bucket.haltMessage = message;
        this.bumpEpoch();
        this.appendToLedger(
          "budget.halted",
          { taskId, reason: "budget_exceeded", trigger: "admission", ...stop, message },
          stamp,
          e =>
            e.type === "budget.halted" && e.taskId === taskId && e.trigger === "admission"
            && e.usedTokens === stop.usedTokens && e.maxTokens === stop.maxTokens && e.message === message && e.at === stamp,
          () => {
            if (this.taskMutSeq.get(taskId) === seq) {
              if (!hadBucket) this.tasks.delete(taskId);
              else {
                bucket.halted = prevHalted;
                bucket.haltMessage = prevMessage;
              }
              this.bumpEpoch();
            }
          },
        );
      }
      return { allowed: false, reason: "budget_exceeded", remainingTokens, maxTokens: bucket.maxTokens, usedTokens };
    }
    return { allowed: true, remainingTokens, maxTokens: bucket.maxTokens, usedTokens };
  }

  taskView(taskId: string): TaskLedgerView {
    this.syncFromLedger(true);
    return this.projectTask(taskId, this.ensureBucket(taskId));
  }

  /** User-facing stop sentence for a halted task, or null while it may continue. */
  stopMessage(taskId: string): string | null {
    this.syncFromLedger(true);
    const bucket = this.ensureBucket(taskId), view = this.projectTask(taskId, bucket);
    if (!view.halted) return null;
    return bucket.haltMessage ?? budgetStopMessage({ usedTokens: view.totalTokens, maxTokens: view.maxTokens });
  }

  async refreshQuota(engine: SchedulerEngineId, source: QuotaSource): Promise<ProviderQuotaState> {
    this.syncFromLedger(true);
    const seq = this.allocQuotaSeq();
    try {
      const snap = await source();
      this.syncFromLedger(true);
      return this.latestAppliedQuotaSeq(engine) > seq ? this.quotaState(engine) : this.applyObservedQuota(engine, snap, seq);
    } catch (err) {
      this.syncFromLedger(true);
      if (this.latestAppliedQuotaSeq(engine) > seq) return this.quotaState(engine);
      return this.applyQuotaFailure(engine, (err instanceof Error ? err.message : String(err)) || "quota_refresh_failed", this.now(), seq);
    }
  }

  observeQuota(engine: SchedulerEngineId, snapshot: QuotaSnapshot): ProviderQuotaState {
    this.syncFromLedger(true);
    return this.applyObservedQuota(engine, snapshot, this.allocQuotaSeq());
  }
  recordQuotaFailure(engine: SchedulerEngineId, reason: string, at = this.now()): ProviderQuotaState {
    this.syncFromLedger(true);
    return this.applyQuotaFailure(engine, reason, at, this.allocQuotaSeq());
  }

  quotaState(engine: SchedulerEngineId): ProviderQuotaState {
    this.syncFromLedger(true);
    const cur = this.quotas.get(engine);
    if (cur?.lastValidQuota) {
      return { ...cur, lastValidQuota: cloneQuota(cur.lastValidQuota), status: cur.stale ? "stale" : "fresh", observedAt: cur.lastValidQuota.observedAt };
    }
    if (cur?.staleReason === "vendor_reports_no_quota" || (!this.quotaReporting.has(engine) && !this.quotaScopes.has(engine))) {
      return { engine, lastValidQuota: null, capturedAt: null, stale: false, staleReason: "vendor_reports_no_quota", status: "unsupported", observedAt: null };
    }
    return cur ? { ...cur, lastValidQuota: null, status: "unknown", observedAt: null }
      : { engine, lastValidQuota: null, capturedAt: null, stale: false, staleReason: null, status: "unknown", observedAt: null };
  }

  hasAvailableQuota(engine: SchedulerEngineId): boolean {
    this.syncFromLedger(true);
    const snap = this.quotas.get(engine)?.lastValidQuota;
    if (!snap) return true;
    const nowTs = this.now();
    return snap.windows.every(w => (w.resetsAt !== null && w.resetsAt <= nowTs) || w.usedPercent === null || w.usedPercent < 100);
  }

  /** Highest active-window utilization percentage observed for `engine`, or null when unknown. */
  quotaUtilizationPercent(engine: SchedulerEngineId): number | null {
    this.syncFromLedger(true);
    const snap = this.quotas.get(engine)?.lastValidQuota;
    if (!snap) return null;
    const nowTs = this.now();
    let maxPct: number | null = null;
    for (const w of snap.windows) {
      if ((w.resetsAt !== null && w.resetsAt <= nowTs) || w.usedPercent === null) continue;
      maxPct = maxPct === null ? w.usedPercent : Math.max(maxPct, w.usedPercent);
    }
    return maxPct;
  }

  /** True when any active quota window is at or above `thresholdPercent` (default 90%). */
  isQuotaPressured(engine: SchedulerEngineId, thresholdPercent = DEFAULT_QUOTA_PRESSURE_PERCENT): boolean {
    const pct = this.quotaUtilizationPercent(engine);
    return pct !== null && pct >= thresholdPercent;
  }

  private applyObservedQuota(engine: SchedulerEngineId, snapshot: QuotaSnapshot, seq: number): ProviderQuotaState {
    if (this.latestAppliedQuotaSeq(engine) > seq) return this.quotaState(engine);
    const accountScope = validAccountScope(snapshot.accountScope) ? snapshot.accountScope : undefined;
    const validObs = typeof snapshot.observedAt === "number" && Number.isFinite(snapshot.observedAt) && snapshot.observedAt >= 0;
    const validSrc = snapshot.sourceAt === null || snapshot.sourceAt === undefined || (typeof snapshot.sourceAt === "number" && Number.isFinite(snapshot.sourceAt) && snapshot.sourceAt >= 0);
    if (!validObs || !validSrc) {
      return this.applyQuotaFailure(engine, "invalid_quota_timestamp", this.now(), seq, accountScope);
    }
    const scopeChanged = accountScope !== undefined && this.quotaScopes.get(engine) !== accountScope;
    const stamp = snapshot.observedAt, candidateAt = snapshot.sourceAt ?? stamp, prior = this.quotas.get(engine);
    if (!scopeChanged && prior?.capturedAt !== null && prior?.capturedAt !== undefined && candidateAt < prior.capturedAt) {
      return this.quotaState(engine);
    }
    const validWindows = Array.isArray(snapshot.windows) ? snapshot.windows.filter(isValidWindow) : [];
    const balances = validBalances(snapshot.balances);
    if (snapshot.error || (validWindows.length === 0 && balances.length === 0 && snapshot.sourceMode !== "byok")) {
      return this.applyQuotaFailure(engine, snapshot.error ?? "empty_quota_windows", stamp, seq, accountScope);
    }
    const clean: QuotaSnapshot = { ...snapshot, engine, windows: validWindows, accountScope,
      ...(snapshot.balances !== undefined ? { balances } : {}) };
    const prevHadScope = this.quotaScopes.has(engine);
    const prevScope = this.quotaScopes.get(engine);
    const prevQuota = prior;
    const prevSeq = this.appliedQuotaSeq.get(engine);
    const prevCoordSeq = this.quotaCoord()?.appliedSeqByEngine.get(engine);
    if (scopeChanged && accountScope !== undefined) this.quotaScopes.set(engine, accountScope);
    this.setAppliedQuotaSeq(engine, seq);
    this.quotas.set(engine, { engine, lastValidQuota: cloneQuota(clean), capturedAt: candidateAt, stale: false, staleReason: null });
    this.bumpEpoch();
    this.appendToLedger(
      "tide.observed",
      { engine, snapshot: clean },
      stamp,
      e => e.type === "tide.observed" && e.engine === engine && e.at === stamp && (e.snapshot === clean || sameJsonValue(e.snapshot, clean)),
      () => {
        if (this.appliedQuotaSeq.get(engine) === seq) {
          if (prevHadScope) this.quotaScopes.set(engine, prevScope!); else this.quotaScopes.delete(engine);
          if (prevQuota !== undefined) this.quotas.set(engine, prevQuota); else this.quotas.delete(engine);
          this.rollbackAppliedQuotaSeq(engine, seq, prevSeq, prevCoordSeq);
          this.bumpEpoch();
        }
      },
      seq,
    );
    return this.quotaState(engine);
  }

  private applyQuotaScope(engine: SchedulerEngineId, scope: unknown): void {
    if (!validAccountScope(scope) || this.quotaScopes.get(engine) === scope) return;
    this.quotaScopes.set(engine, scope);
    if (this.quotas.delete(engine)) this.bumpEpoch();
  }

  private applyQuotaFailure(
    engine: SchedulerEngineId, reason: string, at: number, seq: number, accountScope?: string | null,
  ): ProviderQuotaState {
    if (this.latestAppliedQuotaSeq(engine) > seq) return this.quotaState(engine);
    const rawAt = typeof at === "number" && Number.isFinite(at) && at >= 0 ? at : this.now();
    const safeAt = Number.isFinite(rawAt) && rawAt >= 0 ? rawAt : Date.now();
    const validScope = validAccountScope(accountScope) ? accountScope : undefined;
    const scopeChanged = validScope !== undefined && this.quotaScopes.get(engine) !== validScope;
    const prevHadScope = this.quotaScopes.has(engine);
    const prevScope = this.quotaScopes.get(engine);
    const prevQuota = this.quotas.get(engine);
    const prevSeq = this.appliedQuotaSeq.get(engine);
    const prevCoordSeq = this.quotaCoord()?.appliedSeqByEngine.get(engine);
    const effectivePrior = scopeChanged ? undefined : prevQuota;
    const staleReason = reason.trim() || "quota_refresh_failed";
    if (scopeChanged && validScope !== undefined) this.quotaScopes.set(engine, validScope);
    this.setAppliedQuotaSeq(engine, seq);
    this.quotas.set(engine, {
      engine, lastValidQuota: effectivePrior?.lastValidQuota ? cloneQuota(effectivePrior.lastValidQuota) : null,
      capturedAt: effectivePrior?.capturedAt ?? null, stale: true, staleReason,
    });
    this.bumpEpoch();
    this.appendToLedger(
      "tide.read_failed",
      { engine, error: staleReason, ...(accountScope !== undefined ? { accountScope } : {}) },
      safeAt,
      e => e.type === "tide.read_failed" && e.engine === engine && e.error === staleReason && e.at === safeAt && e.accountScope === accountScope,
      () => {
        if (this.appliedQuotaSeq.get(engine) === seq) {
          if (prevHadScope) this.quotaScopes.set(engine, prevScope!); else this.quotaScopes.delete(engine);
          if (prevQuota !== undefined) this.quotas.set(engine, prevQuota); else this.quotas.delete(engine);
          this.rollbackAppliedQuotaSeq(engine, seq, prevSeq, prevCoordSeq);
          this.bumpEpoch();
        }
      },
      seq,
    );
    return this.quotaState(engine);
  }

  private addCategoryTokens(b: TaskBucket, cat: unknown, n: number): void {
    if (cat === "scheduler") b.schedulerTokens += n;
    else if (cat === "verification") b.verificationTokens += n;
    else b.executionTokens += n;
  }

  private ensureBucket(taskId: string): TaskBucket {
    let b = this.tasks.get(taskId);
    if (!b) { b = { maxTokens: this.defaultMaxTokens, executionTokens: 0, schedulerTokens: 0, verificationTokens: 0, halted: false, receiptIds: new Set() }; this.tasks.set(taskId, b); }
    return b;
  }

  private sumBucket(b: TaskBucket): number { return b.executionTokens + b.schedulerTokens + b.verificationTokens; }

  private projectTask(taskId: string, b: TaskBucket): TaskLedgerView {
    const totalTokens = this.sumBucket(b), halted = b.halted || totalTokens >= b.maxTokens;
    return {
      taskId, maxTokens: b.maxTokens, executionTokens: b.executionTokens, schedulerTokens: b.schedulerTokens,
      verificationTokens: b.verificationTokens, totalTokens, remainingTokens: Math.max(0, b.maxTokens - totalTokens),
      halted, haltReason: halted ? "budget_exceeded" : null, receiptCount: b.receiptIds.size,
      ...(b.usageIncomplete ? { usageIncomplete: true } : {}),
    };
  }

  private replay(entry: Record<string, unknown>, markQuotaBump = false, idx = -1): void {
    const entrySeq = typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : undefined;
    if (entry.type === "budget.configured" && typeof entry.taskId === "string" && typeof entry.maxTokens === "number" && Number.isFinite(entry.maxTokens) && entry.maxTokens > 0) {
      const prevCfgSeq = this.appliedConfigLedgerSeq.get(entry.taskId) ?? 0;
      if (entrySeq !== undefined && entrySeq < prevCfgSeq) return;
      if (entrySeq !== undefined) this.appliedConfigLedgerSeq.set(entry.taskId, entrySeq);
      const b = this.ensureBucket(entry.taskId); b.maxTokens = Math.round(entry.maxTokens); b.halted = this.sumBucket(b) >= b.maxTokens; b.haltMessage = undefined;
    } else if (entry.type === "budget.receipt" && typeof entry.taskId === "string" && typeof entry.receiptId === "string") {
      const b = this.ensureBucket(entry.taskId);
      if (b.receiptIds.has(entry.receiptId)) return;
      b.receiptIds.add(entry.receiptId);
      if (entry.usageIncomplete === true) b.usageIncomplete = true;
      this.addCategoryTokens(b, entry.category, typeof entry.tokens === "number" && Number.isFinite(entry.tokens) && entry.tokens >= 0 ? Math.round(entry.tokens) : 0);
      if (this.sumBucket(b) >= b.maxTokens) b.halted = true;
    } else if (entry.type === "budget.halted" && typeof entry.taskId === "string") {
      const b = this.ensureBucket(entry.taskId);
      b.halted = true;
      if (typeof entry.message === "string" && entry.message) b.haltMessage = entry.message;
    } else if (entry.type === "tide.observed" && typeof entry.engine === "string" && entry.snapshot && typeof entry.snapshot === "object") {
      const snap = entry.snapshot as QuotaSnapshot, wins = Array.isArray(snap.windows) ? snap.windows.filter(isValidWindow) : [];
      const eng = entry.engine as SchedulerEngineId;
      const entryQuotaSeq = this.resolveReplayQuotaSeq(entry, idx);
      if (markQuotaBump && entryQuotaSeq !== undefined) this.setAppliedQuotaSeq(eng, entryQuotaSeq);
      this.applyQuotaScope(eng, snap.accountScope);
      if (!snap.error && (wins.length > 0 || validBalances(snap.balances).length > 0 || snap.sourceMode === "byok")) {
        const candAt = snap.sourceAt ?? snap.observedAt ?? null, prev = this.quotas.get(eng);
        if (prev?.capturedAt !== null && prev?.capturedAt !== undefined && candAt !== null && candAt < prev.capturedAt) return;
        this.quotas.set(eng, { engine: eng, lastValidQuota: cloneQuota({ ...snap, windows: wins }), capturedAt: candAt, stale: false, staleReason: null });
      }
    } else if (entry.type === "tide.read_failed" && typeof entry.engine === "string") {
      const eng = entry.engine as SchedulerEngineId;
      const entryQuotaSeq = this.resolveReplayQuotaSeq(entry, idx);
      if (markQuotaBump && entryQuotaSeq !== undefined) this.setAppliedQuotaSeq(eng, entryQuotaSeq);
      this.applyQuotaScope(eng, entry.accountScope);
      const prev = this.quotas.get(eng);
      this.quotas.set(eng, { engine: eng, lastValidQuota: prev?.lastValidQuota ? cloneQuota(prev.lastValidQuota) : null, capturedAt: prev?.capturedAt ?? null, stale: true, staleReason: typeof entry.error === "string" && entry.error ? entry.error : "quota_refresh_failed" });
    }
  }
}
