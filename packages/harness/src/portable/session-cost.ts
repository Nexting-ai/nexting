// What it costs to carry on in a session that is already open, compared with starting a new one.
//
// The estimator below is the one the Nexting app runs (cost model v0.4, calibrated on measured Codex sessions:
// cache survival against idle time, cold-resume penalty, and the rebuild cost of a fresh session).
// The golden cases in test/session-cost.test.ts pin the original estimates.
//
// It does not decide anything. `sessionCostFacts` turns the numbers into plain lines for the snapshot that the
// deciding agent reads next to quota and to what the user said; who gets the work is that agent's call.
//
// Both the ranking model and shadow advice use these estimates and defaults.

import { ENGINE_NAME, type SchedulerEngineId } from "./engines.js";
import type { CodexBriefSource, ContextHandoffMetadata } from "./handoff.js";

type DispatchEngineId = SchedulerEngineId;
type DispatchAction = "resume_hot" | "resume_cold" | "open_new";
type SessionCacheState = "hot" | "cold";
export const SESSION_COST_MODEL_VERSION = "empirical-v0.4";
const DISPATCH_COST_MODEL_VERSION = SESSION_COST_MODEL_VERSION;

type DispatchCostEstimate = {
  action: DispatchAction;
  estimatedTokens: number;
  contextReadTokens: number;
  promptTokens: number;
  expectedOutputTokens: number;
};

/** Side-by-side comparison of hot-resume, cold-resume, and fresh-session costs. */
export type SessionCostComparison = Readonly<{
  modelVersion: string;
  expectedSteps: number;
  cacheHitProbability: number;
  cacheZone: "hot" | "warm" | "warm_decaying" | "uncertain" | "likely_cold" | "cold";
  resumeHot: DispatchCostEstimate;
  resumeCold: DispatchCostEstimate;
  expectedResumeTokens: number;
  openNew: DispatchCostEstimate;
  chosenAction: DispatchAction;
  savingsTokens: number;
  briefGenerationCostTokens?: number;
  evidenceTier?: "empirical_codex_sol_medium" | "projected_unmeasured";
}>;
type DispatchThreeWayComparison = SessionCostComparison;

export type SessionCostConfig = {
  /** Expected LLM steps K for the follow-up task (default 5 for code edits, 1–2 for QA). */
  defaultFollowupSteps: number;
  /** Codex / OpenAI Frontier weights relative to 1 uncached input token. */
  codexWeights: { uncached: number; cachedRead: number; cacheWrite: number; output: number };
  /** Claude Code 1h cache weights relative to 1 uncached input token (pricing projection only; 0 live runs). */
  claude1hWeights: { uncached: number; cachedRead: number; cacheWrite: number; output: number };
  /** Claude Code 5m cache weights relative to 1 uncached input token (pricing projection only; 0 live runs). */
  claude5mWeights: { uncached: number; cachedRead: number; cacheWrite: number; output: number };
  /** Codex exponential cache-survival scale in minutes for verified gpt-6.2-sol (200 clean transitions: 139.88 min). */
  codexExpScaleMin: number;
  /** Codex exponential cache-survival scale across all local Codex models (150.58 min). */
  codexAllExpScaleMin: number;
  /** Codex static system/tool prefix tokens that remain cached even after 63.4h (~10.6k). */
  codexStaticPrefixTokens: number;
  /** Projected Claude static system prefix tokens (sensitivity-tested in {0, 15k, 25k}). */
  claudeStaticPrefixTokens: number;
  /** Calibrated incremental input intercept & per-step slope (R²=0.993 physical model). */
  delta0: number;
  deltaK: number;
  /** Calibrated output token intercept, per-step slope, and floor. */
  outputA: number;
  outputB: number;
  minOutputTokens: number;
  /** Context-capped within-turn growth beyond controlled K <= 8 (symmetric on BOTH Resume & Fresh). */
  withinTurnStepGrowthTokens: number;
  withinTurnGrowthCapTokens: number;
  /** v0.4 Fresh-Bare rebuild overhead Omega_bare(K) = U_rebuild + wRead * K * C_rebuild. */
  freshRebuildInputTokens: number;
  freshRebuildOutputTokens: number;
  freshRebuildContextTokens: number;
  /** Bounded Phase-1 exploration reduction from a verified compact brief on non-self-locating multi-step tasks. */
  briefPhase1InputSavingTokens: number;
  briefPhase1OutputSavingTokens: number;
  briefSummaryOutputTokens: number;
  cheapMiniCostRatio: number;
  /** Pre-registered minimum expected budget savings (%) required before recommending a switch. */
  minSavingsPct: number;
  /** Verified Codex model & natural-idle / v4 Phase-2 conservative whitelist thresholds. */
  verifiedModel: string;
  verifiedBoundaryMinIdleMs: number;
  verifiedBoundaryMinContextTokens: number;
  verifiedBoundaryMaxContextTokens: number;
  whitelistLongIdleMs: number;
  whitelistLongIdleMinContextTokens: number;
  whitelistDayIdleMs: number;
  whitelistDayIdleMinContextTokens: number;
  whitelistBloatedContextTokens: number;
  whitelistBloatedMinSteps: number;
  /** Claude cache TTL mode ('1h' default observed in Claude Code, or '5m'). */
  claudeCacheTtlMode: "1h" | "5m";
};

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

export const DEFAULT_SESSION_COST_CONFIG: Readonly<SessionCostConfig> = Object.freeze({
  defaultFollowupSteps: 5,
  codexWeights: Object.freeze({
    uncached: 1.0, cachedRead: CODEX_SHADOW_CONSTANTS.cachedReadWeight,
    cacheWrite: 1.0, output: CODEX_SHADOW_CONSTANTS.billingOutputWeight,
  }),
  claude1hWeights: Object.freeze({ uncached: 1.0, cachedRead: 0.1, cacheWrite: 2.0, output: 5.0 }),
  claude5mWeights: Object.freeze({ uncached: 1.0, cachedRead: 0.1, cacheWrite: 1.25, output: 5.0 }),
  codexExpScaleMin: CODEX_SHADOW_CONSTANTS.codexSolExpScaleMin,
  codexAllExpScaleMin: CODEX_SHADOW_CONSTANTS.codexAllExpScaleMin,
  codexStaticPrefixTokens: CODEX_SHADOW_CONSTANTS.staticSystemPrefixTokens,
  claudeStaticPrefixTokens: 15_000,
  delta0: CODEX_SHADOW_CONSTANTS.delta0,
  deltaK: CODEX_SHADOW_CONSTANTS.deltaK,
  outputA: CODEX_SHADOW_CONSTANTS.outputA,
  outputB: CODEX_SHADOW_CONSTANTS.outputB,
  minOutputTokens: CODEX_SHADOW_CONSTANTS.minOutputTokens,
  withinTurnStepGrowthTokens: CODEX_SHADOW_CONSTANTS.withinTurnStepGrowthTokens,
  withinTurnGrowthCapTokens: CODEX_SHADOW_CONSTANTS.withinTurnGrowthCapTokens,
  freshRebuildInputTokens: CODEX_SHADOW_CONSTANTS.freshRebuildInputTokens,
  freshRebuildOutputTokens: CODEX_SHADOW_CONSTANTS.freshRebuildOutputTokens,
  freshRebuildContextTokens: CODEX_SHADOW_CONSTANTS.freshRebuildContextTokens,
  briefPhase1InputSavingTokens: CODEX_SHADOW_CONSTANTS.briefPhase1InputSavingTokens,
  briefPhase1OutputSavingTokens: CODEX_SHADOW_CONSTANTS.briefPhase1OutputSavingTokens,
  briefSummaryOutputTokens: CODEX_SHADOW_CONSTANTS.briefSummaryOutputTokens,
  cheapMiniCostRatio: CODEX_SHADOW_CONSTANTS.cheapMiniCostRatio,
  minSavingsPct: CODEX_SHADOW_CONSTANTS.minSavingsPct,
  verifiedModel: CODEX_SHADOW_CONSTANTS.verifiedModel,
  verifiedBoundaryMinIdleMs: CODEX_SHADOW_CONSTANTS.verifiedBoundaryMinIdleMs,
  verifiedBoundaryMinContextTokens: CODEX_SHADOW_CONSTANTS.verifiedBoundaryMinContextTokens,
  verifiedBoundaryMaxContextTokens: CODEX_SHADOW_CONSTANTS.verifiedBoundaryMaxContextTokens,
  whitelistLongIdleMs: CODEX_SHADOW_CONSTANTS.whitelistLongIdleMs,
  whitelistLongIdleMinContextTokens: CODEX_SHADOW_CONSTANTS.whitelistLongIdleMinContextTokens,
  whitelistDayIdleMs: CODEX_SHADOW_CONSTANTS.whitelistDayIdleMs,
  whitelistDayIdleMinContextTokens: CODEX_SHADOW_CONSTANTS.whitelistDayIdleMinContextTokens,
  whitelistBloatedContextTokens: CODEX_SHADOW_CONSTANTS.whitelistBloatedContextTokens,
  whitelistBloatedMinSteps: CODEX_SHADOW_CONSTANTS.whitelistBloatedMinSteps,
  claudeCacheTtlMode: "1h",
});

const QA_HINT_RE =
  /(?:解释|说明|为什么|啥意思|是什么|看一眼|帮我看|查一下|总结|汇总|what is|why|explain|summarize)\b/i;

function requireNonNegFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  return Math.round(val);
}

/** Infer expected LLM steps K from prompt when caller omits explicit `expectedSteps`. */
export function inferExpectedSteps(prompt: string, explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) {
    return Math.min(200, Math.max(1, Math.round(explicit)));
  }
  const trimmed = prompt.trim();
  if (trimmed.length <= 120 && QA_HINT_RE.test(trimmed) && !/(?:修|改|写|加|删|重|fix|edit|implement|refactor|build|test)/i.test(trimmed)) {
    return 2;
  }
  return DEFAULT_SESSION_COST_CONFIG.defaultFollowupSteps;
}

export function predictCodexHotProbability(
  idleMs: number,
  model?: string | null,
  cfg: Readonly<SessionCostConfig> = DEFAULT_SESSION_COST_CONFIG,
): number {
  const idleMin = Math.max(0, Number.isFinite(idleMs) ? idleMs : 0) / 60_000;
  const scale =
    !model || model === cfg.verifiedModel
      ? Math.max(1, cfg.codexExpScaleMin)
      : Math.max(1, cfg.codexAllExpScaleMin);
  return Math.exp(-idleMin / scale);
}

/**
 * Symmetric within-turn work W_turn(K) shared identically by Resume(C, K) and Fresh(K)
 * (v0.4 fix eliminating O(K) vs O(K^2) flip-back at high K).
 */
export function estimateSymmetricWithinTurnWork(
  K: number,
  weights: { cachedRead: number; cacheWrite: number; output: number },
  cfg: Readonly<SessionCostConfig> = DEFAULT_SESSION_COST_CONFIG,
  rawOutputOverride?: number,
): { incrementalWrite: number; outputEff: number; cappedAccumRead: number; total: number } {
  const k = Math.max(1, K);
  const incrementalIn = Math.max(0, cfg.delta0 + cfg.deltaK * k);
  const rawOut =
    rawOutputOverride !== undefined
      ? Math.max(0, rawOutputOverride)
      : Math.max(cfg.minOutputTokens, cfg.outputA + cfg.outputB * k);
  let cappedAccumRead = 0;
  if (k > 8) {
    const extraSteps = k - 8;
    const g = cfg.withinTurnStepGrowthTokens;
    const cap = cfg.withinTurnGrowthCapTokens;
    const satSteps = Math.floor(cap / g);
    const linSteps = Math.min(extraSteps, satSteps);
    const flatSteps = Math.max(0, extraSteps - satSteps);
    cappedAccumRead = weights.cachedRead * ((g * linSteps * (linSteps + 1)) / 2 + flatSteps * cap);
  }
  const incrementalWrite = incrementalIn * weights.cacheWrite;
  const outputEff = rawOut * weights.output;
  return {
    incrementalWrite,
    outputEff,
    cappedAccumRead,
    total: incrementalWrite + outputEff + cappedAccumRead,
  };
}

/**
 * Estimate handoff brief generation cost under four empirical regimes (Task-04 / v0.4):
 * - 'provided_zero': already supplied by user or deterministic test output (0 extra cost)
 * - 'pre_cached_turn_end': persisted at end of previous turn while cache is still hot
 * - 'cheap_mini': extracted offline from transcript by a ~1/10th-price small model
 * - 'cold_frontier_on_demand': frontier model cold-reads the expired session just to summarize it
 */
export function estimateBriefGenerationCost(
  briefSource: CodexBriefSource,
  contextTokens: number,
  weights: { cachedRead: number; cacheWrite: number; output: number },
  staticPrefixTokens: number,
  cfg: Readonly<SessionCostConfig> = DEFAULT_SESSION_COST_CONFIG,
): number {
  const C = Math.max(0, Number.isFinite(contextTokens) ? contextTokens : 0);
  const outCost = cfg.briefSummaryOutputTokens * weights.output;
  if (briefSource === "provided_zero") return 0;
  if (briefSource === "pre_cached_turn_end") {
    return Math.round(weights.cachedRead * C + outCost);
  }
  const coldCall =
    weights.cachedRead * C +
    (weights.cacheWrite - weights.cachedRead) * Math.max(0, C - staticPrefixTokens) +
    outCost;
  if (briefSource === "cheap_mini") {
    return Math.round(coldCall * cfg.cheapMiniCostRatio);
  }
  return Math.round(coldCall);
}

/**
 * Calibrated v0.4 physics-symmetric three-way cost estimator (`resume_hot`, `resume_cold`, `open_new`)
 * expressed in cost-equivalent uncached input tokens (comparable across arms).
 */
export function estimateSessionCost(input: {
  engine: DispatchEngineId;
  model?: string | null;
  contextTokens: number;
  idleMs: number;
  prompt: string;
  cacheStateHint?: SessionCacheState;
  expectedSteps?: number;
  promptTokens?: number;
  expectedOutputTokens?: number;
  contextHandoff?: ContextHandoffMetadata;
  config?: Partial<SessionCostConfig>;
}): DispatchThreeWayComparison {
  const cfg: SessionCostConfig = { ...DEFAULT_SESSION_COST_CONFIG, ...input.config };
  const C = requireNonNegFinite(input.contextTokens, "contextTokens");
  const idleMs = requireNonNegFinite(Math.max(0, input.idleMs), "idleMs");
  const idleMin = idleMs / 60_000;
  const K = inferExpectedSteps(input.prompt, input.expectedSteps ?? cfg.defaultFollowupSteps);
  const promptTokens =
    input.promptTokens !== undefined
      ? requireNonNegFinite(input.promptTokens, "promptTokens")
      : Math.max(1, Math.ceil(input.prompt.length / 4));
  const rawOutputOverride =
    input.expectedOutputTokens !== undefined
      ? requireNonNegFinite(input.expectedOutputTokens, "expectedOutputTokens")
      : undefined;

  const isClaude = input.engine === "cc";
  const weights = isClaude
    ? cfg.claudeCacheTtlMode === "5m"
      ? cfg.claude5mWeights
      : cfg.claude1hWeights
    : cfg.codexWeights;
  const staticSys = isClaude ? cfg.claudeStaticPrefixTokens : cfg.codexStaticPrefixTokens;

  let pHot: number;
  let cacheZone: DispatchThreeWayComparison["cacheZone"];
  if (input.cacheStateHint === "cold") {
    pHot = 0.0;
    cacheZone = "cold";
  } else if (isClaude) {
    const ttlMin = cfg.claudeCacheTtlMode === "5m" ? 5 : 60;
    if (idleMin <= ttlMin) {
      pHot = 1.0;
      cacheZone = "hot";
    } else {
      pHot = 0.0;
      cacheZone = "cold";
    }
  } else {
    // Exponential cache-survival model calibrated across 200 clean Codex transitions + 63.4h holdout + 12-pair 20/40/60m study.
    pHot = Number(predictCodexHotProbability(idleMs, input.model, cfg).toFixed(4));
    cacheZone =
      pHot >= 0.9
        ? "hot"
        : pHot >= 0.7
          ? "warm"
          : pHot >= 0.4
            ? "uncertain"
            : pHot >= 0.1
              ? "likely_cold"
              : "cold";
  }

  // Symmetric within-turn work W_turn(K) shared identically by Resume and Fresh (v0.4).
  const wTurn = estimateSymmetricWithinTurnWork(K, weights, cfg, rawOutputOverride);
  const extraPromptTokens = Math.max(0, promptTokens - 100);
  const hotContextRead = Math.round(K * weights.cachedRead * C);
  const hotTotal = Math.max(
    promptTokens + Math.round(wTurn.outputEff),
    Math.round(hotContextRead + wTurn.total + extraPromptTokens),
  );

  // Cold resume: Call 1 pays (w_write - w_read) * max(0, C - S_static), Calls 2..K hit cache.
  const coldPenalty = Math.round((weights.cacheWrite - weights.cachedRead) * Math.max(0, C - staticSys));
  const coldContextRead = hotContextRead + coldPenalty;
  const coldTotal = hotTotal + coldPenalty;
  const expectedResumeTokens = Math.round(pHot * hotTotal + (1 - pHot) * coldTotal);

  // Physics-symmetric Fresh baseline: E_fresh(K) = W_turn(K) + U_rebuild + K * w_read * C_rebuild - phase1BriefSaving + briefGenCost.
  const uRebuild = cfg.freshRebuildInputTokens * weights.cacheWrite + cfg.freshRebuildOutputTokens * weights.output;
  const rebuildCarry = K * weights.cachedRead * cfg.freshRebuildContextTokens;
  const bareFreshExec = wTurn.total + uRebuild + rebuildCarry;

  const useBrief = input.contextHandoff?.reliability === "verified_brief";
  const isSelfLocating = input.contextHandoff?.isSelfLocating ?? true;
  const phase1Saving =
    useBrief && !isSelfLocating && K >= 5
      ? Math.min(
          uRebuild * 0.6,
          cfg.briefPhase1InputSavingTokens * weights.cacheWrite +
            cfg.briefPhase1OutputSavingTokens * weights.output,
        )
      : 0;
  const briefSource: CodexBriefSource | null = useBrief
    ? (input.contextHandoff?.briefSource ?? "pre_cached_turn_end")
    : null;
  const briefGenCost = useBrief
    ? input.contextHandoff?.briefGenerationCostTokens !== undefined
      ? requireNonNegFinite(input.contextHandoff.briefGenerationCostTokens, "briefGenerationCostTokens")
      : estimateBriefGenerationCost(briefSource!, C, weights, staticSys, cfg)
    : 0;
  const freshExec = Math.max(wTurn.total, bareFreshExec - phase1Saving);
  const freshTotal = Math.round(freshExec + briefGenCost + extraPromptTokens);
  const freshContextRead = Math.max(0, freshTotal - promptTokens - Math.round(wTurn.outputEff));

  const shouldResume = C === 0 ? true : expectedResumeTokens <= freshTotal;
  const chosenAction: DispatchAction = !shouldResume
    ? "open_new"
    : pHot >= 0.7
      ? "resume_hot"
      : "resume_cold";

  const comparison: DispatchThreeWayComparison = {
    modelVersion: DISPATCH_COST_MODEL_VERSION,
    expectedSteps: K,
    cacheHitProbability: pHot,
    cacheZone,
    resumeHot: {
      action: "resume_hot",
      estimatedTokens: hotTotal,
      contextReadTokens: hotContextRead,
      promptTokens,
      expectedOutputTokens: Math.round(wTurn.outputEff),
    },
    resumeCold: {
      action: "resume_cold",
      estimatedTokens: coldTotal,
      contextReadTokens: coldContextRead,
      promptTokens,
      expectedOutputTokens: Math.round(wTurn.outputEff),
    },
    expectedResumeTokens,
    openNew: {
      action: "open_new",
      estimatedTokens: freshTotal,
      contextReadTokens: freshContextRead,
      promptTokens,
      expectedOutputTokens: Math.round(wTurn.outputEff),
    },
    chosenAction,
    savingsTokens: Math.abs(freshTotal - expectedResumeTokens),
    ...(briefGenCost > 0 ? { briefGenerationCostTokens: briefGenCost } : {}),
    evidenceTier: isClaude ? "projected_unmeasured" : "empirical_codex_sol_medium",
  };
  return Object.freeze(comparison);
}


// ---- facts for the deciding agent ---------------------------------------------------

export type OpenSession = {
  engine: SchedulerEngineId;
  title: string;
  model?: string | null;
  /** Size of the session's context right now, in tokens. */
  contextTokens: number;
  /** When the session last did anything (epoch ms). */
  lastActivityAt: number;
};

const wan = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : String(Math.round(n)));
const ZONE: Record<SessionCostComparison["cacheZone"], string> = { hot: "缓存还热", warm: "缓存多半还热", warm_decaying: "缓存在变凉", uncertain: "缓存热不热说不准", likely_cold: "缓存多半凉了", cold: "缓存已经凉了" };

/**
 * One line per open session: what carrying on in it would cost against starting a new one, for this request.
 * Numbers are in cost-equivalent tokens so the three can be compared; the line says whether they rest on
 * measurement (Codex) or on projection (the others). Nothing is chosen here.
 */
export function sessionCostFacts(input: { prompt: string; sessions: readonly OpenSession[]; now: number; config?: Partial<SessionCostConfig> }): string[] {
  return input.sessions.map((s) => {
    const c = estimateSessionCost({ engine: s.engine, model: s.model ?? null, contextTokens: Math.max(0, Math.round(s.contextTokens)), idleMs: Math.max(0, input.now - s.lastActivityAt), prompt: input.prompt, ...(input.config ? { config: input.config } : {}) });
    const idleMin = Math.max(0, Math.round((input.now - s.lastActivityAt) / 60_000));
    const name = `${ENGINE_NAME[s.engine]}「${s.title.length > 24 ? `${s.title.slice(0, 23)}…` : s.title}」`;
    const basis = c.evidenceTier === "empirical_codex_sol_medium" ? "按实测校准" : "按推算，这一家没实测过";
    return `${name}（上下文 ${wan(s.contextTokens)}，${idleMin} 分钟没动，${ZONE[c.cacheZone]}）：接着它做，缓存热时约 ${wan(c.resumeHot.estimatedTokens)} 折算 token、凉了约 ${wan(c.resumeCold.estimatedTokens)}；新开一个约 ${wan(c.openNew.estimatedTokens)}。${basis}`;
  });
}
