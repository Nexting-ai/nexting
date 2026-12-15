import type { DispatchAction, DispatchRecord } from "./dispatch.js";
import type { Usage } from "./scheduler/types.js";
import type { SessionCard } from "./snapshot.js";

export const CODEX_SHADOW_VERSION = "codex-shadow-v1" as const;

/**
 * Calibrated from the session-cost-experiment v4 dataset (23 controlled/hardening arms,
 * 200 local Codex cache-survival transitions, 104 clean non-forked Turn-1 sessions) plus
 * the 12-pair natural-idle boundary verification (20/40/60m at 67.5k–78.2k context).
 */
export const CODEX_SHADOW_CONSTANTS = Object.freeze({
  codexSolExpScaleMin: 139.880922,
  codexAllExpScaleMin: 150.582931,
  staticSystemPrefixTokens: 10_593.13,
  delta0: -7_964.35,
  deltaK: 4_646.52,
  outputA: -498.96,
  outputB: 415.38,
  minOutputTokens: 185,
  withinTurnStepGrowthTokens: 3_600,
  withinTurnGrowthCapTokens: 160_000,
  freshRebuildInputTokens: 36_019,
  freshRebuildOutputTokens: 700,
  freshRebuildContextTokens: 22_000,
  briefPhase1InputSavingTokens: 15_000,
  briefPhase1OutputSavingTokens: 450,
  briefSummaryOutputTokens: 250,
  cheapMiniCostRatio: 0.10,
  cachedReadWeight: 0.1,
  budgetOutputWeight: 1.0,
  billingOutputWeight: 8.0,
  /** Pre-registered minimum expected budget savings (%) required before recommending a switch. */
  minSavingsPct: 10,
  /** Verified natural-idle boundary (60m, 4/4 calibration+holdout tasks passed under both budget & 8x billing). */
  verifiedBoundaryMinIdleMs: 60 * 60_000,
  verifiedBoundaryMinContextTokens: 65_000,
  verifiedBoundaryMaxContextTokens: 85_000,
  verifiedModel: "gpt-6.2-sol",
  /** v4 Phase-2 conservative whitelist thresholds for high-context / long-idle Codex turns. */
  whitelistLongIdleMs: 120 * 60_000,
  whitelistLongIdleMinContextTokens: 55_000,
  whitelistDayIdleMs: 1_440 * 60_000,
  whitelistDayIdleMinContextTokens: 45_000,
  whitelistBloatedContextTokens: 140_000,
  whitelistBloatedMinSteps: 4,
});

export type { CodexBriefSource, ContextHandoffMetadata, ContextHandoffReliability } from "./portable/handoff.js";
import type { CodexBriefSource, ContextHandoffMetadata, ContextHandoffReliability } from "./portable/handoff.js";

export type CodexShadowRecommendedAction = "resume_hot" | "resume_cold" | "open_new" | "open_new_with_brief";

export type CodexShadowGuardrail =
  | "explicit_target_session"
  | "unreliable_handoff"
  | "brief_generation_too_expensive"
  | "below_min_savings"
  | "outside_verified_boundary"
  | null;

export type CodexShadowBoundaryTier = "verified_60m" | "v4_whitelist" | "cost_model_only" | "none";

export type CodexShadowAdvice = Readonly<{
  version: typeof CODEX_SHADOW_VERSION;
  mode: "shadow" | "active";
  actualAction: DispatchAction;
  recommendedAction: CodexShadowRecommendedAction;
  costModelPreferredAction: CodexShadowRecommendedAction;
  wouldSwitch: boolean;
  /** True only when handoff reliability was explicitly verified AND all boundary/savings checks pass. */
  safeForAutoSwitch: boolean;
  guardrail: CodexShadowGuardrail;
  boundaryTier: CodexShadowBoundaryTier;
  inMeasuredContextBand: boolean;
  modelVerified: boolean;
  sessionId: string;
  model: string | null;
  contextTokens: number;
  idleMs: number;
  expectedFollowupSteps: number;
  cacheHitProbability: number;
  handoffReliability: ContextHandoffReliability | "unspecified";
  briefSource: CodexBriefSource | null;
  estimatedBriefGenerationBudgetTokens: number;
  estimatedBriefGenerationBillingTokens: number;
  /** Nexting task budget metric: uncached + 0.1*cacheRead + cacheWrite + 1*output. */
  estimatedResumeBudgetTokens: number;
  estimatedFreshBudgetTokens: number;
  estimatedBudgetSavingsTokens: number;
  estimatedBudgetSavingsPct: number;
  /** v4 billing equivalent metric: uncached + 0.1*cacheRead + cacheWrite + 8*output. */
  estimatedResumeBillingTokens: number;
  estimatedFreshBillingTokens: number;
  estimatedBillingSavingsTokens: number;
  estimatedBillingSavingsPct: number;
}>;

export type DispatchOutcomeInput = {
  accepted: boolean;
  reworkRequired?: boolean;
  reworkTokens?: number;
  reworkReason?: string;
  actual?: Usage | number;
};

export type DispatchOutcomeRecord = Readonly<{
  accepted: boolean;
  reworkRequired: boolean;
  reworkTokens: number;
  totalTokensWithRework: number | null;
  reworkReason: string | null;
  recordedAt: number;
}>;

export type CodexShadowInput = {
  session: SessionCard;
  actualAction: DispatchAction;
  now: number;
  explicitTargetSession: boolean;
  expectedFollowupSteps?: number;
  contextHandoff?: ContextHandoffMetadata;
};

function clampNonNegFinite(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

/** Codex billing-equivalent tokens (1 : 0.1 : 1 : 8). */
export function computeCodexBillingTokens(usage: Usage | null | undefined): number {
  if (!usage) return 0;
  const weighted =
    clampNonNegFinite(usage.input) +
    clampNonNegFinite(usage.cacheRead) * CODEX_SHADOW_CONSTANTS.cachedReadWeight +
    clampNonNegFinite(usage.cacheWrite) +
    clampNonNegFinite(usage.output) * CODEX_SHADOW_CONSTANTS.billingOutputWeight;
  return Math.round(weighted);
}

export function predictCodexHotProbability(idleMs: number, model?: string | null): number {
  const idleMin = Math.max(0, clampNonNegFinite(idleMs) / 60_000);
  const scale = !model || model === CODEX_SHADOW_CONSTANTS.verifiedModel
    ? CODEX_SHADOW_CONSTANTS.codexSolExpScaleMin
    : CODEX_SHADOW_CONSTANTS.codexAllExpScaleMin;
  return Math.exp(-idleMin / scale);
}

/** Symmetric within-turn work W_turn(K) shared identically by Resume and Fresh (eliminates O(K) vs O(K^2) flip-back). */
function estimateSymmetricWithinTurnWork(K: number, outputWeight: number): number {
  const k = Math.max(1, K);
  const incrementalIn = Math.max(0, CODEX_SHADOW_CONSTANTS.delta0 + CODEX_SHADOW_CONSTANTS.deltaK * k);
  const estOut = Math.max(
    CODEX_SHADOW_CONSTANTS.minOutputTokens,
    CODEX_SHADOW_CONSTANTS.outputA + CODEX_SHADOW_CONSTANTS.outputB * k,
  );
  let cappedAccumRead = 0;
  if (k > 8) {
    const extraSteps = k - 8;
    const g = CODEX_SHADOW_CONSTANTS.withinTurnStepGrowthTokens;
    const cap = CODEX_SHADOW_CONSTANTS.withinTurnGrowthCapTokens;
    const satSteps = Math.floor(cap / g);
    const linSteps = Math.min(extraSteps, satSteps);
    const flatSteps = Math.max(0, extraSteps - satSteps);
    cappedAccumRead = CODEX_SHADOW_CONSTANTS.cachedReadWeight * (g * (linSteps * (linSteps + 1)) / 2 + flatSteps * cap);
  }
  return incrementalIn + estOut * outputWeight + cappedAccumRead;
}

export function estimateCodexBriefGenerationCost(
  briefSource: CodexBriefSource,
  contextTokens: number,
  outputWeight: number,
): number {
  const C = Math.max(0, clampNonNegFinite(contextTokens));
  const outCost = CODEX_SHADOW_CONSTANTS.briefSummaryOutputTokens * outputWeight;
  if (briefSource === "provided_zero") return 0;
  if (briefSource === "pre_cached_turn_end") {
    return Math.round(CODEX_SHADOW_CONSTANTS.cachedReadWeight * C + outCost);
  }
  const coldCall =
    CODEX_SHADOW_CONSTANTS.cachedReadWeight * C +
    (1 - CODEX_SHADOW_CONSTANTS.cachedReadWeight) * Math.max(0, C - CODEX_SHADOW_CONSTANTS.staticSystemPrefixTokens) +
    outCost;
  if (briefSource === "cheap_mini") {
    return Math.round(coldCall * CODEX_SHADOW_CONSTANTS.cheapMiniCostRatio);
  }
  return Math.round(coldCall);
}

/**
 * Evaluates a Codex resume candidate in shadow mode without altering actual dispatch routing.
 * Compares resume vs fresh (or fresh-with-brief) under both Nexting's task budget metric
 * and v4's 8x-output billing equivalent metric, enforcing explicit-target, handoff-reliability,
 * brief-generation-cost, minimum-savings, and verified-boundary guardrails.
 */
export function evaluateCodexShadowAdvice(input: CodexShadowInput): CodexShadowAdvice {
  const C = Math.max(0, Math.round(clampNonNegFinite(input.session.contextTokens)));
  const idleMs = Math.max(0, Math.round(clampNonNegFinite(input.now - input.session.lastActivityAt)));
  const K = Math.max(1, Math.round(clampNonNegFinite(input.expectedFollowupSteps ?? 5) || 5));
  const model = input.session.model ?? null;
  const pHot = predictCodexHotProbability(idleMs, model);
  const handoffReliability = input.contextHandoff?.reliability ?? "unspecified";
  const useBrief = handoffReliability === "verified_brief";
  const isSelfLocating = input.contextHandoff?.isSelfLocating ?? true;
  const briefSource: CodexBriefSource | null = useBrief
    ? (input.contextHandoff?.briefSource ?? "pre_cached_turn_end")
    : null;

  const coldPenalty =
    (1 - CODEX_SHADOW_CONSTANTS.cachedReadWeight) *
    Math.max(0, C - CODEX_SHADOW_CONSTANTS.staticSystemPrefixTokens);

  const wBudget = estimateSymmetricWithinTurnWork(K, CODEX_SHADOW_CONSTANTS.budgetOutputWeight);
  const wBilling = estimateSymmetricWithinTurnWork(K, CODEX_SHADOW_CONSTANTS.billingOutputWeight);
  const resumeBudget = Math.round(K * CODEX_SHADOW_CONSTANTS.cachedReadWeight * C + wBudget + (1 - pHot) * coldPenalty);
  const resumeBilling = Math.round(K * CODEX_SHADOW_CONSTANTS.cachedReadWeight * C + wBilling + (1 - pHot) * coldPenalty);

  const uBareBudget =
    CODEX_SHADOW_CONSTANTS.freshRebuildInputTokens +
    CODEX_SHADOW_CONSTANTS.freshRebuildOutputTokens * CODEX_SHADOW_CONSTANTS.budgetOutputWeight;
  const uBareBilling =
    CODEX_SHADOW_CONSTANTS.freshRebuildInputTokens +
    CODEX_SHADOW_CONSTANTS.freshRebuildOutputTokens * CODEX_SHADOW_CONSTANTS.billingOutputWeight;
  const rebuildCarry = K * CODEX_SHADOW_CONSTANTS.cachedReadWeight * CODEX_SHADOW_CONSTANTS.freshRebuildContextTokens;

  const bareFreshBudget = wBudget + uBareBudget + rebuildCarry;
  const bareFreshBilling = wBilling + uBareBilling + rebuildCarry;

  // Bounded Phase-1 exploration reduction applies only to non-self-locating multi-step tasks with a verified brief.
  const phase1SaveBudget = useBrief && !isSelfLocating && K >= 5
    ? Math.min(
        uBareBudget * 0.6,
        CODEX_SHADOW_CONSTANTS.briefPhase1InputSavingTokens +
          CODEX_SHADOW_CONSTANTS.briefPhase1OutputSavingTokens * CODEX_SHADOW_CONSTANTS.budgetOutputWeight,
      )
    : 0;
  const phase1SaveBilling = useBrief && !isSelfLocating && K >= 5
    ? Math.min(
        uBareBilling * 0.6,
        CODEX_SHADOW_CONSTANTS.briefPhase1InputSavingTokens +
          CODEX_SHADOW_CONSTANTS.briefPhase1OutputSavingTokens * CODEX_SHADOW_CONSTANTS.billingOutputWeight,
      )
    : 0;

  const briefGenBudget = useBrief
    ? (input.contextHandoff?.briefGenerationCostTokens !== undefined
        ? Math.round(clampNonNegFinite(input.contextHandoff.briefGenerationCostTokens))
        : estimateCodexBriefGenerationCost(briefSource!, C, CODEX_SHADOW_CONSTANTS.budgetOutputWeight))
    : 0;
  const briefGenBilling = useBrief
    ? (input.contextHandoff?.briefGenerationCostTokens !== undefined
        ? Math.round(clampNonNegFinite(input.contextHandoff.briefGenerationCostTokens))
        : estimateCodexBriefGenerationCost(briefSource!, C, CODEX_SHADOW_CONSTANTS.billingOutputWeight))
    : 0;

  const freshExecBudget = Math.max(wBudget, bareFreshBudget - phase1SaveBudget);
  const freshExecBilling = Math.max(wBilling, bareFreshBilling - phase1SaveBilling);
  const freshBudget = Math.round(freshExecBudget + briefGenBudget);
  const freshBilling = Math.round(freshExecBilling + briefGenBilling);

  const budgetSavings = resumeBudget - freshBudget;
  const budgetSavingsPct = resumeBudget > 0 ? Number(((100 * budgetSavings) / resumeBudget).toFixed(2)) : 0;
  const billingSavings = resumeBilling - freshBilling;
  const billingSavingsPct = resumeBilling > 0 ? Number(((100 * billingSavings) / resumeBilling).toFixed(2)) : 0;

  const freshAction: CodexShadowRecommendedAction = useBrief ? "open_new_with_brief" : "open_new";
  const resumeAction: CodexShadowRecommendedAction = input.actualAction === "resume_hot" ? "resume_hot" : "resume_cold";
  const costModelPreferredAction: CodexShadowRecommendedAction = budgetSavings > 0 ? freshAction : resumeAction;

  const meetsMinSavings = budgetSavingsPct >= CODEX_SHADOW_CONSTANTS.minSavingsPct;
  const execOnlyMeetsMinSavings = resumeBudget > 0
    ? ((100 * (resumeBudget - freshExecBudget)) / resumeBudget) >= CODEX_SHADOW_CONSTANTS.minSavingsPct
    : false;

  const inMeasuredContextBand =
    C >= CODEX_SHADOW_CONSTANTS.verifiedBoundaryMinContextTokens &&
    C <= CODEX_SHADOW_CONSTANTS.verifiedBoundaryMaxContextTokens;
  const matchesVerified60m =
    idleMs >= CODEX_SHADOW_CONSTANTS.verifiedBoundaryMinIdleMs && inMeasuredContextBand;
  const matchesV4Whitelist =
    (idleMs > CODEX_SHADOW_CONSTANTS.whitelistLongIdleMs && C >= CODEX_SHADOW_CONSTANTS.whitelistLongIdleMinContextTokens) ||
    (idleMs > CODEX_SHADOW_CONSTANTS.whitelistDayIdleMs && C >= CODEX_SHADOW_CONSTANTS.whitelistDayIdleMinContextTokens) ||
    (C >= CODEX_SHADOW_CONSTANTS.whitelistBloatedContextTokens && K >= CODEX_SHADOW_CONSTANTS.whitelistBloatedMinSteps);

  const boundaryTier: CodexShadowBoundaryTier = matchesVerified60m
    ? "verified_60m"
    : matchesV4Whitelist
      ? "v4_whitelist"
      : meetsMinSavings
        ? "cost_model_only"
        : "none";

  let recommendedAction: CodexShadowRecommendedAction = resumeAction;
  let guardrail: CodexShadowGuardrail = null;

  if (input.explicitTargetSession) {
    guardrail = "explicit_target_session";
  } else if (handoffReliability === "unreliable") {
    guardrail = "unreliable_handoff";
  } else if (useBrief && briefGenBudget > 0 && !meetsMinSavings && execOnlyMeetsMinSavings) {
    guardrail = "brief_generation_too_expensive";
  } else if (!meetsMinSavings) {
    guardrail = budgetSavings > 0 ? "below_min_savings" : null;
  } else if (boundaryTier === "cost_model_only") {
    guardrail = "outside_verified_boundary";
  } else {
    recommendedAction = freshAction;
  }

  const wouldSwitch = recommendedAction === "open_new" || recommendedAction === "open_new_with_brief";
  const modelVerified = model === CODEX_SHADOW_CONSTANTS.verifiedModel;
  const safeForAutoSwitch =
    wouldSwitch &&
    (handoffReliability === "self_contained" || handoffReliability === "verified_brief") &&
    modelVerified &&
    (boundaryTier === "verified_60m" || boundaryTier === "v4_whitelist");

  return Object.freeze({
    version: CODEX_SHADOW_VERSION,
    mode: "shadow",
    actualAction: input.actualAction,
    recommendedAction,
    costModelPreferredAction,
    wouldSwitch,
    safeForAutoSwitch,
    guardrail,
    boundaryTier,
    inMeasuredContextBand,
    modelVerified,
    sessionId: input.session.sessionId,
    model,
    contextTokens: C,
    idleMs,
    expectedFollowupSteps: K,
    cacheHitProbability: Number(pHot.toFixed(4)),
    handoffReliability,
    briefSource,
    estimatedBriefGenerationBudgetTokens: briefGenBudget,
    estimatedBriefGenerationBillingTokens: briefGenBilling,
    estimatedResumeBudgetTokens: resumeBudget,
    estimatedFreshBudgetTokens: freshBudget,
    estimatedBudgetSavingsTokens: budgetSavings,
    estimatedBudgetSavingsPct: budgetSavingsPct,
    estimatedResumeBillingTokens: resumeBilling,
    estimatedFreshBillingTokens: freshBilling,
    estimatedBillingSavingsTokens: billingSavings,
    estimatedBillingSavingsPct: billingSavingsPct,
  });
}

export type CodexShadowCohortSummary = Readonly<{
  count: number;
  reconciledCount: number;
  outcomeCount: number;
  acceptedCount: number;
  acceptanceRatePct: number | null;
  reworkCount: number;
  reworkRatePct: number | null;
  totalActualBudgetTokens: number;
  totalReworkTokens: number;
  totalBudgetWithReworkTokens: number;
  budgetTokensPerAcceptedTask: number | null;
  meanEstimatedBudgetSavingsPct: number | null;
  meanShadowResumeRelErrorPct: number | null;
}>;

export type CodexShadowSummary = Readonly<{
  version: typeof CODEX_SHADOW_VERSION;
  totalCodexShadowRecords: number;
  wouldSwitchCount: number;
  wouldSwitchRatePct: number | null;
  safeForAutoSwitchCount: number;
  byGuardrail: Readonly<Record<string, number>>;
  byBoundaryTier: Readonly<Record<CodexShadowBoundaryTier, number>>;
  overall: CodexShadowCohortSummary;
  wouldSwitchCohort: CodexShadowCohortSummary;
  keepResumeCohort: CodexShadowCohortSummary;
}>;

function summarizeCohort(records: readonly (DispatchRecord | import("./snapshot-dispatch.js").DispatchRecord)[]): CodexShadowCohortSummary {
  let reconciledCount = 0;
  let outcomeCount = 0;
  let acceptedCount = 0;
  let reworkCount = 0;
  let totalActualBudgetTokens = 0;
  let totalReworkTokens = 0;
  let totalBudgetWithReworkTokens = 0;
  let acceptedBudgetWithReworkTokens = 0;
  let acceptedReconciledCount = 0;
  let sumEstSavePct = 0;
  let relErrSum = 0;
  let relErrCount = 0;

  for (const r of records) {
    const advice = r.shadowAdvice;
    if (!advice) continue;
    sumEstSavePct += advice.estimatedBudgetSavingsPct;
    if (r.actualTokens !== null) {
      reconciledCount += 1;
      totalActualBudgetTokens += r.actualTokens;
      if (r.actualTokens > 0 && advice.actualAction !== "open_new") {
        relErrSum += (advice.estimatedResumeBudgetTokens - r.actualTokens) / r.actualTokens;
        relErrCount += 1;
      }
    }
    if (r.outcome) {
      outcomeCount += 1;
      if (r.outcome.accepted) acceptedCount += 1;
      if (r.outcome.reworkRequired) reworkCount += 1;
      totalReworkTokens += r.outcome.reworkTokens;
      if (r.outcome.totalTokensWithRework !== null) {
        totalBudgetWithReworkTokens += r.outcome.totalTokensWithRework;
        if (r.outcome.accepted) {
          acceptedBudgetWithReworkTokens += r.outcome.totalTokensWithRework;
          acceptedReconciledCount += 1;
        }
      }
    } else if (r.actualTokens !== null) {
      totalBudgetWithReworkTokens += r.actualTokens;
    }
  }

  return Object.freeze({
    count: records.length,
    reconciledCount,
    outcomeCount,
    acceptedCount,
    acceptanceRatePct: outcomeCount > 0 ? Number(((100 * acceptedCount) / outcomeCount).toFixed(2)) : null,
    reworkCount,
    reworkRatePct: outcomeCount > 0 ? Number(((100 * reworkCount) / outcomeCount).toFixed(2)) : null,
    totalActualBudgetTokens,
    totalReworkTokens,
    totalBudgetWithReworkTokens,
    budgetTokensPerAcceptedTask:
      acceptedReconciledCount > 0 ? Math.round(acceptedBudgetWithReworkTokens / acceptedReconciledCount) : null,
    meanEstimatedBudgetSavingsPct:
      records.length > 0 ? Number((sumEstSavePct / records.length).toFixed(2)) : null,
    meanShadowResumeRelErrorPct:
      relErrCount > 0 ? Number(((100 * relErrSum) / relErrCount).toFixed(2)) : null,
  });
}

/** Aggregates shadow-mode dispatch records into promotion telemetry (acceptance, rework, tokens/accepted task). */
export function summarizeCodexShadowRecords(records: readonly (DispatchRecord | import("./snapshot-dispatch.js").DispatchRecord)[]): CodexShadowSummary {
  const shadowRecords = records.filter(r => r.shadowAdvice !== null);
  const wouldSwitchRecords = shadowRecords.filter(r => r.shadowAdvice!.wouldSwitch);
  const keepResumeRecords = shadowRecords.filter(r => !r.shadowAdvice!.wouldSwitch);
  const byGuardrail: Record<string, number> = {};
  const byBoundaryTier: Record<CodexShadowBoundaryTier, number> = {
    verified_60m: 0,
    v4_whitelist: 0,
    cost_model_only: 0,
    none: 0,
  };
  let safeForAutoSwitchCount = 0;
  for (const r of shadowRecords) {
    const a = r.shadowAdvice!;
    const gKey = a.guardrail ?? "none";
    byGuardrail[gKey] = (byGuardrail[gKey] ?? 0) + 1;
    byBoundaryTier[a.boundaryTier] += 1;
    if (a.safeForAutoSwitch) safeForAutoSwitchCount += 1;
  }
  return Object.freeze({
    version: CODEX_SHADOW_VERSION,
    totalCodexShadowRecords: shadowRecords.length,
    wouldSwitchCount: wouldSwitchRecords.length,
    wouldSwitchRatePct:
      shadowRecords.length > 0 ? Number(((100 * wouldSwitchRecords.length) / shadowRecords.length).toFixed(2)) : null,
    safeForAutoSwitchCount,
    byGuardrail: Object.freeze(byGuardrail),
    byBoundaryTier: Object.freeze(byBoundaryTier),
    overall: summarizeCohort(shadowRecords),
    wouldSwitchCohort: summarizeCohort(wouldSwitchRecords),
    keepResumeCohort: summarizeCohort(keepResumeRecords),
  });
}
