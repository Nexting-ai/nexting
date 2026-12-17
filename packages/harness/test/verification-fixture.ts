import {
  InMemoryDispatchOperationStore, InMemoryTaskBudgetLedger, computeExpected1xAnd8xFromRaw,
  createStatefulOriginSink, executeBridgeDispatchWithBudget, serializeCanonicalAcceptancePlanDigestInput,
  sha256Utf8Hex, type AcceptanceStepSpec, type DispatchDecisionPacketV2, type ExecutionPlanV2,
  type HostAuthContext, type PortableReservationAttribution, type PortableTokenReceipt, type TrustedPlanRecordV2,
  type VendorUsageReadingV2, type VerificationRuntimeV2,
} from "../src/index.js";

export const host: HostAuthContext = { userId: "owner", accountScope: null, projectKey: "sample",
  defaultComputerId: "desk", authorizedComputerIds: ["desk"], authorizedEngines: ["cc", "codex"],
  currentAuthorizationRevision: 1, currentLearningRevocationVersion: 0, learningConsentMode: "off" };
export const raw = { uncachedInput: 20, cacheRead: 100, cacheWrite: 10, output: 50, reasoning: 10,
  reasoningIncludedInOutput: false, dedupStrategy: "raw_event" } as const;

type Options = { constrained?: boolean; ceiling?: number; sameEngineReviewSession?: string };
export function fixture(id = "task", goal = "Read the report", queue = false, options: Options = {}) {
  const constraints = options.constrained ? { hardConstraints: ["禁止联网"], forbiddenActions: ["联网"] }
    : { hardConstraints: [], forbiddenActions: [] };
  const budget = new InMemoryTaskBudgetLedger({ now: () => 20 });
  budget.configureTask(id, 3000);
  const pair = { stepId: "step", operationId: "worker" };
  const spec: AcceptanceStepSpec = { ...pair, participantId: "worker", role: "worker", matterRevision: 1,
    requiredForAcceptance: true, acceptanceCriteria: ["has answer"], touchScope: [], readOnly: true,
    requiresIndependentReview: true, requiresHeterogeneousReviewer: !options.sameEngineReviewSession, minIndependentJudgments: 1,
    excludeReviewerEngines: [], requiredEvidenceKinds: ["independent_reviewer_agent"], budget1xTokens: 1000 };
  const constraint = { ...pair, ...constraints, accountScope: null, workspaceDir: "/sample", budget1xTokens: 1000, excludeEngines: [] };
  const common = { planId: "plan-" + id, matterId: id, matterRevision: 1, plannerEngineUsed: "cc" as const,
    plannerBudget1xTokens: 400, planBudgetCeilingTokens: options.ceiling ?? 3000, expectedUsageParticipants: ["planner:cc", "worker", "reviewer"],
    requirements: { goal, acceptanceCriteria: ["done", "has answer"], ...constraints } };
  const fields = { ...common, planTopology: "single_with_review" as const, planRequiresIndependentReview: true,
    expectedExecutionParticipants: ["worker"], acceptanceSteps: [spec], stepExecutionConstraints: [constraint] };
  const digest = serializeCanonicalAcceptancePlanDigestInput(fields);
  if (!digest.ok) throw Error(digest.reason);
  const trusted: TrustedPlanRecordV2 = { ...fields, planKind: "executable", issuedBy04Planner: true,
    acceptancePlanDigest: sha256Utf8Hex(digest.canonicalJson), frozenAt: 20 };
  const store = new InMemoryDispatchOperationStore(budget, { plans: [trusted], now: () => 25 });
  const packet: DispatchDecisionPacketV2 = {
    operationId: pair.operationId, taskId: id, userRequestId: id, dispatchId: "attempt", snapshotDigest: sha256Utf8Hex(id),
    expectedBudgetGeneration: 1, authorizationRevision: 1, policyVersion: "current", decidedAt: 24, decisionKind: "dispatch_now",
    allowQueueMatchedBusy: queue, stepContract: { ...spec, ...constraint, planId: common.planId, matterId: id,
      index: 1, act: "read", kind: "research", size: "S", brief: "Read report",
      clarified: true, requiresConfirmBeforeSideEffect: false, allowQueueMatchedBusy: queue, expectedAuthorizationRevision: 1,
      expectedBudgetGeneration: 1, approvalGrant: null, approvalAttestation: null, requiresPledge: false, inputs: [] },
    selectedTarget: { accountScope: null, computerId: "desk", engine: "codex", model: null,
      sessionId: queue ? "native" : null, action: queue ? "resume_hot" : "open_new" },
    requestedTarget: { accountScope: null, computerId: "desk", engine: "codex", sessionId: queue ? "native" : null,
      pinLevel: "engine", lockConstraints: { pinEngine: true, pinComputer: true, pinSession: false },
      allowEngineFallback: false, allowCrossComputer: false, defaultComputerId: "desk" },
    candidates: [], costEstimate: { budget1xTokens: 1000, billing8xTokens: null },
    sourceEvidenceContract: { historyRequired: false }, handoffMode: "delta_only", reason: "selected",
  };
  const readings: VendorUsageReadingV2[] = [];
  function bill(kind: "planner_call" | "independent_review" | "bridge_dispatch" | "brief_summary", key: string, at: number) {
    const bridge = kind === "bridge_dispatch", review = kind === "independent_review", planner = kind === "planner_call";
    const a: PortableReservationAttribution = { engine: bridge || (review && options.sameEngineReviewSession) ? "codex" : "cc", participantId: key,
      category: bridge ? "execution" : review ? "verification" : "scheduler",
      phaseTag: bridge ? "dispatch" : review ? "review" : planner ? "plan" : "handoff",
      stepId: planner ? "plan" : review ? "review" : pair.stepId, nativeSessionId: bridge ? "native" : review && options.sameEngineReviewSession || "session-" + key };
    const invocationId = bridge ? packet.dispatchId : "call-" + key;
    if (!bridge) {
      const r = budget.reserveBudget(id, key, kind, invocationId, 400, 1, a, at);
      if (!r.allowed) throw Error(r.reason);
      const adm = budget.admitModelCall(id, key, kind, invocationId, r.reservationId, 1, a, at);
      if (!adm.admitted) throw Error(adm.reason);
    }
    const event = budget.listEvents(id).find(e => e.type === "budget.send_admitted" && e.invocationId === invocationId);
    if (event?.type !== "budget.send_admitted") throw Error("missing_admission");
    const { expected1x, expected8x } = computeExpected1xAnd8xFromRaw(a.engine, raw);
    const receipt: PortableTokenReceipt = { ...a, taskId: id, operationId: key, invocationId,
      reservationId: event.reservationId, dispatchAdmittedSeq: event.seq, budgetGeneration: 1, callKind: kind,
      receiptId: key, at: at + 2, nativeUsageRef: "usage-" + key, rawUsage: raw, tokens: expected1x };
    if (budget.settleBudget(receipt).settledAs !== "active") throw Error("unsettled");
    readings.push({ ...a, operationId: key, readingId: key, nativeUsageRef: receipt.nativeUsageRef, status: "ok",
      rawUsage: raw, vendorBudget1xTokens: expected1x, vendorBilling8xTokens: expected8x, measuredAt: at + 3 });
    return receipt;
  }
  const plan: ExecutionPlanV2 = { ...common, planKind: "executable", acceptancePlanDigest: trusted.acceptancePlanDigest,
    expectedExecutionParticipants: ["worker"], acceptanceSteps: [spec], topology: "single_with_review", title: goal,
    workOrder: { goal, deliverable: "answer", scope: [], askWhen: [], done: ["done"] }, aggregationMode: "single_summary",
    requiresIndependentReview: true, steps: [packet.stepContract], reworkCount: 0,
    stopConditions: { maxRedo: 1, maxBudgetTokens: common.planBudgetCeilingTokens, stopOnScopeViolation: true },
    plannerReceipts: [bill("planner_call", "planner:cc", 21)] };
  return { plan, packet, trusted, store, budget, bill, readings };
}

export async function scenario(id?: string, goal?: string, options: Options = {}) {
  const f = fixture(id, goal, false, options);
  const { packet, budget, store, bill, readings, trusted, plan } = f;
  const delivery = await executeBridgeDispatchWithBudget({ operationStore: store, budget, decision: packet,
    now: 25, intent: { allowQueueMatchedBusy: false }, hostAuth: host,
    handoff: { mode: "delta_only", evidence: { evidenceStatus: "not_applicable_open_new_no_prior_history" } },
    transportDeliver: async payload => ({ outcomeKind: "transport_ack", operationId: payload.operationId,
      dispatchId: payload.dispatchId, transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: null,
      nativeComputerId: "desk", nativeEngine: "codex", nativeSessionId: "native", deliveryId: "delivery", nativeTurnId: "turn" }),
  });
  if (delivery.status !== "confirmed") throw Error(JSON.stringify(delivery));
  bill("bridge_dispatch", "worker", 25);
  const review = bill("independent_review", "reviewer", 28);
  const binding = { operationId: packet.operationId, stepId: "step", dispatchId: packet.dispatchId, matterRevision: 1 };
  const reviewer = { reviewOperationId: "reviewer", reviewStepId: "review", reviewReceiptId: "reviewer",
    reviewerParticipantId: "reviewer", reviewerEngine: options.sameEngineReviewSession ? "codex" as const : "cc" as const };
  const text = "answer for " + packet.taskId, sha = sha256Utf8Hex(text);
  const sink = createStatefulOriginSink({ plans: [trusted], now: () => 32 });
  const runtime: VerificationRuntimeV2 = { originSessionKey: "origin", reportSink: sink, budgetEvents: budget.listEvents(packet.taskId),
    vendorUsageReadings: readings, deliveries: [delivery], executions: [{ ...binding, participantId: "worker", engine: "codex",
      computerId: "desk", sessionId: "native", nativeTurnId: "turn", dispatchedAt: 25, nativeExecutedAt: 26,
      terminalStatus: "success", outputContentSha256: sha, replyText: text, artifactRefs: [], changedFiles: [],
      ledgerReceiptIds: ["worker"], interventions: [] }],
    independentChecks: [{ ...binding, ...reviewer, checkerKind: "independent_reviewer_agent", checkId: "check",
      reviewerNativeTurnId: "review-turn", reviewedExecutionTurnId: "turn", executionReceiptId: "worker",
      checkedArtifactSha256s: [sha], coveredCriteria: plan.workOrder.done.concat("has answer"), passed: true, findings: [] }],
    reviewExecutions: [{ ...reviewer, reviewedAt: 29, sessionId: review.nativeSessionId!, nativeTurnId: "review-turn",
      reviewedArtifactSha256s: [sha] }] };
  return { ...f, runtime, sink };
}
