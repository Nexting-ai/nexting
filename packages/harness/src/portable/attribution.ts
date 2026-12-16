// Pure zero-I/O earliest-fault attribution engine across scheduler nodes 01-08.
// Enforces "silence is not endorsement" and traces cascading defects back to the earliest provable origin node.

import type { ConsentGateDecision, EvolutionConsentTier } from "./consent.js";

export const ATTRIBUTION_SCHEMA_VERSION = "attr-v1" as const;

export type AttributionNodeId =
  | "N01_PERCEPTION"
  | "N02_SNAPSHOT"
  | "N03_INTENT"
  | "N04_PLANNING"
  | "N05_ROUTING"
  | "N06_DISPATCH"
  | "N07_SUPERVISION"
  | "N08_ACCEPTANCE"
  | "USER_SCOPE_CHANGE"
  | "EXTERNAL_CONSTRAINT"
  | "UNLABELED_SILENCE"
  | "UNDETERMINED";

export type AttributionConfidence = "deterministic" | "high" | "insufficient_evidence";

export type FeedbackPersistence = "none" | "once" | "remember_project";

export type FeedbackReasonCategory =
  | "none"
  | "wrong_session"
  | "wrong_engine"
  | "quota_or_speed"
  | "requirement_changed"
  | "quality_issue"
  | "other";

export type UserExplicitFeedback = Readonly<{
  kind:
    | "none"
    | "explicit_positive"
    | "switch_session"
    | "open_new_instead"
    | "switch_engine"
    | "rework";
  persistence: FeedbackPersistence;
  reasonCategory: FeedbackReasonCategory;
  preferredSlotId?: string | null;
  rejectedSlotId?: string | null;
  recordedAtMs?: number;
}>;

export type StageEvidenceRef = Readonly<{
  node: AttributionNodeId;
  refId: string;
  digest: string;
}>;

export type PerceptionEvidence = Readonly<{
  refId: string;
  digest: string;
  missedEligibleSession?: boolean;
  staleAvailabilityMisreport?: boolean;
  quotaReadoutMismatch?: boolean;
}>;

export type SnapshotEvidence = Readonly<{
  refId: string;
  digest: string;
  compressionDroppedKeyContext?: boolean;
  badDeduplication?: boolean;
  ambiguousFileMisattributed?: boolean;
}>;

export type IntentEvidence = Readonly<{
  refId: string;
  digest: string;
  hardConstraintMissed?: boolean;
  unclarifiedFatalAmbiguity?: boolean;
  intentNature?: "rework" | "new_requirement" | "constraint_update" | "question" | "cancel";
}>;

export type PlanningEvidence = Readonly<{
  refId: string;
  digest: string;
  invalidDecomposition?: boolean;
  unhandledFileConflict?: boolean;
  excessiveReplanLoop?: boolean;
}>;

export type RoutingEvidence = Readonly<{
  refId: string;
  digest: string;
  policyVersion: string;
  hasExplicitTarget: boolean;
  hardConstraintViolated?: boolean;
  selectedSlotId: string | null;
  expectedSlotIds?: readonly string[];
  action: "resume_hot" | "resume_cold" | "open_new" | "clarify" | "refuse";
  expectedAction?: "resume" | "open_new" | "clarify" | "refuse";
  expectedTargetInCandidatePool?: boolean;
}>;

export type DispatchEvidenceBundle = Readonly<{
  refId: string;
  digest: string;
  receiptVerified: boolean | null;
  /** Optional actual native recipient recorded by N06 delivery verification. */
  actualRecipientSlotId?: string | null;
  nativeRecipientMismatch?: boolean;
  duplicateDelivery?: boolean;
  handoffConstraintLost?: boolean;
}>;

export type SupervisionEvidence = Readonly<{
  refId: string;
  digest: string;
  unsafeRetryWithoutCheck?: boolean;
  cancelLeakResidualSend?: boolean;
  falseStallDuringWaitingUser?: boolean;
  budgetCapBreach?: boolean;
}>;

export type AcceptanceEvidence = Readonly<{
  refId: string;
  digest: string;
  verdict: "passed" | "failed" | "unverified";
  reportedSuccessWithoutEvidence?: boolean;
  usageReconcileDriftOver5Pct?: boolean;
  missedRequirementGap?: boolean;
}>;

export type IndependentBlindLabel = Readonly<{
  verdict: "correct" | "incorrect" | "ambiguous";
  earliestFaultHint?: AttributionNodeId;
}>;

export type DecisionAuditBundle = Readonly<{
  attributionId: string;
  dispatchId: string;
  capturedAtMs: number;
  perception?: PerceptionEvidence | null;
  snapshot?: SnapshotEvidence | null;
  intent?: IntentEvidence | null;
  planning?: PlanningEvidence | null;
  routing?: RoutingEvidence | null;
  dispatch?: DispatchEvidenceBundle | null;
  supervision?: SupervisionEvidence | null;
  acceptance?: AcceptanceEvidence | null;
  userFeedback?: UserExplicitFeedback | null;
  independentLabel?: IndependentBlindLabel | null;
}>;

export type LearningAdmissionDecision = Readonly<{
  eligibleForTrackA: boolean;
  eligibleForTrackB: boolean;
  blockedReasons: readonly string[];
}>;

export type NodeAttributionReport = Readonly<{
  schemaVersion: typeof ATTRIBUTION_SCHEMA_VERSION;
  attributionId: string;
  dispatchId: string;
  capturedAtMs: number;
  consentTierAtCapture: EvolutionConsentTier;
  earliestFaultNode: AttributionNodeId;
  faultCode: string;
  confidence: AttributionConfidence;
  evidenceRefs: readonly StageEvidenceRef[];
  missingEvidenceNodes: readonly AttributionNodeId[];
  learningAdmission: LearningAdmissionDecision;
  /** Optional isolation tags attached by local stores so per-account clear preserves other accounts. */
  accountScopeId?: string;
  scopeKey?: string;
}>;

export type UpstreamHandoffNotice = Readonly<{
  targetNode: AttributionNodeId;
  attributionId: string;
  dispatchId: string;
  faultCode: string;
  confidence: AttributionConfidence;
  actionRequired: string;
  evidenceRefs: readonly StageEvidenceRef[];
}>;

function collectEvidenceRefs(bundle: DecisionAuditBundle): readonly StageEvidenceRef[] {
  const refs: StageEvidenceRef[] = [];
  if (bundle.perception) refs.push(Object.freeze({ node: "N01_PERCEPTION", refId: bundle.perception.refId, digest: bundle.perception.digest }));
  if (bundle.snapshot) refs.push(Object.freeze({ node: "N02_SNAPSHOT", refId: bundle.snapshot.refId, digest: bundle.snapshot.digest }));
  if (bundle.intent) refs.push(Object.freeze({ node: "N03_INTENT", refId: bundle.intent.refId, digest: bundle.intent.digest }));
  if (bundle.planning) refs.push(Object.freeze({ node: "N04_PLANNING", refId: bundle.planning.refId, digest: bundle.planning.digest }));
  if (bundle.routing) refs.push(Object.freeze({ node: "N05_ROUTING", refId: bundle.routing.refId, digest: bundle.routing.digest }));
  if (bundle.dispatch) refs.push(Object.freeze({ node: "N06_DISPATCH", refId: bundle.dispatch.refId, digest: bundle.dispatch.digest }));
  if (bundle.supervision) refs.push(Object.freeze({ node: "N07_SUPERVISION", refId: bundle.supervision.refId, digest: bundle.supervision.digest }));
  if (bundle.acceptance) refs.push(Object.freeze({ node: "N08_ACCEPTANCE", refId: bundle.acceptance.refId, digest: bundle.acceptance.digest }));
  return Object.freeze(refs);
}

function buildLearningAdmission(
  earliestFaultNode: AttributionNodeId,
  bundle: DecisionAuditBundle,
  consentGate: ConsentGateDecision,
): LearningAdmissionDecision {
  const blocked: string[] = [];
  if (!consentGate.allowed) blocked.push(`consent:${consentGate.reasonCode}`);

  const fb = bundle.userFeedback ?? null;
  const receiptVerified = bundle.dispatch?.receiptVerified === true;

  // Track A: local project session-ranking preference (only N05 non-hard-constraint corrections with remember_project + verified receipt).
  const trackABlocked: string[] = [...blocked];
  if (earliestFaultNode !== "N05_ROUTING") trackABlocked.push(`fault_node_not_n05:${earliestFaultNode}`);
  if (bundle.routing?.hasExplicitTarget || bundle.routing?.hardConstraintViolated) {
    trackABlocked.push("hard_constraint_not_learnable");
  }
  if (!fb || fb.kind === "none") trackABlocked.push("silence_not_positive");
  else if (fb.persistence !== "remember_project") trackABlocked.push(`persistence_not_remember:${fb.persistence}`);
  if (fb?.reasonCategory === "quota_or_speed") trackABlocked.push("external_constraint_excluded");
  if (fb?.reasonCategory === "requirement_changed") trackABlocked.push("user_scope_change_excluded");
  if (!receiptVerified) trackABlocked.push("receipt_unverified");

  const eligibleForTrackA = trackABlocked.length === 0;

  // Track B: controlled checklist/deterministic-check recipe candidates (only N04/N07/N08 verified defects).
  const trackBEligibleNode =
    earliestFaultNode === "N04_PLANNING" ||
    earliestFaultNode === "N07_SUPERVISION" ||
    earliestFaultNode === "N08_ACCEPTANCE";
  const trackBBlocked: string[] = [...blocked];
  if (!trackBEligibleNode) trackBBlocked.push(`fault_node_not_track_b:${earliestFaultNode}`);
  if (!receiptVerified && earliestFaultNode !== "N04_PLANNING") trackBBlocked.push("receipt_unverified");
  const eligibleForTrackB = trackBBlocked.length === 0;

  const uniqueReasons = Object.freeze([...new Set(eligibleForTrackA || eligibleForTrackB ? [] : [...trackABlocked])]);
  return Object.freeze({
    eligibleForTrackA,
    eligibleForTrackB,
    blockedReasons: uniqueReasons,
  });
}

function hasDispatchRecipientMismatch(bundle: DecisionAuditBundle): boolean {
  if (bundle.dispatch?.nativeRecipientMismatch === true) return true;
  const selected = bundle.routing?.selectedSlotId ?? null;
  const actual = bundle.dispatch?.actualRecipientSlotId ?? null;
  return selected !== null && actual !== null && selected !== actual;
}

function isRoutingActionMismatch(routing: RoutingEvidence): { faultCode: string } | null {
  if (routing.hardConstraintViolated) return { faultCode: "N05_HARD_CONSTRAINT_VIOLATION" };
  if (routing.expectedAction === "open_new" && (routing.action === "resume_hot" || routing.action === "resume_cold")) {
    return { faultCode: "N05_FALSE_RESUME" };
  }
  if (routing.expectedAction === "resume" && routing.action === "open_new") {
    return { faultCode: "N05_FALSE_NEW_SESSION" };
  }
  if (routing.expectedAction === "clarify" && routing.action !== "clarify") {
    return { faultCode: "N05_SENT_WITHOUT_CLARIFY" };
  }
  if (routing.expectedAction === "refuse" && routing.action !== "refuse") {
    return { faultCode: "N05_FAILED_TO_REFUSE" };
  }
  if (
    routing.expectedSlotIds &&
    routing.expectedSlotIds.length > 0 &&
    routing.selectedSlotId !== null &&
    !routing.expectedSlotIds.includes(routing.selectedSlotId)
  ) {
    return { faultCode: "N05_WRONG_SESSION_RANK" };
  }
  return null;
}

/**
 * Deterministically attributes an audit bundle to the earliest provable fault node (N01..N08),
 * or classifies it as USER_SCOPE_CHANGE, EXTERNAL_CONSTRAINT, UNLABELED_SILENCE, or UNDETERMINED.
 */
export function attributeEarliestFault(
  bundle: DecisionAuditBundle,
  consentGate: ConsentGateDecision,
): NodeAttributionReport {
  const refs = collectEvidenceRefs(bundle);
  const fb = bundle.userFeedback ?? null;
  const blind = bundle.independentLabel ?? null;

  const finalize = (
    earliestFaultNode: AttributionNodeId,
    faultCode: string,
    confidence: AttributionConfidence,
    missingEvidenceNodes: readonly AttributionNodeId[] = [],
  ): NodeAttributionReport =>
    Object.freeze({
      schemaVersion: ATTRIBUTION_SCHEMA_VERSION,
      attributionId: bundle.attributionId,
      dispatchId: bundle.dispatchId,
      capturedAtMs: bundle.capturedAtMs,
      consentTierAtCapture: consentGate.effectiveTier,
      earliestFaultNode,
      faultCode,
      confidence,
      evidenceRefs: refs,
      missingEvidenceNodes: Object.freeze([...missingEvidenceNodes]),
      learningAdmission: buildLearningAdmission(earliestFaultNode, bundle, consentGate),
    });

  // 1. Non-system branches: user changed requirements or external quota/speed constraint.
  if (fb?.reasonCategory === "requirement_changed" || bundle.intent?.intentNature === "new_requirement") {
    return finalize("USER_SCOPE_CHANGE", "USER_REQUIREMENT_CHANGED", "deterministic");
  }
  if (fb?.reasonCategory === "quota_or_speed") {
    return finalize("EXTERNAL_CONSTRAINT", "EXTERNAL_QUOTA_OR_LATENCY", "deterministic");
  }

  // 2. Causal earliest-fault walk from N01 through N08.
  // Checking upstream stages first ensures a downstream symptom (e.g. N05 picking wrong session
  // because N02 dropped a file during compression) is attributed to its true origin, not N05.
  if (bundle.perception?.missedEligibleSession) {
    return finalize("N01_PERCEPTION", "N01_SESSION_MISSED", "deterministic");
  }
  if (bundle.perception?.staleAvailabilityMisreport) {
    return finalize("N01_PERCEPTION", "N01_STALE_AVAILABILITY", "deterministic");
  }
  if (bundle.perception?.quotaReadoutMismatch) {
    return finalize("N01_PERCEPTION", "N01_QUOTA_MISMATCH", "deterministic");
  }

  if (bundle.snapshot?.compressionDroppedKeyContext) {
    return finalize("N02_SNAPSHOT", "N02_COMPRESSION_DROPPED_CONSTRAINT", "deterministic");
  }
  if (bundle.snapshot?.badDeduplication) {
    return finalize("N02_SNAPSHOT", "N02_BAD_DEDUP", "deterministic");
  }
  if (bundle.snapshot?.ambiguousFileMisattributed) {
    return finalize("N02_SNAPSHOT", "N02_AMBIGUOUS_FILE_MISATTRIBUTED", "deterministic");
  }

  if (bundle.intent?.hardConstraintMissed) {
    return finalize("N03_INTENT", "N03_HARD_CONSTRAINT_MISSED", "deterministic");
  }
  if (bundle.intent?.unclarifiedFatalAmbiguity) {
    return finalize("N03_INTENT", "N03_UNCLARIFIED_AMBIGUITY", "deterministic");
  }

  if (bundle.planning?.invalidDecomposition) {
    return finalize("N04_PLANNING", "N04_INVALID_SPLIT", "deterministic");
  }
  if (bundle.planning?.unhandledFileConflict) {
    return finalize("N04_PLANNING", "N04_FILE_CONFLICT_UNHANDLED", "deterministic");
  }
  if (bundle.planning?.excessiveReplanLoop) {
    return finalize("N04_PLANNING", "N04_EXCESSIVE_REPLAN", "deterministic");
  }

  // N05 routing checks: require deterministic routing mismatch first, then verify N06 recipient/receipt
  // evidence BEFORE inferring an N05 fault from downstream user feedback (so a delivery mismatch where
  // N05 selected A, N06 delivered to B, and the user switched back to A is always attributed to N06).
  if (bundle.routing) {
    const mismatch = isRoutingActionMismatch(bundle.routing);
    if (mismatch) {
      return finalize("N05_ROUTING", mismatch.faultCode, "deterministic");
    }
  }

  if (hasDispatchRecipientMismatch(bundle)) {
    return finalize("N06_DISPATCH", "N06_NATIVE_RECIPIENT_MISMATCH", "deterministic");
  }

  if (bundle.routing) {
    if (
      (fb?.kind === "switch_session" || fb?.kind === "open_new_instead" || fb?.kind === "switch_engine") &&
      (fb.reasonCategory === "wrong_session" || fb.reasonCategory === "wrong_engine")
    ) {
      if (bundle.dispatch === undefined || bundle.dispatch === null || bundle.dispatch.receiptVerified !== true) {
        return finalize("UNDETERMINED", "MISSING_DISPATCH_RECEIPT", "insufficient_evidence", ["N06_DISPATCH"]);
      }
      if (
        fb.kind === "switch_session" &&
        fb.preferredSlotId != null &&
        bundle.routing.selectedSlotId !== null &&
        fb.preferredSlotId === bundle.routing.selectedSlotId
      ) {
        // Routing already selected the exact target the user switched to; do not blame N05 without recipient mismatch proof.
        return finalize("UNDETERMINED", "SELECTED_MATCHES_PREFERRED_UNVERIFIED_RECIPIENT", "insufficient_evidence", [
          "N06_DISPATCH",
        ]);
      }
      if (bundle.routing.expectedTargetInCandidatePool === false) {
        // Target was missing from candidate pool without N01/N02 flags: evidence gap upstream.
        return finalize("UNDETERMINED", "UPSTREAM_CANDIDATE_GAP", "insufficient_evidence", ["N01_PERCEPTION", "N02_SNAPSHOT"]);
      }
      const code =
        fb.kind === "open_new_instead"
          ? "N05_FALSE_RESUME"
          : fb.reasonCategory === "wrong_engine"
            ? "N05_WRONG_ENGINE_RANK"
            : "N05_WRONG_SESSION_RANK";
      return finalize("N05_ROUTING", code, "high");
    }
  }

  if (bundle.dispatch?.duplicateDelivery) {
    return finalize("N06_DISPATCH", "N06_DUPLICATE_DELIVERY", "deterministic");
  }
  if (bundle.dispatch?.handoffConstraintLost) {
    return finalize("N06_DISPATCH", "N06_HANDOFF_LOSS", "deterministic");
  }

  if (bundle.supervision?.unsafeRetryWithoutCheck) {
    return finalize("N07_SUPERVISION", "N07_UNSAFE_RETRY", "deterministic");
  }
  if (bundle.supervision?.cancelLeakResidualSend) {
    return finalize("N07_SUPERVISION", "N07_CANCEL_LEAK", "deterministic");
  }
  if (bundle.supervision?.falseStallDuringWaitingUser) {
    return finalize("N07_SUPERVISION", "N07_FALSE_STALL_TIMEOUT", "deterministic");
  }
  if (bundle.supervision?.budgetCapBreach) {
    return finalize("N07_SUPERVISION", "N07_BUDGET_CAP_BREACH", "deterministic");
  }

  if (bundle.acceptance?.reportedSuccessWithoutEvidence) {
    return finalize("N08_ACCEPTANCE", "N08_SUCCESS_WITHOUT_EVIDENCE", "deterministic");
  }
  if (bundle.acceptance?.usageReconcileDriftOver5Pct) {
    return finalize("N08_ACCEPTANCE", "N08_USAGE_RECONCILE_DRIFT", "deterministic");
  }
  if (bundle.acceptance?.missedRequirementGap) {
    return finalize("N08_ACCEPTANCE", "N08_MISSED_REQUIREMENT_GAP", "deterministic");
  }

  // 3. Missing evidence checks when a failure or correction is signaled without identifiable root cause.
  const hasNegativeSignal =
    blind?.verdict === "incorrect" ||
    bundle.acceptance?.verdict === "failed" ||
    fb?.kind === "rework" ||
    fb?.kind === "switch_session" ||
    fb?.kind === "open_new_instead" ||
    fb?.kind === "switch_engine";

  if (hasNegativeSignal) {
    const missing: AttributionNodeId[] = [];
    if (!bundle.routing) missing.push("N05_ROUTING");
    if (!bundle.dispatch || bundle.dispatch.receiptVerified === null) missing.push("N06_DISPATCH");
    if (!bundle.acceptance || bundle.acceptance.verdict === "unverified") missing.push("N08_ACCEPTANCE");
    if (blind?.earliestFaultHint && missing.length === 0) {
      return finalize(blind.earliestFaultHint, `${blind.earliestFaultHint}_BLIND_ATTRIBUTED`, "high");
    }
    return finalize(
      "UNDETERMINED",
      "INSUFFICIENT_CAUSAL_EVIDENCE",
      "insufficient_evidence",
      missing.length > 0 ? missing : ["N02_SNAPSHOT", "N05_ROUTING", "N06_DISPATCH"],
    );
  }

  // 4. Silence is NEVER endorsement: no explicit feedback and no independent blind verdict => UNLABELED_SILENCE.
  const hasExplicitPositive = fb?.kind === "explicit_positive" || blind?.verdict === "correct";
  if (!hasExplicitPositive) {
    if (bundle.dispatch && bundle.dispatch.receiptVerified === null) {
      return finalize("UNDETERMINED", "MISSING_DISPATCH_RECEIPT", "insufficient_evidence", ["N06_DISPATCH"]);
    }
    return finalize("UNLABELED_SILENCE", "SILENCE_NOT_ENDORSEMENT", "deterministic");
  }

  // Verified positive outcome without any upstream fault: still verify receipt before reporting clean.
  if (!bundle.dispatch || bundle.dispatch.receiptVerified !== true) {
    return finalize("UNDETERMINED", "POSITIVE_WITHOUT_VERIFIED_RECEIPT", "insufficient_evidence", ["N06_DISPATCH"]);
  }
  return finalize("N08_ACCEPTANCE", "VERIFIED_NO_FAULT", "deterministic");
}

const NODE_ACTION_HINTS: Readonly<Record<AttributionNodeId, string>> = Object.freeze({
  N01_PERCEPTION: "Inspect adapter session discovery, availability freshness, and quota readers.",
  N02_SNAPSHOT: "Audit snapshot compression fidelity, deduplication, and ambiguous file attribution.",
  N03_INTENT: "Review hard-constraint extraction and ambiguity clarification triggers.",
  N04_PLANNING: "Review task decomposition, file-conflict detection, and replanning limits.",
  N05_ROUTING: "Review candidate ranking weights, resume-vs-fresh rules, and eligible local preferences.",
  N06_DISPATCH: "Audit native recipient verification, handoff preservation, and single-delivery guarantees.",
  N07_SUPERVISION: "Audit reconnect receipt reconciliation, cancel cleanup, watchdog, and budget stops.",
  N08_ACCEPTANCE: "Audit independent verification evidence gates and vendor usage reconciliation.",
  USER_SCOPE_CHANGE: "User changed scope or added a new requirement; do not penalize scheduler.",
  EXTERNAL_CONSTRAINT: "External quota or latency constraint; separate from ranking quality.",
  UNLABELED_SILENCE: "No explicit feedback or independent blind label; exclude from positive counts.",
  UNDETERMINED: "Insufficient upstream evidence; collect missing node digests before attributing.",
});

export function routeAttributionToUpstreamNode(report: NodeAttributionReport): UpstreamHandoffNotice {
  return Object.freeze({
    targetNode: report.earliestFaultNode,
    attributionId: report.attributionId,
    dispatchId: report.dispatchId,
    faultCode: report.faultCode,
    confidence: report.confidence,
    actionRequired: NODE_ACTION_HINTS[report.earliestFaultNode],
    evidenceRefs: report.evidenceRefs,
  });
}
