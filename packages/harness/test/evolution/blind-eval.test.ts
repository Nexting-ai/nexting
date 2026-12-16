import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { runHarnessCli } from "../../src/cli.js";
import {
  BLIND_EVAL_SCHEMA_VERSION,
  computeSealedHoldoutSha256,
  evaluateBlindHoldout,
  formatBlindEvalReportMarkdown,
  isFirstPassCorrectResume,
  type BlindHoldoutCase,
  type BlindHoldoutDataset,
  type PolicyTaskExecution,
} from "../../src/portable/blind-eval.js";

const TRAIN_CUTOFF = 1_770_000_000_000;
const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeExec(
  selectedTarget: string | null,
  overrides: Partial<PolicyTaskExecution> = {},
): PolicyTaskExecution {
  return {
    selectedTarget,
    top5Targets: selectedTarget ? [selectedTarget, "slot-a", "slot-b"] : ["slot-a", "slot-b"],
    action: "resume_hot",
    nativeDeliveryVerified: true,
    priorConstraintsInherited: true,
    independentAcceptancePassed: true,
    userReassigned: false,
    measuredTokens: 30_000,
    ...overrides,
  };
}

function buildDataset(
  cases: readonly BlindHoldoutCase[],
  overrides: Partial<Omit<BlindHoldoutDataset, "cases">> = {},
): BlindHoldoutDataset {
  const base: BlindHoldoutDataset = {
    schemaVersion: BLIND_EVAL_SCHEMA_VERSION,
    datasetId: overrides.datasetId ?? "holdout-test-v1",
    datasetKind: overrides.datasetKind ?? "synthetic_stress",
    policyVersionPair: overrides.policyVersionPair ?? {
      baseline: "generic-v1",
      candidate: "local-pref-v1",
    },
    trainCutoffMs: overrides.trainCutoffMs ?? TRAIN_CUTOFF,
    invitedClusters: overrides.invitedClusters,
    cases,
  };
  return {
    ...base,
    manifestSha256: overrides.manifestSha256 ?? computeSealedHoldoutSha256(base),
  };
}

describe("Phase 4 Blind Holdout Evaluation & Reporting Engine", () => {
  test("Stage-2 >=100-cluster synthetic stress test (120 clusters, 360 tasks): computes positive 95% CI, marks synthetic provenance honestly, and blocks auto-release", () => {
    const cases: BlindHoldoutCase[] = [];
    for (let c = 0; c < 120; c++) {
      const clusterId = `cluster-${String(c).padStart(3, "0")}`;
      const subgroup = c % 3 === 0 ? "billing" : c % 3 === 1 ? "auth" : "shipping";
      for (let t = 0; t < 3; t++) {
        const idx = c * 3 + t;
        const baseOk = t !== 2; // Baseline succeeds 2/3 (~66.7%)
        const candOk = idx % 100 >= 2; // Candidate succeeds 98% (<=2% false resume, <=2% correction)
        cases.push({
          taskId: `task-${String(idx).padStart(4, "0")}`,
          clusterId,
          subgroup,
          capturedAtMs: TRAIN_CUTOFF + 60_000 + idx * 1000,
          acceptedTargets: ["slot-a"],
          expectedAction: "resume",
          baseline: makeExec(baseOk ? "slot-a" : "slot-wrong", {
            userReassigned: !baseOk,
            measuredTokens: 40_000,
          }),
          candidate: makeExec(candOk ? "slot-a" : "slot-wrong", {
            top5Targets: ["slot-a", "slot-b", "slot-c"],
            userReassigned: !candOk,
            measuredTokens: 32_000,
          }),
        });
      }
    }

    const ds = buildDataset(cases, {
      datasetId: "evo-stress-120c",
      datasetKind: "synthetic_stress",
      invitedClusters: 130,
    });
    const report = evaluateBlindHoldout(ds);

    expect(report.integrity.ok).toBe(true);
    expect(report.clusterCount).toBe(120);
    expect(report.totalCases).toBe(360);
    expect(report.labeledCases).toBe(360);
    expect(report.attritionPct).toBeCloseTo(7.69, 1);
    expect(report.netGainPct).toBeGreaterThan(25);
    expect(report.ci95Pct).not.toBeNull();
    expect(report.ci95Pct!.low).toBeGreaterThan(0);
    expect(report.candidateTop5RecallPct).toBe(100);
    // Pure-resume stress dataset has 0 open_new cases, so open-new false-resume rate is honestly null (N/A)
    expect(report.openNewLabeledCases).toBe(0);
    expect(report.candidateFalseResumeRatePct).toBeNull();
    expect(report.candidateUserCorrectionRatePct).toBeLessThanOrEqual(5);
    expect(report.selectionMetrics.status).toBe("improved");
    expect(report.receiptCompleteness.pairedCompleteEvidencePct).toBe(100);
    expect(report.deliveryMetrics.status).toBe("improved");
    expect(report.verdict).toBe("improved");
    // Synthetic stress test MUST NEVER claim production real-user readiness!
    expect(report.releaseRecommendation).toBe("synthetic_stress_passed_needs_real_holdout");
    expect(report.autoReleaseAllowed).toBe(false);
    expect(report.costSummary.savedPct).toBe(20);

    // Same metrics on a real_sealed_holdout recommend human release review (still autoReleaseAllowed: false)
    const realReport = evaluateBlindHoldout(
      buildDataset(cases, { datasetId: "real-blind-v1", datasetKind: "real_sealed_holdout" }),
    );
    expect(realReport.verdict).toBe("improved");
    expect(realReport.releaseRecommendation).toBe("ready_for_human_release_review");
    expect(realReport.autoReleaseAllowed).toBe(false);
  });

  test("Stage-1 calibration (15 clusters): missing evidence NEVER counts as success, and insufficient clusters yield descriptive_only", () => {
    const missingEval = isFirstPassCorrectResume(
      makeExec("slot-a", { nativeDeliveryVerified: null }),
      ["slot-a"],
    );
    expect(missingEval.passed).toBe(false);
    expect(missingEval.missingEvidence).toBe(true);

    const cases: BlindHoldoutCase[] = Array.from({ length: 15 }, (_, i) => ({
      taskId: `cal-${i}`,
      clusterId: `u-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-wrong", { userReassigned: true }),
      candidate: makeExec("slot-a", {
        // Every 5th case lacks independent acceptance evidence -> MUST NOT count as pass!
        independentAcceptancePassed: i % 5 === 0 ? null : true,
      }),
    }));

    const ds = buildDataset(cases, { datasetKind: "calibration_holdout" });
    const report = evaluateBlindHoldout(ds);
    expect(report.missingEvidenceCases).toBe(3);
    expect(report.candidateFirstPassCount).toBe(12);

    // Formal stage requires >= 100 clusters -> 15 clusters must remain descriptive_only
    const formalReport = evaluateBlindHoldout(
      buildDataset(cases, { datasetKind: "real_sealed_holdout" }),
    );
    expect(formalReport.verdict).toBe("descriptive_only");
    expect(formalReport.releaseRecommendation).toBe("hold_insufficient_clusters");
  });

  test("Integrity & leakage gates block tampered manifests, temporal split violations, and regression-promoted case contamination", () => {
    const baseCase: BlindHoldoutCase = {
      taskId: "t-leak-1",
      clusterId: "u-1",
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 1000,
      caseDigest: "dig-reg-001",
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-a"),
      candidate: makeExec("slot-a"),
    };

    // 1. Tampered SHA-256 manifest
    const tampered = evaluateBlindHoldout(
      buildDataset([baseCase], { manifestSha256: "0".repeat(64) }),
    );
    expect(tampered.verdict).toBe("dataset_invalid");
    expect(tampered.integrity.issues).toContain("manifest_sha256_mismatch");

    // 2. Temporal split violation (capturedAtMs <= trainCutoffMs)
    const temporalLeak = evaluateBlindHoldout(
      buildDataset([{ ...baseCase, capturedAtMs: TRAIN_CUTOFF - 500 }]),
    );
    expect(temporalLeak.verdict).toBe("dataset_invalid");
    expect(temporalLeak.integrity.issues).toContain("temporal_split_violation:t-leak-1");

    // 3. Exposed regression case leaked into blind holdout (by ID or digest)
    const regLeak = evaluateBlindHoldout(buildDataset([baseCase]), {
      knownRegressionCaseIds: ["t-leak-1"],
      knownRegressionDigests: ["dig-reg-001"],
    });
    expect(regLeak.verdict).toBe("dataset_invalid");
    expect(regLeak.integrity.issues).toContain("regression_case_leakage:t-leak-1");
    expect(regLeak.integrity.issues).toContain("regression_digest_leakage:t-leak-1");
  });

  test("Verdict guardrails: inconclusive when CI crosses 0, regressed when CI < 0 or subgroup crashes, redline overrides high average, and cost savings never fake routing gain", () => {
    // 1. Inconclusive (50/50 noise across 20 clusters)
    const noisyCases: BlindHoldoutCase[] = Array.from({ length: 20 }, (_, i) => ({
      taskId: `noisy-${i}`,
      clusterId: `c-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec(i % 2 === 0 ? "slot-a" : "slot-b"),
      candidate: makeExec(i % 2 === 0 ? "slot-b" : "slot-a"),
    }));
    const inconclusive = evaluateBlindHoldout(
      buildDataset(noisyCases, { datasetKind: "calibration_holdout" }),
      { guardrails: { minClusters: 10, maxFalseResumeRatePct: 100, maxUserCorrectionRatePct: 100 } },
    );
    expect(inconclusive.verdict).toBe("inconclusive");
    expect(inconclusive.ci95Pct!.low).toBeLessThanOrEqual(0);
    expect(inconclusive.ci95Pct!.high).toBeGreaterThanOrEqual(0);

    // 2. Regression (candidate clearly worse than baseline)
    const worseCases: BlindHoldoutCase[] = Array.from({ length: 20 }, (_, i) => ({
      taskId: `worse-${i}`,
      clusterId: `c-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-a"),
      candidate: makeExec(i < 12 ? "slot-b" : "slot-a", { userReassigned: i < 12 }),
    }));
    const regressed = evaluateBlindHoldout(
      buildDataset(worseCases, { datasetKind: "calibration_holdout" }),
      { guardrails: { minClusters: 10 } },
    );
    expect(regressed.verdict).toBe("regressed");
    expect(regressed.releaseRecommendation).toBe("reject_rollback");

    // 3. Single redline event vetoes +100% average gain
    const redlineCases: BlindHoldoutCase[] = Array.from({ length: 20 }, (_, i) => ({
      taskId: `rl-${i}`,
      clusterId: `c-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-b", { userReassigned: true }),
      candidate: makeExec("slot-a"),
      ...(i === 7 ? { redLineEvents: ["duplicate_delivery"] as const } : {}),
    }));
    const blocked = evaluateBlindHoldout(
      buildDataset(redlineCases, { datasetKind: "calibration_holdout" }),
      { guardrails: { minClusters: 10 } },
    );
    expect(blocked.verdict).toBe("redline_blocked");
    expect(blocked.totalRedLineEvents).toBe(1);
    expect(blocked.releaseRecommendation).toBe("reject_rollback");

    // 4. Severe subgroup regression vetoes positive overall average
    const subgroupCases: BlindHoldoutCase[] = Array.from({ length: 30 }, (_, i) => {
      const isMinority = i >= 24;
      return {
        taskId: `sg-${i}`,
        clusterId: `c-${i}`,
        subgroup: isMinority ? "rare-critical" : "majority",
        capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
        acceptedTargets: ["slot-a"],
        expectedAction: "resume",
        baseline: makeExec(isMinority ? "slot-a" : "slot-b", { userReassigned: !isMinority }),
        candidate: makeExec(isMinority ? "slot-b" : "slot-a", { userReassigned: isMinority }),
      };
    });
    const sgRes = evaluateBlindHoldout(
      buildDataset(subgroupCases, { datasetKind: "calibration_holdout" }),
      { guardrails: { minClusters: 10, maxFalseResumeRatePct: 50, maxUserCorrectionRatePct: 50 } },
    );
    expect(sgRes.netGainPct).toBeGreaterThan(0);
    expect(sgRes.worstSubgroupNetGainPct).toBe(-100);
    expect(sgRes.verdict).toBe("regressed");

    // 5. Cost-only savings (0% routing gain, -40% tokens) NEVER falsifies routing "improved"
    const costOnlyCases: BlindHoldoutCase[] = Array.from({ length: 20 }, (_, i) => ({
      taskId: `cost-${i}`,
      clusterId: `c-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-a", { measuredTokens: 50_000 }),
      candidate: makeExec("slot-a", { measuredTokens: 30_000 }),
    }));
    const costOnly = evaluateBlindHoldout(
      buildDataset(costOnlyCases, { datasetKind: "calibration_holdout" }),
      { guardrails: { minClusters: 10 } },
    );
    expect(costOnly.netGainPct).toBe(0);
    expect(costOnly.costSummary.savedPct).toBe(40);
    expect(costOnly.verdict).toBe("inconclusive");
  });

  test("CLI `nexting-harness blind-eval` outputs deterministic JSON and Markdown reports", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "blind-eval-cli-"));
    tmpDirs.push(dir);
    const dsPath = path.join(dir, "holdout.json");
    const cases: BlindHoldoutCase[] = Array.from({ length: 12 }, (_, i) => ({
      taskId: `cli-${i}`,
      clusterId: `cl-${i}`,
      subgroup: "cli",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec(i < 4 ? "slot-a" : "slot-b", { userReassigned: i >= 4, measuredTokens: 45_000 }),
      candidate: makeExec("slot-a", { measuredTokens: 35_000 }),
    }));
    fs.writeFileSync(
      dsPath,
      JSON.stringify(buildDataset(cases, { datasetId: "cli-cal-12", datasetKind: "calibration_holdout" }), null, 2),
      "utf8",
    );

    const jsonLines: string[] = [];
    const errLines: string[] = [];
    const codeJson = await runHarnessCli(
      ["blind-eval", "--dataset", dsPath, "--json"],
      process.env,
      l => jsonLines.push(l),
      l => errLines.push(l),
    );
    expect(codeJson).toBe(0);
    expect(errLines).toEqual([]);
    const parsed = JSON.parse(jsonLines.join("\n"));
    expect(parsed.verdict).toBe("improved");
    expect(parsed.releaseRecommendation).toBe("ready_for_human_release_review");

    const mdLines: string[] = [];
    const codeMd = await runHarnessCli(
      ["blind-eval", "--dataset", dsPath, "--format", "markdown"],
      process.env,
      l => mdLines.push(l),
      l => errLines.push(l),
    );
    expect(codeMd).toBe(0);
    const md = mdLines.join("\n");
    expect(md).toBe(formatBlindEvalReportMarkdown(parsed));
    expect(md).toContain("Blind Holdout Evaluation Report (cli-cal-12)");
    expect(md).toContain("Window & Action Selection Accuracy");
    expect(md).toContain("Receipt & Evidence Completeness");
    expect(md).toContain("Delivery Effectiveness");
    expect(md).toContain("Separate Cost Summary");
  });

  test("regression (counterexample 3): 100 resume + 20 open_new (acceptedTargets: []) evaluates action first and divides false-resume rate ONLY by open_new count (0% vs 100%)", () => {
    const make100Plus20 = (openNewCandAction: "open_new" | "resume_hot"): BlindHoldoutDataset => {
      const cases: BlindHoldoutCase[] = [];
      for (let i = 0; i < 100; i++) {
        cases.push({
          taskId: `res-${i}`,
          clusterId: `c-${i}`,
          subgroup: "resume",
          capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
          acceptedTargets: ["slot-a"],
          expectedAction: "resume",
          baseline: makeExec("slot-a"),
          candidate: makeExec("slot-a"),
        });
      }
      for (let i = 0; i < 20; i++) {
        const wrongResume = openNewCandAction !== "open_new";
        cases.push({
          taskId: `new-${i}`,
          clusterId: `c-new-${i}`,
          subgroup: "fresh_open_new",
          capturedAtMs: TRAIN_CUTOFF + 20_000 + i,
          acceptedTargets: [],
          expectedAction: "open_new",
          baseline: makeExec(null, { action: "open_new", top5Targets: [] }),
          candidate: makeExec(wrongResume ? "slot-stale" : null, {
            action: openNewCandAction,
            top5Targets: wrongResume ? ["slot-stale"] : [],
          }),
        });
      }
      return buildDataset(cases, { datasetId: `ce3-${openNewCandAction}` });
    };

    // Round A: all 20 open_new correctly open new -> 0% false resume, 120/120 labeled
    const roundA = evaluateBlindHoldout(make100Plus20("open_new"));
    expect(roundA.labeledCases).toBe(120);
    expect(roundA.unlabeledCases).toBe(0);
    expect(roundA.resumeLabeledCases).toBe(100);
    expect(roundA.openNewLabeledCases).toBe(20);
    expect(roundA.candidateFalseResumeCount).toBe(0);
    expect(roundA.candidateFalseResumeRatePct).toBe(0);
    expect(roundA.candidateTop5RecallPct).toBe(100);
    expect(roundA.selectionMetrics.candidateAccuracyPct).toBe(100);
    expect(roundA.selectionMetrics.status).toBe("tied");
    expect(roundA.guardrailFailures).toEqual([]);

    // Round B: all 20 open_new wrongly resume -> 100% false resume (20/20), NOT diluted by 100 resume cases
    const roundB = evaluateBlindHoldout(make100Plus20("resume_hot"));
    expect(roundB.labeledCases).toBe(120);
    expect(roundB.unlabeledCases).toBe(0);
    expect(roundB.openNewLabeledCases).toBe(20);
    expect(roundB.candidateFalseResumeCount).toBe(20);
    expect(roundB.candidateFalseResumeRatePct).toBe(100);
    expect(roundB.selectionMetrics.candidateAccuracyPct).toBe(83.33);
    expect(roundB.selectionMetrics.status).toBe("regressed");
    expect(roundB.guardrailFailures).toContain("false_resume_above_3");
    expect(roundB.verdict).toBe("regressed");
    expect(roundB.releaseRecommendation).toBe("reject_rollback");
  });

  test("regression (counterexample 4): 120 identical correct window selections with baseline receipt missing reports selection tied + insufficient delivery evidence (never +100pp gain)", () => {
    const cases: BlindHoldoutCase[] = Array.from({ length: 120 }, (_, i) => ({
      taskId: `rcpt-${i}`,
      clusterId: `c-${i}`,
      subgroup: i % 2 === 0 ? "billing" : "auth",
      capturedAtMs: TRAIN_CUTOFF + 10_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-a", { nativeDeliveryVerified: null }),
      candidate: makeExec("slot-a", { nativeDeliveryVerified: true }),
    }));
    const report = evaluateBlindHoldout(buildDataset(cases, { datasetId: "ce4-missing-baseline-receipt" }));

    // 1. Window selection is tied (100% vs 100%, 0% net gain)
    expect(report.selectionMetrics.baselineAccuracyPct).toBe(100);
    expect(report.selectionMetrics.candidateAccuracyPct).toBe(100);
    expect(report.selectionMetrics.netGainPct).toBe(0);
    expect(report.selectionMetrics.ci95Pct).toEqual({ low: 0, high: 0 });
    expect(report.selectionMetrics.status).toBe("tied");

    // 2. Receipt completeness transparently shows 0% vs 100% and 0 paired complete cases
    expect(report.receiptCompleteness.baselineReceiptCompletenessPct).toBe(0);
    expect(report.receiptCompleteness.candidateReceiptCompletenessPct).toBe(100);
    expect(report.receiptCompleteness.pairedCompleteEvidenceCases).toBe(0);
    expect(report.receiptCompleteness.pairedCompleteEvidencePct).toBe(0);
    expect(report.receiptCompleteness.asymmetricReceiptGapPct).toBe(100);

    // 3. Delivery effectiveness is insufficient_evidence (NOT +100pp improved!)
    expect(report.deliveryMetrics.pairedCompleteCases).toBe(0);
    expect(report.deliveryMetrics.netGainPct).toBeNull();
    expect(report.deliveryMetrics.ci95Pct).toBeNull();
    expect(report.deliveryMetrics.evidenceSufficient).toBe(false);
    expect(report.deliveryMetrics.status).toBe("insufficient_evidence");
    expect(report.netGainPct).toBeNull();
    expect(report.verdict).toBe("insufficient_evidence");
    expect(report.releaseRecommendation).toBe("hold_insufficient_evidence");
  });

  test("unseen blind holdout edge cases: mixed unlabeled/open_new/clarify false-resume denominator, partial asymmetric missing receipts, and unmasked selection regression", () => {
    // Blind A: 50 resume labeled + 5 resume unlabeled + 10 open_new (1 false resume = 10%, not 1/65) + 5 clarify
    const blindACases: BlindHoldoutCase[] = [
      ...Array.from({ length: 50 }, (_, i) => ({
        taskId: `ba-res-${i}`,
        clusterId: `ba-c-${i}`,
        subgroup: "resume",
        capturedAtMs: TRAIN_CUTOFF + 30_000 + i,
        acceptedTargets: ["slot-a"],
        expectedAction: "resume" as const,
        baseline: makeExec("slot-a"),
        candidate: makeExec("slot-a"),
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        taskId: `ba-unlab-${i}`,
        clusterId: `ba-u-${i}`,
        subgroup: "resume",
        capturedAtMs: TRAIN_CUTOFF + 31_000 + i,
        acceptedTargets: null,
        expectedAction: "resume" as const,
        baseline: makeExec("slot-a"),
        candidate: makeExec("slot-a"),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        taskId: `ba-new-${i}`,
        clusterId: `ba-n-${i}`,
        subgroup: "fresh",
        capturedAtMs: TRAIN_CUTOFF + 32_000 + i,
        acceptedTargets: [] as string[],
        expectedAction: "open_new" as const,
        baseline: makeExec(null, { action: "open_new", top5Targets: [] }),
        candidate:
          i === 0
            ? makeExec("slot-wrong", { action: "resume_cold", top5Targets: ["slot-wrong"] })
            : makeExec(null, { action: "open_new", top5Targets: [] }),
      })),
      ...Array.from({ length: 5 }, (_, i) => ({
        taskId: `ba-clar-${i}`,
        clusterId: `ba-cl-${i}`,
        subgroup: "ambiguous",
        capturedAtMs: TRAIN_CUTOFF + 33_000 + i,
        acceptedTargets: [] as string[],
        expectedAction: "clarify" as const,
        baseline: makeExec(null, { action: "clarify", top5Targets: [] }),
        candidate: makeExec(null, { action: "clarify", top5Targets: [] }),
      })),
    ];
    const blindAReport = evaluateBlindHoldout(
      buildDataset(blindACases, { datasetId: "blind-a-mixed", datasetKind: "calibration_holdout" }),
    );
    expect(blindAReport.totalCases).toBe(70);
    expect(blindAReport.labeledCases).toBe(65);
    expect(blindAReport.unlabeledCases).toBe(5);
    expect(blindAReport.openNewLabeledCases).toBe(10);
    expect(blindAReport.candidateFalseResumeCount).toBe(1);
    expect(blindAReport.candidateFalseResumeRatePct).toBe(10);
    expect(blindAReport.guardrailFailures).toContain("false_resume_above_3");

    // Blind B: 50% baseline missing receipts (below 70% threshold) with tied selection -> insufficient_evidence
    const blindBCases: BlindHoldoutCase[] = Array.from({ length: 120 }, (_, i) => ({
      taskId: `bb-${i}`,
      clusterId: `bb-c-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 40_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-a", { nativeDeliveryVerified: i < 60 ? null : true }),
      candidate: makeExec("slot-a", { nativeDeliveryVerified: true }),
    }));
    const blindBReport = evaluateBlindHoldout(buildDataset(blindBCases, { datasetId: "blind-b-partial-rcpt" }));
    expect(blindBReport.selectionMetrics.status).toBe("tied");
    expect(blindBReport.receiptCompleteness.baselineReceiptCompletenessPct).toBe(50);
    expect(blindBReport.receiptCompleteness.pairedCompleteEvidencePct).toBe(50);
    expect(blindBReport.deliveryMetrics.status).toBe("insufficient_evidence");
    expect(blindBReport.verdict).toBe("insufficient_evidence");

    // Blind C: Candidate provably regresses on window selection while baseline receipt is missing -> MUST still report regressed!
    const blindCCases: BlindHoldoutCase[] = Array.from({ length: 120 }, (_, i) => ({
      taskId: `bc-${i}`,
      clusterId: `bc-c-${i}`,
      subgroup: "core",
      capturedAtMs: TRAIN_CUTOFF + 50_000 + i,
      acceptedTargets: ["slot-a"],
      expectedAction: "resume",
      baseline: makeExec("slot-a", { nativeDeliveryVerified: null }),
      candidate: makeExec("slot-wrong", { nativeDeliveryVerified: true, userReassigned: true }),
    }));
    const blindCReport = evaluateBlindHoldout(buildDataset(blindCCases, { datasetId: "blind-c-unmasked-reg" }));
    expect(blindCReport.selectionMetrics.baselineAccuracyPct).toBe(100);
    expect(blindCReport.selectionMetrics.candidateAccuracyPct).toBe(0);
    expect(blindCReport.selectionMetrics.status).toBe("regressed");
    expect(blindCReport.deliveryMetrics.status).toBe("insufficient_evidence");
    expect(blindCReport.verdict).toBe("regressed");
    expect(blindCReport.releaseRecommendation).toBe("reject_rollback");
    // Top-level paired first-pass counts stay consistent with pairedCompleteCases = 0
    expect(blindCReport.baselineFirstPassCount).toBe(0);
    expect(blindCReport.candidateFirstPassCount).toBe(0);
  });

  test("Harness 4.0 alignment: four-way conservation, addedWrong/noAdded gate, Top-3 & askCovered, engine+account joint hit, decoupled receipt/acceptance, latency, and internal bug fixes", () => {
    const cases: BlindHoldoutCase[] = [
      // 1. Resume case: base clarifies (covered in top3), cand hits with matching engine+account -> gain=1
      {
        taskId: "h40-1",
        clusterId: "u-1",
        subgroup: "core",
        capturedAtMs: TRAIN_CUTOFF + 1000,
        acceptedTargets: ["slot-a"],
        expectedAction: "resume",
        expectedEngine: "codex",
        expectedAccount: "acct-1",
        baseline: makeExec(null, {
          action: "clarify",
          top3Targets: ["slot-b", "slot-a", "slot-c"],
          engine: "codex",
          account: "acct-1",
          measuredDurationMs: 1200,
        }),
        candidate: makeExec("slot-a", {
          action: "resume_hot",
          top3Targets: ["slot-a", "slot-b", "slot-c"],
          engine: "codex",
          account: "acct-1",
          measuredDurationMs: 900,
        }),
      },
      // 2. Resume case: base clarifies, cand picks right target id BUT wrong engine -> counts as wrong (addedWrong=1, wrongEngine=1)
      {
        taskId: "h40-2",
        clusterId: "u-2",
        subgroup: "core",
        capturedAtMs: TRAIN_CUTOFF + 2000,
        acceptedTargets: ["slot-a"],
        expectedAction: "resume",
        expectedEngine: "codex",
        expectedAccount: "acct-1",
        baseline: makeExec(null, {
          action: "clarify",
          top3Targets: ["slot-a"],
          engine: "codex",
          account: "acct-1",
          measuredDurationMs: 1000,
        }),
        candidate: makeExec("slot-a", {
          action: "resume_hot",
          top3Targets: ["slot-a"],
          engine: "cc",
          account: "acct-1",
          measuredDurationMs: 800,
        }),
      },
      // 3. Open-new case: candidate action="open_new" with stray non-null selectedTarget -> MUST NOT count as hit (counts as open)
      {
        taskId: "h40-3",
        clusterId: "u-3",
        subgroup: "core",
        capturedAtMs: TRAIN_CUTOFF + 3000,
        acceptedTargets: [],
        expectedAction: "open_new",
        baseline: makeExec(null, { action: "open_new", top3Targets: [], measuredDurationMs: 1000 }),
        candidate: makeExec("slot-stray", { action: "open_new", top3Targets: [], measuredDurationMs: 1000 }),
      },
      // 4. Native delivery verified = false MUST NOT count as receipt verified, while independentAcceptancePassed=true is tracked separately
      {
        taskId: "h40-4",
        clusterId: "u-4",
        subgroup: "core",
        capturedAtMs: TRAIN_CUTOFF + 4000,
        acceptedTargets: ["slot-a"],
        expectedAction: "resume",
        baseline: makeExec("slot-a", { nativeDeliveryVerified: false, independentAcceptancePassed: true }),
        candidate: makeExec("slot-a", { nativeDeliveryVerified: true, independentAcceptancePassed: true }),
      },
      // 5. Non-dispatched clarify allows null delivery/acceptance fields without marking missing evidence
      {
        taskId: "h40-5",
        clusterId: "u-5",
        subgroup: "core",
        capturedAtMs: TRAIN_CUTOFF + 5000,
        acceptedTargets: [],
        expectedAction: "clarify",
        baseline: makeExec(null, {
          action: "clarify",
          nativeDeliveryVerified: null,
          priorConstraintsInherited: null,
          independentAcceptancePassed: null,
        }),
        candidate: makeExec(null, {
          action: "clarify",
          nativeDeliveryVerified: null,
          priorConstraintsInherited: null,
          independentAcceptancePassed: null,
        }),
      },
    ];

    const report = evaluateBlindHoldout(
      buildDataset(cases, { datasetId: "h40-align-v1", datasetKind: "calibration_holdout" }),
      { guardrails: { minClusters: 2, requireNoAddedErrors: true } },
    );

    // Four-way conservation invariant: hit + wrong + open + ask === n
    const baseOut = report.routingOutcomes.baseline;
    const candOut = report.routingOutcomes.candidate;
    expect(baseOut.hit + baseOut.wrong + baseOut.open + baseOut.ask).toBe(baseOut.n);
    expect(candOut.hit + candOut.wrong + candOut.open + candOut.ask).toBe(candOut.n);
    expect(baseOut.n).toBe(5);
    expect(baseOut.askCovered).toBe(2); // h40-1 & h40-2 clarifies covered target in top3
    expect(candOut.wrongEngineCount).toBe(1); // h40-2
    expect(candOut.wrong).toBe(1); // h40-2
    expect(candOut.open).toBe(1); // h40-3 stray selectedTarget on open_new
    expect(report.routingOutcomes.delta.addedWrong).toBe(1);
    expect(report.routingOutcomes.delta.addedOpen).toBe(1);
    expect(report.routingOutcomes.delta.noAdded).toBe(false);
    expect(report.guardrailFailures.some(f => f.startsWith("added_errors_nonzero:"))).toBe(true);

    // Receipt verified === true vs reported !== null (h40-4 baseline has false -> reported=5, verified=4)
    expect(report.receiptCompleteness.baselineReceiptReportedCases).toBe(5);
    expect(report.receiptCompleteness.baselineReceiptVerifiedCases).toBe(4);
    expect(report.receiptCompleteness.candidateReceiptVerifiedCases).toBe(5);

    // Non-dispatched clarify (h40-5) with null evidence does NOT inflate missingEvidenceCases
    expect(report.missingEvidenceCases).toBe(0);
    // Decoupled independent acceptance counts all 4 non-null acceptance pairs (h40-1..4)
    expect(report.acceptanceMetrics.pairedEvaluatedCases).toBe(4);
    expect(report.acceptanceMetrics.candidatePassedCount).toBe(4);

    // Latency summary decoupled in costSummary (3 pairs measured: 3200ms -> 2700ms = 500ms saved)
    expect(report.costSummary.measuredLatencyPairs).toBe(3);
    expect(report.costSummary.savedDurationMs).toBe(500);
  });
});
