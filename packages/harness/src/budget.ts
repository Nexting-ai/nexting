import { isWorkBudget, LIMITS, tokens, workBudgetIncrease } from "./scheduler/kernel.js";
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

type TaskBucket = { pendingGate?: string; maxTokens: number; executionTokens: number; schedulerTokens: number; verificationTokens: number; halted: boolean; haltMessage?: string; receiptIds: Set<string>; usageIncomplete?: true };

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

const cloneQuota = (snap: QuotaSnapshot): QuotaSnapshot => ({
  ...snap, windows: snap.windows.map(w => ({ ...w })),
  ...(snap.balances !== undefined ? { balances: validBalances(snap.balances) } : {}),
});

export class TaskBudgetController implements TaskTokenLedger {
  private readonly tasks = new Map<string, TaskBucket>();
  private readonly quotas = new Map<SchedulerEngineId, ProviderQuotaState>();
  private readonly quotaScopes = new Map<SchedulerEngineId, string | null>();
  private readonly appliedQuotaSeq = new Map<SchedulerEngineId, number>();
  private quotaReqSeq = 0;
  private readonly defaultMaxTokens: number;
  private readonly ledger: Ledger | null;
  private readonly now: () => number;
  private readonly quotaReporting: ReadonlySet<SchedulerEngineId>;

  constructor(options: { defaultMaxTokens?: number; ledger?: Ledger | null; now?: () => number; quotaReportingEngines?: readonly SchedulerEngineId[] } = {}) {
    this.quotaReporting = new Set(options.quotaReportingEngines ?? QUOTA_REPORTING_ENGINES);
    this.defaultMaxTokens = options.defaultMaxTokens === undefined ? LIMITS.budget : requirePosFinite(options.defaultMaxTokens, "defaultMaxTokens");
    this.ledger = options.ledger ?? null;
    this.now = options.now ?? Date.now;
    for (const entry of this.ledger?.all() ?? []) this.replay(entry as Record<string, unknown>);
  }

  configureTask(taskId: string, maxTokens: number): TaskLedgerView {
    if (typeof taskId !== "string" || !taskId.trim()) throw new RangeError("taskId must be non-empty");
    const ceiling = requirePosFinite(maxTokens, "maxTokens");
    this.ledger?.append("budget.configured", { taskId, maxTokens: ceiling }, this.now());
    const bucket = this.ensureBucket(taskId);
    this.applyCeiling(bucket, ceiling);
    return this.projectTask(taskId, bucket);
  }

  recordReceipt(input: TokenReceiptInput): { duplicate: boolean; ledger: TaskLedgerView } {
    if (typeof input.taskId !== "string" || !input.taskId.trim() || typeof input.receiptId !== "string" || !input.receiptId.trim()) {
      throw new RangeError("taskId and receiptId must be non-empty");
    }
    const delta = input.tokens !== undefined ? requireNonNegFinite(input.tokens, "tokens") : validateUsageTokens(input.usage);
    const stamp = input.at ?? this.now();
    if (!Number.isFinite(stamp)) throw new RangeError("receipt timestamp must be finite");
    const existing = this.tasks.get(input.taskId);
    if (existing?.receiptIds.has(input.receiptId)) return { duplicate: true, ledger: this.projectTask(input.taskId, existing) };

    const category: TokenCategory = input.category ?? "execution";
    this.ledger?.append("budget.receipt", {
      receiptId: input.receiptId, taskId: input.taskId, category, tokens: delta,
      ...(input.engine ? { engine: input.engine } : {}), ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.usage && input.tokens === undefined ? { usage: { input: input.usage.input, cacheRead: input.usage.cacheRead, cacheWrite: input.usage.cacheWrite, output: input.usage.output } } : {}),
      ...(typeof input.nativeSessionId === "string" && input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
      ...(input.usageIncomplete ? { usageIncomplete: true } : {}),
    }, stamp);
    const bucket = this.ensureBucket(input.taskId);
    bucket.receiptIds.add(input.receiptId);
    if (input.usageIncomplete) bucket.usageIncomplete = true;
    this.addCategoryTokens(bucket, category, delta);
    const used = this.sumBucket(bucket);
    if (used >= bucket.maxTokens && !bucket.halted) {
      const message = budgetStopMessage({ usedTokens: used, maxTokens: bucket.maxTokens });
      this.ledger?.append("budget.halted", {
        taskId: input.taskId, reason: "budget_exceeded", trigger: "receipt", usedTokens: used, maxTokens: bucket.maxTokens, message,
      }, stamp);
      bucket.halted = true; bucket.haltMessage = message;
    }
    return { duplicate: false, ledger: this.projectTask(input.taskId, bucket) };
  }

  canDispatch(taskId: string, estimatedTokens = 0): BudgetCheckResult {
    const est = requireNonNegFinite(estimatedTokens, "estimatedTokens");
    const bucket = this.ensureBucket(taskId), usedTokens = this.sumBucket(bucket);
    const remainingTokens = Math.max(0, bucket.maxTokens - usedTokens);
    if (bucket.halted || usedTokens >= bucket.maxTokens || (est > 0 && usedTokens + est > bucket.maxTokens)) {
      if (!bucket.halted) {
        const stop = usedTokens >= bucket.maxTokens ? { usedTokens, maxTokens: bucket.maxTokens } : { usedTokens, maxTokens: bucket.maxTokens, estimatedTokens: est };
        const message = budgetStopMessage(stop);
        this.ledger?.append("budget.halted", { taskId, reason: "budget_exceeded", trigger: "admission", ...stop, message }, this.now());
        bucket.halted = true; bucket.haltMessage = message;
      }
      return { allowed: false, reason: "budget_exceeded", remainingTokens, maxTokens: bucket.maxTokens, usedTokens };
    }
    return { allowed: true, remainingTokens, maxTokens: bucket.maxTokens, usedTokens };
  }

  taskView(taskId: string): TaskLedgerView { return this.projectTask(taskId, this.ensureBucket(taskId)); }

  /** User-facing stop sentence for a halted task, or null while it may continue. */
  stopMessage(taskId: string): string | null {
    const bucket = this.ensureBucket(taskId), view = this.projectTask(taskId, bucket);
    if (!view.halted) return null;
    return bucket.haltMessage ?? budgetStopMessage({ usedTokens: view.totalTokens, maxTokens: view.maxTokens });
  }

  async refreshQuota(engine: SchedulerEngineId, source: QuotaSource): Promise<ProviderQuotaState> {
    const seq = ++this.quotaReqSeq;
    try {
      const snap = await source();
      return (this.appliedQuotaSeq.get(engine) ?? 0) > seq ? this.quotaState(engine) : this.applyObservedQuota(engine, snap, seq);
    } catch (err) {
      if ((this.appliedQuotaSeq.get(engine) ?? 0) > seq) return this.quotaState(engine);
      return this.applyQuotaFailure(engine, (err instanceof Error ? err.message : String(err)) || "quota_refresh_failed", this.now(), seq);
    }
  }

  observeQuota(engine: SchedulerEngineId, snapshot: QuotaSnapshot): ProviderQuotaState { return this.applyObservedQuota(engine, snapshot, ++this.quotaReqSeq); }
  recordQuotaFailure(engine: SchedulerEngineId, reason: string, at = this.now()): ProviderQuotaState { return this.applyQuotaFailure(engine, reason, at, ++this.quotaReqSeq); }

  quotaState(engine: SchedulerEngineId): ProviderQuotaState {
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
    const snap = this.quotas.get(engine)?.lastValidQuota;
    if (!snap) return true;
    const nowTs = this.now();
    return snap.windows.every(w => (w.resetsAt !== null && w.resetsAt <= nowTs) || w.usedPercent === null || w.usedPercent < 100);
  }

  /** Highest active-window utilization percentage observed for `engine`, or null when unknown. */
  quotaUtilizationPercent(engine: SchedulerEngineId): number | null {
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
    if ((this.appliedQuotaSeq.get(engine) ?? 0) > seq) return this.quotaState(engine);
    const validObs = typeof snapshot.observedAt === "number" && Number.isFinite(snapshot.observedAt) && snapshot.observedAt >= 0;
    const validSrc = snapshot.sourceAt === null || snapshot.sourceAt === undefined || (typeof snapshot.sourceAt === "number" && Number.isFinite(snapshot.sourceAt) && snapshot.sourceAt >= 0);
    if (!validObs || !validSrc) {
      return this.applyQuotaFailure(engine, "invalid_quota_timestamp", this.now(), seq);
    }
    const accountScope = validAccountScope(snapshot.accountScope) ? snapshot.accountScope : undefined;
    this.applyQuotaScope(engine, accountScope);
    const stamp = snapshot.observedAt, candidateAt = snapshot.sourceAt ?? stamp, prior = this.quotas.get(engine);
    if (prior?.capturedAt !== null && prior?.capturedAt !== undefined && candidateAt < prior.capturedAt) {
      return this.quotaState(engine);
    }
    const validWindows = Array.isArray(snapshot.windows) ? snapshot.windows.filter(isValidWindow) : [];
    const balances = validBalances(snapshot.balances);
    if (snapshot.error || (validWindows.length === 0 && balances.length === 0 && snapshot.sourceMode !== "byok")) {
      return this.applyQuotaFailure(engine, snapshot.error ?? "empty_quota_windows", stamp, seq, accountScope);
    }
    const clean: QuotaSnapshot = { ...snapshot, engine, windows: validWindows, accountScope,
      ...(snapshot.balances !== undefined ? { balances } : {}) };
    this.ledger?.append("tide.observed", { engine, snapshot: clean }, stamp);
    this.appliedQuotaSeq.set(engine, seq);
    this.quotas.set(engine, { engine, lastValidQuota: cloneQuota(clean), capturedAt: candidateAt, stale: false, staleReason: null });
    return this.quotaState(engine);
  }

  private applyQuotaScope(engine: SchedulerEngineId, scope: unknown): void {
    if (!validAccountScope(scope) || this.quotaScopes.get(engine) === scope) return;
    this.quotaScopes.set(engine, scope);
    this.quotas.delete(engine);
  }

  private applyQuotaFailure(
    engine: SchedulerEngineId, reason: string, at: number, seq: number, accountScope?: string | null,
  ): ProviderQuotaState {
    if ((this.appliedQuotaSeq.get(engine) ?? 0) > seq) return this.quotaState(engine);
    const safeAt = typeof at === "number" && Number.isFinite(at) && at >= 0 ? at : this.now();
    const prior = this.quotas.get(engine), staleReason = reason.trim() || "quota_refresh_failed";
    this.ledger?.append("tide.read_failed", { engine, error: staleReason, ...(accountScope !== undefined ? { accountScope } : {}) }, safeAt);
    this.appliedQuotaSeq.set(engine, seq);
    this.quotas.set(engine, {
      engine, lastValidQuota: prior?.lastValidQuota ? cloneQuota(prior.lastValidQuota) : null,
      capturedAt: prior?.capturedAt ?? null, stale: true, staleReason,
    });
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

  private applyCeiling(bucket: TaskBucket, ceiling: number): void {
    bucket.maxTokens = ceiling;
    bucket.halted = this.sumBucket(bucket) >= ceiling;
    bucket.haltMessage = undefined;
  }

  private replay(entry: Record<string, unknown>): void {
    // Kernel work shares this ledger. Approval raises the ceiling in the same
    // durable event that closes the gate, without resetting any charges.
    if ((entry.type === "work.created" || entry.type === "work.budget") &&
        typeof entry.id === "string" && isWorkBudget(entry.budget)) {
      this.applyCeiling(this.ensureBucket(entry.id), entry.budget);
    } else if (entry.type === "step.gate" && typeof entry.workId === "string" && typeof entry.stepId === "string") {
      const bucket = this.tasks.get(entry.workId);
      if (bucket) bucket.pendingGate = entry.stepId;
    } else if (entry.type === "gate.approved" && typeof entry.workId === "string") {
      const bucket = this.tasks.get(entry.workId);
      if (!bucket?.pendingGate || bucket.pendingGate !== entry.stepId) return;
      if (entry.budget !== undefined) {
        const increase = workBudgetIncrease(bucket.maxTokens, this.sumBucket(bucket));
        if (!increase || increase.proposed !== entry.budget) return;
        this.applyCeiling(bucket, increase.proposed);
      }
      bucket.pendingGate = undefined;
    } else if (entry.type === "budget.configured" && typeof entry.taskId === "string" && typeof entry.maxTokens === "number" && Number.isFinite(entry.maxTokens) && entry.maxTokens > 0) {
      this.applyCeiling(this.ensureBucket(entry.taskId), Math.round(entry.maxTokens));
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
      this.applyQuotaScope(eng, snap.accountScope);
      if (!snap.error && (wins.length > 0 || validBalances(snap.balances).length > 0 || snap.sourceMode === "byok")) {
        const candAt = snap.sourceAt ?? snap.observedAt ?? null, prev = this.quotas.get(eng);
        if (prev?.capturedAt !== null && prev?.capturedAt !== undefined && candAt !== null && candAt < prev.capturedAt) return;
        this.quotas.set(eng, { engine: eng, lastValidQuota: cloneQuota({ ...snap, windows: wins }), capturedAt: candAt, stale: false, staleReason: null });
      }
    } else if (entry.type === "tide.read_failed" && typeof entry.engine === "string") {
      const eng = entry.engine as SchedulerEngineId;
      this.applyQuotaScope(eng, entry.accountScope);
      const prev = this.quotas.get(eng);
      this.quotas.set(eng, { engine: eng, lastValidQuota: prev?.lastValidQuota ? cloneQuota(prev.lastValidQuota) : null, capturedAt: prev?.capturedAt ?? null, stale: true, staleReason: typeof entry.error === "string" && entry.error ? entry.error : "quota_refresh_failed" });
    }
  }
}
