import type { DispatchAction, DispatchRecord } from "./dispatch.js";
import type { Usage } from "./scheduler/types.js";
import type { SessionCard } from "./snapshot.js";

import {
  CODEX_SHADOW_CONSTANTS,
  DEFAULT_SESSION_COST_CONFIG,
  estimateBriefGenerationCost,
  predictCodexHotProbability as predictHot,
} from "./portable/session-cost.js";
import {
  scoreCodexShadow,
  summarizeCodexShadowRecords as summarize,
  type CodexShadowAdvice,
  type CodexShadowSummary,
} from "./portable/codex-shadow.js";
import type { CodexBriefSource, ContextHandoffMetadata } from "./portable/handoff.js";

export { CODEX_SHADOW_CONSTANTS };
export { CODEX_SHADOW_VERSION } from "./portable/codex-shadow.js";
export type {
  CodexShadowAdvice, CodexShadowBoundaryTier, CodexShadowCohortSummary, CodexShadowGuardrail,
  CodexShadowRecommendedAction, CodexShadowSummary, DispatchOutcomeRecord,
} from "./portable/codex-shadow.js";
export type { CodexBriefSource, ContextHandoffMetadata, ContextHandoffReliability } from "./portable/handoff.js";

export type DispatchOutcomeInput = {
  accepted: boolean;
  reworkRequired?: boolean;
  reworkTokens?: number;
  reworkReason?: string;
  actual?: Usage | number;
};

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
  return predictHot(idleMs, model);
}

export function estimateCodexBriefGenerationCost(
  briefSource: CodexBriefSource,
  contextTokens: number,
  outputWeight: number,
): number {
  const cfg = DEFAULT_SESSION_COST_CONFIG;
  return estimateBriefGenerationCost(briefSource, contextTokens,
    { ...cfg.codexWeights, output: outputWeight }, cfg.codexStaticPrefixTokens);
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
  const handoff = input.contextHandoff;
  return scoreCodexShadow({
    sessionId: input.session.sessionId,
    contextTokens: C, idleMs, expectedFollowupSteps: K,
    cacheHitProbability: predictCodexHotProbability(idleMs, model),
    model, modelVerified: model === CODEX_SHADOW_CONSTANTS.verifiedModel,
    actualAction: input.actualAction,
    explicitTargetSession: input.explicitTargetSession,
    contextHandoff: handoff?.briefGenerationCostTokens === undefined ? handoff : {
      ...handoff, briefGenerationCostTokens: clampNonNegFinite(handoff.briefGenerationCostTokens),
    },
  });
}

/** Aggregates shadow-mode dispatch records into promotion telemetry (acceptance, rework, tokens/accepted task). */
export function summarizeCodexShadowRecords(records: readonly (DispatchRecord | import("./snapshot-dispatch.js").DispatchRecord)[]): CodexShadowSummary {
  return summarize(records);
}
