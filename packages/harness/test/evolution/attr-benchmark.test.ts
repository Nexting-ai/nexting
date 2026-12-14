// Automated benchmark verification for Node 09 ATTR-1.0 (40 synthetic earliest-fault cases)
// and decisions.ts operational vs learning silence-isolation contract.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  attributeEarliestFault,
  decisionRecords,
  extractDecisionLearningSignal,
  filterExplicitLearningDecisions,
  isSilenceUnlabeled,
  routeAttributionToUpstreamNode,
  type AttributionNodeId,
  type ConsentGateDecision,
  type DecisionAuditBundle,
  type LedgerEvent,
} from "../../src/index.js";

type AttrCase = {
  id: string;
  group: "single_node" | "domino_cascade" | "non_fault_and_silence";
  expectedNode: AttributionNodeId;
  expectedFaultCode: string;
  expectedMissingNodes?: AttributionNodeId[];
  bundle: DecisionAuditBundle;
};

type AttrFixture = {
  suiteId: string;
  thresholds: {
    minTop1AccuracyPct: number;
    maxUpstreamMisattributedToN05Pct: number;
    requiredSilenceAndUndeterminedFidelityPct: number;
  };
  cases: AttrCase[];
};

const FIXTURE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "fixtures",
  "evolution",
  "attr-1.0.json",
);

const ALLOWED_LOCAL_GATE: ConsentGateDecision = Object.freeze({
  allowed: true,
  effectiveTier: "local_only",
  reasonCode: "allowed",
  detail: "Consented for local learning",
});

describe("Node 09 ATTR-1.0 (40-case earliest-fault benchmark) & silence isolation", () => {
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as AttrFixture;

  test("fixture contains exactly 40 cases covering all 8 nodes, domino cascades, and silence/undetermined checks", () => {
    expect(fixture.suiteId).toBe("ATTR-1.0");
    expect(fixture.cases.length).toBe(40);
    expect(fixture.cases.filter(c => c.group === "single_node").length).toBe(24);
    expect(fixture.cases.filter(c => c.group === "domino_cascade").length).toBe(8);
    expect(fixture.cases.filter(c => c.group === "non_fault_and_silence").length).toBe(8);
  });

  test("meets all Node 09 benchmark thresholds: >=90% Top-1, <=5% upstream blamed on N05, 100% silence & undetermined fidelity", () => {
    let correct = 0;
    let upstreamTotal = 0;
    let upstreamBlamedOnN05 = 0;
    let silenceOrUndeterminedTotal = 0;
    let silenceOrUndeterminedCorrect = 0;

    for (const item of fixture.cases) {
      const report = attributeEarliestFault(item.bundle, ALLOWED_LOCAL_GATE);
      const notice = routeAttributionToUpstreamNode(report);
      expect(notice.targetNode).toBe(report.earliestFaultNode);
      expect(notice.actionRequired.length).toBeGreaterThan(10);

      if (report.earliestFaultNode === item.expectedNode && report.faultCode === item.expectedFaultCode) {
        correct += 1;
      }

      if (["N01_PERCEPTION", "N02_SNAPSHOT", "N03_INTENT", "N04_PLANNING"].includes(item.expectedNode)) {
        upstreamTotal += 1;
        if (report.earliestFaultNode === "N05_ROUTING") upstreamBlamedOnN05 += 1;
      }

      if (item.expectedNode === "UNLABELED_SILENCE" || item.expectedNode === "UNDETERMINED") {
        silenceOrUndeterminedTotal += 1;
        const missingOk =
          !item.expectedMissingNodes ||
          item.expectedMissingNodes.every(n => report.missingEvidenceNodes.includes(n));
        if (
          report.earliestFaultNode === item.expectedNode &&
          missingOk &&
          report.learningAdmission.eligibleForTrackA === false &&
          report.learningAdmission.eligibleForTrackB === false
        ) {
          silenceOrUndeterminedCorrect += 1;
        }
      }
    }

    const top1AccuracyPct = (correct / fixture.cases.length) * 100;
    const upstreamToN05Pct = (upstreamBlamedOnN05 / upstreamTotal) * 100;
    const silenceAndUndeterminedPct = (silenceOrUndeterminedCorrect / silenceOrUndeterminedTotal) * 100;

    expect(top1AccuracyPct).toBeGreaterThanOrEqual(fixture.thresholds.minTop1AccuracyPct);
    expect(top1AccuracyPct).toBe(100);
    expect(upstreamToN05Pct).toBeLessThanOrEqual(fixture.thresholds.maxUpstreamMisattributedToN05Pct);
    expect(upstreamToN05Pct).toBe(0);
    expect(silenceAndUndeterminedPct).toBe(fixture.thresholds.requiredSilenceAndUndeterminedFidelityPct);
  });

  test("decisions.ts strictly isolates operational outcome='kept' from learningSignal='unlabeled_silence'", () => {
    const events: LedgerEvent[] = [
      // Task 1: finishes cleanly with NO rating (silence) -> operational kept, learning unlabeled_silence
      { seq: 1, at: 1000, type: "work.created", id: "w-silent", text: "Fix build" },
      { seq: 2, at: 1001, type: "work.decided", id: "w-silent", engine: "codex", by: "rule", why: "matched files" },
      { seq: 3, at: 1010, type: "work.done", id: "w-silent" },
      // Task 2: finishes cleanly WITH explicit thumbs up -> explicit_positive
      { seq: 4, at: 2000, type: "work.created", id: "w-up", text: "Add tests" },
      { seq: 5, at: 2001, type: "work.decided", id: "w-up", engine: "cc", by: "rule", why: "matched folder" },
      { seq: 6, at: 2010, type: "work.done", id: "w-up" },
      { seq: 7, at: 2015, type: "work.rated", id: "w-up", rating: "up" },
      // Task 3: finishes cleanly WITH explicit thumbs down -> explicit_correction
      { seq: 8, at: 3000, type: "work.created", id: "w-down", text: "Fix css" },
      { seq: 9, at: 3001, type: "work.decided", id: "w-down", engine: "codex", by: "rule", why: "matched folder" },
      { seq: 10, at: 3010, type: "work.done", id: "w-down" },
      { seq: 11, at: 3015, type: "work.rated", id: "w-down", rating: "down", want: "cc" },
    ];

    const records = decisionRecords(events);
    const silent = records.find(r => r.workId === "w-silent")!;
    const up = records.find(r => r.workId === "w-up")!;
    const down = records.find(r => r.workId === "w-down")!;

    // Operational backward compatibility preserved
    expect(silent.outcome).toBe("kept");
    // Learning signal strictly rejects silence as endorsement
    expect(silent.learningSignal).toBe("unlabeled_silence");
    expect(isSilenceUnlabeled(silent)).toBe(true);
    expect(extractDecisionLearningSignal(silent)).toBe("unlabeled_silence");

    expect(up.learningSignal).toBe("explicit_positive");
    expect(down.learningSignal).toBe("explicit_correction");

    const explicitOnly = filterExplicitLearningDecisions(records);
    expect(explicitOnly.map(r => r.workId)).toEqual(["w-up", "w-down"]);
  });
});
