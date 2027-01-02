import type { CodexBriefSource, ContextHandoffMetadata, ContextHandoffReliability } from "./handoff.js";
import {
  CODEX_SHADOW_CONSTANTS,
  DEFAULT_SESSION_COST_CONFIG,
  estimateBriefGenerationCost,
  estimateSymmetricWithinTurnWork,
  type SessionCostConfig,
} from "./session-cost.js";

export const CODEX_SHADOW_VERSION = "codex-shadow-v1" as const;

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
  actualAction: "resume_hot" | "resume_cold" | "open_new";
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

export type DispatchOutcomeRecord = Readonly<{
  accepted: boolean;
  reworkRequired: boolean;
  reworkTokens: number;
  totalTokensWithRework: number | null;
  reworkReason: string | null;
  recordedAt: number;
}>;

/** Host observations for a single cost comparison. The host still owns routing and consent. */
export type CodexShadowSignals = Readonly<{
  sessionId: string;
  contextTokens: number;
  idleMs: number;
  expectedFollowupSteps: number;
  cacheHitProbability: number;
  model: string | null;
  modelVerified: boolean;
  actualAction: CodexShadowAdvice["actualAction"];
  explicitTargetSession: boolean;
  contextHandoff?: ContextHandoffMetadata;
}>;

export function scoreCodexShadow(
  input: CodexShadowSignals,
  cfg: Readonly<SessionCostConfig> = DEFAULT_SESSION_COST_CONFIG,
): CodexShadowAdvice {
  const { contextTokens: C, idleMs, expectedFollowupSteps: K, cacheHitProbability: pHot, model, modelVerified } = input;
  const handoffReliability = input.contextHandoff?.reliability ?? "unspecified";
  const useBrief = handoffReliability === "verified_brief";
  const isSelfLocating = input.contextHandoff?.isSelfLocating ?? true;
  const briefSource: CodexBriefSource | null = useBrief
    ? (input.contextHandoff?.briefSource ?? "pre_cached_turn_end")
    : null;

  const budget = { ...cfg.codexWeights, output: CODEX_SHADOW_CONSTANTS.budgetOutputWeight };
  const billing = cfg.codexWeights;
  const coldPenalty =
    (cfg.codexWeights.cacheWrite - cfg.codexWeights.cachedRead) *
    Math.max(0, C - cfg.codexStaticPrefixTokens);

  const wBudget = estimateSymmetricWithinTurnWork(K, budget, cfg).total;
  const wBilling = estimateSymmetricWithinTurnWork(K, billing, cfg).total;
  const resumeBudget = Math.round(K * cfg.codexWeights.cachedRead * C + wBudget + (1 - pHot) * coldPenalty);
  const resumeBilling = Math.round(K * cfg.codexWeights.cachedRead * C + wBilling + (1 - pHot) * coldPenalty);

  const uBareBudget =
    cfg.freshRebuildInputTokens +
    cfg.freshRebuildOutputTokens * budget.output;
  const uBareBilling =
    cfg.freshRebuildInputTokens +
    cfg.freshRebuildOutputTokens * billing.output;
  const rebuildCarry = K * cfg.codexWeights.cachedRead * cfg.freshRebuildContextTokens;

  const bareFreshBudget = wBudget + uBareBudget + rebuildCarry;
  const bareFreshBilling = wBilling + uBareBilling + rebuildCarry;

  // Bounded Phase-1 exploration reduction applies only to non-self-locating multi-step tasks with a verified brief.
  const phase1SaveBudget = useBrief && !isSelfLocating && K >= 5
    ? Math.min(
        uBareBudget * 0.6,
        cfg.briefPhase1InputSavingTokens +
          cfg.briefPhase1OutputSavingTokens * budget.output,
      )
    : 0;
  const phase1SaveBilling = useBrief && !isSelfLocating && K >= 5
    ? Math.min(
        uBareBilling * 0.6,
        cfg.briefPhase1InputSavingTokens +
          cfg.briefPhase1OutputSavingTokens * billing.output,
      )
    : 0;

  const briefGenBudget = useBrief
    ? (input.contextHandoff?.briefGenerationCostTokens !== undefined
        ? Math.max(0, Math.round(input.contextHandoff.briefGenerationCostTokens))
        : estimateBriefGenerationCost(briefSource!, C, budget, cfg.codexStaticPrefixTokens, cfg))
    : 0;
  const briefGenBilling = useBrief
    ? (input.contextHandoff?.briefGenerationCostTokens !== undefined
        ? Math.max(0, Math.round(input.contextHandoff.briefGenerationCostTokens))
        : estimateBriefGenerationCost(briefSource!, C, billing, cfg.codexStaticPrefixTokens, cfg))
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

  const meetsMinSavings = budgetSavingsPct >= cfg.minSavingsPct;
  const execOnlyMeetsMinSavings = resumeBudget > 0
    ? ((100 * (resumeBudget - freshExecBudget)) / resumeBudget) >= cfg.minSavingsPct
    : false;

  const inMeasuredContextBand =
    C >= cfg.verifiedBoundaryMinContextTokens &&
    C <= cfg.verifiedBoundaryMaxContextTokens;
  const matchesVerified60m =
    idleMs >= cfg.verifiedBoundaryMinIdleMs && inMeasuredContextBand;
  const matchesV4Whitelist =
    (idleMs > cfg.whitelistLongIdleMs && C >= cfg.whitelistLongIdleMinContextTokens) ||
    (idleMs > cfg.whitelistDayIdleMs && C >= cfg.whitelistDayIdleMinContextTokens) ||
    (C >= cfg.whitelistBloatedContextTokens && K >= cfg.whitelistBloatedMinSteps);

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
    sessionId: input.sessionId,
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

/** Only settled usage and the recorded outcome are needed for cohort statistics. */
export type CodexShadowRecord = Readonly<{
  shadowAdvice: CodexShadowAdvice | null;
  actualTokens: number | null;
  outcome: DispatchOutcomeRecord | null;
}>;

function summarizeCohort(records: readonly CodexShadowRecord[]): CodexShadowCohortSummary {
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
export function summarizeCodexShadowRecords(records: readonly CodexShadowRecord[]): CodexShadowSummary {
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
