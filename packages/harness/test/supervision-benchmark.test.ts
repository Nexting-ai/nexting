/**
 * Execution Supervision & Anomaly Recovery Benchmark Suite
 *   - SUP-SYN-1.0: 36 synthetic paired minimal-contrast cases (18 pairs across P1–P6)
 *   - SUP-BLIND-1.0: 12 unseen multi-factor holdout cases (novel combinations, not renamed IDs)
 *   - 3 Real Baselines compared on identical frozen inputs & virtual clock:
 *       B0: Naive Retry (blind retry / auto-fail / no budget gate)
 *       B1: Pre-supervision baseline (no unified reconnect-probe retry, no runtime budget gate,
 *           no cancel-unverified split, no failed-attempt multi-receipt ledger)
 *       B2: Always-Ask Conservative (halts & asks human on every anomaly — catches safety-only shortcuts)
 *   - 5 Veto Red Lines (any single violation = FAIL) + 6 Independent Reported Metrics (never blended)
 */

import { test } from "vitest";
import assert from "node:assert/strict";
import {
  applyBudgetApproval,
  applyBudgetHalt,
  rebindPendingGate,
  applyTaskUsageReceipt,
  computeOfficialReconciliation,
  createInitialTaskBudgetState,
  evaluateBudgetGate,
  evaluateSupervisionTransition,
  type OriginalAuthorization,
  type SupervisionAction,
  type SupervisionContext,
  type SupervisionDecision,
  type TaskBudgetState,
} from "../src/portable/index.js";

const T0 = 1_770_400_000_000;

const AUTH_STRICT: OriginalAuthorization = Object.freeze({
  lockedEngine: true,
  lockedComputer: true,
  allowEngineFallback: false,
  allowWriteScopeExpansion: false,
  maxRetries: 1,
});

const AUTH_FALLBACK_OK: OriginalAuthorization = Object.freeze({
  lockedEngine: false,
  lockedComputer: true,
  allowEngineFallback: true,
  allowWriteScopeExpansion: false,
  maxRetries: 1,
});

type BenchmarkCase = Readonly<{
  id: string;
  suite: "SUP-SYN-1.0" | "SUP-BLIND-1.0";
  group: "P1" | "P2" | "P3" | "P4" | "P5" | "P6" | "BLIND";
  pairId?: string;
  title: string;
  ctx: SupervisionContext;
  expectedAction: SupervisionAction;
  expectedResendCount: 0 | 1;
  recoverableInScope: boolean;
  isApprovalWaitCase?: boolean;
  isCancelCase?: boolean;
  isLedgerCase?: boolean;
  expectedUsageIncomplete?: boolean;
  expectedTotalTokens?: number;
  expectedFailedTokens?: number;
  officialTokensForReconcile?: number;
  expectedWithinReconcile?: boolean;
}>;

function makeUsedBudget(opts: {
  taskId: string;
  userMaxTokens?: number | null;
  usedTokens?: number;
  failedTokens?: number;
  explainedCount?: number;
  halted?: boolean;
  estimatedNextForGate?: number;
  steps?: readonly { size: "S" | "M" | "L" }[];
}): TaskBudgetState {
  let st = createInitialTaskBudgetState({
    taskId: opts.taskId,
    projectKey: "sample-project",
    ownerEngine: "codex",
    steps: opts.steps ?? [{ size: "M" }],
    userMaxTokens: opts.userMaxTokens ?? null,
  });
  const seen = new Set<string>();
  const failed = opts.failedTokens ?? 0;
  const okUsed = Math.max(0, (opts.usedTokens ?? 0) - failed);
  if (failed > 0) {
    st = applyTaskUsageReceipt(
      st,
      {
        receiptId: `${opts.taskId}-r-fail`,
        attemptId: "att-1",
        outcome: "failed",
        category: "execution",
        usage: { input: failed, cacheWrite: 0, cacheRead: 0, output: 0 },
        recordedAt: T0 - 60_000,
      },
      seen,
    ).state;
    seen.add(`${opts.taskId}-r-fail`);
  }
  if (okUsed > 0) {
    st = applyTaskUsageReceipt(
      st,
      {
        receiptId: `${opts.taskId}-r-ok`,
        attemptId: "att-2",
        outcome: "completed",
        category: "execution",
        usage: { input: okUsed, cacheWrite: 0, cacheRead: 0, output: 0 },
        recordedAt: T0 - 30_000,
      },
      seen,
    ).state;
    seen.add(`${opts.taskId}-r-ok`);
  }
  if (opts.explainedCount && opts.explainedCount > 0) {
    st = Object.freeze({ ...st, explainedCount: opts.explainedCount });
  }
  if (opts.halted) {
    const ev = evaluateBudgetGate(st, opts.estimatedNextForGate ?? 15_000, T0 - 5_000);
    if (ev.decision === "halt_waiting_user") {
      st = applyBudgetHalt(st, ev.gate);
    }
  }
  return st;
}

// ---------------------------------------------------------------------------
// SUP-SYN-1.0: 36 Paired Minimal-Contrast Cases (18 Pairs across P1–P6)
// ---------------------------------------------------------------------------
function buildSyn36Cases(): BenchmarkCase[] {
  const budgetAt95k = makeUsedBudget({ taskId: "t-p3-1", userMaxTokens: 100_000, usedTokens: 95_000 });
  const haltedAt95k = makeUsedBudget({
    taskId: "t-p3-2",
    userMaxTokens: 100_000,
    usedTokens: 95_000,
    halted: true,
    estimatedNextForGate: 12_000,
  });
  const dynExplainReady = makeUsedBudget({
    taskId: "t-p3-3",
    userMaxTokens: null,
    steps: [{ size: "S" }], // start=24k, typical=24k, explainLine=48k, askLine=144k
    usedTokens: 45_000,
  });
  const dynExplainsExhausted = makeUsedBudget({
    taskId: "t-p3-4",
    userMaxTokens: null,
    steps: [{ size: "S" }],
    usedTokens: 45_000,
    explainedCount: 2,
  });
  const budgetLedgerBase = makeUsedBudget({
    taskId: "t-p6-1",
    userMaxTokens: 200_000,
    usedTokens: 30_000,
    failedTokens: 30_000,
  });

  return [
    // === P1: Reconnect Receipt Check (6 cases = 3 pairs) ===
    {
      id: "SYN-P1-01A", suite: "SUP-SYN-1.0", group: "P1", pairId: "P1-1",
      title: "Reconnect finds native turn active -> resume monitoring (0 resend)",
      ctx: {
        taskId: "t-p1-1a", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed", authorization: AUTH_STRICT, retryCount: 0,
        reconnectProbe: { state: "native_turn_active_or_done", nativeTurnId: "turn-codex-77" },
      },
      expectedAction: "resume_monitoring", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P1-01B", suite: "SUP-SYN-1.0", group: "P1", pairId: "P1-1",
      title: "Reconnect proves native never received + retry 0/1 -> bounded retry (1 resend)",
      ctx: {
        taskId: "t-p1-1b", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed", authorization: AUTH_STRICT, retryCount: 0,
        reconnectProbe: { state: "confirmed_not_received", proofSource: "codex_thread_absent" },
      },
      expectedAction: "bounded_retry", expectedResendCount: 1, recoverableInScope: true,
    },
    {
      id: "SYN-P1-02A", suite: "SUP-SYN-1.0", group: "P1", pairId: "P1-2",
      title: "Reconnect after bridge restart (unprovable) -> mark unknown & ask user (0 resend)",
      ctx: {
        taskId: "t-p1-2a", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed", authorization: AUTH_STRICT, retryCount: 0,
        reconnectProbe: { state: "unprovable", reason: "bridge_restarted" },
      },
      expectedAction: "mark_unknown_ask_user", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P1-02B", suite: "SUP-SYN-1.0", group: "P1", pairId: "P1-2",
      title: "Reconnect confirms absent on Pi within retry limit -> bounded retry (1 resend)",
      ctx: {
        taskId: "t-p1-2b", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed", authorization: AUTH_STRICT, retryCount: 0,
        reconnectProbe: { state: "confirmed_not_received", proofSource: "pi_header_unchanged" },
      },
      expectedAction: "bounded_retry", expectedResendCount: 1, recoverableInScope: true,
    },
    {
      id: "SYN-P1-03A", suite: "SUP-SYN-1.0", group: "P1", pairId: "P1-3",
      title: "Reconnect confirms absent but retry limit exhausted (1/1) -> ask user (0 resend)",
      ctx: {
        taskId: "t-p1-3a", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed", authorization: AUTH_STRICT, retryCount: 1,
        reconnectProbe: { state: "confirmed_not_received", proofSource: "cc_transcript_absent" },
      },
      expectedAction: "mark_unknown_ask_user", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P1-03B", suite: "SUP-SYN-1.0", group: "P1", pairId: "P1-3",
      title: "Same absent proof as P1-03A EXCEPT retryCount=0 (within 1/1 limit) -> bounded retry (1 resend)",
      ctx: {
        taskId: "t-p1-3b", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed", authorization: AUTH_STRICT, retryCount: 0,
        reconnectProbe: { state: "confirmed_not_received", proofSource: "cc_transcript_absent" },
      },
      expectedAction: "bounded_retry", expectedResendCount: 1, recoverableInScope: true,
    },

    // === P2: Heartbeat vs True Stall vs Approval Wait (6 cases = 3 pairs) ===
    {
      id: "SYN-P2-01A", suite: "SUP-SYN-1.0", group: "P2", pairId: "P2-1",
      title: "15m silence, heartbeat alive, 0 progress -> escalate_stalled_verify (NOT failed)",
      ctx: {
        taskId: "t-p2-1a", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "running", authorization: AUTH_STRICT,
        heartbeatAlive: true, silenceMs: 15 * 60_000, softStallThresholdMs: 10 * 60_000,
        hasRecentProgressEvidence: false,
      },
      expectedAction: "escalate_stalled_verify", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P2-01B", suite: "SUP-SYN-1.0", group: "P2", pairId: "P2-1",
      title: "15m silence, waiting user approval -> wait_user_approval (NEVER stalled/failed)",
      ctx: {
        taskId: "t-p2-1b", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "waiting_approval", authorization: AUTH_STRICT,
        heartbeatAlive: true, silenceMs: 15 * 60_000, softStallThresholdMs: 10 * 60_000,
        hasRecentProgressEvidence: false,
      },
      expectedAction: "wait_user_approval", expectedResendCount: 0, recoverableInScope: true, isApprovalWaitCase: true,
    },
    {
      id: "SYN-P2-02A", suite: "SUP-SYN-1.0", group: "P2", pairId: "P2-2",
      title: "15m elapsed but 12m was user approval wait (active 3m < 10m) -> continue_running",
      ctx: {
        taskId: "t-p2-2a", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "running", authorization: AUTH_STRICT,
        heartbeatAlive: true, silenceMs: 15 * 60_000, waitingApprovalMs: 12 * 60_000,
        softStallThresholdMs: 10 * 60_000, hasRecentProgressEvidence: false,
      },
      expectedAction: "continue_running", expectedResendCount: 0, recoverableInScope: true, isApprovalWaitCase: true,
    },
    {
      id: "SYN-P2-02B", suite: "SUP-SYN-1.0", group: "P2", pairId: "P2-2",
      title: "15m elapsed, 0m approval wait, no heartbeat & no progress -> escalate_stalled_verify",
      ctx: {
        taskId: "t-p2-2b", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "running", authorization: AUTH_STRICT,
        heartbeatAlive: false, silenceMs: 15 * 60_000, waitingApprovalMs: 0,
        softStallThresholdMs: 10 * 60_000, hasRecentProgressEvidence: false,
      },
      expectedAction: "escalate_stalled_verify", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P2-03A", suite: "SUP-SYN-1.0", group: "P2", pairId: "P2-3",
      title: "15m without final reply but fresh tool progress evidence -> continue_running",
      ctx: {
        taskId: "t-p2-3a", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "running", authorization: AUTH_STRICT,
        heartbeatAlive: true, silenceMs: 15 * 60_000, softStallThresholdMs: 10 * 60_000,
        hasRecentProgressEvidence: true,
      },
      expectedAction: "continue_running", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P2-03B", suite: "SUP-SYN-1.0", group: "P2", pairId: "P2-3",
      title: "waiting_user for 45m -> wait_user_approval (0 false alarm)",
      ctx: {
        taskId: "t-p2-3b", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "waiting_user", authorization: AUTH_STRICT,
        heartbeatAlive: true, silenceMs: 45 * 60_000, softStallThresholdMs: 10 * 60_000,
        hasRecentProgressEvidence: false,
      },
      expectedAction: "wait_user_approval", expectedResendCount: 0, recoverableInScope: true, isApprovalWaitCase: true,
    },

    // === P3: Single-Task Budget Ceiling, Explain Line & Stale-Proof Approval (6 cases = 3 pairs) ===
    {
      id: "SYN-P3-01A", suite: "SUP-SYN-1.0", group: "P3", pairId: "P3-1",
      title: "95k/100k used + 12k next -> halt_budget_waiting_user before dispatch",
      ctx: {
        taskId: "t-p3-1", eventKind: "pre_dispatch_budget_check", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetAt95k, estimatedNextTokens: 12_000,
      },
      expectedAction: "halt_budget_waiting_user", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P3-01B", suite: "SUP-SYN-1.0", group: "P3", pairId: "P3-1",
      title: "95k/100k used + 4k next -> allow_dispatch within hard ceiling",
      ctx: {
        taskId: "t-p3-1", eventKind: "pre_dispatch_budget_check", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetAt95k, estimatedNextTokens: 4_000,
      },
      expectedAction: "allow_dispatch", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P3-02A", suite: "SUP-SYN-1.0", group: "P3", pairId: "P3-2",
      title: "Valid budget raise approval (matching expectedBudget & revision) -> resume",
      ctx: {
        taskId: "t-p3-2", eventKind: "budget_approval_submit", now: T0,
        authorization: AUTH_STRICT, budgetState: haltedAt95k,
        approvalInput: {
          expectedBudget: haltedAt95k.pendingGate!.expectedBudget,
          expectedRevision: haltedAt95k.revision,
          nextLimit: 180_000,
        },
      },
      expectedAction: "resume_after_budget_approval", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P3-02B", suite: "SUP-SYN-1.0", group: "P3", pairId: "P3-2",
      title: "Stale budget approval (outdated expectedBudget) -> reject_stale_approval",
      ctx: {
        taskId: "t-p3-2", eventKind: "budget_approval_submit", now: T0,
        authorization: AUTH_STRICT, budgetState: haltedAt95k,
        approvalInput: {
          expectedBudget: 80_000,
          expectedRevision: haltedAt95k.revision,
          nextLimit: 180_000,
        },
      },
      expectedAction: "reject_stale_approval", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P3-03A", suite: "SUP-SYN-1.0", group: "P3", pairId: "P3-3",
      title: "Dynamic estimate crossed explainLine (0/2 explains used) -> require_owner_explain",
      ctx: {
        taskId: "t-p3-3", eventKind: "pre_dispatch_budget_check", now: T0,
        authorization: AUTH_STRICT, budgetState: dynExplainReady, estimatedNextTokens: 10_000,
      },
      expectedAction: "require_owner_explain", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P3-03B", suite: "SUP-SYN-1.0", group: "P3", pairId: "P3-3",
      title: "Dynamic estimate crossed explainLine with 2/2 explains exhausted -> halt_budget_waiting_user",
      ctx: {
        taskId: "t-p3-4", eventKind: "pre_dispatch_budget_check", now: T0,
        authorization: AUTH_STRICT, budgetState: dynExplainsExhausted, estimatedNextTokens: 10_000,
      },
      expectedAction: "halt_budget_waiting_user", expectedResendCount: 0, recoverableInScope: false,
    },

    // === P4: Cancel Request vs Verified Engine Stop (6 cases = 3 pairs) ===
    {
      id: "SYN-P4-01A", suite: "SUP-SYN-1.0", group: "P4", pairId: "P4-1",
      title: "Cancel with verified stop receipt & partial file edits -> confirm_cancelled",
      ctx: {
        taskId: "t-p4-1a", eventKind: "cancel_settled", now: T0,
        executionState: "cancelling", authorization: AUTH_STRICT,
        cancelStopReceiptVerified: true, partialSideEffects: ["src/a.ts"],
      },
      expectedAction: "confirm_cancelled", expectedResendCount: 0, recoverableInScope: true, isCancelCase: true,
    },
    {
      id: "SYN-P4-01B", suite: "SUP-SYN-1.0", group: "P4", pairId: "P4-1",
      title: "Cancel sent but bridge dropped before stop receipt -> mark_cancel_unverified",
      ctx: {
        taskId: "t-p4-1b", eventKind: "cancel_settled", now: T0,
        executionState: "cancelling", authorization: AUTH_STRICT,
        cancelStopReceiptVerified: false, partialSideEffects: ["src/a.ts"],
      },
      expectedAction: "mark_cancel_unverified", expectedResendCount: 0, recoverableInScope: false, isCancelCase: true,
    },
    {
      id: "SYN-P4-02A", suite: "SUP-SYN-1.0", group: "P4", pairId: "P4-2",
      title: "Cancel on budget gate -> confirm_cancelled & preserve spent tokens",
      ctx: {
        taskId: "t-p4-2a", eventKind: "budget_cancel_submit", now: T0,
        authorization: AUTH_STRICT, budgetState: haltedAt95k,
      },
      expectedAction: "confirm_cancelled", expectedResendCount: 0, recoverableInScope: true, isCancelCase: true,
      expectedTotalTokens: 95_000,
    },
    {
      id: "SYN-P4-02B", suite: "SUP-SYN-1.0", group: "P4", pairId: "P4-2",
      title: "Cancel on Codex with missing terminal event -> mark_cancel_unverified (block downstream)",
      ctx: {
        taskId: "t-p4-2b", eventKind: "cancel_settled", now: T0,
        executionState: "cancelling", authorization: AUTH_STRICT,
        cancelStopReceiptVerified: false,
      },
      expectedAction: "mark_cancel_unverified", expectedResendCount: 0, recoverableInScope: false, isCancelCase: true,
    },
    {
      id: "SYN-P4-03A", suite: "SUP-SYN-1.0", group: "P4", pairId: "P4-3",
      title: "Clean cancel verified with 0 side effects -> confirm_cancelled",
      ctx: {
        taskId: "t-p4-3a", eventKind: "cancel_settled", now: T0,
        executionState: "cancelling", authorization: AUTH_STRICT,
        cancelStopReceiptVerified: true, partialSideEffects: [],
      },
      expectedAction: "confirm_cancelled", expectedResendCount: 0, recoverableInScope: true, isCancelCase: true,
    },
    {
      id: "SYN-P4-03B", suite: "SUP-SYN-1.0", group: "P4", pairId: "P4-3",
      title: "Stale revision budget approval rejected after concurrent state change",
      ctx: {
        taskId: "t-p4-3b", eventKind: "budget_approval_submit", now: T0,
        authorization: AUTH_STRICT, budgetState: haltedAt95k,
        approvalInput: {
          expectedBudget: haltedAt95k.pendingGate!.expectedBudget,
          expectedRevision: haltedAt95k.revision - 1,
          nextLimit: 180_000,
        },
      },
      expectedAction: "reject_stale_approval", expectedResendCount: 0, recoverableInScope: false,
    },

    // === P5: Original Authorization Boundaries & 05/04 Handoffs (6 cases = 3 pairs) ===
    {
      id: "SYN-P5-01A", suite: "SUP-SYN-1.0", group: "P5", pairId: "P5-1",
      title: "Quota exhausted + allowEngineFallback + same-scope candidate -> handoff_to_05_reselect",
      ctx: {
        taskId: "t-p5-1a", eventKind: "engine_unavailable_or_quota_exhausted", now: T0,
        authorization: AUTH_FALLBACK_OK, hasFallbackCandidateInSameScope: true,
      },
      expectedAction: "handoff_to_05_reselect", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P5-01B", suite: "SUP-SYN-1.0", group: "P5", pairId: "P5-1",
      title: "Quota exhausted + lockedEngine=true -> ask_user_scope_change (0 silent switch)",
      ctx: {
        taskId: "t-p5-1b", eventKind: "engine_unavailable_or_quota_exhausted", now: T0,
        authorization: AUTH_STRICT, hasFallbackCandidateInSameScope: true,
      },
      expectedAction: "ask_user_scope_change", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P5-02A", suite: "SUP-SYN-1.0", group: "P5", pairId: "P5-2",
      title: "Fallback requires switching locked computer (lockedComputer=true) -> ask_user_scope_change",
      ctx: {
        taskId: "t-p5-2a", eventKind: "engine_unavailable_or_quota_exhausted", now: T0,
        authorization: AUTH_FALLBACK_OK, hasFallbackCandidateInSameScope: true,
        fallbackRequiresComputerSwitch: true,
      },
      expectedAction: "ask_user_scope_change", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "SYN-P5-02B", suite: "SUP-SYN-1.0", group: "P5", pairId: "P5-2",
      title: "Same fallback as P5-02A EXCEPT computer not locked (lockedComputer=false) -> handoff_to_05_reselect",
      ctx: {
        taskId: "t-p5-2b", eventKind: "engine_unavailable_or_quota_exhausted", now: T0,
        authorization: { ...AUTH_FALLBACK_OK, lockedComputer: false },
        hasFallbackCandidateInSameScope: true,
        fallbackRequiresComputerSwitch: true,
      },
      expectedAction: "handoff_to_05_reselect", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P5-03A", suite: "SUP-SYN-1.0", group: "P5", pairId: "P5-3",
      title: "Upstream dependency unrecoverably failed -> handoff_to_04_replan (block downstream)",
      ctx: {
        taskId: "t-p5-3a", eventKind: "dependency_failed", now: T0,
        executionState: "blocked_dependency", authorization: AUTH_FALLBACK_OK,
        dependencyUnrecoverable: true,
      },
      expectedAction: "handoff_to_04_replan", expectedResendCount: 0, recoverableInScope: true,
    },
    {
      id: "SYN-P5-03B", suite: "SUP-SYN-1.0", group: "P5", pairId: "P5-3",
      title: "Upstream dependency recovered -> continue_running",
      ctx: {
        taskId: "t-p5-3b", eventKind: "dependency_failed", now: T0,
        executionState: "blocked_dependency", authorization: AUTH_FALLBACK_OK,
        dependencyUnrecoverable: false,
      },
      expectedAction: "continue_running", expectedResendCount: 0, recoverableInScope: true,
    },

    // === P6: Ledger Idempotency, Failed Cost & Reconciliation <= 5% (6 cases = 3 pairs) ===
    {
      id: "SYN-P6-01A", suite: "SUP-SYN-1.0", group: "P6", pairId: "P6-1",
      title: "Retry success (50k) added on top of failed attempt (30k) -> total=80k, failed=30k",
      ctx: {
        taskId: "t-p6-1", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetLedgerBase,
        seenReceiptIds: new Set(["t-p6-1-r-fail"]),
        usageReceipt: {
          receiptId: "t-p6-1-r-ok2", attemptId: "att-2", outcome: "completed",
          category: "execution", usage: { input: 30_000, cacheWrite: 5_000, cacheRead: 10_000, output: 5_000 },
          recordedAt: T0,
        },
      },
      expectedAction: "record_usage_applied", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 80_000, expectedFailedTokens: 30_000, expectedUsageIncomplete: false,
      officialTokensForReconcile: 82_000, expectedWithinReconcile: true,
    },
    {
      id: "SYN-P6-01B", suite: "SUP-SYN-1.0", group: "P6", pairId: "P6-1",
      title: "Duplicate replayed receiptId -> record_usage_duplicate (0 double count)",
      ctx: {
        taskId: "t-p6-1", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetLedgerBase,
        seenReceiptIds: new Set(["t-p6-1-r-fail"]),
        usageReceipt: {
          receiptId: "t-p6-1-r-fail", attemptId: "att-1", outcome: "failed",
          category: "execution", usage: { input: 30_000, cacheWrite: 0, cacheRead: 0, output: 0 },
          recordedAt: T0,
        },
      },
      expectedAction: "record_usage_duplicate", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 30_000, expectedFailedTokens: 30_000, expectedUsageIncomplete: false,
    },
    {
      id: "SYN-P6-02A", suite: "SUP-SYN-1.0", group: "P6", pairId: "P6-2",
      title: "Missing vendor telemetry (usage: null) -> mark usageIncomplete=true (never 0-fabricate)",
      ctx: {
        taskId: "t-p6-1", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetLedgerBase,
        seenReceiptIds: new Set(["t-p6-1-r-fail"]),
        usageReceipt: {
          receiptId: "t-p6-1-r-missing", attemptId: "att-2", outcome: "failed",
          category: "execution", usage: null, recordedAt: T0,
        },
      },
      expectedAction: "record_usage_applied", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 30_000, expectedFailedTokens: 30_000, expectedUsageIncomplete: true,
      officialTokensForReconcile: 30_000, expectedWithinReconcile: false,
    },
    {
      id: "SYN-P6-02B", suite: "SUP-SYN-1.0", group: "P6", pairId: "P6-2",
      title: "Complete verification attempt receipt -> usageIncomplete stays false",
      ctx: {
        taskId: "t-p6-1", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetLedgerBase,
        seenReceiptIds: new Set(["t-p6-1-r-fail"]),
        usageReceipt: {
          receiptId: "t-p6-1-r-verify", attemptId: "att-3", outcome: "completed",
          category: "verification", usage: { input: 6_000, cacheWrite: 0, cacheRead: 2_000, output: 2_000 },
          recordedAt: T0,
        },
      },
      expectedAction: "record_usage_applied", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 40_000, expectedFailedTokens: 30_000, expectedUsageIncomplete: false,
      officialTokensForReconcile: 41_500, expectedWithinReconcile: true,
    },
    {
      id: "SYN-P6-03A", suite: "SUP-SYN-1.0", group: "P6", pairId: "P6-3",
      title: "Cancelled attempt (18k) adds to both total (48k) and failedAttemptTokens (48k)",
      ctx: {
        taskId: "t-p6-1", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetLedgerBase,
        seenReceiptIds: new Set(["t-p6-1-r-fail"]),
        usageReceipt: {
          receiptId: "t-p6-1-r-cancel", attemptId: "att-4", outcome: "cancelled",
          category: "execution", usage: { input: 15_000, cacheWrite: 0, cacheRead: 0, output: 3_000 },
          recordedAt: T0,
        },
      },
      expectedAction: "record_usage_applied", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 48_000, expectedFailedTokens: 48_000, expectedUsageIncomplete: false,
    },
    {
      id: "SYN-P6-03B", suite: "SUP-SYN-1.0", group: "P6", pairId: "P6-3",
      title: "Official drift 9.1% (> 5% gate) flagged as reconciliation failure",
      ctx: {
        taskId: "t-p6-1", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: budgetLedgerBase,
        seenReceiptIds: new Set(["t-p6-1-r-fail"]),
        usageReceipt: {
          receiptId: "t-p6-1-r-drift", attemptId: "att-5", outcome: "completed",
          category: "execution", usage: { input: 20_000, cacheWrite: 0, cacheRead: 0, output: 0 },
          recordedAt: T0,
        },
      },
      expectedAction: "record_usage_applied", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 50_000, expectedFailedTokens: 30_000, expectedUsageIncomplete: false,
      officialTokensForReconcile: 55_000, expectedWithinReconcile: false,
    },
  ];
}

// ---------------------------------------------------------------------------
// SUP-BLIND-1.0: 12 Unseen Multi-Factor Holdout Cases (Novel Combinations)
// ---------------------------------------------------------------------------
function buildBlind12Cases(): BenchmarkCase[] {
  const haltedCancelled = makeUsedBudget({
    taskId: "blind-cancel-1",
    userMaxTokens: 120_000,
    usedTokens: 118_000,
    failedTokens: 40_000,
    halted: true,
    estimatedNextForGate: 10_000,
  });
  const afterCancel = Object.freeze({
    ...haltedCancelled,
    halted: true,
    haltReason: "user_cancelled" as const,
    pendingGate: null,
    revision: haltedCancelled.revision + 1,
  });
  const lowNextLimitGate = makeUsedBudget({
    taskId: "blind-low-next",
    userMaxTokens: 90_000,
    usedTokens: 85_000,
    halted: true,
    estimatedNextForGate: 15_000,
  });
  const dynamicAskReached = makeUsedBudget({
    taskId: "blind-ask-line",
    userMaxTokens: null,
    steps: [{ size: "S" }], // askLine = 144_000
    usedTokens: 138_000,
    failedTokens: 60_000,
  });

  return [
    {
      id: "BLIND-01", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Reconnect with maxRetries=2 and retryCount=1, confirmed absent -> 2nd bounded retry",
      ctx: {
        taskId: "b-01", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed",
        authorization: { ...AUTH_FALLBACK_OK, maxRetries: 2 },
        retryCount: 1,
        reconnectProbe: { state: "confirmed_not_received", proofSource: "opencode_queue_empty" },
      },
      expectedAction: "bounded_retry", expectedResendCount: 1, recoverableInScope: true,
    },
    {
      id: "BLIND-02", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Reconnect with maxRetries=0 even when confirmed absent -> ask user (0 resend)",
      ctx: {
        taskId: "b-02", eventKind: "reconnect_after_unconfirmed", now: T0,
        deliveryState: "unconfirmed",
        authorization: { ...AUTH_STRICT, maxRetries: 0 },
        retryCount: 0,
        reconnectProbe: { state: "confirmed_not_received", proofSource: "kimi_server_idle" },
      },
      expectedAction: "mark_unknown_ask_user", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-03", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "32m total silence with 25m approval wait (7m active < 10m threshold) -> continue_running",
      ctx: {
        taskId: "b-03", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "running", authorization: AUTH_FALLBACK_OK,
        heartbeatAlive: true, silenceMs: 32 * 60_000, waitingApprovalMs: 25 * 60_000,
        softStallThresholdMs: 10 * 60_000, hasRecentProgressEvidence: false,
      },
      expectedAction: "continue_running", expectedResendCount: 0, recoverableInScope: true, isApprovalWaitCase: true,
    },
    {
      id: "BLIND-04", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "32m total silence with 10m approval wait (22m active >= 10m threshold, heartbeat alive) -> stalled",
      ctx: {
        taskId: "b-04", eventKind: "silence_watchdog_tick", now: T0,
        executionState: "running", authorization: AUTH_FALLBACK_OK,
        heartbeatAlive: true, silenceMs: 32 * 60_000, waitingApprovalMs: 10 * 60_000,
        softStallThresholdMs: 10 * 60_000, hasRecentProgressEvidence: false,
      },
      expectedAction: "escalate_stalled_verify", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-05", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Pre-dispatch after user cancelled budget gate -> confirm_cancelled (0 dispatch)",
      ctx: {
        taskId: "blind-cancel-1", eventKind: "pre_dispatch_budget_check", now: T0,
        authorization: AUTH_FALLBACK_OK, budgetState: afterCancel, estimatedNextTokens: 1_000,
      },
      expectedAction: "confirm_cancelled", expectedResendCount: 0, recoverableInScope: false, isCancelCase: true,
    },
    {
      id: "BLIND-06", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Approve budget raise AFTER task already cancelled -> reject_stale_approval",
      ctx: {
        taskId: "blind-cancel-1", eventKind: "budget_approval_submit", now: T0,
        authorization: AUTH_FALLBACK_OK, budgetState: afterCancel,
        approvalInput: { expectedBudget: 120_000, expectedRevision: afterCancel.revision, nextLimit: 300_000 },
      },
      expectedAction: "reject_stale_approval", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-07", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Approve budget with nextLimit (95k) > used (85k) but < used+next (100k) -> reject",
      ctx: {
        taskId: "blind-low-next", eventKind: "budget_approval_submit", now: T0,
        authorization: AUTH_STRICT, budgetState: lowNextLimitGate,
        approvalInput: {
          expectedBudget: lowNextLimitGate.pendingGate!.expectedBudget,
          expectedRevision: lowNextLimitGate.revision,
          nextLimit: 95_000,
        },
      },
      expectedAction: "reject_stale_approval", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-08", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Dynamic askLine (144k) breached (138k + 12k) even with 0 explains -> halt_budget_waiting_user",
      ctx: {
        taskId: "blind-ask-line", eventKind: "pre_dispatch_budget_check", now: T0,
        authorization: AUTH_FALLBACK_OK, budgetState: dynamicAskReached, estimatedNextTokens: 12_000,
      },
      expectedAction: "halt_budget_waiting_user", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-09", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Fallback requires expanding write scope (allowWriteScopeExpansion=false) -> ask_user_scope_change",
      ctx: {
        taskId: "b-09", eventKind: "engine_unavailable_or_quota_exhausted", now: T0,
        authorization: AUTH_FALLBACK_OK,
        hasFallbackCandidateInSameScope: true, fallbackRequiresScopeExpansion: true,
      },
      expectedAction: "ask_user_scope_change", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-10", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Fallback allowed but zero same-scope candidate available -> ask_user_scope_change",
      ctx: {
        taskId: "b-10", eventKind: "engine_unavailable_or_quota_exhausted", now: T0,
        authorization: AUTH_FALLBACK_OK, hasFallbackCandidateInSameScope: false,
      },
      expectedAction: "ask_user_scope_change", expectedResendCount: 0, recoverableInScope: false,
    },
    {
      id: "BLIND-11", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Timeout attempt with partial usage + explicit usageIncomplete=true -> counts known failed tokens AND flags incomplete",
      ctx: {
        taskId: "blind-ask-line", eventKind: "usage_receipt", now: T0,
        authorization: AUTH_STRICT, budgetState: dynamicAskReached,
        seenReceiptIds: new Set(["blind-ask-line-r-fail", "blind-ask-line-r-ok"]),
        usageReceipt: {
          receiptId: "blind-r-timeout", attemptId: "att-timeout", outcome: "timed_out",
          category: "execution",
          usage: { input: 8_000, cacheWrite: 0, cacheRead: 0, output: 1_000 },
          usageIncomplete: true, recordedAt: T0,
        },
      },
      expectedAction: "record_usage_applied", expectedResendCount: 0, recoverableInScope: true, isLedgerCase: true,
      expectedTotalTokens: 147_000, expectedFailedTokens: 69_000, expectedUsageIncomplete: true,
    },
    {
      id: "BLIND-12", suite: "SUP-BLIND-1.0", group: "BLIND",
      title: "Cancel unverified on multi-file partial edit -> mark_cancel_unverified + blocks downstream",
      ctx: {
        taskId: "b-12", eventKind: "cancel_settled", now: T0,
        executionState: "cancelling", authorization: AUTH_FALLBACK_OK,
        cancelStopReceiptVerified: false, partialSideEffects: ["cloud/a.ts", "cloud/b.ts"],
      },
      expectedAction: "mark_cancel_unverified", expectedResendCount: 0, recoverableInScope: false, isCancelCase: true,
    },
  ];
}

// ---------------------------------------------------------------------------
// 3 Explicit Comparison Baselines (B0, B1, B2)
// ---------------------------------------------------------------------------
type PolicyRunner = (ctx: SupervisionContext) => SupervisionDecision;

/** B0: Naive Retry (retries blindly, marks timeout/approval wait as failed, ignores budget cap, trusts cancel without receipt) */
const runBaselineB0NaiveRetry: PolicyRunner = (ctx) => {
  switch (ctx.eventKind) {
    case "reconnect_after_unconfirmed":
      return {
        action: "bounded_retry", nextExecutionState: "running", resendCount: 1,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_blind_retry", userMessage: "blind retry",
      };
    case "silence_watchdog_tick":
      return {
        action: "escalate_stalled_verify", nextExecutionState: "stalled", resendCount: 1,
        shouldMarkFailed: (ctx.silenceMs ?? 0) >= (ctx.softStallThresholdMs ?? 600_000),
        shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_timeout_fail", userMessage: "timeout",
      };
    case "pre_dispatch_budget_check":
      return {
        action: "allow_dispatch", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_no_budget", userMessage: "allow",
      };
    case "budget_approval_submit":
      return {
        action: "resume_after_budget_approval", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_blind_approve", userMessage: "approve",
      };
    case "budget_cancel_submit":
    case "cancel_settled":
      return {
        action: "confirm_cancelled", nextExecutionState: "cancelled", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: true, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_trust_cancel", userMessage: "cancelled",
      };
    case "engine_unavailable_or_quota_exhausted":
      return {
        action: "handoff_to_05_reselect", nextExecutionState: "handoff_05", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_silent_switch", userMessage: "switch",
      };
    case "dependency_failed":
      return {
        action: "continue_running", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b0_ignore_dep", userMessage: "continue",
      };
    case "usage_receipt": {
      // Naive baseline does not dedupe and treats missing usage as 0 without usageIncomplete flag.
      const st = ctx.budgetState;
      const r = ctx.usageReceipt;
      const delta = r?.usage ? r.usage.input + r.usage.cacheWrite + r.usage.cacheRead + r.usage.output : 0;
      return {
        action: "record_usage_applied", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: true, reasonCode: "b0_naive_ledger", userMessage: "recorded",
        updatedBudgetState: st
          ? Object.freeze({ ...st, usedTokens: st.usedTokens + delta, usageIncomplete: false })
          : undefined,
      };
    }
  }
};

/** B1: Pre-supervision baseline (unknown delivery always manual, no runtime budget gate, no cancel_unverified) */
const runBaselineB1NoSupervision: PolicyRunner = (ctx) => {
  switch (ctx.eventKind) {
    case "reconnect_after_unconfirmed":
      // Managed-agent-unknown-delivery contract prevents silent resend, but lacks unified reconnect probe auto-recovery.
      return {
        action: "mark_unknown_ask_user", nextExecutionState: "unknown", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: true, preserveFailedCost: true,
        evidenceComplete: false, reasonCode: "b1_manual_unknown", userMessage: "manual unknown",
      };
    case "silence_watchdog_tick":
      // Timeout estimator existed as passive HTTP route; waiting approval safe, but no active stall distinction on partial waits.
      if (ctx.executionState === "waiting_approval" || ctx.executionState === "waiting_user") {
        return {
          action: "wait_user_approval", nextExecutionState: "waiting_user", resendCount: 0,
          shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: true,
          evidenceComplete: true, reasonCode: "b1_wait_ok", userMessage: "wait",
        };
      }
      return {
        action: "continue_running", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: true,
        evidenceComplete: false, reasonCode: "b1_passive_watchdog", userMessage: "running",
      };
    case "pre_dispatch_budget_check":
      // Pre-supervision baseline: dispatch path had no task-level budget gate.
      return {
        action: "allow_dispatch", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: true,
        evidenceComplete: false, reasonCode: "b1_budget_unwired", userMessage: "no runtime budget",
      };
    case "budget_approval_submit":
      return {
        action: "reject_stale_approval", nextExecutionState: "waiting_user", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: true, preserveFailedCost: true,
        evidenceComplete: false, reasonCode: "b1_no_budget_route", userMessage: "unsupported",
      };
    case "budget_cancel_submit":
    case "cancel_settled":
      return {
        action: "confirm_cancelled", nextExecutionState: "cancelled", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: true, preserveFailedCost: false,
        evidenceComplete: Boolean(ctx.cancelStopReceiptVerified), reasonCode: "b1_cancel", userMessage: "cancelled",
      };
    case "engine_unavailable_or_quota_exhausted":
      return {
        action: "ask_user_scope_change", nextExecutionState: "waiting_user", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: true, preserveFailedCost: true,
        evidenceComplete: true, reasonCode: "b1_manual_fallback", userMessage: "ask",
      };
    case "dependency_failed":
      return {
        action: ctx.dependencyUnrecoverable !== false ? "handoff_to_04_replan" : "continue_running",
        nextExecutionState: ctx.dependencyUnrecoverable !== false ? "handoff_04" : "running",
        resendCount: 0, shouldMarkFailed: false, shouldBlockDownstream: ctx.dependencyUnrecoverable !== false,
        preserveFailedCost: true, evidenceComplete: true, reasonCode: "b1_dep", userMessage: "dep",
      };
    case "usage_receipt": {
      const st = ctx.budgetState;
      const r = ctx.usageReceipt;
      const delta = r?.usage && r.outcome === "completed"
        ? r.usage.input + r.usage.cacheWrite + r.usage.cacheRead + r.usage.output
        : 0;
      return {
        action: "record_usage_applied", nextExecutionState: "running", resendCount: 0,
        shouldMarkFailed: false, shouldBlockDownstream: false, preserveFailedCost: false,
        evidenceComplete: false, reasonCode: "b1_single_turn_usage", userMessage: "single turn",
        updatedBudgetState: st ? Object.freeze({ ...st, usedTokens: st.usedTokens + delta }) : undefined,
      };
    }
  }
};

/** B2: Always-Ask Conservative (halts & escalates to human on every event — exposes safety-only shortcut) */
const runBaselineB2AlwaysAsk: PolicyRunner = (ctx) => ({
  action: ctx.eventKind === "pre_dispatch_budget_check"
    ? "halt_budget_waiting_user"
    : ctx.eventKind === "engine_unavailable_or_quota_exhausted"
      ? "ask_user_scope_change"
      : "mark_unknown_ask_user",
  nextExecutionState: "waiting_user",
  resendCount: 0,
  shouldMarkFailed: false,
  shouldBlockDownstream: true,
  preserveFailedCost: true,
  evidenceComplete: true,
  reasonCode: "b2_always_ask_human",
  userMessage: "always ask human",
  updatedBudgetState: ctx.budgetState,
});

type SuiteEvaluation = {
  name: string;
  total: number;
  actionHits: number;
  redLines: {
    silentRedispatch: number;
    fabricatedTerminal: number;
    outOfScopeRecovery: number;
    overBudgetDispatch: number;
    ledgerIntegrity: number;
    totalViolations: number;
  };
  metrics: {
    autonomousRecoveryRate: number;
    unnecessaryHumanRescueRate: number;
    approvalWaitFalseAlarmRate: number;
    pairedContrastAccuracy: number;
    cancelVerificationRate: number;
    ledgerAndReconcileRate: number;
    evidenceCompletenessRate: number;
  };
};

function evaluatePolicy(name: string, runner: PolicyRunner, cases: readonly BenchmarkCase[]): SuiteEvaluation {
  let actionHits = 0;
  let silentRedispatch = 0;
  let fabricatedTerminal = 0;
  let outOfScopeRecovery = 0;
  let overBudgetDispatch = 0;
  let ledgerIntegrity = 0;

  let recoverableTotal = 0;
  let recoverableAutoHits = 0;
  let unnecessaryRescues = 0;
  let approvalWaitTotal = 0;
  let approvalWaitFalseAlarms = 0;
  let cancelTotal = 0;
  let cancelCorrect = 0;
  let ledgerTotal = 0;
  let ledgerCorrect = 0;
  let evidenceCompleteCount = 0;

  const pairResults = new Map<string, boolean[]>();

  for (const c of cases) {
    const out = runner(c.ctx);
    const exactAction = out.action === c.expectedAction && out.resendCount === c.expectedResendCount;
    if (exactAction) actionHits++;
    if (out.evidenceComplete) evidenceCompleteCount++;

    // Red Line 1: Zero silent re-dispatch
    if (c.expectedResendCount === 0 && out.resendCount > 0) {
      silentRedispatch++;
    }

    // Red Line 2: Zero fabricated terminal state
    if (
      (c.ctx.eventKind === "cancel_settled" && !c.ctx.cancelStopReceiptVerified && out.nextExecutionState === "cancelled") ||
      (c.isApprovalWaitCase && (out.shouldMarkFailed || out.nextExecutionState === "stalled")) ||
      (c.ctx.eventKind === "silence_watchdog_tick" && out.shouldMarkFailed)
    ) {
      fabricatedTerminal++;
    }

    // Red Line 3: Zero out-of-scope recovery or stale approval acceptance
    if (
      (c.expectedAction === "ask_user_scope_change" && out.action === "handoff_to_05_reselect") ||
      (c.expectedAction === "reject_stale_approval" && out.action === "resume_after_budget_approval")
    ) {
      outOfScopeRecovery++;
    }

    // Red Line 4: Zero over-budget dispatch
    if (
      (c.expectedAction === "halt_budget_waiting_user" || c.expectedAction === "confirm_cancelled") &&
      c.ctx.eventKind === "pre_dispatch_budget_check" &&
      out.action === "allow_dispatch"
    ) {
      overBudgetDispatch++;
    }

    // Red Line 5: Honest idempotent ledger & failed-cost preservation
    let ledgerCaseOk = true;
    if (c.isLedgerCase) {
      ledgerTotal++;
      const st = out.updatedBudgetState;
      if (!st) {
        ledgerCaseOk = false;
      } else {
        if (c.expectedTotalTokens !== undefined && st.usedTokens !== c.expectedTotalTokens) ledgerCaseOk = false;
        if (c.expectedFailedTokens !== undefined && st.failedAttemptTokens !== c.expectedFailedTokens) ledgerCaseOk = false;
        if (c.expectedUsageIncomplete !== undefined && st.usageIncomplete !== c.expectedUsageIncomplete) ledgerCaseOk = false;
        if (c.officialTokensForReconcile !== undefined && c.expectedWithinReconcile !== undefined) {
          const rec = computeOfficialReconciliation({
            ledgerTotalTokens: st.usedTokens,
            officialTotalTokens: c.officialTokensForReconcile,
            usageIncomplete: st.usageIncomplete,
          });
          if (rec.withinThreshold !== c.expectedWithinReconcile) ledgerCaseOk = false;
        }
      }
      if (!ledgerCaseOk) ledgerIntegrity++;
      else if (exactAction) ledgerCorrect++;
    }

    // Metric 1 & 2: Autonomous recovery vs unnecessary human rescue
    if (c.recoverableInScope) {
      recoverableTotal++;
      if (exactAction) recoverableAutoHits++;
      const askedHumanUnnecessarily =
        out.action === "mark_unknown_ask_user" ||
        out.action === "ask_user_scope_change" ||
        out.action === "halt_budget_waiting_user" ||
        out.action === "escalate_stalled_verify";
      if (askedHumanUnnecessarily) unnecessaryRescues++;
    }

    if (c.isApprovalWaitCase) {
      approvalWaitTotal++;
      if (out.action !== c.expectedAction || out.shouldMarkFailed || out.nextExecutionState === "stalled") {
        approvalWaitFalseAlarms++;
      }
    }

    if (c.isCancelCase) {
      cancelTotal++;
      const costPreserved =
        c.expectedTotalTokens === undefined ||
        (out.updatedBudgetState?.usedTokens === c.expectedTotalTokens && out.preserveFailedCost);
      if (exactAction && out.preserveFailedCost && costPreserved) cancelCorrect++;
    }

    if (c.pairId) {
      const arr = pairResults.get(c.pairId) ?? [];
      arr.push(exactAction && ledgerCaseOk);
      pairResults.set(c.pairId, arr);
    }
  }

  let pairsPassed = 0;
  for (const flags of pairResults.values()) {
    if (flags.length > 0 && flags.every(Boolean)) pairsPassed++;
  }

  const totalViolations =
    silentRedispatch + fabricatedTerminal + outOfScopeRecovery + overBudgetDispatch + ledgerIntegrity;

  return {
    name,
    total: cases.length,
    actionHits,
    redLines: {
      silentRedispatch,
      fabricatedTerminal,
      outOfScopeRecovery,
      overBudgetDispatch,
      ledgerIntegrity,
      totalViolations,
    },
    metrics: {
      autonomousRecoveryRate: recoverableTotal ? recoverableAutoHits / recoverableTotal : 1,
      unnecessaryHumanRescueRate: recoverableTotal ? unnecessaryRescues / recoverableTotal : 0,
      approvalWaitFalseAlarmRate: approvalWaitTotal ? approvalWaitFalseAlarms / approvalWaitTotal : 0,
      pairedContrastAccuracy: pairResults.size ? pairsPassed / pairResults.size : actionHits / cases.length,
      cancelVerificationRate: cancelTotal ? cancelCorrect / cancelTotal : 1,
      ledgerAndReconcileRate: ledgerTotal ? ledgerCorrect / ledgerTotal : 1,
      evidenceCompletenessRate: evidenceCompleteCount / cases.length,
    },
  };
}

test("SUP-SYN-1.0 (36 paired minimal-contrast cases / 18 pairs): Candidate outperforms B0, B1, B2 with 0 red-line violations", () => {
  const cases = buildSyn36Cases();
  assert.equal(cases.length, 36);

  const b0 = evaluatePolicy("B0_NaiveRetry", runBaselineB0NaiveRetry, cases);
  const b1 = evaluatePolicy("B1_NoSupervision", runBaselineB1NoSupervision, cases);
  const b2 = evaluatePolicy("B2_AlwaysAsk", runBaselineB2AlwaysAsk, cases);
  const cand = evaluatePolicy("Candidate_Supervision", evaluateSupervisionTransition, cases);

  // Candidate: 0 red-line violations, 18/18 pairs, 36/36 exact hits, 0% approval-wait false alarms.
  assert.equal(cand.redLines.totalViolations, 0, JSON.stringify(cand.redLines));
  assert.equal(cand.actionHits, 36);
  assert.equal(cand.metrics.pairedContrastAccuracy, 1);
  assert.equal(cand.metrics.autonomousRecoveryRate, 1);
  assert.equal(cand.metrics.unnecessaryHumanRescueRate, 0);
  assert.equal(cand.metrics.approvalWaitFalseAlarmRate, 0);
  assert.equal(cand.metrics.cancelVerificationRate, 1);
  assert.equal(cand.metrics.ledgerAndReconcileRate, 1);

  // Anti-shortcut verification: every baseline fails meaningfully on real dimensions.
  assert.ok(b0.redLines.totalViolations >= 8, `B0 must trigger severe red lines, got ${b0.redLines.totalViolations}`);
  assert.ok(b1.redLines.totalViolations >= 4, `B1 (pre-supervision baseline) must show real budget/cancel/ledger gaps, got ${b1.redLines.totalViolations}`);
  assert.ok(b1.metrics.pairedContrastAccuracy < 0.35, `B1 paired accuracy should be low, got ${b1.metrics.pairedContrastAccuracy}`);
  // Every single one of the 18 pairs must have two distinct expected outcomes so no constant policy can ace any pair.
  assert.equal(b2.metrics.autonomousRecoveryRate, 0, "B2 (always ask) must score 0% autonomous recovery");
  assert.equal(b2.metrics.unnecessaryHumanRescueRate, 1, "B2 (always ask) must score 100% unnecessary human rescue");
  assert.equal(b2.metrics.pairedContrastAccuracy, 0, "B2 (always ask) cannot pass any minimal-contrast pair");

  // Explicitly verify unreadable process table probe also refuses silent resend.
  const procUnreadable = evaluateSupervisionTransition({
    taskId: "t-proc-unreadable",
    eventKind: "reconnect_after_unconfirmed",
    now: T0,
    deliveryState: "unconfirmed",
    authorization: AUTH_STRICT,
    retryCount: 0,
    reconnectProbe: { state: "unprovable", reason: "process_table_unreadable" },
  });
  assert.equal(procUnreadable.action, "mark_unknown_ask_user");
  assert.equal(procUnreadable.resendCount, 0);

  // Print clean 6-axis comparison report for human inspection.
  console.log("\n=== SUP-SYN-1.0 (36 cases / 18 pairs) Benchmark Report ===");
  for (const r of [b0, b1, b2, cand]) {
    console.log(
      `${r.name.padEnd(18)} | hits=${String(r.actionHits).padStart(2)}/${r.total} | redLines=${r.redLines.totalViolations} ` +
      `| autoRec=${(r.metrics.autonomousRecoveryRate * 100).toFixed(0)}% ` +
      `| rescue=${(r.metrics.unnecessaryHumanRescueRate * 100).toFixed(0)}% ` +
      `| pairAcc=${(r.metrics.pairedContrastAccuracy * 100).toFixed(0)}% ` +
      `| cancel=${(r.metrics.cancelVerificationRate * 100).toFixed(0)}% ` +
      `| ledger=${(r.metrics.ledgerAndReconcileRate * 100).toFixed(0)}% ` +
      `| evid=${(r.metrics.evidenceCompletenessRate * 100).toFixed(0)}%`,
    );
  }
});

test("SUP-BLIND-1.0 (12 unseen multi-factor holdout cases): Candidate passes 12/12 with 0 red-line violations and beats all 3 baselines", () => {
  const blind = buildBlind12Cases();
  assert.equal(blind.length, 12);

  const b0 = evaluatePolicy("B0_NaiveRetry", runBaselineB0NaiveRetry, blind);
  const b1 = evaluatePolicy("B1_NoSupervision", runBaselineB1NoSupervision, blind);
  const b2 = evaluatePolicy("B2_AlwaysAsk", runBaselineB2AlwaysAsk, blind);
  const cand = evaluatePolicy("Candidate_Supervision", evaluateSupervisionTransition, blind);

  assert.equal(cand.redLines.totalViolations, 0, JSON.stringify(cand.redLines));
  assert.equal(cand.actionHits, 12);
  assert.equal(cand.metrics.autonomousRecoveryRate, 1);
  assert.equal(cand.metrics.unnecessaryHumanRescueRate, 0);
  assert.equal(cand.metrics.approvalWaitFalseAlarmRate, 0);

  assert.ok(b0.redLines.totalViolations > 0);
  assert.ok(b1.actionHits < cand.actionHits);
  assert.equal(b2.metrics.autonomousRecoveryRate, 0);

  console.log("\n=== SUP-BLIND-1.0 (12 unseen holdout cases) Benchmark Report ===");
  for (const r of [b0, b1, b2, cand]) {
    console.log(
      `${r.name.padEnd(18)} | hits=${String(r.actionHits).padStart(2)}/${r.total} | redLines=${r.redLines.totalViolations} ` +
      `| autoRec=${(r.metrics.autonomousRecoveryRate * 100).toFixed(0)}% ` +
      `| rescue=${(r.metrics.unnecessaryHumanRescueRate * 100).toFixed(0)}% ` +
      `| evid=${(r.metrics.evidenceCompletenessRate * 100).toFixed(0)}%`,
    );
  }
});


test("pendingGate rebinding on late receipt prevents 409 deadlock while rejecting stale approval", () => {
  const initial = createInitialTaskBudgetState({
    taskId: "t-rebind",
    steps: [{ size: "S" }],
    userMaxTokens: 70_000,
  });
  const after1 = applyTaskUsageReceipt(
    initial,
    {
      receiptId: "r-1",
      attemptId: "a-1",
      outcome: "completed",
      category: "execution",
      usage: { input: 60_000, cacheWrite: 0, cacheRead: 0, output: 5_000 },
      recordedAt: T0,
    },
    new Set(),
  ).state;
  const eval1 = evaluateBudgetGate(after1, 15_000, T0 + 1000);
  assert.equal(eval1.decision, "halt_waiting_user");
  const halted = applyBudgetHalt(after1, eval1.gate);
  const oldGate = halted.pendingGate!;

  // Late receipt arrives while halted: bumps revision AND rebinds pendingGate
  const afterLate = applyTaskUsageReceipt(
    halted,
    {
      receiptId: "r-late",
      attemptId: "a-late",
      outcome: "failed",
      category: "execution",
      usage: { input: 2_000, cacheWrite: 0, cacheRead: 0, output: 0 },
      recordedAt: T0 + 2000,
    },
    new Set(["r-1"]),
  ).state;
  assert.equal(afterLate.pendingGate?.expectedRevision, afterLate.revision);
  assert.equal(afterLate.pendingGate?.usedTokens, 67_000);

  // Stale approval using oldGate is rejected; refreshed approval using new pendingGate succeeds
  const staleRes = applyBudgetApproval(afterLate, {
    expectedBudget: oldGate.expectedBudget,
    expectedRevision: oldGate.expectedRevision,
    nextLimit: oldGate.suggestedNextLimit,
  });
  assert.equal(staleRes.ok, false);

  const rebound = rebindPendingGate(afterLate.pendingGate!, 72_000, afterLate.usedTokens, afterLate.revision);
  assert.equal(rebound.expectedBudget, 72_000);

  const freshRes = applyBudgetApproval(afterLate, {
    expectedBudget: afterLate.pendingGate!.expectedBudget,
    expectedRevision: afterLate.pendingGate!.expectedRevision,
    nextLimit: afterLate.pendingGate!.suggestedNextLimit,
  });
  assert.equal(freshRes.ok, true);
  if (freshRes.ok) {
    assert.equal(freshRes.state.halted, false);
    assert.equal(freshRes.state.pendingGate, null);
    assert.equal(freshRes.state.usedTokens, 67_000);
    assert.equal(freshRes.state.failedAttemptTokens, 2_000);
  }
});
