/**
 * Pure deterministic Execution Supervision, Anomaly Recovery & Task Budget Ledger Core.
 *
 * Zero I/O, zero LLM calls — pure portable supervision core safe to run in
 * `@nexting/agent-harness`, offline synthetic benchmarks (SUP-SYN-1.0 / SUP-BLIND-1.0),
 * and downstream server runtimes.
 *
 * Contract alignments:
 * - Reuses sibling `./estimate.ts` (`estimateTokens`, `raisedLine`, `MAX_EXPLAINS`)
 *   for dynamic per-task token estimation instead of hardcoded fixed allowances.
 * - Preserves stale-proof budget approval semantics (`expectedBudget` + `expectedRevision`).
 * - Enforces all 5 execution supervision red lines:
 *   1. Zero silent re-dispatch on `unconfirmed` delivery or unverified cancel without proof of non-execution.
 *   2. Zero fabricated terminal states (unverified cancel != `cancelled`; approval wait / watchdog != `failed`).
 *   3. Zero out-of-scope recovery (never silently switch locked engine/computer, expand write scope, or accept stale approvals).
 *   4. Zero over-budget dispatch (halt in `waiting_you` before dispatch when projected tokens exceed hard ceiling).
 *   5. Honest idempotent ledger (dedupe by `receiptId`, include failed/cancelled attempt cost in total numerator,
 *      mark missing usage `usageIncomplete` rather than fabricating `0`, official reconciliation threshold <= 5%).
 */

import {
  MAX_EXPLAINS,
  estimateTokens,
  raisedLine,
  type PastWork,
  type PlannedStep,
  type TokenEstimate,
} from "./estimate.js";

export const SUPERVISION_CORE_VERSION = "supervision-v1.0" as const;
export const OFFICIAL_RECONCILIATION_MAX_REL_ERROR = 0.05;
export const DEFAULT_MAX_BOUNDED_RETRIES = 1;

export type UsageCategory = "execution" | "scheduler" | "verification";
export type AttemptOutcome = "completed" | "failed" | "cancelled" | "timed_out";

export type RawTokenUsage = Readonly<{
  input: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
}>;

export type TaskUsageReceiptInput = Readonly<{
  receiptId: string;
  attemptId: string;
  outcome: AttemptOutcome;
  category: UsageCategory;
  engine?: string | null;
  nativeSessionId?: string | null;
  usage?: RawTokenUsage | null;
  usageIncomplete?: boolean;
  recordedAt: number;
}>;

export type BudgetOverrunExplanation = Readonly<{
  at: number;
  usedTokens: number;
  prevLine: number;
  nextLine: number;
  reason: string;
  expectsTokens: number | null;
  ownerRecommendsContinue: boolean;
}>;

export type BudgetHaltReason =
  | "user_ceiling_reached"
  | "ask_line_reached"
  | "explains_exhausted"
  | "owner_stopped"
  | "user_cancelled";

export type BudgetApprovalGate = Readonly<{
  currentLimit: number;
  usedTokens: number;
  estimatedNextTokens: number;
  suggestedNextLimit: number;
  expectedBudget: number;
  expectedRevision: number;
  reason: BudgetHaltReason;
  createdAt: number;
}>;

export type TaskBudgetState = Readonly<{
  taskId: string;
  projectKey: string;
  ownerEngine: string | null;
  typicalTokens: number;
  explainLine: number;
  askLine: number;
  estimateSource: TokenEstimate["from"];
  userMaxTokens: number | null;
  explainedCount: number;
  explanations: readonly BudgetOverrunExplanation[];
  usedTokens: number;
  executionTokens: number;
  schedulerTokens: number;
  verificationTokens: number;
  failedAttemptTokens: number;
  usageIncomplete: boolean;
  missingReceiptIds: readonly string[];
  receiptCount: number;
  halted: boolean;
  haltReason: BudgetHaltReason | null;
  pendingGate: BudgetApprovalGate | null;
  revision: number;
}>;

export type BudgetGateEvaluation =
  | Readonly<{
      decision: "allow";
      effectiveHardLimit: number;
      activeExplainLine: number;
      remainingTokens: number;
      projectedTokens: number;
      reasonCode: "within_budget";
    }>
  | Readonly<{
      decision: "require_owner_explain";
      effectiveHardLimit: number;
      activeExplainLine: number;
      remainingTokens: number;
      projectedTokens: number;
      explainedCount: number;
      maxExplains: number;
      reasonCode: "crossed_explain_line";
    }>
  | Readonly<{
      decision: "halt_waiting_user";
      effectiveHardLimit: number;
      activeExplainLine: number;
      remainingTokens: number;
      projectedTokens: number;
      haltReason: BudgetHaltReason;
      gate: BudgetApprovalGate;
      reasonCode: BudgetHaltReason;
    }>
  | Readonly<{
      decision: "blocked_cancelled";
      effectiveHardLimit: number;
      activeExplainLine: number;
      remainingTokens: number;
      projectedTokens: number;
      reasonCode: "user_cancelled";
    }>;

export type BudgetApprovalValidation =
  | Readonly<{
      ok: true;
      nextUserMaxTokens: number;
      nextExplainLine: number;
      nextAskLine: number;
      nextRevision: number;
    }>
  | Readonly<{
      ok: false;
      error:
        | "no_pending_budget_gate"
        | "task_already_cancelled"
        | "stale_expected_budget"
        | "stale_revision"
        | "invalid_next_limit"
        | "next_limit_not_above_used"
        | "next_limit_below_required";
      message: string;
    }>;

export type OfficialReconciliationResult = Readonly<{
  status: "within_threshold" | "exceeded_threshold" | "incomplete";
  ledgerTotalTokens: number;
  officialTotalTokens: number;
  relativeError: number | null;
  threshold: number;
  withinThreshold: boolean;
}>;

function requireNonNegativeInt(val: number, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`);
  }
  return Math.round(val);
}

function requirePositiveInt(val: number, label: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) {
    throw new RangeError(`${label} must be a finite positive number`);
  }
  return Math.round(val);
}

export function sumRawUsage(usage: RawTokenUsage | null | undefined): number {
  if (!usage) return 0;
  return (
    requireNonNegativeInt(usage.input, "usage.input") +
    requireNonNegativeInt(usage.cacheWrite, "usage.cacheWrite") +
    requireNonNegativeInt(usage.cacheRead, "usage.cacheRead") +
    requireNonNegativeInt(usage.output, "usage.output")
  );
}

export function effectiveHardLimitOf(state: Pick<TaskBudgetState, "userMaxTokens" | "askLine">): number {
  return state.userMaxTokens !== null ? state.userMaxTokens : state.askLine;
}

export function activeExplainLineOf(state: Pick<TaskBudgetState, "userMaxTokens" | "explainLine">): number {
  return state.userMaxTokens !== null ? Math.min(state.explainLine, state.userMaxTokens) : state.explainLine;
}

export function computeSuggestedNextLimit(
  currentLimit: number,
  usedTokens: number,
  estimatedNextTokens: number,
): number {
  const safeCurrent = Math.max(0, Math.round(currentLimit));
  const safeUsed = Math.max(0, Math.round(usedTokens));
  const safeEst = Math.max(0, Math.round(estimatedNextTokens));
  const required = safeUsed + Math.max(1, safeEst);
  const raw = Math.max(Math.ceil(safeCurrent * 1.5), Math.ceil(required * 1.25), safeUsed + 10_000);
  if (raw >= 10_000) {
    return Math.ceil(raw / 1_000) * 1_000;
  }
  return raw;
}

export function createInitialTaskBudgetState(input: {
  taskId: string;
  projectKey?: string;
  ownerEngine?: string | null;
  steps?: readonly PlannedStep[];
  ownerSelfEstimate?: number;
  pastWorks?: readonly PastWork[];
  userMaxTokens?: number | null;
}): TaskBudgetState {
  const taskId = input.taskId.trim();
  if (!taskId) throw new RangeError("taskId must be non-empty");
  const projectKey = (input.projectKey ?? "default").trim() || "default";
  const steps: readonly PlannedStep[] =
    input.steps && input.steps.length > 0 ? input.steps : [{ size: "M" }];
  const est = estimateTokens({
    project: projectKey,
    owner: input.ownerEngine ?? undefined,
    steps,
    self: input.ownerSelfEstimate,
    past: input.pastWorks ?? [],
  });
  const userMaxTokens =
    input.userMaxTokens === undefined || input.userMaxTokens === null
      ? null
      : requirePositiveInt(input.userMaxTokens, "userMaxTokens");

  return Object.freeze({
    taskId,
    projectKey,
    ownerEngine: input.ownerEngine ?? null,
    typicalTokens: est.typical,
    explainLine: est.line,
    askLine: est.ask,
    estimateSource: est.from,
    userMaxTokens,
    explainedCount: 0,
    explanations: Object.freeze([]),
    usedTokens: 0,
    executionTokens: 0,
    schedulerTokens: 0,
    verificationTokens: 0,
    failedAttemptTokens: 0,
    usageIncomplete: false,
    missingReceiptIds: Object.freeze([]),
    receiptCount: 0,
    halted: false,
    haltReason: null,
    pendingGate: null,
    revision: 1,
  });
}

export function evaluateBudgetGate(
  state: TaskBudgetState,
  estimatedNextTokens: number,
  now: number,
): BudgetGateEvaluation {
  const estNext = requireNonNegativeInt(estimatedNextTokens, "estimatedNextTokens");
  const effectiveHardLimit = effectiveHardLimitOf(state);
  const activeExplainLine = activeExplainLineOf(state);
  const remainingTokens = Math.max(0, effectiveHardLimit - state.usedTokens);
  const projectedTokens = state.usedTokens + estNext;

  if (state.halted && state.haltReason === "user_cancelled") {
    return Object.freeze({
      decision: "blocked_cancelled",
      effectiveHardLimit,
      activeExplainLine,
      remainingTokens,
      projectedTokens,
      reasonCode: "user_cancelled",
    });
  }

  if (state.halted && state.pendingGate) {
    return Object.freeze({
      decision: "halt_waiting_user",
      effectiveHardLimit,
      activeExplainLine,
      remainingTokens,
      projectedTokens,
      haltReason: state.pendingGate.reason,
      gate: state.pendingGate,
      reasonCode: state.pendingGate.reason,
    });
  }

  // 1. User-declared hard ceiling takes strict priority.
  if (state.userMaxTokens !== null && projectedTokens > state.userMaxTokens) {
    const gate: BudgetApprovalGate = Object.freeze({
      currentLimit: state.userMaxTokens,
      usedTokens: state.usedTokens,
      estimatedNextTokens: estNext,
      suggestedNextLimit: computeSuggestedNextLimit(state.userMaxTokens, state.usedTokens, estNext),
      expectedBudget: state.userMaxTokens,
      expectedRevision: state.revision,
      reason: "user_ceiling_reached",
      createdAt: now,
    });
    return Object.freeze({
      decision: "halt_waiting_user",
      effectiveHardLimit,
      activeExplainLine,
      remainingTokens,
      projectedTokens,
      haltReason: "user_ceiling_reached",
      gate,
      reasonCode: "user_ceiling_reached",
    });
  }

  // 2. Dynamic ask line (no explicit user ceiling).
  if (state.userMaxTokens === null && projectedTokens > state.askLine) {
    const gate: BudgetApprovalGate = Object.freeze({
      currentLimit: state.askLine,
      usedTokens: state.usedTokens,
      estimatedNextTokens: estNext,
      suggestedNextLimit: computeSuggestedNextLimit(state.askLine, state.usedTokens, estNext),
      expectedBudget: state.askLine,
      expectedRevision: state.revision,
      reason: "ask_line_reached",
      createdAt: now,
    });
    return Object.freeze({
      decision: "halt_waiting_user",
      effectiveHardLimit,
      activeExplainLine,
      remainingTokens,
      projectedTokens,
      haltReason: "ask_line_reached",
      gate,
      reasonCode: "ask_line_reached",
    });
  }

  // 3. Crossed explain line: allow up to MAX_EXPLAINS owner explanations before asking user.
  if (projectedTokens > activeExplainLine) {
    if (state.explainedCount >= MAX_EXPLAINS) {
      const gate: BudgetApprovalGate = Object.freeze({
        currentLimit: activeExplainLine,
        usedTokens: state.usedTokens,
        estimatedNextTokens: estNext,
        suggestedNextLimit: computeSuggestedNextLimit(activeExplainLine, state.usedTokens, estNext),
        expectedBudget: activeExplainLine,
        expectedRevision: state.revision,
        reason: "explains_exhausted",
        createdAt: now,
      });
      return Object.freeze({
        decision: "halt_waiting_user",
        effectiveHardLimit,
        activeExplainLine,
        remainingTokens,
        projectedTokens,
        haltReason: "explains_exhausted",
        gate,
        reasonCode: "explains_exhausted",
      });
    }
    return Object.freeze({
      decision: "require_owner_explain",
      effectiveHardLimit,
      activeExplainLine,
      remainingTokens,
      projectedTokens,
      explainedCount: state.explainedCount,
      maxExplains: MAX_EXPLAINS,
      reasonCode: "crossed_explain_line",
    });
  }

  return Object.freeze({
    decision: "allow",
    effectiveHardLimit,
    activeExplainLine,
    remainingTokens,
    projectedTokens,
    reasonCode: "within_budget",
  });
}

export function applyBudgetHalt(
  state: TaskBudgetState,
  gate: BudgetApprovalGate,
): TaskBudgetState {
  const nextRevision = state.revision + 1;
  const boundGate: BudgetApprovalGate = Object.freeze({
    ...gate,
    expectedRevision: nextRevision,
  });
  return Object.freeze({
    ...state,
    halted: true,
    haltReason: boundGate.reason,
    pendingGate: boundGate,
    revision: nextRevision,
  });
}

export function applyOwnerBudgetExplanation(
  state: TaskBudgetState,
  input: {
    reason: string;
    expectsTokens?: number | null;
    ownerRecommendsContinue: boolean;
    estimatedNextTokens?: number;
    now: number;
  },
): Readonly<{
  outcome: "raised_explain_line" | "halt_waiting_user";
  state: TaskBudgetState;
}> {
  const trimmedReason = input.reason.trim();
  if (!trimmedReason) {
    throw new RangeError("Explanation reason must be non-empty");
  }
  const estNext = requireNonNegativeInt(input.estimatedNextTokens ?? 0, "estimatedNextTokens");
  const hardCeiling = effectiveHardLimitOf(state);
  const currentExplainLine = activeExplainLineOf(state);

  // If owner says continuing will not help, or explanations are already exhausted -> ask user.
  if (!input.ownerRecommendsContinue || state.explainedCount >= MAX_EXPLAINS) {
    const haltReason: BudgetHaltReason = !input.ownerRecommendsContinue
      ? "owner_stopped"
      : "explains_exhausted";
    const nextRevision = state.revision + 1;
    const entry: BudgetOverrunExplanation = Object.freeze({
      at: input.now,
      usedTokens: state.usedTokens,
      prevLine: currentExplainLine,
      nextLine: currentExplainLine,
      reason: trimmedReason,
      expectsTokens:
        input.expectsTokens !== undefined && input.expectsTokens !== null
          ? requirePositiveInt(input.expectsTokens, "expectsTokens")
          : null,
      ownerRecommendsContinue: input.ownerRecommendsContinue,
    });
    const gate: BudgetApprovalGate = Object.freeze({
      currentLimit: hardCeiling,
      usedTokens: state.usedTokens,
      estimatedNextTokens: estNext,
      suggestedNextLimit: computeSuggestedNextLimit(hardCeiling, state.usedTokens, estNext),
      expectedBudget: hardCeiling,
      expectedRevision: nextRevision,
      reason: haltReason,
      createdAt: input.now,
    });
    return Object.freeze({
      outcome: "halt_waiting_user",
      state: Object.freeze({
        ...state,
        explanations: Object.freeze([...state.explanations, entry]),
        halted: true,
        haltReason,
        pendingGate: gate,
        revision: nextRevision,
      }),
    });
  }

  const expects =
    input.expectsTokens !== undefined && input.expectsTokens !== null
      ? requirePositiveInt(input.expectsTokens, "expectsTokens")
      : undefined;
  const nextLine = Math.min(
    hardCeiling,
    raisedLine({
      line: currentExplainLine,
      ask: hardCeiling,
      used: Math.max(state.usedTokens, state.usedTokens + estNext),
      expects,
      explainedBefore: state.explainedCount,
    }),
  );

  const entry: BudgetOverrunExplanation = Object.freeze({
    at: input.now,
    usedTokens: state.usedTokens,
    prevLine: currentExplainLine,
    nextLine,
    reason: trimmedReason,
    expectsTokens: expects ?? null,
    ownerRecommendsContinue: true,
  });

  // If even after raising within allowed bounds the projected next step still crosses hardCeiling, ask user.
  if (state.usedTokens + estNext > nextLine && nextLine >= hardCeiling) {
    const nextRevision = state.revision + 1;
    const haltReason: BudgetHaltReason =
      state.userMaxTokens !== null ? "user_ceiling_reached" : "ask_line_reached";
    const gate: BudgetApprovalGate = Object.freeze({
      currentLimit: hardCeiling,
      usedTokens: state.usedTokens,
      estimatedNextTokens: estNext,
      suggestedNextLimit: computeSuggestedNextLimit(hardCeiling, state.usedTokens, estNext),
      expectedBudget: hardCeiling,
      expectedRevision: nextRevision,
      reason: haltReason,
      createdAt: input.now,
    });
    return Object.freeze({
      outcome: "halt_waiting_user",
      state: Object.freeze({
        ...state,
        explainLine: nextLine,
        explainedCount: state.explainedCount + 1,
        explanations: Object.freeze([...state.explanations, entry]),
        halted: true,
        haltReason,
        pendingGate: gate,
        revision: nextRevision,
      }),
    });
  }

  return Object.freeze({
    outcome: "raised_explain_line",
    state: Object.freeze({
      ...state,
      explainLine: nextLine,
      explainedCount: state.explainedCount + 1,
      explanations: Object.freeze([...state.explanations, entry]),
      halted: false,
      haltReason: null,
      pendingGate: null,
      revision: state.revision + 1,
    }),
  });
}

export function validateBudgetApproval(
  state: TaskBudgetState,
  input: {
    expectedBudget: number;
    expectedRevision: number;
    nextLimit: number;
  },
): BudgetApprovalValidation {
  if (state.halted && state.haltReason === "user_cancelled") {
    return Object.freeze({
      ok: false,
      error: "task_already_cancelled",
      message: "任务已取消并释放锁，不能再恢复原预算门禁。",
    });
  }
  if (!state.halted || !state.pendingGate) {
    return Object.freeze({
      ok: false,
      error: "no_pending_budget_gate",
      message: "当前任务没有待确认的预算门禁。",
    });
  }
  if (!Number.isFinite(input.expectedBudget) || Math.round(input.expectedBudget) !== state.pendingGate.expectedBudget) {
    return Object.freeze({
      ok: false,
      error: "stale_expected_budget",
      message: "预算上限已变化，本次提额审批已过期，请刷新最新快照后重新确认。",
    });
  }
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision !== state.revision) {
    return Object.freeze({
      ok: false,
      error: "stale_revision",
      message: "任务状态版本已更新，本次提额审批已过期，已拦截重复生效。",
    });
  }
  if (!Number.isFinite(input.nextLimit) || input.nextLimit <= 0) {
    return Object.freeze({
      ok: false,
      error: "invalid_next_limit",
      message: "新的预算上限必须为正整数。",
    });
  }
  const roundedNext = Math.round(input.nextLimit);
  if (roundedNext <= state.usedTokens) {
    return Object.freeze({
      ok: false,
      error: "next_limit_not_above_used",
      message: `新的预算上限（${roundedNext}）必须高于当前已用 Token（${state.usedTokens}）。`,
    });
  }
  const required = state.usedTokens + state.pendingGate.estimatedNextTokens;
  if (roundedNext < required) {
    return Object.freeze({
      ok: false,
      error: "next_limit_below_required",
      message: `新的预算上限（${roundedNext}）不足以覆盖已用与下一步预估总和（${required}）。`,
    });
  }

  return Object.freeze({
    ok: true,
    nextUserMaxTokens: roundedNext,
    nextExplainLine: Math.max(state.explainLine, roundedNext),
    nextAskLine: Math.max(state.askLine, roundedNext),
    nextRevision: state.revision + 1,
  });
}

export function applyBudgetApproval(
  state: TaskBudgetState,
  input: {
    expectedBudget: number;
    expectedRevision: number;
    nextLimit: number;
  },
): Readonly<
  | { ok: true; state: TaskBudgetState }
  | { ok: false; error: Extract<BudgetApprovalValidation, { ok: false }>["error"]; message: string; state: TaskBudgetState }
> {
  const check = validateBudgetApproval(state, input);
  if (!check.ok) {
    return Object.freeze({ ok: false, error: check.error, message: check.message, state });
  }
  return Object.freeze({
    ok: true,
    state: Object.freeze({
      ...state,
      userMaxTokens: check.nextUserMaxTokens,
      explainLine: check.nextExplainLine,
      askLine: check.nextAskLine,
      halted: false,
      haltReason: null,
      pendingGate: null,
      revision: check.nextRevision,
    }),
  });
}

export function applyBudgetCancel(state: TaskBudgetState): TaskBudgetState {
  if (state.halted && state.haltReason === "user_cancelled" && state.pendingGate === null) {
    return state;
  }
  // Preserve every accumulated token (including failed attempts) while releasing the pending gate lock.
  return Object.freeze({
    ...state,
    halted: true,
    haltReason: "user_cancelled",
    pendingGate: null,
    revision: state.revision + 1,
  });
}

export function rebindPendingGate(
  gate: BudgetApprovalGate,
  nextHardLimit: number,
  nextUsedTokens: number,
  nextRevision: number,
): BudgetApprovalGate {
  return Object.freeze({
    ...gate,
    currentLimit: nextHardLimit,
    usedTokens: nextUsedTokens,
    suggestedNextLimit: computeSuggestedNextLimit(nextHardLimit, nextUsedTokens, gate.estimatedNextTokens),
    expectedBudget: nextHardLimit,
    expectedRevision: nextRevision,
  });
}

export function applyTaskUsageReceipt(
  state: TaskBudgetState,
  receipt: TaskUsageReceiptInput,
  seenReceiptIds: ReadonlySet<string>,
): Readonly<{ duplicate: boolean; deltaTokens: number; state: TaskBudgetState }> {
  const receiptId = receipt.receiptId.trim();
  const attemptId = receipt.attemptId.trim();
  if (!receiptId) throw new RangeError("receiptId must be non-empty");
  if (!attemptId) throw new RangeError("attemptId must be non-empty");

  if (seenReceiptIds.has(receiptId)) {
    return Object.freeze({ duplicate: true, deltaTokens: 0, state });
  }

  const missingUsage = receipt.usage === null || receipt.usage === undefined || receipt.usageIncomplete === true;
  const deltaTokens = receipt.usage ? sumRawUsage(receipt.usage) : 0;
  const failedDelta = receipt.outcome === "completed" ? 0 : deltaTokens;

  const executionTokens = state.executionTokens + (receipt.category === "execution" ? deltaTokens : 0);
  const schedulerTokens = state.schedulerTokens + (receipt.category === "scheduler" ? deltaTokens : 0);
  const verificationTokens = state.verificationTokens + (receipt.category === "verification" ? deltaTokens : 0);
  const missingReceiptIds = missingUsage
    ? Object.freeze([...state.missingReceiptIds, receiptId])
    : state.missingReceiptIds;

  const nextUsedTokens = state.usedTokens + deltaTokens;
  const nextRevision = state.revision + 1;
  const nextPendingGate = state.pendingGate
    ? rebindPendingGate(state.pendingGate, effectiveHardLimitOf(state), nextUsedTokens, nextRevision)
    : null;

  return Object.freeze({
    duplicate: false,
    deltaTokens,
    state: Object.freeze({
      ...state,
      usedTokens: nextUsedTokens,
      executionTokens,
      schedulerTokens,
      verificationTokens,
      failedAttemptTokens: state.failedAttemptTokens + failedDelta,
      usageIncomplete: state.usageIncomplete || missingUsage,
      missingReceiptIds,
      receiptCount: state.receiptCount + 1,
      pendingGate: nextPendingGate,
      revision: nextRevision,
    }),
  });
}

export function computeOfficialReconciliation(input: {
  ledgerTotalTokens: number;
  officialTotalTokens: number;
  usageIncomplete?: boolean;
  threshold?: number;
}): OfficialReconciliationResult {
  const ledger = requireNonNegativeInt(input.ledgerTotalTokens, "ledgerTotalTokens");
  const official = requireNonNegativeInt(input.officialTotalTokens, "officialTotalTokens");
  const threshold = input.threshold ?? OFFICIAL_RECONCILIATION_MAX_REL_ERROR;

  if (input.usageIncomplete) {
    return Object.freeze({
      status: "incomplete",
      ledgerTotalTokens: ledger,
      officialTotalTokens: official,
      relativeError: null,
      threshold,
      withinThreshold: false,
    });
  }

  const relativeError =
    official === 0 ? (ledger === 0 ? 0 : 1) : Math.abs(ledger - official) / official;
  const withinThreshold = relativeError <= threshold;
  return Object.freeze({
    status: withinThreshold ? "within_threshold" : "exceeded_threshold",
    ledgerTotalTokens: ledger,
    officialTotalTokens: official,
    relativeError,
    threshold,
    withinThreshold,
  });
}

// ---------------------------------------------------------------------------
// Unified Execution Supervision Decision Engine (P1..P6)
// ---------------------------------------------------------------------------

export type SupervisionEventKind =
  | "reconnect_after_unconfirmed"
  | "silence_watchdog_tick"
  | "pre_dispatch_budget_check"
  | "budget_approval_submit"
  | "budget_cancel_submit"
  | "cancel_settled"
  | "engine_unavailable_or_quota_exhausted"
  | "dependency_failed"
  | "usage_receipt";

export type ReconnectProbeEvidence =
  | Readonly<{ state: "native_turn_active_or_done"; nativeTurnId: string }>
  | Readonly<{ state: "confirmed_not_received"; proofSource: string }>
  | Readonly<{ state: "unprovable"; reason: "bridge_restarted" | "process_table_unreadable" | "no_receipt_match" }>;

export type OriginalAuthorization = Readonly<{
  lockedEngine: boolean;
  lockedComputer: boolean;
  allowEngineFallback: boolean;
  allowWriteScopeExpansion: boolean;
  maxRetries: number;
}>;

export type SupervisionContext = Readonly<{
  taskId: string;
  eventKind: SupervisionEventKind;
  now: number;
  deliveryState?: "delivered" | "queued" | "unconfirmed";
  executionState?: "running" | "waiting_approval" | "waiting_user" | "cancelling" | "blocked_dependency";
  authorization: OriginalAuthorization;
  retryCount?: number;
  reconnectProbe?: ReconnectProbeEvidence;
  /** Watchdog signals (P2) */
  heartbeatAlive?: boolean;
  silenceMs?: number;
  waitingApprovalMs?: number;
  softStallThresholdMs?: number;
  hasRecentProgressEvidence?: boolean;
  /** Budget signals (P3) */
  budgetState?: TaskBudgetState;
  estimatedNextTokens?: number;
  approvalInput?: { expectedBudget: number; expectedRevision: number; nextLimit: number };
  /** Cancel signals (P4) */
  cancelStopReceiptVerified?: boolean;
  partialSideEffects?: readonly string[];
  /** Fallback / Dependency signals (P5) */
  hasFallbackCandidateInSameScope?: boolean;
  fallbackRequiresComputerSwitch?: boolean;
  fallbackRequiresScopeExpansion?: boolean;
  dependencyUnrecoverable?: boolean;
  /** Usage receipt signals (P6) */
  usageReceipt?: TaskUsageReceiptInput;
  seenReceiptIds?: ReadonlySet<string>;
}>;

export type SupervisionAction =
  | "continue_running"
  | "wait_user_approval"
  | "resume_monitoring"
  | "bounded_retry"
  | "mark_unknown_ask_user"
  | "escalate_stalled_verify"
  | "allow_dispatch"
  | "require_owner_explain"
  | "halt_budget_waiting_user"
  | "reject_stale_approval"
  | "resume_after_budget_approval"
  | "confirm_cancelled"
  | "mark_cancel_unverified"
  | "handoff_to_05_reselect"
  | "handoff_to_04_replan"
  | "ask_user_scope_change"
  | "record_usage_applied"
  | "record_usage_duplicate";

export type SupervisionDecision = Readonly<{
  action: SupervisionAction;
  nextExecutionState:
    | "running"
    | "waiting_user"
    | "stalled"
    | "unknown"
    | "cancelled"
    | "cancel_unverified"
    | "handoff_05"
    | "handoff_04";
  resendCount: 0 | 1;
  shouldMarkFailed: boolean;
  shouldBlockDownstream: boolean;
  preserveFailedCost: boolean;
  evidenceComplete: boolean;
  reasonCode: string;
  userMessage: string;
  updatedBudgetState?: TaskBudgetState;
  budgetGate?: BudgetApprovalGate;
  partialSideEffects?: readonly string[];
}>;

export function evaluateSupervisionTransition(ctx: SupervisionContext): SupervisionDecision {
  const retries = ctx.retryCount ?? 0;
  const maxRetries = Math.max(0, ctx.authorization.maxRetries);

  switch (ctx.eventKind) {
    case "reconnect_after_unconfirmed": {
      const probe = ctx.reconnectProbe;
      if (!probe || probe.state === "unprovable") {
        return Object.freeze({
          action: "mark_unknown_ask_user",
          nextExecutionState: "unknown",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: false,
          reasonCode: probe?.state === "unprovable" ? `reconnect_${probe.reason}` : "reconnect_probe_missing",
          userMessage: "重连后无法确认原操作是否已送达执行，为避免重复修改未自动重发，请确认是否手动重发。",
        });
      }
      if (probe.state === "native_turn_active_or_done") {
        return Object.freeze({
          action: "resume_monitoring",
          nextExecutionState: "running",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "reconnect_existing_turn_found",
          userMessage: `重连核实原生回合（${probe.nativeTurnId}）已启动，已自动接续监控，未重复派发。`,
        });
      }
      // probe.state === "confirmed_not_received"
      if (retries < maxRetries) {
        return Object.freeze({
          action: "bounded_retry",
          nextExecutionState: "running",
          resendCount: 1,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "reconnect_confirmed_absent_bounded_retry",
          userMessage: `重连已核实原请求未进入执行（${probe.proofSource}），已在原授权内自动有限重试（第 ${retries + 1}/${maxRetries} 次）。`,
        });
      }
      return Object.freeze({
        action: "mark_unknown_ask_user",
        nextExecutionState: "waiting_user",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: true,
        preserveFailedCost: true,
        evidenceComplete: true,
        reasonCode: "retry_limit_exhausted",
        userMessage: `原请求未送达且已达有限重试上限（${maxRetries} 次），已停下请示下一步。`,
      });
    }

    case "silence_watchdog_tick": {
      // AC-03 Red Line: waiting for user approval/input is NEVER stalled or failed; exclude waiting duration.
      if (ctx.executionState === "waiting_approval" || ctx.executionState === "waiting_user") {
        return Object.freeze({
          action: "wait_user_approval",
          nextExecutionState: "waiting_user",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "waiting_user_approval_excluded",
          userMessage: "任务正在等待你的批准或输入，等待时长不计入超时，也不会被判为失败。",
        });
      }
      const threshold = ctx.softStallThresholdMs ?? 10 * 60_000;
      const effectiveSilence = Math.max(0, (ctx.silenceMs ?? 0) - (ctx.waitingApprovalMs ?? 0));
      if (ctx.hasRecentProgressEvidence || effectiveSilence < threshold) {
        return Object.freeze({
          action: "continue_running",
          nextExecutionState: "running",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "active_progress_observed",
          userMessage: "任务仍在正常推进，无需干预。",
        });
      }
      // Heartbeat alone only proves reachability, NOT effective progress -> escalate verification (never auto-fail / auto-retry).
      return Object.freeze({
        action: "escalate_stalled_verify",
        nextExecutionState: "stalled",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: false,
        preserveFailedCost: true,
        evidenceComplete: Boolean(ctx.heartbeatAlive !== undefined),
        reasonCode: ctx.heartbeatAlive ? "heartbeat_only_no_progress" : "silent_stall_unverified",
        userMessage: ctx.heartbeatAlive
          ? "连接在线但长时间无实质进展，已触发状态核查并提示确认（未自动标为失败或重派）。"
          : "长时间无进展与回执信号，已升级核查并等待确认（未自动重派）。",
      });
    }

    case "pre_dispatch_budget_check": {
      if (!ctx.budgetState) {
        return Object.freeze({
          action: "allow_dispatch",
          nextExecutionState: "running",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "no_budget_configured",
          userMessage: "未设置预算限制，允许继续派发。",
        });
      }
      const evalRes = evaluateBudgetGate(ctx.budgetState, ctx.estimatedNextTokens ?? 0, ctx.now);
      if (evalRes.decision === "allow") {
        return Object.freeze({
          action: "allow_dispatch",
          nextExecutionState: "running",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: evalRes.reasonCode,
          userMessage: "任务仍在预算范围内，允许继续派发。",
          updatedBudgetState: ctx.budgetState,
        });
      }
      if (evalRes.decision === "require_owner_explain") {
        return Object.freeze({
          action: "require_owner_explain",
          nextExecutionState: "running",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: evalRes.reasonCode,
          userMessage: `已超过当前预估线（${evalRes.activeExplainLine}），需先由执行者说明原因并更新预期（第 ${evalRes.explainedCount + 1}/${evalRes.maxExplains} 次）。`,
          updatedBudgetState: ctx.budgetState,
        });
      }
      if (evalRes.decision === "blocked_cancelled") {
        return Object.freeze({
          action: "confirm_cancelled",
          nextExecutionState: "cancelled",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "user_cancelled",
          userMessage: "任务已被用户取消，已拦截派发并保留历史花费账本。",
          updatedBudgetState: ctx.budgetState,
        });
      }
      const haltedState = ctx.budgetState.halted && ctx.budgetState.pendingGate
        ? ctx.budgetState
        : applyBudgetHalt(ctx.budgetState, evalRes.gate);
      return Object.freeze({
        action: "halt_budget_waiting_user",
        nextExecutionState: "waiting_user",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: true,
        preserveFailedCost: true,
        evidenceComplete: true,
        reasonCode: evalRes.haltReason,
        userMessage: `任务已用 ${ctx.budgetState.usedTokens} Token，下一步预计 ${ctx.estimatedNextTokens ?? 0}，触及上限 ${evalRes.gate.currentLimit}，已暂停等待确认提额或取消。`,
        updatedBudgetState: haltedState,
        budgetGate: haltedState.pendingGate ?? evalRes.gate,
      });
    }

    case "budget_approval_submit": {
      if (!ctx.budgetState || !ctx.approvalInput) {
        return Object.freeze({
          action: "reject_stale_approval",
          nextExecutionState: "waiting_user",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: false,
          reasonCode: "missing_approval_context",
          userMessage: "缺少预算状态或审批参数，已拒绝本次提额请求。",
        });
      }
      const res = applyBudgetApproval(ctx.budgetState, ctx.approvalInput);
      if (!res.ok) {
        return Object.freeze({
          action: "reject_stale_approval",
          nextExecutionState: ctx.budgetState.haltReason === "user_cancelled" ? "cancelled" : "waiting_user",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: res.error,
          userMessage: res.message,
          updatedBudgetState: res.state,
        });
      }
      return Object.freeze({
        action: "resume_after_budget_approval",
        nextExecutionState: "running",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: false,
        preserveFailedCost: true,
        evidenceComplete: true,
        reasonCode: "budget_raise_approved",
        userMessage: `预算上限已确认提高至 ${res.state.userMaxTokens} Token，已恢复任务执行。`,
        updatedBudgetState: res.state,
      });
    }

    case "budget_cancel_submit": {
      const updated = ctx.budgetState ? applyBudgetCancel(ctx.budgetState) : undefined;
      return Object.freeze({
        action: "confirm_cancelled",
        nextExecutionState: "cancelled",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: true,
        preserveFailedCost: true,
        evidenceComplete: true,
        reasonCode: "budget_gate_cancelled_by_user",
        userMessage: "已按要求取消任务并释放锁，历史已消耗 Token 完整保留在账本中。",
        updatedBudgetState: updated,
      });
    }

    case "cancel_settled": {
      const effects = ctx.partialSideEffects ? Object.freeze([...ctx.partialSideEffects]) : Object.freeze([]);
      if (ctx.cancelStopReceiptVerified) {
        return Object.freeze({
          action: "confirm_cancelled",
          nextExecutionState: "cancelled",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "cancel_stop_verified",
          userMessage:
            effects.length > 0
              ? `已收到引擎停机回执确认停止（此前已产生 ${effects.length} 项局部变更，并已保留花费账本）。`
              : "已收到引擎停机回执确认停止，任务已安全终止并保留账本。",
          partialSideEffects: effects,
        });
      }
      return Object.freeze({
        action: "mark_cancel_unverified",
        nextExecutionState: "cancel_unverified",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: true,
        preserveFailedCost: true,
        evidenceComplete: false,
        reasonCode: "cancel_stop_receipt_missing",
        userMessage: "已发出停止请求但未收到停机回执，暂不能确认已停下；已阻止后续步骤启动，待重连核实。",
        partialSideEffects: effects,
      });
    }

    case "engine_unavailable_or_quota_exhausted": {
      const canFallbackInScope =
        !ctx.authorization.lockedEngine &&
        ctx.authorization.allowEngineFallback &&
        ctx.hasFallbackCandidateInSameScope === true &&
        !(ctx.authorization.lockedComputer && ctx.fallbackRequiresComputerSwitch === true) &&
        !(!ctx.authorization.allowWriteScopeExpansion && ctx.fallbackRequiresScopeExpansion === true);

      if (canFallbackInScope) {
        return Object.freeze({
          action: "handoff_to_05_reselect",
          nextExecutionState: "handoff_05",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "fallback_within_original_authorization",
          userMessage: "当前引擎不可用或额度不足，但原授权允许同范围内切换，已交回 05 重选目标并保留已有花费账本。",
        });
      }

      const why = ctx.authorization.lockedEngine
        ? "engine_locked_by_user"
        : ctx.fallbackRequiresComputerSwitch && ctx.authorization.lockedComputer
          ? "computer_switch_requires_consent"
          : ctx.fallbackRequiresScopeExpansion && !ctx.authorization.allowWriteScopeExpansion
            ? "scope_expansion_requires_consent"
            : "no_authorized_fallback";
      return Object.freeze({
        action: "ask_user_scope_change",
        nextExecutionState: "waiting_user",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: true,
        preserveFailedCost: true,
        evidenceComplete: true,
        reasonCode: why,
        userMessage: "当前引擎不可用或额度不足，继续恢复将超出原授权范围，已暂停请示，未静默切换目标。",
      });
    }

    case "dependency_failed": {
      if (ctx.dependencyUnrecoverable !== false) {
        return Object.freeze({
          action: "handoff_to_04_replan",
          nextExecutionState: "handoff_04",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: true,
          preserveFailedCost: true,
          evidenceComplete: true,
          reasonCode: "upstream_dependency_failed",
          userMessage: "前置依赖失败且不可局部继续，已阻止下游步骤白耗 Token，并退回 04 重排计划。",
        });
      }
      return Object.freeze({
        action: "continue_running",
        nextExecutionState: "running",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: false,
        preserveFailedCost: true,
        evidenceComplete: true,
        reasonCode: "dependency_recovered",
        userMessage: "前置依赖已恢复，可继续推进。",
      });
    }

    case "usage_receipt": {
      if (!ctx.budgetState || !ctx.usageReceipt) {
        return Object.freeze({
          action: "record_usage_duplicate",
          nextExecutionState: "running",
          resendCount: 0,
          shouldMarkFailed: false,
          shouldBlockDownstream: false,
          preserveFailedCost: true,
          evidenceComplete: false,
          reasonCode: "missing_receipt_context",
          userMessage: "缺少账本或回执信息，未入账。",
        });
      }
      const applied = applyTaskUsageReceipt(
        ctx.budgetState,
        ctx.usageReceipt,
        ctx.seenReceiptIds ?? new Set<string>(),
      );
      return Object.freeze({
        action: applied.duplicate ? "record_usage_duplicate" : "record_usage_applied",
        nextExecutionState: applied.state.halted ? "waiting_user" : "running",
        resendCount: 0,
        shouldMarkFailed: false,
        shouldBlockDownstream: applied.state.halted,
        preserveFailedCost: true,
        evidenceComplete: !applied.state.usageIncomplete,
        reasonCode: applied.duplicate
          ? "usage_receipt_deduped"
          : applied.state.usageIncomplete
            ? "usage_recorded_incomplete"
            : "usage_recorded",
        userMessage: applied.duplicate
          ? "重复用量回执已幂等忽略（0 重计）。"
          : applied.state.usageIncomplete
            ? "已记录已知用量并显式标注账本不完整（未伪造为 0）。"
            : "已幂等记入本次尝试实际用量。",
        updatedBudgetState: applied.state,
      });
    }
  }
}
