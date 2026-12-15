import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createAdmissionConsumer } from "../../bridge/cc-bridge/src/admission-consumer.js";
import intentFixture from "./fixtures/planning-intent.json";
import {
  DispatchDecisionEngine, SessionSnapshotStore, SessionSnapshotStoreV2, planDeterministicExecutionV2, buildBridgeAdmissionPrecondition,
  verifyBridgeAdmissionPrecondition, decideDispatchV2, executeDispatchV2, TaskBudgetController,
  InMemoryHandoffOperationStore, InMemoryTaskBudgetLedger, InMemoryDispatchOperationStore,
  serializeCanonicalAcceptancePlanDigestInput, sha256Utf8Hex, createStatefulOriginSink, verifiedHandoffAck,
  executeBridgeDispatchWithBudget, mapPlanTo08Input, evaluate08Acceptance, computeExpected1xAnd8xFromRaw,
  type DispatchDecisionPacketV2, type ExecutionPlanV2,
  type PortableReservationAttribution, type PortableTokenReceipt, type VendorUsageReadingV2,
  type VerificationRuntimeV2, type TrustedPlanRecordV2, type HandoffDeliveryReceiptV2,
} from "../src/index.js";
import { host, raw } from "./verification-fixture.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const engines = ["codex", "cc"] as const;
const caps = { schedulerEngines: engines, deliverableEngines: engines, snapshotEngines: engines, supportsTurnEndBrief: () => true };
const goal = "核对退款申请 refunds 报告";
const intent = { ...intentFixture, rawText: goal, goal, deliverable: goal, acceptanceCriteria: ["退款金额为 42"],
  explicitCollaboration: { requiresIndependentReview: true, requiresHeterogeneousReviewer: true } };
const taskId = "refund-audit", workspaceDir = "/sample", limit = 100000;
const ref = { accountScope: null, computerId: "desk", engine: "cc", sessionId: "source" } as const;
const now = 1800000000000;
async function prepare(queue = false) {
  const root = mkdtempSync(join(tmpdir(), "five-node-"));
  roots.push(root);
  const recordPath = join(root, "source.jsonl");
  writeFileSync(recordPath, [
    { type: "user", timestamp: now, cwd: workspaceDir, message: { content: goal + "\n禁止联网" } },
    { type: "assistant", timestamp: now, cwd: workspaceDir, message: { stop_reason: "end_turn",
      usage: { input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 1 } } } },
  ].map(r => JSON.stringify(r) + "\n").join(""));
  const index = new SessionSnapshotStoreV2({ dbPath: join(root, "index.sqlite"), now: () => now });
  try {
    const live = { ref, pidAlive: true, observedAt: now, state: "idle" as const };
    const card = await index.ingest(ref, { recordPath, live });
    if (!card || card.readStatus === "unreadable") throw Error("missing source");
    expect(card.constraintsHead).toContain("禁止联网");
    const snapshot = index.enumerateAuthorizedSnapshots(host);
    expect(snapshot.modelCallsUsed).toBe(0);
    const local = new TaskBudgetController({ now: () => now });
    local.configureTask(taskId, limit);
    const context: Parameters<typeof planDeterministicExecutionV2>[1] = { taskId, hostAuth: host, engineCapabilities: caps,
      availablePlannerEngines: engines.map(engine => ({ engine, healthy: true, authStatus: "ok" })),
      activePledges: [], reworkCount: 0, maxRedoLimit: 2, budget: local };
    const request = { ...intent, hardConstraints: [...intent.hardConstraints, ...card.constraintsHead] };
    const planned = planDeterministicExecutionV2(request, context, now, { workspaceDir, executionEngines: queue ? ["cc", "codex"] : engines });
    const [owner, reviewer] = planned.steps;
    expect(owner.touchScope).toEqual(["(read-only)"]);
    const worker = { ...owner, touchScope: [] };
    expect(planned.topology).toBe("single_with_review");
    expect(Object.isFrozen(planned.acceptanceSteps[0])).toBe(true);
    const pre = buildBridgeAdmissionPrecondition(owner, planned);
    expect(verifyBridgeAdmissionPrecondition(pre, host, now, true)).toBe(true);
    expect(verifyBridgeAdmissionPrecondition(pre, { ...host, currentAuthorizationRevision: 2 }, now, true)).toBe(false);
    const input: Parameters<typeof decideDispatchV2>[0] = { taskId, userRequestId: request.userRequestId,
      operationId: worker.operationId, hostAuth: host, snapshot, now, stepContract: worker, engineCapabilities: caps,
      intent: { pinnedEngine: worker.pinnedEngine, allowEngineFallback: false, ...(queue && { pinnedSessionId: ref.sessionId }) }, routingPolicy: "shadow", modelCalibrations: {},
      computers: [{ computerId: "desk", online: true, deliverableEngines: engines }],
      quotas: engines.map(engine => ({ engine, computerId: "desk", accountScope: null, readStatus: "fresh",
        pressureLevel: "ok", displayOnly: false, eligibleForAllocation: true, tightestRemainingPct: 90, resetsAtMs: null, observedAt: now, source: "native" })),
      budgetView: local.readonlyView(taskId), contextHandoff: { reliability: "self_contained" } };
    const route = decideDispatchV2(input).packet;
    expect(route.selectedTarget, route.reason + JSON.stringify(route.refusal)).toMatchObject(queue ? { action: "resume_hot", engine: "cc" } : { action: "open_new", engine: "codex" });
    expect(decideDispatchV2({ ...input, budgetView: { ...input.budgetView, remainingTokens: 0 } }).packet.refusal?.status).toBe("budget_exceeded");
    const related = { ...input, stepContract: { ...worker, pinnedEngine: ref.engine }, intent: { pinnedEngine: ref.engine, allowEngineFallback: false } };
    expect(decideDispatchV2(related).packet.selectedTarget?.sessionId).toBe(ref.sessionId);
    expect(decideDispatchV2({ ...related, stepContract: { ...related.stepContract, brief: "分析天文望远镜光学像差", act: "天文" } })
      .packet.selectedTarget?.sessionId).toBeNull();
    const snapshotDigest = snapshot.snapshotDigest;
    const evidenceResult = index.getEvidenceSlice(host, ref, { accountScope: null }, snapshotDigest, host.currentAuthorizationRevision);
    if (evidenceResult.status !== "ok") throw Error(evidenceResult.status);
    const evidence = { evidenceStatus: "from_source_snapshot" as const, sourceRef: ref,
      sourceConstraintsHeadCount: card.constraintsHead.length, sourceTotalConstraintsCount: card.totalConstraintsCount, evidenceResult };
    const sourceEvidenceContract = { historyRequired: true as const, frozenSourceSnapshotDigest: snapshotDigest,
      frozenSourceCards: [{ ...card, constraintsHeadCount: card.constraintsHead.length, snapshotDigest }] };
    const trustedRecord = { snapshotDigest, sourceRef: ref, authorizationRevision: snapshot.authorizationRevision,
      totalConstraintsCount: card.totalConstraintsCount, itemHashes: [...card.protectedHeadManifest, ...card.protectedTailManifest].map(m => m.sha256) };
    return { planned, worker, reviewer, local, root, request, context, route, related, pre, evidence, sourceEvidenceContract, trustedRecord };
  } finally { index.close(); }
}

async function run(options: { queue?: boolean; unknown?: boolean; failed?: boolean; stamp?: boolean; mismatch?: boolean } = {}) {
  const f = await prepare(options.queue);
  const { planned, worker, reviewer, local, root, route } = f;
  const budget = new InMemoryTaskBudgetLedger({ now: () => now });
  budget.configureTask(taskId, limit);
  // 04 models a reviewer as a step. 08 accounts for that same operation as an
  // independent review, separate from the worker's physical dispatch.
  const budget1xTokens = route.costEstimate.budget1xTokens;
  const spec = { ...planned.acceptanceSteps[0], touchScope: worker.touchScope, requiresHeterogeneousReviewer: true, budget1xTokens };
  const step = { ...worker, accountScope: null, budget1xTokens, expectedBudgetGeneration: 1,
    allowQueueMatchedBusy: false, approvalAttestation: null };
  const { stepId, operationId, participantId, matterRevision } = worker;
  const planner = "planner:" + planned.plannerEngineUsed;
  const common = { planId: planned.planId, matterId: planned.matterId, matterRevision,
    plannerEngineUsed: planned.plannerEngineUsed, plannerBudget1xTokens: 400, planBudgetCeilingTokens: limit,
    expectedUsageParticipants: [planner, participantId, reviewer.participantId],
    expectedExecutionParticipants: [participantId], acceptanceSteps: [spec] };
  const fields = { ...common, planTopology: "single_with_review" as const, planRequiresIndependentReview: true,
    requirements: { goal, acceptanceCriteria: worker.acceptanceCriteria, hardConstraints: worker.hardConstraints,
      forbiddenActions: worker.forbiddenActions }, stepExecutionConstraints: [{ operationId, stepId, budget1xTokens,
        accountScope: null, workspaceDir, pinnedEngine: worker.pinnedEngine, excludeEngines: worker.excludeEngines }] };
  const digest = serializeCanonicalAcceptancePlanDigestInput(fields);
  if (!digest.ok) throw Error(digest.reason);
  const trusted: TrustedPlanRecordV2 = { ...fields, planKind: "executable", issuedBy04Planner: true,
    acceptancePlanDigest: sha256Utf8Hex(digest.canonicalJson), frozenAt: now };
  const store = new InMemoryDispatchOperationStore(budget, { plans: [trusted], now: () => now + 5 });
  const handoffStore = new InMemoryHandoffOperationStore(() => host);
  const consume = createAdmissionConsumer(root);
  const handoff = { mode: "delta_only", evidence: f.evidence } as const;
  const live = { trustedRecord: f.trustedRecord, hostAuth: host, handoff };
  let writes = 0;
  let decision: Parameters<typeof executeDispatchV2>[0]["decision"] = route;
  if (options.queue) {
    const { related, pre } = f;
    const busy = { ...related, intent: { ...related.intent, pinnedSessionId: ref.sessionId, allowQueueMatchedBusy: true },
      snapshot: { ...related.snapshot, cards: related.snapshot.cards.map(c => c.readStatus === "unreadable" ? c : ({ ...c, lifecycle: "working" as const })) } };
    const queued = decideDispatchV2(busy).packet;
    expect(queued.decisionKind).toBe("enqueue");
    expect(verifyBridgeAdmissionPrecondition(pre, host, now, false)).toBe(false);
    const engine = new DispatchDecisionEngine({ budget: local, snapshots: new SessionSnapshotStore() });
    const result = await engine.dispatchStepDecisionV2({ ...live, decision: queued, operationStore: handoffStore,
      transportDeliver: async () => { writes++; throw Error("write while busy"); } });
    expect(result.status).toBe("queued");
    expect(writes).toBe(0);
    expect(local.readonlyView(taskId).reservedTokens).toBe(0);
    const proof = { previousDispatchId: queued.dispatchId, queueOwner: "local_session_queue" as const,
      queueTicket: result.receipt!.queueTicket! };
    expect(route.decisionKind).toBe("dispatch_now");
    expect(route.selectedTarget).toEqual(queued.selectedTarget);
    const refreshed = { ...route, candidates: queued.candidates };
    const next = await handoffStore.reReserveOnDequeue(ref, refreshed, local, proof, live);
    if (!next.ok) throw Error(next.reason);
    expect((await handoffStore.reReserveOnDequeue(ref, refreshed, local, proof, live)).ok).toBe(false);
    decision = next.decision;
  }
  const packet: DispatchDecisionPacketV2 = { ...route, dispatchId: decision.dispatchId, stepContract: step, expectedBudgetGeneration: 1,
    requestedTarget: { ...route.requestedTarget, lockConstraints: { pinEngine: true, pinSession: !!options.queue, pinComputer: !!options.queue } },
    allowQueueMatchedBusy: false, sourceEvidenceContract: f.sourceEvidenceContract };
  const readings: VendorUsageReadingV2[] = [];
  const receipts: HandoffDeliveryReceiptV2[] = [];
  const dispatch = () => executeBridgeDispatchWithBudget({ budget, operationStore: store, decision: packet,
    now: now + 5, hostAuth: host, intent: { allowQueueMatchedBusy: false }, handoff, transportDeliver: async payload => {
      const native = await executeDispatchV2({ ...live, decision, budget: local, operationStore: handoffStore,
        transportDeliver: async (message, gate) => {
          const claim = { accountScope: null, operationId, dispatchId: message.dispatchId, reservationId: message.reservationId,
            dispatchAdmittedSeq: message.dispatchAdmittedSeq, budgetGeneration: 1, grantId: null };
          let commit: (() => boolean) | undefined;
          const idle = () => payload.admissionPrecondition.idleOnly && verifyBridgeAdmissionPrecondition(f.pre, host, now + 5, true) && message.decoratedPrompt.includes("禁止联网") &&
            message.handoffPacket.mode === "delta_only" && message.decoratedPrompt.split("id=").length === 2;
          const admitted = gate(idle, undefined, fn => { commit = fn; });
          if (!admitted || !consume(claim) || !commit?.() || consume(claim))
            throw Error("admission failed");
          writes++;
          return { operationId, dispatchId: message.dispatchId, deliveryId: "delivery", transportStatus: "acked",
            nativeAccountScopePresent: true, nativeAccountScope: null, nativeEngine: worker.pinnedEngine,
            nativeComputerId: options.mismatch ? "other" : "desk", nativeSessionId: message.target.sessionId ?? "native", nativeTurnId: "turn" };
        } });
      receipts.push(native);
      return verifiedHandoffAck(payload, native);
    } });
  function bill(kind: "bridge_dispatch" | "planner_call" | "independent_review", at: number) {
    const bridge = kind === "bridge_dispatch", review = kind === "independent_review";
    const op = bridge ? operationId : review ? reviewer.operationId : planner;
    const invocationId = bridge ? packet.dispatchId : "call-" + op;
    const a: PortableReservationAttribution = { stepId: bridge ? stepId : review ? reviewer.stepId : "plan",
      engine: review ? reviewer.pinnedEngine! : bridge ? worker.pinnedEngine! : "codex", participantId: bridge ? participantId : review ? reviewer.participantId : planner,
      category: bridge ? "execution" : review ? "verification" : "scheduler", phaseTag: bridge ? "dispatch" : review ? "review" : "plan",
      nativeSessionId: bridge ? receipts[0].nativeDelivered!.sessionId : "session-" + op };
    if (!bridge) {
      const r = budget.reserveBudget(taskId, op, kind, invocationId, 400, 1, a, at);
      if (!r.allowed || !budget.admitModelCall(taskId, op, kind, invocationId, r.reservationId, 1, a, at).admitted)
        throw Error("model admission");
    }
    const admission = budget.listEvents(taskId).find(e => e.type === "budget.send_admitted" && e.invocationId === invocationId);
    if (admission?.type !== "budget.send_admitted") throw Error("no admission");
    const { expected1x, expected8x } = computeExpected1xAnd8xFromRaw(a.engine, raw);
    const usage = bridge && options.unknown ? { rawUsage: null, tokens: null, nativeUsageRef: null, usageIncomplete: true as const }
      : { rawUsage: raw, tokens: expected1x, nativeUsageRef: "usage-" + op };
    let receipt: PortableTokenReceipt = { ...a, ...usage, taskId, operationId: op, invocationId, callKind: kind, receiptId: op,
      budgetGeneration: 1, at: at + 2, reservationId: admission.reservationId, dispatchAdmittedSeq: admission.seq };
    if (bridge) {
      const native = receipts[0];
      const charge = { ...receipt, reservationId: native.reservationId, dispatchAdmittedSeq: native.dispatchAdmittedSeq };
      expect(local.settleBudget(charge).settledAs).toBe("active");
      const event = local.listEvents(taskId).find(e => e.type === "budget.receipt");
      if (event?.type !== "budget.receipt") throw Error("missing native charge");
      expect(event).toMatchObject({ ...usage, ...a, operationId: op, receiptId: receipt.receiptId,
        reservationId: native.reservationId, dispatchAdmittedSeq: native.dispatchAdmittedSeq });
      // Settle the task ledger from the committed native reading. Only the
      // admission binding belongs to the task ledger.
      receipt = { ...receipt, tokens: event.tokens, rawUsage: event.rawUsage, nativeUsageRef: event.nativeUsageRef,
        ...(event.usageIncomplete && { usageIncomplete: event.usageIncomplete }) };
      expect(local.settleBudget(charge).duplicate).toBe(true);
    }
    expect(budget.settleBudget(receipt).settledAs).toBe("active");
    expect(budget.settleBudget(receipt).duplicate).toBe(true);
    if (usage.tokens !== null) readings.push({ ...a, operationId: op, readingId: op, nativeUsageRef: usage.nativeUsageRef,
      rawUsage: raw, status: "ok", vendorBudget1xTokens: expected1x, vendorBilling8xTokens: expected8x, measuredAt: at + 3 });
    return receipt;
  }
  const plan: ExecutionPlanV2 = { ...planned, ...common, planKind: "executable", topology: "single_with_review",
    acceptancePlanDigest: trusted.acceptancePlanDigest, steps: [step], plannerReceipts: [bill("planner_call", now + 1)] };
  const delivery = await dispatch();
  expect(writes, JSON.stringify({ delivery, receipts })).toBe(1);
  await dispatch();
  expect(writes).toBe(1);
  if (options.mismatch) {
    expect(delivery.status).not.toBe("confirmed");
    expect(receipts[0].identityMismatchAlert.mismatched).toBe(true);
    return;
  }
  expect(delivery.status, JSON.stringify({ delivery, receipts })).toBe("confirmed");
  const charge = bill("bridge_dispatch", now + 5);
  const review = bill("independent_review", now + 8);
  const text = options.failed ? "41" : "42", sha = sha256Utf8Hex(text);
  const artifacts = [{ path: "answer.txt", sha256: sha }];
  const binding = { operationId, stepId, dispatchId: packet.dispatchId, matterRevision };
  const reviewerBinding = { reviewOperationId: reviewer.operationId, reviewStepId: reviewer.stepId, reviewReceiptId: review.receiptId,
    reviewerParticipantId: reviewer.participantId, reviewerEngine: reviewer.pinnedEngine! };
  const sink = createStatefulOriginSink({ plans: [trusted], now: () => now + 12 });
  const native = delivery.nativeDelivered!;
  const check = { ...binding, reviewedExecutionTurnId: native.nativeTurnId!, executionReceiptId: charge.receiptId,
    checkedArtifactSha256s: [sha], checkedArtifactDigests: artifacts, coveredCriteria: worker.acceptanceCriteria, passed: true, findings: [] };
  budget.settleBudget({ taskId, receiptId: "rule", stepId, operationId: "digest", invocationId: "rule:digest",
    participantId: reviewer.participantId, callKind: "deterministic_rule", engine: "deterministic_rule", category: "verification",
    phaseTag: "review", nativeSessionId: null, rawUsage: null, nativeUsageRef: null, tokens: 0, budgetGeneration: 1,
    at: now + 11, dispatchAdmittedSeq: null, reservationId: null });
  const runtime: VerificationRuntimeV2 = { originSessionKey: intent.originSessionKey, reportSink: sink, budgetEvents: budget.listEvents(taskId),
    vendorUsageReadings: readings, deliveries: [delivery], executions: [{ ...binding, participantId, engine: native.engine!,
      computerId: native.computerId!, sessionId: native.sessionId!, nativeTurnId: native.nativeTurnId!, dispatchedAt: now + 5,
      nativeExecutedAt: now + 6, terminalStatus: "success", outputContentSha256: sha, replyText: text,
      artifactRefs: [{ ...artifacts[0], readable: true, rawText: text }], changedFiles: [], ledgerReceiptIds: [charge.receiptId], interventions: [] }],
    independentChecks: [{ ...check, checkerKind: "artifact_digest", checkId: "digest", verifiedDigests: artifacts },
      { ...check, ...reviewerBinding, checkerKind: "independent_reviewer_agent", checkId: "review", passed: text === "42",
        reviewerNativeTurnId: options.stamp ? native.nativeTurnId! : "independent" }],
    reviewExecutions: [{ ...reviewerBinding, reviewedAt: now + 9, sessionId: review.nativeSessionId!,
      nativeTurnId: "independent", reviewedArtifactSha256s: [sha], reviewedArtifactDigests: artifacts }] };
  const input = mapPlanTo08Input(plan, runtime);
  const report = await evaluate08Acceptance(input);
  await evaluate08Acceptance(input);
  expect(sink.snapshot().messages).toHaveLength(1);
  return { ...f, report, budget, text };
}

test("02 → 04 → 05 → 06 → 08 verifies the native turn, charges once and writes once", async () => {
  const result = (await run())!;
  expect(result.report.verdict, JSON.stringify(result.report)).toBe("accepted");
  expect(result.report.costSummary.totalKnownBudgetTokens1x).toBe(300);
});
test("a partial failure returns the failed criterion to 04 with new operations", async () => {
  const f = (await run({ failed: true }))!;
  expect(f.report.verdict).toBe("rejected");
  const p = f.planned;
  const next = planDeterministicExecutionV2({ ...f.request, followUpKind: "rework" }, { ...f.context, reworkCount: 1,
    currentMatter: { matterId: p.matterId, currentRevision: p.matterRevision, activePlanId: p.planId, activeStepIds: p.steps.map(s => s.stepId) },
    reworkTicket: { matterId: p.matterId, fromMatterRevision: p.matterRevision, failedStepIds: [f.worker.stepId],
      failedCriteria: f.worker.acceptanceCriteria, counterexample: f.text, requiresNewOperationIds: true } },
  now + 20, { previousPlan: p, workspaceDir });
  const retry = next.steps.find(s => s.requiredForAcceptance && s.role === "owner")!;
  expect(next.steps[0].cancelledInRevision).toBe(2);
  expect(retry.operationId).not.toBe(f.worker.operationId);
  expect(retry.brief).toContain(f.text);
  expect(next.matterRevision).toBe(2);
});
test("busy matched session queues, idleOnly prevents a write", async () => {
  const result = (await run({ queue: true }))!;
  expect(result.report.verdict, JSON.stringify(result.report)).toBe("accepted");
});
test("wrong native identity and a rubber stamp cannot close the task", async () => {
  await run({ mismatch: true });
  expect((await run({ stamp: true }))!.report.verdict).toBe("rejected");
});
test("unknown usage stays unresolved and cannot be reported as free", async () => {
  const f = (await run({ unknown: true }))!;
  expect(f.report.verdict).toBe("unverified");
  expect(f.report.costSummary.usageIncompleteParticipants).toContain(f.worker.participantId);
  expect(f.budget.readonlyView(taskId)).toMatchObject({ usedTokens: 200, reservedTokens: f.route.costEstimate.budget1xTokens });
});
