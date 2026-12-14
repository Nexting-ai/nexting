// Pure zero-I/O sealed blind-holdout statistical evaluation and reporting engine.
// Evaluates paired baseline vs candidate outcomes with cluster bootstrap 95% CI,
// 5-redline hard vetoes, dataset integrity/leakage checks, subgroup guardrails,
// and separate cost reporting. Never auto-releases globally.

import { portableSha256Hex, type ShadowRedLineEvent } from "./shadow-eval.js";

export const BLIND_EVAL_SCHEMA_VERSION = "blind-eval-v1" as const;

export type BlindDatasetKind = "real_sealed_holdout" | "calibration_holdout" | "synthetic_stress";

export type PolicyTaskExecution = Readonly<{
  selectedTarget: string | null;
  top5Targets?: readonly string[];
  action: "resume_hot" | "resume_cold" | "open_new" | "clarify" | "refuse";
  /** Null/false means evidence is missing or unverified; NEVER counted as success. */
  nativeDeliveryVerified: boolean | null;
  priorConstraintsInherited: boolean | null;
  independentAcceptancePassed: boolean | null;
  userReassigned: boolean;
  measuredTokens?: number | null;
}>;

export type BlindHoldoutCase = Readonly<{
  taskId: string;
  /** Independent grouping unit (user or independent task chain) for cluster bootstrap. */
  clusterId: string;
  subgroup: string;
  capturedAtMs: number;
  /** Optional content digest used to detect leakage from regression-promoted cases. */
  caseDigest?: string | null;
  /** Ground-truth acceptable target set; null/empty means unlabeled (excluded from numerator, tracked in coverage). */
  acceptedTargets: readonly string[] | null;
  expectedAction: "resume" | "open_new" | "clarify" | "refuse";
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
  minTop5RecallPct: number;
  maxFalseResumeRatePct: number;
  maxUserCorrectionRatePct: number;
  maxSubgroupRegressionPct: number;
  bootstrapIterations: number;
  seed: number;
}>;

export const DEFAULT_STAGE1_GUARDRAILS: BlindEvalGuardrails = Object.freeze({
  minClusters: 10,
  minLabelCoveragePct: 70,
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

export type SubgroupMetricSummary = Readonly<{
  subgroup: string;
  labeledTasks: number;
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
}>;

export type BlindEvalVerdict =
  | "improved"
  | "regressed"
  | "inconclusive"
  | "descriptive_only"
  | "redline_blocked"
  | "dataset_invalid";

export type BlindReleaseRecommendation =
  | "ready_for_human_release_review"
  | "synthetic_stress_passed_needs_real_holdout"
  | "hold_continue_shadow"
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
  missingEvidenceCases: number;
  labelCoveragePct: number;
  clusterCount: number;
  attritionPct: number | null;
  // Primary metric: first-pass correct resume rate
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
  candidateTop5RecallPct: number | null;
  candidateTop1HitPct: number | null;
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
 * Computes deterministic SHA-256 fingerprint over the sealed holdout manifest so post-sealing edits are caught.
 */
export function computeSealedHoldoutSha256(dataset: Pick<BlindHoldoutDataset, "datasetId" | "trainCutoffMs" | "cases">): string {
  const canonical = dataset.cases
    .map(c => ({
      taskId: c.taskId,
      clusterId: c.clusterId,
      subgroup: c.subgroup,
      capturedAtMs: c.capturedAtMs,
      acceptedTargets: c.acceptedTargets ? [...c.acceptedTargets].sort() : null,
      expectedAction: c.expectedAction,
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
 * Evaluates primary metric ("first-pass correct resume"):
 * selected in acceptable targets AND native delivery verified AND prior constraints inherited
 * AND independent acceptance passed AND no user reassignment.
 * Missing/unverified evidence NEVER counts as success.
 */
export function isFirstPassCorrectResume(
  exec: PolicyTaskExecution,
  acceptedTargets: readonly string[] | null,
): { passed: boolean; missingEvidence: boolean } {
  if (!acceptedTargets || acceptedTargets.length === 0) {
    return { passed: false, missingEvidence: true };
  }
  const missingEvidence =
    exec.nativeDeliveryVerified === null ||
    exec.priorConstraintsInherited === null ||
    exec.independentAcceptancePassed === null;
  if (missingEvidence) {
    return { passed: false, missingEvidence: true };
  }
  const targetOk = exec.selectedTarget !== null && acceptedTargets.includes(exec.selectedTarget);
  const passed =
    targetOk &&
    exec.nativeDeliveryVerified === true &&
    exec.priorConstraintsInherited === true &&
    exec.independentAcceptancePassed === true &&
    exec.userReassigned === false;
  return { passed, missingEvidence: false };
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
  let missingEvidenceCases = 0;
  let baselineFirstPassCount = 0;
  let candidateFirstPassCount = 0;
  let bothRight = 0;
  let candidateOnlyRight = 0;
  let baselineOnlyRight = 0;
  let bothWrong = 0;

  let top5Hits = 0;
  let top1Hits = 0;
  let falseResumes = 0;
  let userCorrections = 0;

  let measuredCostPairs = 0;
  let baselineTotalTokens = 0;
  let candidateTotalTokens = 0;

  const clusterAgg = new Map<string, { diffSum: number; count: number }>();
  const allClusters = new Set<string>();
  const subgroupAgg = new Map<string, { labeled: number; baseOk: number; candOk: number }>();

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

    if (!c.acceptedTargets || c.acceptedTargets.length === 0) {
      unlabeledCases += 1;
      continue;
    }

    labeledCases += 1;
    const baseEval = isFirstPassCorrectResume(c.baseline, c.acceptedTargets);
    const candEval = isFirstPassCorrectResume(c.candidate, c.acceptedTargets);
    if (baseEval.missingEvidence || candEval.missingEvidence) {
      missingEvidenceCases += 1;
    }

    if (baseEval.passed) baselineFirstPassCount += 1;
    if (candEval.passed) candidateFirstPassCount += 1;

    if (baseEval.passed && candEval.passed) bothRight += 1;
    else if (!baseEval.passed && candEval.passed) candidateOnlyRight += 1;
    else if (baseEval.passed && !candEval.passed) baselineOnlyRight += 1;
    else bothWrong += 1;

    const candTop1Ok = c.candidate.selectedTarget !== null && c.acceptedTargets.includes(c.candidate.selectedTarget);
    if (candTop1Ok) top1Hits += 1;

    const top5Pool = c.candidate.top5Targets ?? (c.candidate.selectedTarget ? [c.candidate.selectedTarget] : []);
    if (top5Pool.some(t => c.acceptedTargets!.includes(t))) top5Hits += 1;

    const candResumed = c.candidate.action === "resume_hot" || c.candidate.action === "resume_cold";
    if (candResumed && !candTop1Ok) falseResumes += 1;
    if (c.candidate.userReassigned) userCorrections += 1;

    const cid = c.clusterId.trim();
    if (cid) {
      const entry = clusterAgg.get(cid) ?? { diffSum: 0, count: 0 };
      entry.diffSum += (candEval.passed ? 1 : 0) - (baseEval.passed ? 1 : 0);
      entry.count += 1;
      clusterAgg.set(cid, entry);
    }

    const sg = c.subgroup.trim() || "default";
    const sEntry = subgroupAgg.get(sg) ?? { labeled: 0, baseOk: 0, candOk: 0 };
    sEntry.labeled += 1;
    if (baseEval.passed) sEntry.baseOk += 1;
    if (candEval.passed) sEntry.candOk += 1;
    subgroupAgg.set(sg, sEntry);
  }

  const totalCases = dataset.cases.length;
  const labelCoveragePct = totalCases > 0 ? round2((labeledCases / totalCases) * 100) : 0;
  const clusterCount = allClusters.size;
  const attritionPct =
    typeof dataset.invitedClusters === "number" && dataset.invitedClusters > 0
      ? round2(Math.max(0, ((dataset.invitedClusters - clusterCount) / dataset.invitedClusters) * 100))
      : null;

  const baselineFirstPassPct = labeledCases > 0 ? round2((baselineFirstPassCount / labeledCases) * 100) : null;
  const candidateFirstPassPct = labeledCases > 0 ? round2((candidateFirstPassCount / labeledCases) * 100) : null;
  const netGainPct = labeledCases > 0 ? round2(((candidateOnlyRight - baselineOnlyRight) / labeledCases) * 100) : null;

  const candidateTop5RecallPct = labeledCases > 0 ? round2((top5Hits / labeledCases) * 100) : null;
  const candidateTop1HitPct = labeledCases > 0 ? round2((top1Hits / labeledCases) * 100) : null;
  const candidateFalseResumeRatePct = labeledCases > 0 ? round2((falseResumes / labeledCases) * 100) : null;
  const candidateUserCorrectionRatePct = labeledCases > 0 ? round2((userCorrections / labeledCases) * 100) : null;

  const subgroups: SubgroupMetricSummary[] = [...subgroupAgg.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([subgroup, s]) => {
      const bPct = s.labeled > 0 ? round2((s.baseOk / s.labeled) * 100) : null;
      const cPct = s.labeled > 0 ? round2((s.candOk / s.labeled) * 100) : null;
      return Object.freeze({
        subgroup,
        labeledTasks: s.labeled,
        baselineFirstPassPct: bPct,
        candidateFirstPassPct: cPct,
        netGainPct: bPct !== null && cPct !== null ? round2(cPct - bPct) : null,
      });
    });

  const subgroupGains = subgroups.map(s => s.netGainPct).filter((v): v is number => v !== null);
  const worstSubgroupNetGainPct = subgroupGains.length > 0 ? Math.min(...subgroupGains) : null;

  const labeledClusters = [...clusterAgg.values()];
  const ci95Pct =
    labeledClusters.length >= 2
      ? computeClusterBootstrapCiPct(labeledClusters, cfg.bootstrapIterations, cfg.seed)
      : null;

  const totalRedLineEvents = ALL_RED_LINES.reduce((acc, k) => acc + redLineCountsMut[k], 0);

  const guardrailFailures: string[] = [];
  if (labelCoveragePct < cfg.minLabelCoveragePct) {
    guardrailFailures.push(`label_coverage_below_${cfg.minLabelCoveragePct}`);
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

  let verdict: BlindEvalVerdict;
  let releaseRecommendation: BlindReleaseRecommendation;

  if (!integrity.ok) {
    verdict = "dataset_invalid";
    releaseRecommendation = "block_fix_dataset";
  } else if (totalRedLineEvents > 0) {
    verdict = "redline_blocked";
    releaseRecommendation = "reject_rollback";
  } else if (labeledClusters.length < cfg.minClusters || !ci95Pct) {
    verdict = "descriptive_only";
    releaseRecommendation = "hold_insufficient_clusters";
  } else if (ci95Pct.high < 0 || (worstSubgroupNetGainPct !== null && worstSubgroupNetGainPct < cfg.maxSubgroupRegressionPct)) {
    verdict = "regressed";
    releaseRecommendation = "reject_rollback";
  } else if (ci95Pct.low > 0 && guardrailFailures.length === 0) {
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
  const costSummary: SeparateCostSummary = Object.freeze({
    measuredPairs: measuredCostPairs,
    baselineTotalTokens,
    candidateTotalTokens,
    savedTokens,
    savedPct: baselineTotalTokens > 0 ? round2((savedTokens / baselineTotalTokens) * 100) : null,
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
    missingEvidenceCases,
    labelCoveragePct,
    clusterCount,
    attritionPct,
    baselineFirstPassCount,
    candidateFirstPassCount,
    baselineFirstPassPct,
    candidateFirstPassPct,
    bothRight,
    candidateOnlyRight,
    baselineOnlyRight,
    bothWrong,
    netGainPct,
    ci95Pct,
    candidateTop5RecallPct,
    candidateTop1HitPct,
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
  const ciStr = report.ci95Pct ? `[${report.ci95Pct.low}%, ${report.ci95Pct.high}%]` : "N/A";
  const lines = [
    `# Blind Holdout Evaluation Report (${report.datasetId})`,
    "",
    `- **Dataset Kind**: \`${report.datasetKind}\``,
    `- **Policy Pair**: \`${report.policyVersionPair.baseline}\` -> \`${report.policyVersionPair.candidate}\``,
    `- **Verdict**: \`${report.verdict}\` | **Recommendation**: \`${report.releaseRecommendation}\` | **Auto-Release**: \`false\``,
    `- **Integrity**: ${report.integrity.ok ? "PASS" : `FAIL (${report.integrity.issues.join(", ")})`} | **Manifest SHA-256**: \`${report.integrity.computedSha256.slice(0, 16)}\``,
    "",
    "## Primary Metric (First-Pass Correct Resume Rate)",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Total / Labeled / Missing Evidence | ${report.totalCases} / ${report.labeledCases} / ${report.missingEvidenceCases} |`,
    `| Independent Clusters / Label Coverage / Attrition | ${report.clusterCount} / ${pct(report.labelCoveragePct)} / ${pct(report.attritionPct)} |`,
    `| Baseline vs Candidate First-Pass Correct | ${pct(report.baselineFirstPassPct)} -> ${pct(report.candidateFirstPassPct)} |`,
    `| Paired Net Gain & Cluster Bootstrap 95% CI | ${pct(report.netGainPct)} (95% CI ${ciStr}) |`,
    `| Paired Contingency (bothRight / candOnly / baseOnly / bothWrong) | ${report.bothRight} / ${report.candidateOnlyRight} / ${report.baselineOnlyRight} / ${report.bothWrong} |`,
    "",
    "## Quality Guardrails & 5-Redline Veto",
    "",
    `- Top-5 Recall: ${pct(report.candidateTop5RecallPct)} | Top-1 Hit: ${pct(report.candidateTop1HitPct)}`,
    `- False Resume Rate: ${pct(report.candidateFalseResumeRatePct)} | User Correction Rate: ${pct(report.candidateUserCorrectionRatePct)}`,
    `- Worst Subgroup Net Gain: ${pct(report.worstSubgroupNetGainPct)}`,
    `- Guardrail Failures: ${report.guardrailFailures.length > 0 ? report.guardrailFailures.join(", ") : "None"}`,
    `- Red-Line Violations: ${report.totalRedLineEvents}`,
    "",
    "## Separate Cost Summary (Decoupled From Routing Accuracy Verdict)",
    "",
    `- Measured Pairs: ${report.costSummary.measuredPairs} | Baseline Tokens: ${report.costSummary.baselineTotalTokens} | Candidate Tokens: ${report.costSummary.candidateTotalTokens} | Delta: ${report.costSummary.savedTokens} (${pct(report.costSummary.savedPct)})`,
  ];
  return lines.join("\n");
}
