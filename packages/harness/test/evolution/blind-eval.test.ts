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
    expect(report.candidateFalseResumeRatePct).toBeLessThanOrEqual(3);
    expect(report.candidateUserCorrectionRatePct).toBeLessThanOrEqual(5);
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
    expect(md).toContain("Separate Cost Summary");
  });
});
