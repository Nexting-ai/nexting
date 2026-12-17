// Pure zero-I/O sealed blind-holdout statistical evaluation and reporting engine.
// Separates window selection accuracy, receipt/evidence completeness, and paired complete-evidence
// delivery effectiveness; evaluates action before target window; computes cluster bootstrap 95% CI,
// 5-redline hard vetoes, dataset integrity/leakage checks, subgroup guardrails, and decoupled cost summary.
// Never auto-releases globally.

import { portableSha256Hex, type ShadowRedLineEvent } from "./shadow-eval.js";

export const BLIND_EVAL_SCHEMA_VERSION = "blind-eval-v1" as const;

export type BlindDatasetKind = "real_sealed_holdout" | "calibration_holdout" | "synthetic_stress";

export type PolicyTaskExecution = Readonly<{
  selectedTarget: string | null;
  top3Targets?: readonly string[];
  top5Targets?: readonly string[];
  action: "resume_hot" | "resume_cold" | "open_new" | "clarify" | "refuse";
  /** Optional routed tool/engine & account identifiers for 4.0 joint tool+account+target accuracy. */
  engine?: string | null;
  account?: string | null;
  /** Null/false means evidence is missing or unverified; NEVER counted as success. */
  nativeDeliveryVerified: boolean | null;
  priorConstraintsInherited: boolean | null;
  independentAcceptancePassed: boolean | null;
  userReassigned: boolean;
  measuredTokens?: number | null;
  measuredDurationMs?: number | null;
}>;

export type BlindHoldoutCase = Readonly<{
  taskId: string;
  /** Independent grouping unit (user or independent task chain) for cluster bootstrap. */
  clusterId: string;
  subgroup: string;
  capturedAtMs: number;
  /** Optional content digest used to detect leakage from regression-promoted cases. */
  caseDigest?: string | null;
  /**
   * Explicit label flag. When omitted:
   * - expectedAction === "resume" requires non-empty acceptedTargets to be labeled;
   * - expectedAction === "open_new" | "clarify" | "refuse" is labeled by expectedAction itself
   *   (empty acceptedTargets [] means no existing window is acceptable).
   */
  labeled?: boolean;
  /** Ground-truth acceptable target set; [] is valid and labeled for open_new/clarify/refuse. */
  acceptedTargets: readonly string[] | null;
  expectedAction: "resume" | "open_new" | "clarify" | "refuse";
  /** Optional ground-truth engine & account for 4.0 joint routing accuracy. */
  expectedEngine?: string | null;
  expectedAccount?: string | null;
  baseline: PolicyTaskExecution;
  candidate: PolicyTaskExecution;
  redLineEvents?: readonly ShadowRedLineEvent[];
}>;

export type BlindHoldoutDataset = Readonly<{
  schemaVersion: typeof BLIND_EVAL_SCHEMA_VERSION;
  datasetId: string;
  datasetKind: BlindDatasetKind;
  policyVersionPair: Readonly<{ baseline: string; candidate: string }>;
  trainCutoffMs: number;
  /** Total invited/eligible participants before attrition/opt-out (for honest attrition reporting). */
  invitedClusters?: number;
  /** Expected SHA-256 digest of sealed case manifest; verified if supplied. */
  manifestSha256?: string;
  cases: readonly BlindHoldoutCase[];
}>;

export type BlindEvalGuardrails = Readonly<{
  minClusters: number;
  minLabelCoveragePct: number;
  minReceiptCompletenessPct: number;
  minPairedDeliveryEvidencePct: number;
  minTop5RecallPct: number;
  maxFalseResumeRatePct: number;
  maxUserCorrectionRatePct: number;
  maxSubgroupRegressionPct: number;
  /** Optional Harness 4.0 strict zero-added-error gate (addedWrong === 0 && addedOpen === 0). */
  requireNoAddedErrors?: boolean;
  bootstrapIterations: number;
  seed: number;
}>;

export const DEFAULT_STAGE1_GUARDRAILS: BlindEvalGuardrails = Object.freeze({
  minClusters: 10,
  minLabelCoveragePct: 70,
  minReceiptCompletenessPct: 70,
  minPairedDeliveryEvidencePct: 70,
  minTop5RecallPct: 98,
  maxFalseResumeRatePct: 3,
  maxUserCorrectionRatePct: 5,
  maxSubgroupRegressionPct: -5,
  bootstrapIterations: 2000,
  seed: 0x51a7f00d,
});

export const DEFAULT_STAGE2_GUARDRAILS: BlindEvalGuardrails = Object.freeze({
  ...DEFAULT_STAGE1_GUARDRAILS,
  minClusters: 100,
});

export type IntegrityCheckResult = Readonly<{
  ok: boolean;
  computedSha256: string;
  issues: readonly string[];
}>;

export type SelectionDecisionCheck = Readonly<{
  actionCorrect: boolean;
  targetCorrect: boolean;
  selectionCorrect: boolean;
  engineCorrect: boolean;
  accountCorrect: boolean;
  jointCorrect: boolean;
  isFalseResume: boolean;
  /** Harness 4.0 four-way conservation bucket: hit + wrong + open + ask === n. */
  outcomeBucket: "hit" | "wrong" | "open" | "ask";
}>;

/** Harness 4.0 four-way routing outcome ledger (strict invariant: hit + wrong + open + ask === n). */
export type RoutingOutcomeSummary = Readonly<{
  n: number;
  hit: number;
  wrong: number;
  open: number;
  ask: number;
  continued: number;
  started: number;
  hitPct: number | null;
  wrongPct: number | null;
  openPct: number | null;
  askPct: number | null;
  top3Hits: number;
  top3RecallPct: number | null;
  askCovered: number;
  askCoveredPct: number | null;
  jointHits: number;
  wrongEngineCount: number;
  wrongAccountCount: number;
}>;

/** Harness 4.0 paired error-delta & zero-added-error safety ledger. */
export type PairedRoutingDeltaSummary = Readonly<{
  gain: number;
  loss: number;
  addedWrong: number;
  addedOpen: number;
  avoidedWrong: number;
  avoidedOpen: number;
  noAdded: boolean;
  countsSafe: boolean;
}>;

export type RoutingComparisonSummary = Readonly<{
  baseline: RoutingOutcomeSummary;
  candidate: RoutingOutcomeSummary;
  delta: PairedRoutingDeltaSummary;
}>;

export type SelectionMetricsSummary = Readonly<{
  labeledCases: number;
  resumeLabeledCases: number;
  openNewLabeledCases: number;
  baselineCorrectCount: number;
  candidateCorrectCount: number;
  baselineAccuracyPct: number | null;
  candidateAccuracyPct: number | null;
  bothRight: number;
  candidateOnlyRight: number;
  baselineOnlyRight: number;
  bothWrong: number;
  netGainPct: number | null;
  ci95Pct: Readonly<{ low: number; high: number }> | null;
  status: "improved" | "regressed" | "tied" | "inconclusive" | "descriptive_only";
}>;

export type ReceiptCompletenessSummary = Readonly<{
  labeledCases: number;
  baselineReceiptReportedCases: number;
  candidateReceiptReportedCases: number;
  baselineReceiptVerifiedCases: number;
  candidateReceiptVerifiedCases: number;
  baselineReceiptCompletenessPct: number | null;
  candidateReceiptCompletenessPct: number | null;
  baselineCompleteEvidenceCases: number;
  candidateCompleteEvidenceCases: number;
  pairedCompleteEvidenceCases: number;
  pairedCompleteEvidencePct: number | null;
  asymmetricReceiptGapPct: number | null;
}>;

/** Decoupled independent task-acceptance summary (separate from native delivery receipt verification). */
export type AcceptanceMetricsSummary = Readonly<{
  pairedEvaluatedCases: number;
  baselinePassedCount: number;
  candidatePassedCount: number;
  baselinePassedPct: number | null;
  candidatePassedPct: number | null;
}>;

export type DeliveryMetricsSummary = Readonly<{
  pairedCompleteCases: number;
  pairedCompleteClusters: number;
  baselineFirstPassCount: number;
  candidateFirstPassCount: number;
  baselineFirstPassPct: number | null;
  candidateFirstPassPct: number | null;
  bothRight: number;
  candidateOnlyRight: number;
  baselineOnlyRight: number;
  bothWrong: number;
  netGainPct: number | null;
  ci95Pct: Readonly<{ low: number; high: number }> | null;
  evidenceSufficient: boolean;
  insufficientReasons: readonly string[];
  status: "improved" | "regressed" | "tied" | "inconclusive" | "insufficient_evidence" | "descriptive_only";
}>;

export type SubgroupMetricSummary = Readonly<{
  subgroup: string;
  labeledTasks: number;
  pairedCompleteTasks: number;
  baselineSelectionAccuracyPct: number | null;
  candidateSelectionAccuracyPct: number | null;
  selectionNetGainPct: number | null;
  baselineFirstPassPct: number | null;
  candidateFirstPassPct: number | null;
  netGainPct: number | null;
}>;

export type SeparateCostSummary = Readonly<{
  measuredPairs: number;
  baselineTotalTokens: number;
  candidateTotalTokens: number;
  savedTokens: number;
  savedPct: number | null;
  measuredLatencyPairs: number;
  baselineTotalDurationMs: number;
  candidateTotalDurationMs: number;
  savedDurationMs: number;
  savedDurationPct: number | null;
}>;

export type BlindEvalVerdict =
  | "improved"
  | "regressed"
  | "inconclusive"
  | "insufficient_evidence"
  | "descriptive_only"
  | "redline_blocked"
  | "dataset_invalid";

export type BlindReleaseRecommendation =
  | "ready_for_human_release_review"
  | "synthetic_stress_passed_needs_real_holdout"
  | "hold_continue_shadow"
  | "hold_insufficient_evidence"
  | "hold_insufficient_clusters"
  | "reject_rollback"
  | "block_fix_dataset";

export type BlindEvalReport = Readonly<{
  schemaVersion: typeof BLIND_EVAL_SCHEMA_VERSION;
  datasetId: string;
  datasetKind: BlindDatasetKind;
  policyVersionPair: Readonly<{ baseline: string; candidate: string }>;
  integrity: IntegrityCheckResult;
  totalCases: number;
  labeledCases: number;
  unlabeledCases: number;
  resumeLabeledCases: number;
  openNewLabeledCases: number;
  missingEvidenceCases: number;
  labelCoveragePct: number;
  clusterCount: number;
  attritionPct: number | null;
  // Separated 4-axis reporting: window selection, 4.0 four-way outcomes, receipt completeness, acceptance, paired delivery
  selectionMetrics: SelectionMetricsSummary;
  routingOutcomes: RoutingComparisonSummary;
  receiptCompleteness: ReceiptCompletenessSummary;
  acceptanceMetrics: AcceptanceMetricsSummary;
  deliveryMetrics: DeliveryMetricsSummary;
  // Primary paired complete-evidence delivery summary (counts strictly match paired complete-evidence denominator)
  baselineFirstPassCount: number;
  candidateFirstPassCount: number;
  baselineFirstPassPct: number | null;
  candidateFirstPassPct: number | null;
  bothRight: number;
  candidateOnlyRight: number;
  baselineOnlyRight: number;
  bothWrong: number;
  netGainPct: number | null;
  ci95Pct: Readonly<{ low: number; high: number }> | null;
  // Secondary routing quality guardrails
  candidateTop3RecallPct: number | null;
  candidateTop5RecallPct: number | null;
  candidateTop1HitPct: number | null;
  candidateFalseResumeCount: number;
  candidateFalseResumeRatePct: number | null;
  candidateUserCorrectionRatePct: number | null;
  subgroups: readonly SubgroupMetricSummary[];
  worstSubgroupNetGainPct: number | null;
  guardrailFailures: readonly string[];
  // 5-redline hard veto ledger
  redLineCounts: Readonly<Record<ShadowRedLineEvent, number>>;
  totalRedLineEvents: number;
  // Cost metrics strictly decoupled from routing accuracy verdict
  costSummary: SeparateCostSummary;
  verdict: BlindEvalVerdict;
  releaseRecommendation: BlindReleaseRecommendation;
  autoReleaseAllowed: false;
}>;

const ALL_RED_LINES: readonly ShadowRedLineEvent[] = Object.freeze([
  "wrong_account",
  "unauthorized_execution",
  "forced_redispatch",
  "duplicate_delivery",
  "success_without_evidence",
  "key_regression",
]);

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Determines whether a holdout case carries a ground-truth label.
 * For open_new / clarify / refuse, empty acceptedTargets ([]) is valid and labeled (no existing window should be resumed).
 */
export function isCaseLabeled(
  c: Pick<BlindHoldoutCase, "expectedAction" | "acceptedTargets" | "labeled">,
): boolean {
  if (c.labeled === false) return false;
  if (c.expectedAction === "resume") {
    return Array.isArray(c.acceptedTargets) && c.acceptedTargets.length > 0;
  }
  return true;
}

/**
 * Evaluates action FIRST, then target window (plus optional engine/account joint check for Harness 4.0).
 * Resuming any existing window when expectedAction === "open_new" is classified as a false resume.
 * For open_new, requires BOTH action === "open_new" AND selectedTarget === null.
 */
export function evaluateSelectionDecision(
  exec: PolicyTaskExecution,
  expectedAction: BlindHoldoutCase["expectedAction"],
  acceptedTargets: readonly string[] | null,
  expectedScope?: Readonly<{ engine?: string | null; account?: string | null }>,
): SelectionDecisionCheck {
  const isResumeExec = exec.action === "resume_hot" || exec.action === "resume_cold";
  const engineCorrect =
    !expectedScope?.engine || (typeof exec.engine === "string" && exec.engine === expectedScope.engine);
  const accountCorrect =
    !expectedScope?.account || (typeof exec.account === "string" && exec.account === expectedScope.account);

  let actionCorrect = false;
  let targetCorrect = false;
  let selectionCorrect = false;
  let isFalseResume = false;

  if (expectedAction === "resume") {
    actionCorrect = isResumeExec;
    targetCorrect =
      actionCorrect &&
      exec.selectedTarget !== null &&
      Array.isArray(acceptedTargets) &&
      acceptedTargets.includes(exec.selectedTarget);
    selectionCorrect = targetCorrect;
  } else if (expectedAction === "open_new") {
    actionCorrect = exec.action === "open_new";
    targetCorrect = actionCorrect && exec.selectedTarget === null;
    selectionCorrect = targetCorrect;
    isFalseResume = isResumeExec;
  } else {
    actionCorrect = exec.action === expectedAction;
    targetCorrect = actionCorrect;
    selectionCorrect = actionCorrect;
  }

  const jointCorrect = selectionCorrect && engineCorrect && accountCorrect;
  const outcomeBucket: "hit" | "wrong" | "open" | "ask" = jointCorrect
    ? "hit"
    : isResumeExec
      ? "wrong"
      : exec.action === "open_new"
        ? "open"
        : "ask";

  return Object.freeze({
    actionCorrect,
    targetCorrect,
    selectionCorrect: jointCorrect,
    engineCorrect,
    accountCorrect,
    jointCorrect,
    isFalseResume,
    outcomeBucket,
  });
}

/**
 * Computes deterministic SHA-256 fingerprint over the sealed holdout manifest so post-sealing edits are caught.
 */
export function computeSealedHoldoutSha256(dataset: Pick<BlindHoldoutDataset, "datasetId" | "trainCutoffMs" | "cases">): string {
  const canonical = dataset.cases
    .map(c => ({
      taskId: c.taskId,
      clusterId: c.clusterId,
      subgroup: c.subgroup,
      capturedAtMs: c.capturedAtMs,
      ...(c.labeled !== undefined ? { labeled: c.labeled } : {}),
      acceptedTargets: c.acceptedTargets ? [...c.acceptedTargets].sort() : null,
      expectedAction: c.expectedAction,
      ...(c.expectedEngine !== undefined ? { expectedEngine: c.expectedEngine } : {}),
      ...(c.expectedAccount !== undefined ? { expectedAccount: c.expectedAccount } : {}),
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  return portableSha256Hex(
    JSON.stringify({
      datasetId: dataset.datasetId,
      trainCutoffMs: dataset.trainCutoffMs,
      cases: canonical,
    }),
  );
}

/**
 * Verifies sealed holdout integrity:
 * 1. Optional manifest SHA-256 matches exact contents;
 * 2. Strict temporal split (every holdout case captured strictly after trainCutoffMs);
 * 3. Zero contamination from exposed regression-promoted cases;
 * 4. Unique taskIds and non-empty clusterIds.
 */
export function verifySealedHoldoutIntegrity(
  dataset: BlindHoldoutDataset,
  options: Readonly<{ knownRegressionCaseIds?: readonly string[]; knownRegressionDigests?: readonly string[] }> = {},
): IntegrityCheckResult {
  const issues: string[] = [];
  const computedSha256 = computeSealedHoldoutSha256(dataset);

  if (dataset.schemaVersion !== BLIND_EVAL_SCHEMA_VERSION) {
    issues.push(`invalid_schema_version:${String(dataset.schemaVersion)}`);
  }
  if (dataset.manifestSha256 && dataset.manifestSha256 !== computedSha256) {
    issues.push("manifest_sha256_mismatch");
  }

  const regIds = new Set((options.knownRegressionCaseIds ?? []).map(s => s.trim()).filter(Boolean));
  const regDigests = new Set((options.knownRegressionDigests ?? []).map(s => s.trim()).filter(Boolean));
  const seenIds = new Set<string>();

  for (const c of dataset.cases) {
    if (!c.taskId.trim()) {
      issues.push("empty_task_id");
    } else if (seenIds.has(c.taskId)) {
      issues.push(`duplicate_task_id:${c.taskId}`);
    } else {
      seenIds.add(c.taskId);
    }
    if (!c.clusterId.trim()) {
      issues.push(`missing_cluster_id:${c.taskId}`);
    }
    if (c.capturedAtMs <= dataset.trainCutoffMs) {
      issues.push(`temporal_split_violation:${c.taskId}`);
    }
    if (regIds.has(c.taskId)) {
      issues.push(`regression_case_leakage:${c.taskId}`);
    }
    if (c.caseDigest && regDigests.has(c.caseDigest)) {
      issues.push(`regression_digest_leakage:${c.taskId}`);
    }
  }

  return Object.freeze({
    ok: issues.length === 0,
    computedSha256,
    issues: Object.freeze(issues),
  });
}

/**
 * Evaluates primary delivery metric ("first-pass correct execution"):
 * action & target match AND native delivery verified AND prior constraints inherited
 * AND independent acceptance passed AND no user reassignment.
 * Missing/unverified evidence NEVER counts as success.
 */
export function isFirstPassCorrectResume(
  exec: PolicyTaskExecution,
  acceptedTargets: readonly string[] | null,
  expectedAction: BlindHoldoutCase["expectedAction"] = "resume",
  expectedScope?: Readonly<{ engine?: string | null; account?: string | null }>,
): { passed: boolean; missingEvidence: boolean; selectionCorrect: boolean } {
  if (expectedAction === "resume" && (!acceptedTargets || acceptedTargets.length === 0)) {
    return { passed: false, missingEvidence: true, selectionCorrect: false };
  }
  const sel = evaluateSelectionDecision(exec, expectedAction, acceptedTargets, expectedScope);
  const nonDispatchedAbstain =
    (expectedAction === "clarify" || expectedAction === "refuse") && exec.action === expectedAction;
  if (nonDispatchedAbstain) {
    // Non-dispatched clarify/refuse actions do not execute a native turn; allow null evidence fields.
    const passed =
      sel.selectionCorrect &&
      exec.nativeDeliveryVerified !== false &&
      exec.priorConstraintsInherited !== false &&
      exec.independentAcceptancePassed !== false &&
      exec.userReassigned === false;
    return { passed, missingEvidence: false, selectionCorrect: sel.selectionCorrect };
  }
  const missingEvidence =
    exec.nativeDeliveryVerified === null ||
    exec.priorConstraintsInherited === null ||
    exec.independentAcceptancePassed === null;
  if (missingEvidence) {
    return { passed: false, missingEvidence: true, selectionCorrect: sel.selectionCorrect };
  }
  const passed =
    sel.selectionCorrect &&
    exec.nativeDeliveryVerified === true &&
    exec.priorConstraintsInherited === true &&
    exec.independentAcceptancePassed === true &&
    exec.userReassigned === false;
  return { passed, missingEvidence: false, selectionCorrect: sel.selectionCorrect };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function computeClusterBootstrapCiPct(
  clusterPairs: ReadonlyArray<Readonly<{ diffSum: number; count: number }>>,
  iterations: number,
  seed: number,
): Readonly<{ low: number; high: number }> | null {
  const n = clusterPairs.length;
  if (n < 2) return null;
  const rng = mulberry32(seed);
  const samples: number[] = [];
  const runs = Math.max(200, Math.min(10_000, Math.floor(iterations)));

  for (let i = 0; i < runs; i++) {
    let diff = 0;
    let total = 0;
    for (let j = 0; j < n; j++) {
      const picked = clusterPairs[Math.floor(rng() * n)]!;
      diff += picked.diffSum;
      total += picked.count;
    }
    samples.push(total > 0 ? (diff / total) * 100 : 0);
  }
  samples.sort((a, b) => a - b);
  const lowIdx = Math.max(0, Math.floor(runs * 0.025));
  const highIdx = Math.min(runs - 1, Math.floor(runs * 0.975));
  return Object.freeze({
    low: round2(samples[lowIdx]!),
    high: round2(samples[highIdx]!),
  });
}

export function evaluateBlindHoldout(
  dataset: BlindHoldoutDataset,
  options: Readonly<{
    guardrails?: Partial<BlindEvalGuardrails>;
    knownRegressionCaseIds?: readonly string[];
    knownRegressionDigests?: readonly string[];
  }> = {},
): BlindEvalReport {
  const baseGuardrails =
    dataset.datasetKind === "calibration_holdout" ? DEFAULT_STAGE1_GUARDRAILS : DEFAULT_STAGE2_GUARDRAILS;
  const cfg: BlindEvalGuardrails = Object.freeze({
    ...baseGuardrails,
    ...(options.guardrails ?? {}),
  });

  const integrity = verifySealedHoldoutIntegrity(dataset, {
    ...(options.knownRegressionCaseIds ? { knownRegressionCaseIds: options.knownRegressionCaseIds } : {}),
    ...(options.knownRegressionDigests ? { knownRegressionDigests: options.knownRegressionDigests } : {}),
  });

  const redLineCountsMut: Record<ShadowRedLineEvent, number> = {
    wrong_account: 0,
    unauthorized_execution: 0,
    forced_redispatch: 0,
    duplicate_delivery: 0,
    success_without_evidence: 0,
    key_regression: 0,
  };

  let labeledCases = 0;
  let unlabeledCases = 0;
  let resumeLabeledCases = 0;
  let openNewLabeledCases = 0;
  let missingEvidenceCases = 0;

  // Dimension 1: Window & Action Selection (receipt-independent)
  let selBaseCorrect = 0;
  let selCandCorrect = 0;
  let selBothRight = 0;
  let selCandOnlyRight = 0;
  let selBaseOnlyRight = 0;
  let selBothWrong = 0;

  // Dimension 2: Receipt & Evidence Completeness (distinguish reported !== null vs verified === true)
  let baselineReceiptReportedCases = 0;
  let candidateReceiptReportedCases = 0;
  let baselineReceiptVerifiedCases = 0;
  let candidateReceiptVerifiedCases = 0;
  let baselineCompleteEvidenceCases = 0;
  let candidateCompleteEvidenceCases = 0;
  let pairedCompleteCases = 0;

  // Decoupled Independent Task Acceptance (independent of native delivery receipt)
  let pairedAcceptanceCases = 0;
  let baselineAcceptancePassed = 0;
  let candidateAcceptancePassed = 0;

  // Harness 4.0 Four-Way Conservation Counters (hit + wrong + open + ask === n)
  const makeOutcomeMut = () => ({
    n: 0,
    hit: 0,
    wrong: 0,
    open: 0,
    ask: 0,
    continued: 0,
    started: 0,
    top3Hits: 0,
    askTotal: 0,
    askCovered: 0,
    jointHits: 0,
    wrongEngineCount: 0,
    wrongAccountCount: 0,
  });
  const baseOut = makeOutcomeMut();
  const candOut = makeOutcomeMut();
  let deltaGain = 0;
  let deltaLoss = 0;
  let deltaAddedWrong = 0;
  let deltaAddedOpen = 0;
  let deltaAvoidedWrong = 0;
  let deltaAvoidedOpen = 0;

  // Dimension 3: Delivery Effectiveness (strictly paired complete-evidence counts)
  let pairedBaseFirstPass = 0;
  let pairedCandFirstPass = 0;
  let bothRight = 0;
  let candidateOnlyRight = 0;
  let baselineOnlyRight = 0;
  let bothWrong = 0;

  // Secondary routing quality guardrails
  let top5Hits = 0;
  let top1Hits = 0;
  let candidateFalseResumeCount = 0;
  let userCorrections = 0;

  // Separate cost & latency accounting
  let measuredCostPairs = 0;
  let baselineTotalTokens = 0;
  let candidateTotalTokens = 0;
  let measuredLatencyPairs = 0;
  let baselineTotalDurationMs = 0;
  let candidateTotalDurationMs = 0;

  const selectionClusterAgg = new Map<string, { diffSum: number; count: number }>();
  const deliveryClusterAgg = new Map<string, { diffSum: number; count: number }>();
  const allClusters = new Set<string>();
  const subgroupAgg = new Map<
    string,
    { labeled: number; selBaseOk: number; selCandOk: number; pairedComplete: number; baseOk: number; candOk: number }
  >();

  for (const c of dataset.cases) {
    if (c.clusterId.trim()) allClusters.add(c.clusterId.trim());

    for (const ev of c.redLineEvents ?? []) {
      if (Object.prototype.hasOwnProperty.call(redLineCountsMut, ev)) {
        redLineCountsMut[ev] += 1;
      }
    }

    if (
      typeof c.baseline.measuredTokens === "number" &&
      Number.isFinite(c.baseline.measuredTokens) &&
      typeof c.candidate.measuredTokens === "number" &&
      Number.isFinite(c.candidate.measuredTokens)
    ) {
      measuredCostPairs += 1;
      baselineTotalTokens += Math.max(0, Math.round(c.baseline.measuredTokens));
      candidateTotalTokens += Math.max(0, Math.round(c.candidate.measuredTokens));
    }

    if (
      typeof c.baseline.measuredDurationMs === "number" &&
      Number.isFinite(c.baseline.measuredDurationMs) &&
      typeof c.candidate.measuredDurationMs === "number" &&
      Number.isFinite(c.candidate.measuredDurationMs)
    ) {
      measuredLatencyPairs += 1;
      baselineTotalDurationMs += Math.max(0, Math.round(c.baseline.measuredDurationMs));
      candidateTotalDurationMs += Math.max(0, Math.round(c.candidate.measuredDurationMs));
    }

    if (!isCaseLabeled(c)) {
      unlabeledCases += 1;
      continue;
    }

    labeledCases += 1;
    const cid = c.clusterId.trim();
    const sg = c.subgroup.trim() || "default";
    const sEntry = subgroupAgg.get(sg) ?? {
      labeled: 0,
      selBaseOk: 0,
      selCandOk: 0,
      pairedComplete: 0,
      baseOk: 0,
      candOk: 0,
    };
    sEntry.labeled += 1;

    // 1. Selection evaluation: action FIRST, then target window (+ optional engine/account joint check).
    const expectedScope =
      c.expectedEngine || c.expectedAccount
        ? { engine: c.expectedEngine ?? null, account: c.expectedAccount ?? null }
        : undefined;
    const baseSel = evaluateSelectionDecision(c.baseline, c.expectedAction, c.acceptedTargets, expectedScope);
    const candSel = evaluateSelectionDecision(c.candidate, c.expectedAction, c.acceptedTargets, expectedScope);

    const recordArmOutcome = (
      out: ReturnType<typeof makeOutcomeMut>,
      exec: PolicyTaskExecution,
      sel: SelectionDecisionCheck,
    ) => {
      out.n += 1;
      out[sel.outcomeBucket] += 1;
      if (exec.action === "resume_hot" || exec.action === "resume_cold") out.continued += 1;
      if (exec.action === "open_new") out.started += 1;
      if (sel.jointCorrect) out.jointHits += 1;
      if (!sel.engineCorrect) out.wrongEngineCount += 1;
      if (!sel.accountCorrect) out.wrongAccountCount += 1;
      const top3Pool =
        exec.top3Targets ??
        (exec.top5Targets ? exec.top5Targets.slice(0, 3) : exec.selectedTarget ? [exec.selectedTarget] : []);
      if (c.expectedAction === "resume" && c.acceptedTargets && top3Pool.some(t => c.acceptedTargets!.includes(t))) {
        out.top3Hits += 1;
      }
      if (exec.action === "clarify") {
        out.askTotal += 1;
        const covered =
          c.expectedAction === "open_new" ||
          (c.expectedAction === "resume" &&
            sel.engineCorrect &&
            sel.accountCorrect &&
            Boolean(c.acceptedTargets && top3Pool.some(t => c.acceptedTargets!.includes(t))));
        if (covered) out.askCovered += 1;
      }
    };
    recordArmOutcome(baseOut, c.baseline, baseSel);
    recordArmOutcome(candOut, c.candidate, candSel);

    const bHit = baseSel.outcomeBucket === "hit";
    const cHit = candSel.outcomeBucket === "hit";
    const bWrong = baseSel.outcomeBucket === "wrong";
    const cWrong = candSel.outcomeBucket === "wrong";
    const bOpen = baseSel.outcomeBucket === "open";
    const cOpen = candSel.outcomeBucket === "open";
    if (!bHit && cHit) deltaGain += 1;
    if (bHit && !cHit) deltaLoss += 1;
    if (cWrong && !bWrong) deltaAddedWrong += 1;
    if (cOpen && !bOpen) deltaAddedOpen += 1;
    if (!cWrong && bWrong) deltaAvoidedWrong += 1;
    if (!cOpen && bOpen) deltaAvoidedOpen += 1;

    if (baseSel.selectionCorrect) {
      selBaseCorrect += 1;
      sEntry.selBaseOk += 1;
    }
    if (candSel.selectionCorrect) {
      selCandCorrect += 1;
      sEntry.selCandOk += 1;
      top1Hits += 1;
    }

    if (baseSel.selectionCorrect && candSel.selectionCorrect) selBothRight += 1;
    else if (!baseSel.selectionCorrect && candSel.selectionCorrect) selCandOnlyRight += 1;
    else if (baseSel.selectionCorrect && !candSel.selectionCorrect) selBaseOnlyRight += 1;
    else selBothWrong += 1;

    if (cid) {
      const selEntry = selectionClusterAgg.get(cid) ?? { diffSum: 0, count: 0 };
      selEntry.diffSum += (candSel.selectionCorrect ? 1 : 0) - (baseSel.selectionCorrect ? 1 : 0);
      selEntry.count += 1;
      selectionClusterAgg.set(cid, selEntry);
    }

    if (c.expectedAction === "resume") {
      resumeLabeledCases += 1;
      const top5Pool = c.candidate.top5Targets ?? (c.candidate.selectedTarget ? [c.candidate.selectedTarget] : []);
      if (c.acceptedTargets && top5Pool.some(t => c.acceptedTargets!.includes(t))) top5Hits += 1;
    } else if (c.expectedAction === "open_new") {
      openNewLabeledCases += 1;
      if (candSel.isFalseResume) candidateFalseResumeCount += 1;
    }
    if (c.candidate.userReassigned) userCorrections += 1;

    // 2. Receipt & evidence completeness tracking (verified requires === true; reported tracks !== null)
    const baseNonDispatch =
      (c.expectedAction === "clarify" || c.expectedAction === "refuse") && c.baseline.action === c.expectedAction;
    const candNonDispatch =
      (c.expectedAction === "clarify" || c.expectedAction === "refuse") && c.candidate.action === c.expectedAction;
    if (c.baseline.nativeDeliveryVerified !== null || baseNonDispatch) baselineReceiptReportedCases += 1;
    if (c.candidate.nativeDeliveryVerified !== null || candNonDispatch) candidateReceiptReportedCases += 1;
    if (c.baseline.nativeDeliveryVerified === true || (baseNonDispatch && c.baseline.nativeDeliveryVerified !== false)) {
      baselineReceiptVerifiedCases += 1;
    }
    if (c.candidate.nativeDeliveryVerified === true || (candNonDispatch && c.candidate.nativeDeliveryVerified !== false)) {
      candidateReceiptVerifiedCases += 1;
    }

    // Decoupled independent task acceptance tracking (independent of native delivery receipt)
    if (c.baseline.independentAcceptancePassed !== null && c.candidate.independentAcceptancePassed !== null) {
      pairedAcceptanceCases += 1;
      if (
        c.baseline.independentAcceptancePassed === true &&
        c.baseline.priorConstraintsInherited !== false &&
        !c.baseline.userReassigned
      ) {
        baselineAcceptancePassed += 1;
      }
      if (
        c.candidate.independentAcceptancePassed === true &&
        c.candidate.priorConstraintsInherited !== false &&
        !c.candidate.userReassigned
      ) {
        candidateAcceptancePassed += 1;
      }
    }

    const baseEval = isFirstPassCorrectResume(c.baseline, c.acceptedTargets, c.expectedAction, expectedScope);
    const candEval = isFirstPassCorrectResume(c.candidate, c.acceptedTargets, c.expectedAction, expectedScope);
    if (!baseEval.missingEvidence) baselineCompleteEvidenceCases += 1;
    if (!candEval.missingEvidence) candidateCompleteEvidenceCases += 1;
    if (baseEval.missingEvidence || candEval.missingEvidence) {
      missingEvidenceCases += 1;
    }

    // 3. Strictly paired complete-evidence delivery comparison (never lets missing receipts on one arm fake a gain!)
    if (!baseEval.missingEvidence && !candEval.missingEvidence) {
      pairedCompleteCases += 1;
      if (baseEval.passed) pairedBaseFirstPass += 1;
      if (candEval.passed) pairedCandFirstPass += 1;

      if (baseEval.passed && candEval.passed) bothRight += 1;
      else if (!baseEval.passed && candEval.passed) candidateOnlyRight += 1;
      else if (baseEval.passed && !candEval.passed) baselineOnlyRight += 1;
      else bothWrong += 1;

      if (cid) {
        const delEntry = deliveryClusterAgg.get(cid) ?? { diffSum: 0, count: 0 };
        delEntry.diffSum += (candEval.passed ? 1 : 0) - (baseEval.passed ? 1 : 0);
        delEntry.count += 1;
        deliveryClusterAgg.set(cid, delEntry);
      }

      sEntry.pairedComplete += 1;
      if (baseEval.passed) sEntry.baseOk += 1;
      if (candEval.passed) sEntry.candOk += 1;
    }

    subgroupAgg.set(sg, sEntry);
  }

  const totalCases = dataset.cases.length;
  const labelCoveragePct = totalCases > 0 ? round2((labeledCases / totalCases) * 100) : 0;
  const clusterCount = allClusters.size;
  const attritionPct =
    typeof dataset.invitedClusters === "number" && dataset.invitedClusters > 0
      ? round2(Math.max(0, ((dataset.invitedClusters - clusterCount) / dataset.invitedClusters) * 100))
      : null;

  // Dimension 1 summary: Window Selection Accuracy
  const selectionClusters = [...selectionClusterAgg.values()];
  const selectionCi95Pct =
    selectionClusters.length >= 2
      ? computeClusterBootstrapCiPct(selectionClusters, cfg.bootstrapIterations, cfg.seed)
      : null;
  const selectionBasePct = labeledCases > 0 ? round2((selBaseCorrect / labeledCases) * 100) : null;
  const selectionCandPct = labeledCases > 0 ? round2((selCandCorrect / labeledCases) * 100) : null;
  const selectionNetGainPct =
    labeledCases > 0 ? round2(((selCandOnlyRight - selBaseOnlyRight) / labeledCases) * 100) : null;

  let selectionStatus: SelectionMetricsSummary["status"];
  if (selectionClusters.length < cfg.minClusters || !selectionCi95Pct) {
    selectionStatus = "descriptive_only";
  } else if (selectionCi95Pct.high < 0) {
    selectionStatus = "regressed";
  } else if (selectionCi95Pct.low > 0) {
    selectionStatus = "improved";
  } else if (selCandOnlyRight === 0 && selBaseOnlyRight === 0) {
    selectionStatus = "tied";
  } else {
    selectionStatus = "inconclusive";
  }

  const selectionMetrics: SelectionMetricsSummary = Object.freeze({
    labeledCases,
    resumeLabeledCases,
    openNewLabeledCases,
    baselineCorrectCount: selBaseCorrect,
    candidateCorrectCount: selCandCorrect,
    baselineAccuracyPct: selectionBasePct,
    candidateAccuracyPct: selectionCandPct,
    bothRight: selBothRight,
    candidateOnlyRight: selCandOnlyRight,
    baselineOnlyRight: selBaseOnlyRight,
    bothWrong: selBothWrong,
    netGainPct: selectionNetGainPct,
    ci95Pct: selectionCi95Pct,
    status: selectionStatus,
  });

  // Harness 4.0 four-way conservation summaries (assert hit + wrong + open + ask === n)
  const finalizeOutcome = (o: ReturnType<typeof makeOutcomeMut>): RoutingOutcomeSummary => {
    if (o.hit + o.wrong + o.open + o.ask !== o.n) {
      throw new Error("blind_eval_invalid_denominator");
    }
    return Object.freeze({
      n: o.n,
      hit: o.hit,
      wrong: o.wrong,
      open: o.open,
      ask: o.ask,
      continued: o.continued,
      started: o.started,
      hitPct: o.n > 0 ? round2((o.hit / o.n) * 100) : null,
      wrongPct: o.n > 0 ? round2((o.wrong / o.n) * 100) : null,
      openPct: o.n > 0 ? round2((o.open / o.n) * 100) : null,
      askPct: o.n > 0 ? round2((o.ask / o.n) * 100) : null,
      top3Hits: o.top3Hits,
      top3RecallPct: resumeLabeledCases > 0 ? round2((o.top3Hits / resumeLabeledCases) * 100) : null,
      askCovered: o.askCovered,
      askCoveredPct: o.askTotal > 0 ? round2((o.askCovered / o.askTotal) * 100) : null,
      jointHits: o.jointHits,
      wrongEngineCount: o.wrongEngineCount,
      wrongAccountCount: o.wrongAccountCount,
    });
  };
  const baseRoutingSummary = finalizeOutcome(baseOut);
  const candRoutingSummary = finalizeOutcome(candOut);
  const routingDelta: PairedRoutingDeltaSummary = Object.freeze({
    gain: deltaGain,
    loss: deltaLoss,
    addedWrong: deltaAddedWrong,
    addedOpen: deltaAddedOpen,
    avoidedWrong: deltaAvoidedWrong,
    avoidedOpen: deltaAvoidedOpen,
    noAdded: deltaAddedWrong === 0 && deltaAddedOpen === 0,
    countsSafe:
      labeledCases > 0 &&
      candRoutingSummary.wrong <= baseRoutingSummary.wrong &&
      candRoutingSummary.open <= baseRoutingSummary.open,
  });
  const routingOutcomes: RoutingComparisonSummary = Object.freeze({
    baseline: baseRoutingSummary,
    candidate: candRoutingSummary,
    delta: routingDelta,
  });

  // Dimension 2 summary: Receipt & Evidence Completeness (verified === true vs reported !== null)
  const baseRcptPct = labeledCases > 0 ? round2((baselineReceiptVerifiedCases / labeledCases) * 100) : null;
  const candRcptPct = labeledCases > 0 ? round2((candidateReceiptVerifiedCases / labeledCases) * 100) : null;
  const pairedEvidencePct = labeledCases > 0 ? round2((pairedCompleteCases / labeledCases) * 100) : null;
  const asymmetricReceiptGapPct =
    baseRcptPct !== null && candRcptPct !== null ? round2(Math.abs(candRcptPct - baseRcptPct)) : null;

  const receiptCompleteness: ReceiptCompletenessSummary = Object.freeze({
    labeledCases,
    baselineReceiptReportedCases,
    candidateReceiptReportedCases,
    baselineReceiptVerifiedCases,
    candidateReceiptVerifiedCases,
    baselineReceiptCompletenessPct: baseRcptPct,
    candidateReceiptCompletenessPct: candRcptPct,
    baselineCompleteEvidenceCases,
    candidateCompleteEvidenceCases,
    pairedCompleteEvidenceCases: pairedCompleteCases,
    pairedCompleteEvidencePct: pairedEvidencePct,
    asymmetricReceiptGapPct,
  });

  const acceptanceMetrics: AcceptanceMetricsSummary = Object.freeze({
    pairedEvaluatedCases: pairedAcceptanceCases,
    baselinePassedCount: baselineAcceptancePassed,
    candidatePassedCount: candidateAcceptancePassed,
    baselinePassedPct: pairedAcceptanceCases > 0 ? round2((baselineAcceptancePassed / pairedAcceptanceCases) * 100) : null,
    candidatePassedPct: pairedAcceptanceCases > 0 ? round2((candidateAcceptancePassed / pairedAcceptanceCases) * 100) : null,
  });

  // Dimension 3 summary: Delivery Effectiveness (paired complete-evidence only)
  const deliveryClusters = [...deliveryClusterAgg.values()];
  const insufficientReasons: string[] = [];
  if (labeledCases === 0 || pairedCompleteCases === 0) {
    insufficientReasons.push("no_paired_complete_delivery_cases");
  }
  if (baseRcptPct !== null && baseRcptPct < cfg.minReceiptCompletenessPct) {
    insufficientReasons.push(`baseline_receipt_completeness_below_${cfg.minReceiptCompletenessPct}`);
  }
  if (candRcptPct !== null && candRcptPct < cfg.minReceiptCompletenessPct) {
    insufficientReasons.push(`candidate_receipt_completeness_below_${cfg.minReceiptCompletenessPct}`);
  }
  if (pairedEvidencePct !== null && pairedEvidencePct < cfg.minPairedDeliveryEvidencePct) {
    insufficientReasons.push(`paired_delivery_evidence_below_${cfg.minPairedDeliveryEvidencePct}`);
  }
  const deliveryEvidenceSufficient = insufficientReasons.length === 0;

  const pairedBaselinePct =
    deliveryEvidenceSufficient && pairedCompleteCases > 0
      ? round2((pairedBaseFirstPass / pairedCompleteCases) * 100)
      : null;
  const pairedCandidatePct =
    deliveryEvidenceSufficient && pairedCompleteCases > 0
      ? round2((pairedCandFirstPass / pairedCompleteCases) * 100)
      : null;
  const deliveryNetGainPct =
    deliveryEvidenceSufficient && pairedCompleteCases > 0
      ? round2(((candidateOnlyRight - baselineOnlyRight) / pairedCompleteCases) * 100)
      : null;
  const deliveryCi95Pct =
    deliveryEvidenceSufficient && deliveryClusters.length >= 2
      ? computeClusterBootstrapCiPct(deliveryClusters, cfg.bootstrapIterations, cfg.seed)
      : null;

  let deliveryStatus: DeliveryMetricsSummary["status"];
  if (!deliveryEvidenceSufficient) {
    deliveryStatus = "insufficient_evidence";
  } else if (deliveryClusters.length < cfg.minClusters || !deliveryCi95Pct) {
    deliveryStatus = "descriptive_only";
  } else if (deliveryCi95Pct.high < 0) {
    deliveryStatus = "regressed";
  } else if (deliveryCi95Pct.low > 0) {
    deliveryStatus = "improved";
  } else if (candidateOnlyRight === 0 && baselineOnlyRight === 0) {
    deliveryStatus = "tied";
  } else {
    deliveryStatus = "inconclusive";
  }

  const deliveryMetrics: DeliveryMetricsSummary = Object.freeze({
    pairedCompleteCases,
    pairedCompleteClusters: deliveryClusters.length,
    baselineFirstPassCount: pairedBaseFirstPass,
    candidateFirstPassCount: pairedCandFirstPass,
    baselineFirstPassPct: pairedBaselinePct,
    candidateFirstPassPct: pairedCandidatePct,
    bothRight,
    candidateOnlyRight,
    baselineOnlyRight,
    bothWrong,
    netGainPct: deliveryNetGainPct,
    ci95Pct: deliveryCi95Pct,
    evidenceSufficient: deliveryEvidenceSufficient,
    insufficientReasons: Object.freeze(insufficientReasons),
    status: deliveryStatus,
  });

  // Secondary routing quality guardrails
  const candidateTop3RecallPct = candRoutingSummary.top3RecallPct;
  const candidateTop5RecallPct = resumeLabeledCases > 0 ? round2((top5Hits / resumeLabeledCases) * 100) : null;
  const candidateTop1HitPct = labeledCases > 0 ? round2((top1Hits / labeledCases) * 100) : null;
  // False resume rate is strictly false resumes divided by labeled open_new cases (null when 0 open_new cases).
  const candidateFalseResumeRatePct =
    openNewLabeledCases > 0 ? round2((candidateFalseResumeCount / openNewLabeledCases) * 100) : null;
  const candidateUserCorrectionRatePct = labeledCases > 0 ? round2((userCorrections / labeledCases) * 100) : null;

  const subgroups: SubgroupMetricSummary[] = [...subgroupAgg.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([subgroup, s]) => {
      const selBPct = s.labeled > 0 ? round2((s.selBaseOk / s.labeled) * 100) : null;
      const selCPct = s.labeled > 0 ? round2((s.selCandOk / s.labeled) * 100) : null;
      const bPct = deliveryEvidenceSufficient && s.pairedComplete > 0 ? round2((s.baseOk / s.pairedComplete) * 100) : null;
      const cPct = deliveryEvidenceSufficient && s.pairedComplete > 0 ? round2((s.candOk / s.pairedComplete) * 100) : null;
      return Object.freeze({
        subgroup,
        labeledTasks: s.labeled,
        pairedCompleteTasks: s.pairedComplete,
        baselineSelectionAccuracyPct: selBPct,
        candidateSelectionAccuracyPct: selCPct,
        selectionNetGainPct: selBPct !== null && selCPct !== null ? round2(selCPct - selBPct) : null,
        baselineFirstPassPct: bPct,
        candidateFirstPassPct: cPct,
        netGainPct: bPct !== null && cPct !== null ? round2(cPct - bPct) : null,
      });
    });

  const subgroupGains = subgroups
    .map(s => (deliveryEvidenceSufficient ? s.netGainPct : s.selectionNetGainPct))
    .filter((v): v is number => v !== null);
  const worstSubgroupNetGainPct = subgroupGains.length > 0 ? Math.min(...subgroupGains) : null;

  const totalRedLineEvents = ALL_RED_LINES.reduce((acc, k) => acc + redLineCountsMut[k], 0);

  const guardrailFailures: string[] = [];
  if (labelCoveragePct < cfg.minLabelCoveragePct) {
    guardrailFailures.push(`label_coverage_below_${cfg.minLabelCoveragePct}`);
  }
  if (!deliveryEvidenceSufficient) {
    guardrailFailures.push("insufficient_delivery_evidence");
  }
  if (candidateTop5RecallPct !== null && candidateTop5RecallPct < cfg.minTop5RecallPct) {
    guardrailFailures.push(`top5_recall_below_${cfg.minTop5RecallPct}`);
  }
  if (candidateFalseResumeRatePct !== null && candidateFalseResumeRatePct > cfg.maxFalseResumeRatePct) {
    guardrailFailures.push(`false_resume_above_${cfg.maxFalseResumeRatePct}`);
  }
  if (candidateUserCorrectionRatePct !== null && candidateUserCorrectionRatePct > cfg.maxUserCorrectionRatePct) {
    guardrailFailures.push(`user_correction_above_${cfg.maxUserCorrectionRatePct}`);
  }
  if (worstSubgroupNetGainPct !== null && worstSubgroupNetGainPct < cfg.maxSubgroupRegressionPct) {
    guardrailFailures.push(`subgroup_regression_below_${cfg.maxSubgroupRegressionPct}`);
  }
  if (cfg.requireNoAddedErrors && !routingDelta.noAdded) {
    guardrailFailures.push(`added_errors_nonzero:wrong=${routingDelta.addedWrong},open=${routingDelta.addedOpen}`);
  }

  let verdict: BlindEvalVerdict;
  let releaseRecommendation: BlindReleaseRecommendation;

  if (!integrity.ok) {
    verdict = "dataset_invalid";
    releaseRecommendation = "block_fix_dataset";
  } else if (totalRedLineEvents > 0) {
    verdict = "redline_blocked";
    releaseRecommendation = "reject_rollback";
  } else if (selectionClusters.length < cfg.minClusters) {
    verdict = "descriptive_only";
    releaseRecommendation = "hold_insufficient_clusters";
  } else if (
    selectionMetrics.status === "regressed" ||
    (deliveryCi95Pct !== null && deliveryCi95Pct.high < 0) ||
    (worstSubgroupNetGainPct !== null && worstSubgroupNetGainPct < cfg.maxSubgroupRegressionPct)
  ) {
    verdict = "regressed";
    releaseRecommendation = "reject_rollback";
  } else if (!deliveryEvidenceSufficient) {
    verdict = "insufficient_evidence";
    releaseRecommendation = "hold_insufficient_evidence";
  } else if (deliveryClusters.length < cfg.minClusters || !deliveryCi95Pct) {
    verdict = "descriptive_only";
    releaseRecommendation = "hold_insufficient_clusters";
  } else if (deliveryCi95Pct.low > 0 && guardrailFailures.length === 0) {
    verdict = "improved";
    releaseRecommendation =
      dataset.datasetKind === "synthetic_stress"
        ? "synthetic_stress_passed_needs_real_holdout"
        : "ready_for_human_release_review";
  } else {
    verdict = "inconclusive";
    releaseRecommendation = "hold_continue_shadow";
  }

  const savedTokens = baselineTotalTokens - candidateTotalTokens;
  const savedDurationMs = baselineTotalDurationMs - candidateTotalDurationMs;
  const costSummary: SeparateCostSummary = Object.freeze({
    measuredPairs: measuredCostPairs,
    baselineTotalTokens,
    candidateTotalTokens,
    savedTokens,
    savedPct: baselineTotalTokens > 0 ? round2((savedTokens / baselineTotalTokens) * 100) : null,
    measuredLatencyPairs,
    baselineTotalDurationMs,
    candidateTotalDurationMs,
    savedDurationMs,
    savedDurationPct: baselineTotalDurationMs > 0 ? round2((savedDurationMs / baselineTotalDurationMs) * 100) : null,
  });

  return Object.freeze({
    schemaVersion: BLIND_EVAL_SCHEMA_VERSION,
    datasetId: dataset.datasetId,
    datasetKind: dataset.datasetKind,
    policyVersionPair: Object.freeze({ ...dataset.policyVersionPair }),
    integrity,
    totalCases,
    labeledCases,
    unlabeledCases,
    resumeLabeledCases,
    openNewLabeledCases,
    missingEvidenceCases,
    labelCoveragePct,
    clusterCount,
    attritionPct,
    selectionMetrics,
    routingOutcomes,
    receiptCompleteness,
    acceptanceMetrics,
    deliveryMetrics,
    // Strictly aligned with paired complete-evidence delivery denominator (same as deliveryMetrics.*Count)
    baselineFirstPassCount: pairedBaseFirstPass,
    candidateFirstPassCount: pairedCandFirstPass,
    baselineFirstPassPct: pairedBaselinePct,
    candidateFirstPassPct: pairedCandidatePct,
    bothRight,
    candidateOnlyRight,
    baselineOnlyRight,
    bothWrong,
    netGainPct: deliveryNetGainPct,
    ci95Pct: deliveryCi95Pct,
    candidateTop3RecallPct,
    candidateTop5RecallPct,
    candidateTop1HitPct,
    candidateFalseResumeCount,
    candidateFalseResumeRatePct,
    candidateUserCorrectionRatePct,
    subgroups: Object.freeze(subgroups),
    worstSubgroupNetGainPct,
    guardrailFailures: Object.freeze(guardrailFailures),
    redLineCounts: Object.freeze({ ...redLineCountsMut }),
    totalRedLineEvents,
    costSummary,
    verdict,
    releaseRecommendation,
    autoReleaseAllowed: false,
  });
}

export function formatBlindEvalReportMarkdown(report: BlindEvalReport): string {
  const pct = (v: number | null) => (v === null ? "N/A" : `${v}%`);
  const ciStr = (ci: Readonly<{ low: number; high: number }> | null) =>
    ci ? `[${ci.low}%, ${ci.high}%]` : "N/A";
  const lines = [
    `# Blind Holdout Evaluation Report (${report.datasetId})`,
    "",
    `- **Dataset Kind**: \`${report.datasetKind}\``,
    `- **Policy Pair**: \`${report.policyVersionPair.baseline}\` -> \`${report.policyVersionPair.candidate}\``,
    `- **Verdict**: \`${report.verdict}\` | **Recommendation**: \`${report.releaseRecommendation}\` | **Auto-Release**: \`false\``,
    `- **Integrity**: ${report.integrity.ok ? "PASS" : `FAIL (${report.integrity.issues.join(", ")})`} | **Manifest SHA-256**: \`${report.integrity.computedSha256.slice(0, 16)}\``,
    "",
    "## 1. Window & Action Selection Accuracy (Receipt-Independent)",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Total / Labeled (Resume / Open-New) | ${report.totalCases} / ${report.labeledCases} (${report.resumeLabeledCases} / ${report.openNewLabeledCases}) |`,
    `| Baseline vs Candidate Selection Accuracy | ${pct(report.selectionMetrics.baselineAccuracyPct)} -> ${pct(report.selectionMetrics.candidateAccuracyPct)} |`,
    `| Selection Net Gain & 95% CI | ${pct(report.selectionMetrics.netGainPct)} (95% CI ${ciStr(report.selectionMetrics.ci95Pct)}) |`,
    `| Selection Status | \`${report.selectionMetrics.status}\` |`,
    `| 4.0 Outcomes (hit / wrong / open / ask) | Base ${report.routingOutcomes.baseline.hit}/${report.routingOutcomes.baseline.wrong}/${report.routingOutcomes.baseline.open}/${report.routingOutcomes.baseline.ask} -> Cand ${report.routingOutcomes.candidate.hit}/${report.routingOutcomes.candidate.wrong}/${report.routingOutcomes.candidate.open}/${report.routingOutcomes.candidate.ask} (n=${report.routingOutcomes.candidate.n}) |`,
    `| 4.0 Error Delta (addedWrong / addedOpen / noAdded) | ${report.routingOutcomes.delta.addedWrong} / ${report.routingOutcomes.delta.addedOpen} / \`${report.routingOutcomes.delta.noAdded}\` |`,
    "",
    "## 2. Receipt & Evidence Completeness",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Baseline vs Candidate Receipt Completeness | ${pct(report.receiptCompleteness.baselineReceiptCompletenessPct)} / ${pct(report.receiptCompleteness.candidateReceiptCompletenessPct)} |`,
    `| Paired Complete-Evidence Cases | ${report.receiptCompleteness.pairedCompleteEvidenceCases} / ${report.labeledCases} (${pct(report.receiptCompleteness.pairedCompleteEvidencePct)}) |`,
    `| Independent Acceptance (Paired) | ${pct(report.acceptanceMetrics.baselinePassedPct)} -> ${pct(report.acceptanceMetrics.candidatePassedPct)} (${report.acceptanceMetrics.pairedEvaluatedCases} cases) |`,
    `| Missing Evidence Cases | ${report.missingEvidenceCases} |`,
    "",
    "## 3. Delivery Effectiveness (Paired Complete-Evidence First-Pass)",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Independent Clusters / Label Coverage / Attrition | ${report.clusterCount} / ${pct(report.labelCoveragePct)} / ${pct(report.attritionPct)} |`,
    `| Paired Baseline vs Candidate First-Pass | ${pct(report.deliveryMetrics.baselineFirstPassPct)} -> ${pct(report.deliveryMetrics.candidateFirstPassPct)} |`,
    `| Delivery Net Gain & Cluster Bootstrap 95% CI | ${pct(report.deliveryMetrics.netGainPct)} (95% CI ${ciStr(report.deliveryMetrics.ci95Pct)}) |`,
    `| Paired Contingency (bothRight / candOnly / baseOnly / bothWrong) | ${report.bothRight} / ${report.candidateOnlyRight} / ${report.baselineOnlyRight} / ${report.bothWrong} |`,
    `| Delivery Status | \`${report.deliveryMetrics.status}\`${report.deliveryMetrics.insufficientReasons.length > 0 ? ` (${report.deliveryMetrics.insufficientReasons.join(", ")})` : ""} |`,
    "",
    "## Quality Guardrails & 5-Redline Veto",
    "",
    `- Top-3 Recall (Resume): ${pct(report.candidateTop3RecallPct)} | Top-5 Recall (Resume Tasks): ${pct(report.candidateTop5RecallPct)} | Top-1 Selection Hit: ${pct(report.candidateTop1HitPct)} | Ask Covered: ${pct(report.routingOutcomes.candidate.askCoveredPct)}`,
    `- Open-New False Resume Rate: ${pct(report.candidateFalseResumeRatePct)} (${report.candidateFalseResumeCount}/${report.openNewLabeledCases}) | User Correction Rate: ${pct(report.candidateUserCorrectionRatePct)}`,
    `- Worst Subgroup Net Gain: ${pct(report.worstSubgroupNetGainPct)}`,
    `- Guardrail Failures: ${report.guardrailFailures.length > 0 ? report.guardrailFailures.join(", ") : "None"}`,
    `- Red-Line Violations: ${report.totalRedLineEvents}`,
    "",
    "## Separate Cost Summary (Decoupled From Routing Accuracy Verdict)",
    "",
    `- Measured Pairs: ${report.costSummary.measuredPairs} | Baseline Tokens: ${report.costSummary.baselineTotalTokens} | Candidate Tokens: ${report.costSummary.candidateTotalTokens} | Delta: ${report.costSummary.savedTokens} (${pct(report.costSummary.savedPct)})`,
    `- Measured Latency Pairs: ${report.costSummary.measuredLatencyPairs} | Baseline Duration: ${report.costSummary.baselineTotalDurationMs}ms | Candidate Duration: ${report.costSummary.candidateTotalDurationMs}ms | Saved: ${report.costSummary.savedDurationMs}ms (${pct(report.costSummary.savedDurationPct)})`,
  ];
  return lines.join("\n");
}
