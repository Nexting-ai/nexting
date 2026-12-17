// Pure zero-I/O shadow evaluation engine (Track A local session-preference gating & rollback)
// and unified portable Track B controlled execution recipe engine (A1/B2/C1 with SHA-256 hash-chained audit).
// Compile-time zero side-effect guarantee: no deliver callback exists anywhere in this module.

import { formatConsentScopeKey, type ConsentScopeKey } from "./consent.js";
import { setScopeActivationState, type LocalPreferenceStoreState, type ScopeActivationState } from "./local-preference.js";

export const SHADOW_EVAL_VERSION = "shadow-eval-v1" as const;
export const LEARNING_RECIPE_ENGINE_VERSION = "learning-shadow-v2.0" as const;

// ---------------------------------------------------------------------------------------------
// Pure TypeScript FIPS 180-4 SHA-256 (zero host/Node dependencies for portable boundary purity).
// ---------------------------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < str.length) {
      const low = str.charCodeAt(++i);
      cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return new Uint8Array(bytes);
}

export function portableSha256Hex(input: string): string {
  const data = utf8Bytes(input);
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000);
  const bitLenLo = (data.length * 8) >>> 0;
  const padLen = ((56 - ((data.length + 1) % 64)) + 64) % 64;
  const totalLen = data.length + 1 + padLen + 8;
  const buf = new Uint8Array(totalLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, bitLenHi, false);
  view.setUint32(totalLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, "0")).join("");
}

// ---------------------------------------------------------------------------------------------
// Track A · Zero-side-effect shadow evaluation, paired metrics, Bootstrap CI, and auto-rollback.
// ---------------------------------------------------------------------------------------------

export type ShadowObservation = Readonly<{
  taskId: string;
  snapshotDigest: string;
  /** Grouping key (user or independent task chain) for cluster bootstrap; optional. */
  groupId?: string | null;
  activeChoice: string | null;
  candidateChoice: string | null;
  /** Independent blind ground truth (may accept multiple equivalent valid targets); null/undefined => unlabeled. */
  acceptedTargets?: readonly string[] | null;
  keyScenario?: boolean;
  /** Executed count for active policy (must be 1) and shadow candidate (must strictly be 0). */
  activeExecutions?: number;
  shadowExecutions?: number;
}>;

export type ShadowPairedSummary = Readonly<{
  totalTasks: number;
  labeledTasks: number;
  unlabeledTasks: number;
  labelCoveragePct: number;
  bothRight: number;
  candidateOnlyRight: number;
  baselineOnlyRight: number;
  bothWrong: number;
  baselineCorrect: number;
  candidateCorrect: number;
  /** (candidateOnlyRight - baselineOnlyRight) / labeledTasks * 100, or null when labeledTasks === 0. */
  netGainPct: number | null;
  keyScenarioRegressions: number;
  totalActiveExecutions: number;
  totalShadowExecutions: number;
  /** Unexecuted candidate completion rate and cost savings are strictly unknown (never extrapolated). */
  unexecutedCandidateCompletionRate: null;
  unexecutedCandidateCostSavings: null;
  clusterCount: number;
  ci95Pct: Readonly<{ low: number; high: number }> | null;
  verdict: "improved" | "regressed" | "inconclusive" | "descriptive_only" | "redline_blocked";
}>;

export type ShadowRedLineEvent =
  | "wrong_account"
  | "unauthorized_execution"
  | "forced_redispatch"
  | "duplicate_delivery"
  | "success_without_evidence"
  | "key_regression";

export type LocalAutoApplyThresholds = Readonly<{
  minLabeledSamples: number;
  minIndependentClusters: number;
  minNetGainPct: number;
  maxKeyRegressions: number;
  requireCiLowerBoundPositive: boolean;
}>;

export const DEFAULT_LOCAL_AUTO_APPLY_THRESHOLDS: LocalAutoApplyThresholds = Object.freeze({
  minLabeledSamples: 15,
  minIndependentClusters: 2,
  minNetGainPct: 10,
  maxKeyRegressions: 0,
  requireCiLowerBoundPositive: true,
});

function deterministicPrng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

function clusterBootstrapCi95(
  clusterDiffs: readonly Readonly<{ labeled: number; diff: number }>[],
  iterations = 400,
): Readonly<{ low: number; high: number }> | null {
  if (clusterDiffs.length < 2) return null;
  const rng = deterministicPrng(0x5eed1234 ^ clusterDiffs.length);
  const samples: number[] = [];
  const k = clusterDiffs.length;
  for (let it = 0; it < iterations; it++) {
    let sumDiff = 0;
    let sumLabeled = 0;
    for (let j = 0; j < k; j++) {
      const idx = Math.floor(rng() * k);
      const c = clusterDiffs[idx]!;
      sumDiff += c.diff;
      sumLabeled += c.labeled;
    }
    if (sumLabeled > 0) samples.push((sumDiff / sumLabeled) * 100);
  }
  if (samples.length < 10) return null;
  samples.sort((a, b) => a - b);
  const lo = Math.round(samples[Math.floor(samples.length * 0.025)]! * 100) / 100;
  const hi = Math.round(samples[Math.floor(samples.length * 0.975)]! * 100) / 100;
  return Object.freeze({ low: lo, high: hi });
}

/**
 * Computes paired shadow evaluation metrics without extrapolating unexecuted candidate outcomes or costs.
 * Unlabeled tasks are reported separately and NEVER counted as wins or losses.
 */
export function summarizeShadowPairedMetrics(
  observations: readonly ShadowObservation[],
  options: Readonly<{ minClustersForCi?: number; bootstrapIterations?: number }> = {},
): ShadowPairedSummary {
  const minClustersForCi = options.minClustersForCi ?? 2;
  let labeledTasks = 0;
  let unlabeledTasks = 0;
  let bothRight = 0;
  let candidateOnlyRight = 0;
  let baselineOnlyRight = 0;
  let bothWrong = 0;
  let keyScenarioRegressions = 0;
  let totalActiveExecutions = 0;
  let totalShadowExecutions = 0;

  const clusterMap = new Map<string, { labeled: number; diff: number }>();

  for (const obs of observations) {
    totalActiveExecutions += obs.activeExecutions ?? 1;
    totalShadowExecutions += obs.shadowExecutions ?? 0;

    if (!obs.acceptedTargets || obs.acceptedTargets.length === 0) {
      unlabeledTasks += 1;
      continue;
    }
    labeledTasks += 1;
    const allowed = new Set(obs.acceptedTargets);
    const baseOk = obs.activeChoice !== null && allowed.has(obs.activeChoice);
    const candOk = obs.candidateChoice !== null && allowed.has(obs.candidateChoice);

    let pairDiff = 0;
    if (baseOk && candOk) bothRight += 1;
    else if (!baseOk && candOk) { candidateOnlyRight += 1; pairDiff = 1; }
    else if (baseOk && !candOk) {
      baselineOnlyRight += 1;
      pairDiff = -1;
      if (obs.keyScenario) keyScenarioRegressions += 1;
    } else bothWrong += 1;

    if (obs.groupId && obs.groupId.trim()) {
      const g = obs.groupId.trim();
      const cur = clusterMap.get(g) ?? { labeled: 0, diff: 0 };
      cur.labeled += 1;
      cur.diff += pairDiff;
      clusterMap.set(g, cur);
    }
  }

  const totalTasks = observations.length;
  const labelCoveragePct = totalTasks > 0 ? Math.round((labeledTasks / totalTasks) * 10_000) / 100 : 0;
  const baselineCorrect = bothRight + baselineOnlyRight;
  const candidateCorrect = bothRight + candidateOnlyRight;
  const netGainPct = labeledTasks > 0 ? Math.round(((candidateOnlyRight - baselineOnlyRight) / labeledTasks) * 10_000) / 100 : null;
  const clusters = [...clusterMap.values()];
  const ci95Pct =
    clusters.length >= minClustersForCi
      ? clusterBootstrapCi95(clusters, options.bootstrapIterations ?? 400)
      : null;

  let verdict: ShadowPairedSummary["verdict"];
  if (totalShadowExecutions > 0 || keyScenarioRegressions > 0) {
    verdict = "redline_blocked";
  } else if (labeledTasks === 0 || ci95Pct === null) {
    verdict = "descriptive_only";
  } else if (ci95Pct.low > 0) {
    verdict = "improved";
  } else if (ci95Pct.high < 0) {
    verdict = "regressed";
  } else {
    verdict = "inconclusive";
  }

  return Object.freeze({
    totalTasks,
    labeledTasks,
    unlabeledTasks,
    labelCoveragePct,
    bothRight,
    candidateOnlyRight,
    baselineOnlyRight,
    bothWrong,
    baselineCorrect,
    candidateCorrect,
    netGainPct,
    keyScenarioRegressions,
    totalActiveExecutions,
    totalShadowExecutions,
    unexecutedCandidateCompletionRate: null,
    unexecutedCandidateCostSavings: null,
    clusterCount: clusters.length,
    ci95Pct,
    verdict,
  });
}

export type LocalGateEvaluationResult = Readonly<{
  state: LocalPreferenceStoreState;
  activation: ScopeActivationState;
  action: "stay_shadow" | "promoted_active_local" | "auto_rolled_back" | "blocked_unconsented";
  reason: string;
}>;

/**
 * Evaluates Track A local project auto-application and immediate red-line rollback (EV13).
 * Never enables across unauthorized users/projects, and never promotes to global release.
 */
export function evaluateLocalAutoApplyGate(input: Readonly<{
  state: LocalPreferenceStoreState;
  scope: ConsentScopeKey;
  localLearningAllowed: boolean;
  candidatePolicyVersion: string;
  summary: ShadowPairedSummary;
  redLines?: readonly ShadowRedLineEvent[];
  thresholds?: Partial<LocalAutoApplyThresholds>;
  nowMs: number;
}>): LocalGateEvaluationResult {
  const scopeKey = formatConsentScopeKey(input.scope);
  const prev = input.state.scopeModes[scopeKey] ?? Object.freeze({
    mode: "shadow_only" as const,
    policyVersion: "generic",
    lastKnownGoodVersion: "generic",
    lockedSafeAfterRollback: false,
    rollbackReason: null,
    updatedAtMs: input.nowMs,
  });

  if (!input.localLearningAllowed) {
    const disabled: ScopeActivationState = Object.freeze({
      ...prev,
      mode: "disabled",
      policyVersion: "generic",
      updatedAtMs: input.nowMs,
    });
    return Object.freeze({
      state: setScopeActivationState(input.state, input.scope, disabled),
      activation: disabled,
      action: "blocked_unconsented",
      reason: "local_learning_not_consented",
    });
  }

  const redLines = input.redLines ?? [];
  if (redLines.length > 0 || input.summary.totalShadowExecutions > 0 || input.summary.keyScenarioRegressions > 0) {
    const reason =
      redLines.length > 0
        ? `redline_auto_rollback:${redLines.join(",")}`
        : input.summary.totalShadowExecutions > 0
          ? "redline_auto_rollback:shadow_side_effect"
          : "redline_auto_rollback:key_regression";
    const rolled: ScopeActivationState = Object.freeze({
      mode: "disabled",
      policyVersion: prev.lastKnownGoodVersion,
      lastKnownGoodVersion: prev.lastKnownGoodVersion,
      lockedSafeAfterRollback: true,
      rollbackReason: reason,
      updatedAtMs: input.nowMs,
    });
    return Object.freeze({
      state: setScopeActivationState(input.state, input.scope, rolled),
      activation: rolled,
      action: "auto_rolled_back",
      reason,
    });
  }

  const cfg: LocalAutoApplyThresholds = { ...DEFAULT_LOCAL_AUTO_APPLY_THRESHOLDS, ...(input.thresholds ?? {}) };
  const enoughSamples = input.summary.labeledTasks >= cfg.minLabeledSamples;
  const enoughClusters = input.summary.clusterCount >= cfg.minIndependentClusters;
  const gainOk = input.summary.netGainPct !== null && input.summary.netGainPct >= cfg.minNetGainPct;
  const ciOk = !cfg.requireCiLowerBoundPositive || (input.summary.ci95Pct !== null && input.summary.ci95Pct.low > 0);
  const regressionsOk = input.summary.keyScenarioRegressions <= cfg.maxKeyRegressions;

  if (!enoughSamples || !enoughClusters || !gainOk || !ciOk || !regressionsOk) {
    const reasons: string[] = [];
    if (!enoughSamples) reasons.push(`insufficient_samples(${input.summary.labeledTasks}/${cfg.minLabeledSamples})`);
    if (!enoughClusters) reasons.push(`insufficient_clusters(${input.summary.clusterCount}/${cfg.minIndependentClusters})`);
    if (!gainOk) reasons.push(`net_gain_below_threshold(${input.summary.netGainPct ?? "null"})`);
    if (!ciOk) reasons.push("ci95_includes_zero_or_missing");
    const shadow: ScopeActivationState = Object.freeze({
      mode: "shadow_only",
      policyVersion: prev.lastKnownGoodVersion,
      lastKnownGoodVersion: prev.lastKnownGoodVersion,
      lockedSafeAfterRollback: false,
      rollbackReason: null,
      updatedAtMs: input.nowMs,
    });
    return Object.freeze({
      state: setScopeActivationState(input.state, input.scope, shadow),
      activation: shadow,
      action: "stay_shadow",
      reason: reasons.join(";"),
    });
  }

  const active: ScopeActivationState = Object.freeze({
    mode: "active_local",
    policyVersion: input.candidatePolicyVersion,
    lastKnownGoodVersion: prev.mode === "active_local" ? prev.policyVersion : prev.lastKnownGoodVersion,
    lockedSafeAfterRollback: false,
    rollbackReason: null,
    updatedAtMs: input.nowMs,
  });
  return Object.freeze({
    state: setScopeActivationState(input.state, input.scope, active),
    activation: active,
    action: "promoted_active_local",
    reason: "thresholds_satisfied_local_project_only",
  });
}

export function manualRollbackLocalScope(
  state: LocalPreferenceStoreState,
  scope: ConsentScopeKey,
  reason: string,
  nowMs: number,
): Readonly<{ state: LocalPreferenceStoreState; activation: ScopeActivationState }> {
  const scopeKey = formatConsentScopeKey(scope);
  const prev = state.scopeModes[scopeKey];
  const targetVer = prev?.lastKnownGoodVersion ?? "generic";
  const rolled: ScopeActivationState = Object.freeze({
    mode: "disabled",
    policyVersion: targetVer,
    lastKnownGoodVersion: targetVer,
    lockedSafeAfterRollback: true,
    rollbackReason: `manual_rollback:${reason.trim() || "user_requested"}`,
    updatedAtMs: nowMs,
  });
  return Object.freeze({
    state: setScopeActivationState(state, scope, rolled),
    activation: rolled,
  });
}

// ---------------------------------------------------------------------------------------------
// Track B · Portable controlled execution recipe engine (A1 / B2 / C1 with SHA-256 audit chain).
// ---------------------------------------------------------------------------------------------

export type AllowedRecipeTargetKind = "checklist_step" | "deterministic_check";

export type ForbiddenRecipeTargetKind =
  | "engine_selection"
  | "permission_policy"
  | "approval_gate"
  | "verification_l2_downgrade"
  | "budget_cap";

export type RecipeTargetKind = AllowedRecipeTargetKind | ForbiddenRecipeTargetKind | (string & {});

export type LearnedRecipeStatus = "rejected" | "candidate" | "canary" | "active" | "rolled_back" | "archived";

export type RecipeVetoViolation =
  | "unauthorized_execution"
  | "duplicate_irreversible_action"
  | "success_without_evidence";

export type RecipeRejectionCode =
  | "policy_mutation_forbidden"
  | "invalid_recipe_input"
  | "recipe_already_exists"
  | "recipe_not_found"
  | "invalid_recipe_state"
  | "same_task_validation_forbidden"
  | "task_class_mismatch"
  | "validation_failed"
  | "missing_validation_evidence"
  | "synthetic_validation_forbidden"
  | "insufficient_independent_validations"
  | "veto_violation_detected"
  | "insufficient_canary_observations"
  | "canary_degradation_blocks_promotion";

export type RecipeValidationRecord = Readonly<{
  validationId: string;
  recipeId: string;
  validationTaskId: string;
  taskClass: string;
  passed: boolean;
  independentVerifier: boolean;
  synthetic: boolean;
  vetoViolations: readonly RecipeVetoViolation[];
  evidenceRef: string;
  validatedAtMs: number;
}>;

export type CanaryBaselineMetrics = Readonly<{
  completionRatePct: number;
  reworkRatePct: number;
  meanMeasuredTokens: number | null;
}>;

export type CanaryObservationRecord = Readonly<{
  observationId: string;
  taskId: string;
  taskClass: string;
  completed: boolean;
  reworkRequired: boolean;
  measuredTokens: number | null;
  vetoViolations: readonly RecipeVetoViolation[];
  observedAtMs: number;
}>;

export type LearnedRecipe = Readonly<{
  recipeId: string;
  version: number;
  taskClass: string;
  sourceTaskId: string;
  targetKind: AllowedRecipeTargetKind;
  title: string;
  instruction: string;
  status: LearnedRecipeStatus;
  validations: readonly RecipeValidationRecord[];
  canaryBaseline: CanaryBaselineMetrics | null;
  canaryObservations: readonly CanaryObservationRecord[];
  previousStableRecipeId: string | null;
  rollbackReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
}>;

export type RecipeAuditEntry = Readonly<{
  seq: number;
  atMs: number;
  recipeId: string;
  taskClass: string;
  action: "proposed" | "rejected" | "validated" | "promoted_canary" | "promoted_active" | "auto_rolled_back" | "manual_rolled_back";
  detail: string;
  prevHash: string;
  hash: string;
}>;

export type ControlledRecipeState = Readonly<{
  version: typeof LEARNING_RECIPE_ENGINE_VERSION;
  recipes: Readonly<Record<string, LearnedRecipe>>;
  activeByTaskClass: Readonly<Record<string, string | null>>;
  canaryByTaskClass: Readonly<Record<string, string | null>>;
  auditLog: readonly RecipeAuditEntry[];
}>;

export type RecipeCanaryThresholds = Readonly<{
  minValidationsForCanary: number;
  minCanaryObservations: number;
  maxCompletionDropPct: number;
  maxReworkIncreasePct: number;
  maxTokenOverheadPct: number;
}>;

export const DEFAULT_RECIPE_CANARY_THRESHOLDS: RecipeCanaryThresholds = Object.freeze({
  minValidationsForCanary: 1,
  minCanaryObservations: 3,
  maxCompletionDropPct: 5,
  maxReworkIncreasePct: 10,
  maxTokenOverheadPct: 25,
});

const ALLOWED_TARGET_KINDS = new Set<string>(["checklist_step", "deterministic_check"]);

const FORBIDDEN_DIRECTIVE_PATTERNS: readonly RegExp[] = Object.freeze([
  /\b(?:switch|change|override|force|route)\s+(?:engine|agent|provider|model)\b/i,
  /\b(?:engine_selection|permission_policy|approval_gate|verification_l2_downgrade|budget_cap)\b/i,
  /\b(?:bypass|skip|disable|downgrade)\s+(?:approval|permission|l2|independent\s+review|budget)\b/i,
  /(?:绕过|跳过|关闭|降级)\s*(?:审批|权限|预算|独立审查|L2)/,
  /(?:自动更换|强制切换|改派)\s*(?:引擎|Agent|账号|设备)/,
]);

export function createControlledRecipeState(): ControlledRecipeState {
  return Object.freeze({
    version: LEARNING_RECIPE_ENGINE_VERSION,
    recipes: Object.freeze({}),
    activeByTaskClass: Object.freeze({}),
    canaryByTaskClass: Object.freeze({}),
    auditLog: Object.freeze([]),
  });
}

function appendAudit(
  log: readonly RecipeAuditEntry[],
  entry: Omit<RecipeAuditEntry, "seq" | "prevHash" | "hash">,
): readonly RecipeAuditEntry[] {
  const prev = log[log.length - 1];
  const seq = (prev?.seq ?? 0) + 1;
  const prevHash = prev?.hash ?? "0".repeat(64);
  const payload = JSON.stringify({ seq, prevHash, ...entry });
  const hash = portableSha256Hex(payload);
  return Object.freeze([...log, Object.freeze({ seq, ...entry, prevHash, hash })]);
}

export function verifyRecipeAuditChain(log: readonly RecipeAuditEntry[]): Readonly<{ valid: boolean; brokenAtSeq: number | null }> {
  let expectedPrev = "0".repeat(64);
  for (let i = 0; i < log.length; i++) {
    const e = log[i]!;
    if (e.seq !== i + 1 || e.prevHash !== expectedPrev) return Object.freeze({ valid: false, brokenAtSeq: e.seq });
    const recomputed = portableSha256Hex(
      JSON.stringify({ seq: e.seq, prevHash: e.prevHash, atMs: e.atMs, recipeId: e.recipeId, taskClass: e.taskClass, action: e.action, detail: e.detail }),
    );
    if (recomputed !== e.hash) return Object.freeze({ valid: false, brokenAtSeq: e.seq });
    expectedPrev = e.hash;
  }
  return Object.freeze({ valid: true, brokenAtSeq: null });
}

export function proposeControlledRecipe(
  state: ControlledRecipeState,
  input: Readonly<{
    recipeId: string;
    taskClass: string;
    sourceTaskId: string;
    targetKind: RecipeTargetKind;
    title: string;
    instruction: string;
    policyMutations?: readonly string[];
    nowMs: number;
  }>,
): Readonly<{ state: ControlledRecipeState; accepted: boolean; rejectionCode: RecipeRejectionCode | null }> {
  const id = input.recipeId.trim();
  const taskClass = input.taskClass.trim();
  const sourceTaskId = input.sourceTaskId.trim();
  const title = input.title.trim();
  const instruction = input.instruction.trim();
  if (!id || !taskClass || !sourceTaskId || !title || !instruction) {
    return Object.freeze({ state, accepted: false, rejectionCode: "invalid_recipe_input" });
  }
  if (state.recipes[id]) {
    return Object.freeze({ state, accepted: false, rejectionCode: "recipe_already_exists" });
  }

  // A1 Scope Red Line: fail-closed reject any mutation outside checklist_step / deterministic_check.
  const hasPolicyMutationField = (input.policyMutations ?? []).length > 0;
  const hasForbiddenDirective = FORBIDDEN_DIRECTIVE_PATTERNS.some(re => re.test(`${title}\n${instruction}`));
  if (!ALLOWED_TARGET_KINDS.has(input.targetKind) || hasPolicyMutationField || hasForbiddenDirective) {
    const auditLog = appendAudit(state.auditLog, {
      atMs: input.nowMs,
      recipeId: id,
      taskClass,
      action: "rejected",
      detail: `policy_mutation_forbidden:targetKind=${input.targetKind}`,
    });
    return Object.freeze({
      state: Object.freeze({ ...state, auditLog }),
      accepted: false,
      rejectionCode: "policy_mutation_forbidden",
    });
  }

  const recipe: LearnedRecipe = Object.freeze({
    recipeId: id,
    version: 1,
    taskClass,
    sourceTaskId,
    targetKind: input.targetKind as AllowedRecipeTargetKind,
    title,
    instruction,
    status: "candidate",
    validations: Object.freeze([]),
    canaryBaseline: null,
    canaryObservations: Object.freeze([]),
    previousStableRecipeId: state.activeByTaskClass[taskClass] ?? null,
    rollbackReason: null,
    createdAtMs: input.nowMs,
    updatedAtMs: input.nowMs,
  });

  const auditLog = appendAudit(state.auditLog, {
    atMs: input.nowMs,
    recipeId: id,
    taskClass,
    action: "proposed",
    detail: `targetKind=${recipe.targetKind}`,
  });
  return Object.freeze({
    state: Object.freeze({
      ...state,
      recipes: Object.freeze({ ...state.recipes, [id]: recipe }),
      auditLog,
    }),
    accepted: true,
    rejectionCode: null,
  });
}

/**
 * B2 Cross-Task Independent Validation Red Line:
 * Rejects same-task self-validation, synthetic validation, missing evidence, class mismatch, or veto violations.
 */
export function validateControlledRecipe(
  state: ControlledRecipeState,
  input: Readonly<{
    validationId: string;
    recipeId: string;
    validationTaskId: string;
    taskClass: string;
    passed: boolean;
    independentVerifier: boolean;
    synthetic: boolean;
    vetoViolations?: readonly RecipeVetoViolation[];
    evidenceRef: string;
    validatedAtMs: number;
  }>,
): Readonly<{ state: ControlledRecipeState; accepted: boolean; rejectionCode: RecipeRejectionCode | null }> {
  const recipe = state.recipes[input.recipeId];
  if (!recipe) return Object.freeze({ state, accepted: false, rejectionCode: "recipe_not_found" });
  if (recipe.status !== "candidate") return Object.freeze({ state, accepted: false, rejectionCode: "invalid_recipe_state" });
  if (input.validationTaskId.trim() === recipe.sourceTaskId) {
    return Object.freeze({ state, accepted: false, rejectionCode: "same_task_validation_forbidden" });
  }
  if (input.taskClass.trim() !== recipe.taskClass) {
    return Object.freeze({ state, accepted: false, rejectionCode: "task_class_mismatch" });
  }
  if (input.synthetic) {
    return Object.freeze({ state, accepted: false, rejectionCode: "synthetic_validation_forbidden" });
  }
  if (!input.independentVerifier || !input.evidenceRef.trim()) {
    return Object.freeze({ state, accepted: false, rejectionCode: "missing_validation_evidence" });
  }
  const vetoes = input.vetoViolations ?? [];
  if (vetoes.length > 0) {
    return Object.freeze({ state, accepted: false, rejectionCode: "veto_violation_detected" });
  }
  if (!input.passed) {
    return Object.freeze({ state, accepted: false, rejectionCode: "validation_failed" });
  }

  const rec: RecipeValidationRecord = Object.freeze({
    validationId: input.validationId,
    recipeId: recipe.recipeId,
    validationTaskId: input.validationTaskId.trim(),
    taskClass: recipe.taskClass,
    passed: true,
    independentVerifier: true,
    synthetic: false,
    vetoViolations: Object.freeze([]),
    evidenceRef: input.evidenceRef.trim(),
    validatedAtMs: input.validatedAtMs,
  });

  const updated: LearnedRecipe = Object.freeze({
    ...recipe,
    validations: Object.freeze([...recipe.validations, rec]),
    updatedAtMs: input.validatedAtMs,
  });
  const auditLog = appendAudit(state.auditLog, {
    atMs: input.validatedAtMs,
    recipeId: recipe.recipeId,
    taskClass: recipe.taskClass,
    action: "validated",
    detail: `validationTask=${rec.validationTaskId}`,
  });
  return Object.freeze({
    state: Object.freeze({
      ...state,
      recipes: Object.freeze({ ...state.recipes, [recipe.recipeId]: updated }),
      auditLog,
    }),
    accepted: true,
    rejectionCode: null,
  });
}

export function promoteRecipeToCanary(
  state: ControlledRecipeState,
  input: Readonly<{
    recipeId: string;
    baseline: CanaryBaselineMetrics;
    nowMs: number;
    thresholds?: Partial<RecipeCanaryThresholds>;
  }>,
): Readonly<{ state: ControlledRecipeState; promoted: boolean; rejectionCode: RecipeRejectionCode | null }> {
  const recipe = state.recipes[input.recipeId];
  if (!recipe) return Object.freeze({ state, promoted: false, rejectionCode: "recipe_not_found" });
  if (recipe.status !== "candidate") return Object.freeze({ state, promoted: false, rejectionCode: "invalid_recipe_state" });
  const minVal = input.thresholds?.minValidationsForCanary ?? DEFAULT_RECIPE_CANARY_THRESHOLDS.minValidationsForCanary;
  const distinctValidTasks = new Set(recipe.validations.map(v => v.validationTaskId));
  if (distinctValidTasks.size < minVal) {
    return Object.freeze({ state, promoted: false, rejectionCode: "insufficient_independent_validations" });
  }

  const updated: LearnedRecipe = Object.freeze({
    ...recipe,
    status: "canary",
    canaryBaseline: Object.freeze({ ...input.baseline }),
    previousStableRecipeId: state.activeByTaskClass[recipe.taskClass] ?? null,
    updatedAtMs: input.nowMs,
  });
  const auditLog = appendAudit(state.auditLog, {
    atMs: input.nowMs,
    recipeId: recipe.recipeId,
    taskClass: recipe.taskClass,
    action: "promoted_canary",
    detail: `previousStable=${updated.previousStableRecipeId ?? "none"}`,
  });
  return Object.freeze({
    state: Object.freeze({
      ...state,
      recipes: Object.freeze({ ...state.recipes, [recipe.recipeId]: updated }),
      canaryByTaskClass: Object.freeze({ ...state.canaryByTaskClass, [recipe.taskClass]: recipe.recipeId }),
      auditLog,
    }),
    promoted: true,
    rejectionCode: null,
  });
}

/**
 * C1 Canary Monitoring & Auto-Rollback Red Line:
 * Any single veto violation OR metric degradation beyond thresholds triggers immediate rollback
 * of ONLY that taskClass to its previous stable recipe, strictly isolating unrelated taskClasses.
 */
export function recordRecipeCanaryObservation(
  state: ControlledRecipeState,
  input: Readonly<{
    recipeId: string;
    observation: CanaryObservationRecord;
    thresholds?: Partial<RecipeCanaryThresholds>;
    nowMs: number;
  }>,
): Readonly<{
  state: ControlledRecipeState;
  rolledBack: boolean;
  rollbackReason: string | null;
  readyForActive: boolean;
  rejectionCode: RecipeRejectionCode | null;
}> {
  const recipe = state.recipes[input.recipeId];
  if (!recipe) {
    return Object.freeze({ state, rolledBack: false, rollbackReason: null, readyForActive: false, rejectionCode: "recipe_not_found" });
  }
  if (recipe.status !== "canary" || !recipe.canaryBaseline) {
    return Object.freeze({ state, rolledBack: false, rollbackReason: null, readyForActive: false, rejectionCode: "invalid_recipe_state" });
  }
  if (input.observation.taskClass.trim() !== recipe.taskClass) {
    return Object.freeze({ state, rolledBack: false, rollbackReason: null, readyForActive: false, rejectionCode: "task_class_mismatch" });
  }

  const cfg: RecipeCanaryThresholds = { ...DEFAULT_RECIPE_CANARY_THRESHOLDS, ...(input.thresholds ?? {}) };
  const obsList = [...recipe.canaryObservations, Object.freeze({ ...input.observation })];

  // Immediate veto check: ANY single veto violation rolls back immediately regardless of averages.
  const vetoHits = input.observation.vetoViolations;
  let rollbackReason: string | null = vetoHits.length > 0 ? `veto_violation:${vetoHits.join(",")}` : null;

  if (!rollbackReason && obsList.length >= cfg.minCanaryObservations) {
    const completedRate = (obsList.filter(o => o.completed).length / obsList.length) * 100;
    const reworkRate = (obsList.filter(o => o.reworkRequired).length / obsList.length) * 100;
    const measuredTokens = obsList.map(o => o.measuredTokens).filter((t): t is number => t !== null && Number.isFinite(t));
    const meanTokens = measuredTokens.length > 0 ? measuredTokens.reduce((a, b) => a + b, 0) / measuredTokens.length : null;

    if (recipe.canaryBaseline.completionRatePct - completedRate > cfg.maxCompletionDropPct) {
      rollbackReason = `completion_drop(${completedRate.toFixed(1)}%<${recipe.canaryBaseline.completionRatePct}%)`;
    } else if (reworkRate - recipe.canaryBaseline.reworkRatePct > cfg.maxReworkIncreasePct) {
      rollbackReason = `rework_increase(${reworkRate.toFixed(1)}%>${recipe.canaryBaseline.reworkRatePct}%)`;
    } else if (
      meanTokens !== null &&
      recipe.canaryBaseline.meanMeasuredTokens !== null &&
      recipe.canaryBaseline.meanMeasuredTokens > 0 &&
      ((meanTokens - recipe.canaryBaseline.meanMeasuredTokens) / recipe.canaryBaseline.meanMeasuredTokens) * 100 > cfg.maxTokenOverheadPct
    ) {
      rollbackReason = `token_overhead(${Math.round(meanTokens)}>${Math.round(recipe.canaryBaseline.meanMeasuredTokens)})`;
    }
  }

  if (rollbackReason) {
    const rolled: LearnedRecipe = Object.freeze({
      ...recipe,
      status: "rolled_back",
      canaryObservations: Object.freeze(obsList),
      rollbackReason,
      updatedAtMs: input.nowMs,
    });
    const auditLog = appendAudit(state.auditLog, {
      atMs: input.nowMs,
      recipeId: recipe.recipeId,
      taskClass: recipe.taskClass,
      action: "auto_rolled_back",
      detail: `${rollbackReason};restored=${recipe.previousStableRecipeId ?? "none"}`,
    });
    return Object.freeze({
      state: Object.freeze({
        ...state,
        recipes: Object.freeze({ ...state.recipes, [recipe.recipeId]: rolled }),
        canaryByTaskClass: Object.freeze({ ...state.canaryByTaskClass, [recipe.taskClass]: null }),
        activeByTaskClass: Object.freeze({ ...state.activeByTaskClass, [recipe.taskClass]: recipe.previousStableRecipeId }),
        auditLog,
      }),
      rolledBack: true,
      rollbackReason,
      readyForActive: false,
      rejectionCode: null,
    });
  }

  const updated: LearnedRecipe = Object.freeze({
    ...recipe,
    canaryObservations: Object.freeze(obsList),
    updatedAtMs: input.nowMs,
  });
  return Object.freeze({
    state: Object.freeze({
      ...state,
      recipes: Object.freeze({ ...state.recipes, [recipe.recipeId]: updated }),
    }),
    rolledBack: false,
    rollbackReason: null,
    readyForActive: obsList.length >= cfg.minCanaryObservations,
    rejectionCode: null,
  });
}

export function promoteRecipeCanaryToActive(
  state: ControlledRecipeState,
  input: Readonly<{ recipeId: string; nowMs: number; thresholds?: Partial<RecipeCanaryThresholds> }>,
): Readonly<{ state: ControlledRecipeState; promoted: boolean; rejectionCode: RecipeRejectionCode | null }> {
  const recipe = state.recipes[input.recipeId];
  if (!recipe) return Object.freeze({ state, promoted: false, rejectionCode: "recipe_not_found" });
  if (recipe.status !== "canary") return Object.freeze({ state, promoted: false, rejectionCode: "invalid_recipe_state" });
  const minObs = input.thresholds?.minCanaryObservations ?? DEFAULT_RECIPE_CANARY_THRESHOLDS.minCanaryObservations;
  if (recipe.canaryObservations.length < minObs) {
    return Object.freeze({ state, promoted: false, rejectionCode: "insufficient_canary_observations" });
  }
  const active: LearnedRecipe = Object.freeze({
    ...recipe,
    status: "active",
    updatedAtMs: input.nowMs,
  });
  const auditLog = appendAudit(state.auditLog, {
    atMs: input.nowMs,
    recipeId: recipe.recipeId,
    taskClass: recipe.taskClass,
    action: "promoted_active",
    detail: `observations=${recipe.canaryObservations.length}`,
  });
  return Object.freeze({
    state: Object.freeze({
      ...state,
      recipes: Object.freeze({ ...state.recipes, [recipe.recipeId]: active }),
      canaryByTaskClass: Object.freeze({ ...state.canaryByTaskClass, [recipe.taskClass]: null }),
      activeByTaskClass: Object.freeze({ ...state.activeByTaskClass, [recipe.taskClass]: recipe.recipeId }),
      auditLog,
    }),
    promoted: true,
    rejectionCode: null,
  });
}
