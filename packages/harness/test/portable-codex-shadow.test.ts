import { expect, test } from "vitest";
import {
  DEFAULT_SESSION_COST_CONFIG,
  scoreCodexShadow,
  summarizeCodexShadowRecords,
  type CodexShadowSignals,
} from "../src/portable/index.js";

const input: CodexShadowSignals = {
  sessionId: "sample",
  contextTokens: 76_000,
  idleMs: 3_600_000,
  cacheHitProbability: 0,
  expectedFollowupSteps: 6,
  model: "local",
  modelVerified: true,
  contextHandoff: { reliability: "self_contained" },
  explicitTargetSession: false,
  actualAction: "resume_cold",
};

test("the shared cost model separates savings from permission to switch", () => {
  const suggestion = scoreCodexShadow(input);
  expect(suggestion.boundaryTier).toBe("verified_60m");
  expect(suggestion.safeForAutoSwitch).toBe(true);
  expect(suggestion.wouldSwitch).toBe(true);
  expect(suggestion.actualAction).toBe("resume_cold");
  const unverified = scoreCodexShadow({ ...input, modelVerified: false });
  expect(unverified.estimatedBudgetSavingsTokens).toBe(suggestion.estimatedBudgetSavingsTokens);
  expect(unverified.safeForAutoSwitch).toBe(false);
  const pinned = scoreCodexShadow({ ...input, explicitTargetSession: true });
  expect(pinned.guardrail).toBe("explicit_target_session");
  expect(pinned.wouldSwitch).toBe(false);
  const missing = scoreCodexShadow({ ...input, contextHandoff: undefined });
  expect(missing.safeForAutoSwitch).toBe(false);
});

test("caller weights affect that comparison only, without overwriting the cost of a brief", () => {
  const withBrief = {
    ...input,
    contextHandoff: { reliability: "verified_brief", briefSource: "cheap_mini", briefGenerationCostTokens: 700 },
  } as const;
  expect(Object.isFrozen(DEFAULT_SESSION_COST_CONFIG.codexWeights)).toBe(true);
  const standard = scoreCodexShadow(withBrief);
  const custom = scoreCodexShadow(withBrief, {
    ...DEFAULT_SESSION_COST_CONFIG,
    codexWeights: { ...DEFAULT_SESSION_COST_CONFIG.codexWeights, output: 2 },
  });
  expect(custom.estimatedResumeBillingTokens).toBeLessThan(standard.estimatedResumeBillingTokens);
  expect(custom.estimatedResumeBudgetTokens).toBe(standard.estimatedResumeBudgetTokens);
  expect(custom.estimatedBriefGenerationBillingTokens).toBe(700);
  expect(scoreCodexShadow(withBrief)).toEqual(standard);
});

test("cohort totals exclude unscored sessions and keep unknown token counts distinct from zero", () => {
  const shadowAdvice = scoreCodexShadow(input);
  const outcome = {
    accepted: true, reworkRequired: true, reworkTokens: 23, totalTokensWithRework: 123,
    reworkReason: null, recordedAt: 100,
  };
  const totals = summarizeCodexShadowRecords([
    { shadowAdvice, actualTokens: null, outcome: null },
    { shadowAdvice, actualTokens: 0, outcome: null },
    { shadowAdvice, actualTokens: 100, outcome },
    { shadowAdvice: null, actualTokens: 500, outcome },
  ]);
  expect(totals.totalCodexShadowRecords).toBe(3);
  expect(totals.overall).toMatchObject({
    reconciledCount: 2, outcomeCount: 1, acceptedCount: 1,
    totalActualBudgetTokens: 100, totalBudgetWithReworkTokens: 123,
  });
});
