import { bridgeReceiptBase } from "./budget.js";
import {
  assertPlanIntegrity, canonicalJsonStringify, plannerReceipt, serializeCanonicalAcceptancePlanDigestInput, stepExecutionConstraint,
  type ExecutionPlanV2 as PlanningPlan, type VerifiedExecutionPlanV2, type HandoffDispatchDecisionPacketV2,
  type VerifiedDispatchDecisionPacketV2, type HostGrantAttestation,
  handoffContentDigest, handoffConstraintLines, portableHandoffLines,
  estimatePortableHandoffPacketTokens, estimatePortableHandoffTextTokens, isPlainDataObject,
  type VerifiedHandoffPayloadInput as HandoffPayloadInput, sameSessionRef, sha256Utf8Hex, snapshotPlainDataStrict, verifyPreparedDeliveryPayload, verifyStepAuthorization7Checks,
  type VerifiedDispatchExecutionInputV2 as DispatchExecutionInputV2, type VerifiedDeliveryReceiptV2 as DeliveryReceiptV2, type VerifiedPreparedDeliveryPayload as PreparedDeliveryPayload,
  type DeliveryReceiptV2 as HandoffReceipt, type VerifiedRawBridgeDeliveryAck,
  type PortableDispatchRejectionCause, type TrustedPlanRecordV2, type HostAuthContext,
} from "./portable/contracts-v2.js";
import { verifyPlanStructurePure } from "./portable/verification-08.js";
import type { OriginReportSinkPort, SingleDeliveryReportV2, VerificationAndDeliveryInputV2 } from "./portable/verification-08.js";

export { InMemoryDispatchOperationStore } from "./budget.js";
type Barrier = Awaited<ReturnType<OriginReportSinkPort["verifyBarrierReady"]>>;
type StoredMessage = { nativeMessageId: string; sentAt: number; reportId: string; reportDigest: string;
  finalVerdict: SingleDeliveryReportV2["verdict"]; originSessionKey: string };
export type OriginSinkState = { plans: TrustedPlanRecordV2[]; messages: StoredMessage[] };
type SinkOptions = {
  plans?: readonly TrustedPlanRecordV2[]; state?: OriginSinkState; now?: () => number;
  barrier?: Barrier["status"] | Barrier; crashAfterWrite?: boolean; doubleWrite?: boolean;
};

export function createStatefulOriginSink(options: SinkOptions = {}) {
  const plans = new Map<string, TrustedPlanRecordV2>();
  const messages = new Map<string, StoredMessage[]>();
  const key = (...parts: (string | number)[]) => JSON.stringify(parts);
  let barrier = options.barrier ?? "all_terminal", crash = options.crashAfterWrite;
  function registerTrustedFrozenPlan(p: TrustedPlanRecordV2) {
    const frozen = snapshotPlainDataStrict(p), k = key(p.planId, p.matterId, p.matterRevision);
    if (!frozen.issuedBy04Planner || plans.has(k)) throw new Error("invalid_or_duplicate_frozen_plan");
    plans.set(k, frozen);
  }
  for (const p of options.state?.plans ?? options.plans ?? []) registerTrustedFrozenPlan(p);
  for (const m of options.state?.messages ?? []) {
    const k = key(m.originSessionKey, m.reportId);
    messages.set(k, [...(messages.get(k) ?? []), snapshotPlainDataStrict(m)]);
  }
  const sink: OriginReportSinkPort = {
    getTrustedFrozenPlan: (id, matter, rev) => plans.get(key(id, matter, rev)) ?? null,
    async verifyBarrierReady() {
      return typeof barrier === "string" ? { ready: barrier !== "pending", status: barrier } : snapshotPlainDataStrict(barrier);
    },
    async writeOriginReportOnce(report) {
      const { originSessionKey, reportId, verdict } = report;
      const k = key(originSessionKey, reportId);
      const old = messages.get(k);
      if (old) return { written: false, nativeMessageId: old[0].nativeMessageId, actualMessageCountForReportId: old.length };
      const reportDigest = sha256Utf8Hex(JSON.stringify(report));
      const batch = Array.from({ length: options.doubleWrite ? 2 : 1 }, (_, n) => ({
        nativeMessageId: sha256Utf8Hex(key(k, n)), originSessionKey, reportId,
        reportDigest, finalVerdict: verdict, sentAt: (options.now ?? Date.now)(),
      }));
      messages.set(k, snapshotPlainDataStrict(batch));
      if (crash) { crash = false; throw new Error("interrupted_after_write"); }
      return { written: true, nativeMessageId: batch[0].nativeMessageId, actualMessageCountForReportId: batch.length };
    },
    async listOriginMessagesByReport(origin, id) { return snapshotPlainDataStrict(messages.get(key(origin, id)) ?? []); },
  };
  return Object.assign(sink, { registerTrustedFrozenPlan,
    setBarrier(value: NonNullable<SinkOptions["barrier"]>) { barrier = value; },
    snapshot: (): OriginSinkState => snapshotPlainDataStrict({ plans: [...plans.values()], messages: [...messages.values()].flat() }),
  });
}

type RoutedStep = Readonly<{
  decision: HandoffDispatchDecisionPacketV2;
  sourceEvidenceContract: VerifiedDispatchDecisionPacketV2["sourceEvidenceContract"];
  approvalAttestation?: HostGrantAttestation;
}>;

/** Bind the original 04 assignments to the 05 estimates. Reviewers keep their
 * own operations and are charged as independent reviews, not bridge sends. */
export function convert04PlanFor08(source: PlanningPlan, hostAuth: HostAuthContext,
  routes: readonly RoutedStep[], reviewBudget1xTokens: number) {
  source = snapshotPlainDataStrict(source);
  assertPlanIntegrity(source, hostAuth);
  const { topology, planId, matterId, matterRevision, workOrder } = source;
  if (topology !== "direct_single" && topology !== "single_with_review" &&
      topology !== "serial_pipeline" && topology !== "parallel_dag") throw Error("not_executable");
  const rule = source.plannerReceipts[0];
  if (!rule || source.plannerReceipts.length !== 1 || !Number.isSafeInteger(rule.at) || rule.at < 0 ||
      canonicalJsonStringify(rule) !== canonicalJsonStringify(plannerReceipt(rule.taskId, planId,
        "deterministic_rule", rule.at, rule.budgetGeneration))) throw Error("invalid_deterministic_planning_receipt");
  const plannerReceipts = [{ ...rule, callKind: "deterministic_rule" as const, invocationId: rule.receiptId }];
  const active = source.steps.filter(s => s.requiredForAcceptance);
  if (!routes.length || routes.length !== active.filter(s => s.role !== "reviewer").length)
    throw Error("missing_dispatch_decision");
  const packets: VerifiedDispatchDecisionPacketV2[] = [];
  const steps = active.map(s => {
    const base = { ...s, accountScope: hostAuth.accountScope, allowQueueMatchedBusy: false,
      expectedBudgetGeneration: rule.budgetGeneration, approvalAttestation: null };
    if (s.role === "reviewer") return { ...base, budget1xTokens: reviewBudget1xTokens };
    const route = routes.find(r => r.decision.operationId === s.operationId);
    if (!route) throw Error("missing_dispatch_decision");
    const { decision: d, sourceEvidenceContract } = route;
    if (d.taskId !== rule.taskId || d.decisionKind !== "dispatch_now" || !d.selectedTarget || d.refusal ||
        d.authorizationRevision !== hostAuth.currentAuthorizationRevision ||
        canonicalJsonStringify(d.stepContract) !== canonicalJsonStringify(s)) throw Error("frozen_step_mismatch");
    const stepContract = { ...base, approvalAttestation: route.approvalAttestation ?? null,
      budget1xTokens: d.costEstimate.budget1xTokens };
    const { pinLevel } = d.requestedTarget;
    const lockConstraints = { pinEngine: pinLevel === "engine" || pinLevel === "session",
      pinSession: pinLevel === "session", pinComputer: pinLevel === "session" || pinLevel === "computer" };
    const { refusal: _refusal, dequeue: _localReservation, ...dispatch } = d;
    packets.push({ ...dispatch, stepContract, sourceEvidenceContract, expectedBudgetGeneration: rule.budgetGeneration,
      allowQueueMatchedBusy: false, requestedTarget: { ...d.requestedTarget, lockConstraints } });
    return stepContract;
  });
  const acceptanceSteps = steps.map(s => ({ ...source.acceptanceSteps[s.index]!, budget1xTokens: s.budget1xTokens }));
  const stepExecutionConstraints = steps.map(stepExecutionConstraint);
  const common = { planId, matterId, matterRevision, planKind: "executable" as const,
    sourcePlanDigest: source.acceptancePlanDigest, acceptanceSteps, expectedExecutionParticipants: source.expectedParticipants,
    expectedUsageParticipants: [rule.participantId, ...source.expectedParticipants], plannerEngineUsed: "deterministic_rule" as const,
    plannerBudget1xTokens: null, planBudgetCeilingTokens: source.stopConditions.maxBudgetTokens };
  const fields = { ...common, planTopology: topology, planRequiresIndependentReview: source.requiresIndependentReview,
    requirements: { goal: workOrder.goal, acceptanceCriteria: [...new Set([...workOrder.done, ...steps.flatMap(s => s.acceptanceCriteria)])],
      hardConstraints: [...new Set(steps.flatMap(s => s.hardConstraints))],
      forbiddenActions: [...new Set(steps.flatMap(s => s.forbiddenActions))] }, stepExecutionConstraints };
  const digest = serializeCanonicalAcceptancePlanDigestInput(fields);
  if (!digest.ok) throw Error(digest.reason);
  const acceptancePlanDigest = sha256Utf8Hex(digest.canonicalJson);
  const trusted: TrustedPlanRecordV2 = { ...fields, issuedBy04Planner: true, frozenAt: rule.at, acceptancePlanDigest };
  const plan: VerifiedExecutionPlanV2 = { ...source, ...common, topology, steps, plannerReceipts, acceptancePlanDigest };
  verifyPlanStructurePure(plan);
  return snapshotPlainDataStrict({ plan, trusted, packets });
}

export type BridgeExecution = DispatchExecutionInputV2 & { now?: number; prepared?: PreparedDeliveryPayload };

function snapshotHandoff(input: HandoffPayloadInput): HandoffPayloadInput {
  if (!isPlainDataObject(input) || !isPlainDataObject(input.evidence)) throw Error("invalid_handoff");
  // Delivery uses the frozen evidence only. A snapshot reader may carry methods and mutable state.
  let evidence = input.evidence;
  if (evidence.evidenceStatus === "from_source_snapshot") {
    const { snapshotPort: _reader, ...snapshot } = evidence;
    evidence = snapshot;
  }
  if (input.mode !== "portable_packet") return snapshotPlainDataStrict({ ...input, evidence });
  const { handoffLifecycle, ...data } = input;
  return Object.freeze({ ...snapshotPlainDataStrict({ ...data, evidence }), handoffLifecycle });
}

function prepareHandoff(p: BridgeExecution["decision"], handoff: HandoffPayloadInput) {
  const step = p.stepContract;
  const constraints = new Set(step.hardConstraints);
  const ev = handoff.evidence;
  if (p.sourceEvidenceContract.historyRequired && ev.evidenceStatus === "from_source_snapshot") {
    const card = p.sourceEvidenceContract.frozenSourceCards.find(c => sameSessionRef(c.ref, ev.sourceRef));
    const protectedIds = new Set(card?.protectedTailManifest.map(m => m.itemId.trim()));
    for (const text of card?.constraintsHead ?? []) constraints.add(text);
    if (ev.evidenceResult.status === "ok") {
      for (const item of ev.evidenceResult.slice.items) if (item.protected || item.kind === "constraint" || item.kind === "negation" || protectedIds.has(item.itemId.trim())) constraints.add(item.text);
    }
  }
  let handoffPacket: PreparedDeliveryPayload["handoffPacket"];
  const body = [step.brief];
  const context = handoffConstraintLines([...constraints], step.forbiddenActions);
  if (handoff.mode === "portable_packet") {
    const { protectedConstraintsAndNegations, sections, ...header } = handoff.portableHandoff;
    const hardConstraints = [...new Set([...sections.hardConstraints, ...protectedConstraintsAndNegations, ...context])];
    const data = { ...header, schemaVersion: "portable-handoff-v2" as const, tokenBudget: header.tokenBudget ?? 12000,
      sections: { ...sections, hardConstraints }, redactions: [],
      fidelity: { truncated: false, omittedItems: [], confidenceBoundary: "Source snapshot", preservesNegations: true as const } };
    handoffPacket = { mode: handoff.mode, handoffId: header.handoffId,
      packet: { ...data, estimatedTokens: estimatePortableHandoffPacketTokens(data) } };
    body.push(...portableHandoffLines(data.sections));
  } else if (handoff.mode === "hot_brief") {
    const briefText = [handoff.briefText, ...context].join("\n");
    handoffPacket = { mode: handoff.mode, briefText, briefTokens: estimatePortableHandoffTextTokens(briefText), preservesNegations: true };
    body.push(briefText);
  } else {
    handoffPacket = { mode: "delta_only", stepBrief: step.brief, hardConstraints: [...constraints], forbiddenActions: step.forbiddenActions };
    body.push(...context);
  }
  return { body, handoffPacket };
}

export async function executeBridgeDispatchWithBudget(input: BridgeExecution): Promise<DeliveryReceiptV2> {
  const { budget, operationStore: store, transportDeliver } = input;
  const handoff = snapshotHandoff(input.handoff);
  const suppliedPayload = snapshotPlainDataStrict(input.prepared ?? null);
  const { decision: p, hostAuth, intent } = snapshotPlainDataStrict({
    decision: input.decision, hostAuth: input.hostAuth, intent: input.intent,
  });
  const now = input.now ?? Date.now(), step = p.stepContract;
  const { taskId, operationId, dispatchId, selectedTarget: target, expectedBudgetGeneration } = p;
  if (!target || p.decisionKind !== "dispatch_now") throw new Error("not_dispatchable");
  const base = bridgeReceiptBase(p, now);
  const fail = (cause: PortableDispatchRejectionCause): DeliveryReceiptV2 => ({ ...base, cause,
    status: cause === "budget_exceeded" ? "budget_exceeded" : cause === "delivery_failed" ? "delivery_uncertain" : "cancelled" });
  if (!Array.isArray(step.hardConstraints) || !Array.isArray(step.forbiddenActions)) return fail("unauthorized_scope");
  const defaults = suppliedPayload ? null : prepareHandoff(p, handoff);
  const grant = step.approvalGrant && store.getTrustedStepGrant(step.approvalGrant.grantId);
  const auth = verifyStepAuthorization7Checks(step, step.approvalGrant, step.approvalAttestation, hostAuth, now, grant);
  if (!auth.ok) return fail(auth.cause);
  const attempt = await store.reserveAttempt(p, intent, hostAuth);
  if (attempt.outcome === "conflict_existing") return attempt.existing;
  if (attempt.outcome !== "reserved") return fail(attempt.outcome === "in_flight" ? "delivery_failed" : "cancelled");
  const reservation = budget.reserveBudget(taskId, operationId, "bridge_dispatch", dispatchId,
    p.costEstimate.budget1xTokens, expectedBudgetGeneration, { stepId: step.stepId, participantId: step.participantId,
      category: "execution", phaseTag: "dispatch", engine: target.engine, nativeSessionId: target.sessionId }, now);
  if (!reservation.allowed) {
    const reason = reservation.reason;
    if (reason === "invalid_attribution") {
      const prior = budget.listEvents(taskId).find(e => e.type === "budget.reserved" &&
        e.callKind === "bridge_dispatch" && e.operationId === operationId && e.invocationId === dispatchId &&
        e.budgetGeneration === expectedBudgetGeneration);
      if (prior?.type === "budget.reserved") budget.releaseReservation(taskId, operationId, prior.reservationId, "refused", now);
    }
    const denied = fail(reason === "invocation_released_or_revoked" || reason === "invalid_call_kind" ? "cancelled" : reason);
    return (await store.commitAttemptResult(dispatchId, operationId, denied)).committed ? denied : fail("delivery_failed");
  }
  const { reservationId } = reservation;
  const banner = "[Next 派来｜id=" + dispatchId + "｜matter=" + step.matterId + "@r" + step.matterRevision + "｜op=" + operationId + "]";
  const prepared = snapshotPlainDataStrict<PreparedDeliveryPayload>(suppliedPayload ?? {
    dispatchId, operationId, userRequestId: p.userRequestId, reservationId, stepContract: step, target,
    budgetAdmissionRequest: { taskId, operationId, callKind: "bridge_dispatch", invocationId: dispatchId,
      dispatchId, reservationId, expectedBudgetGeneration },
    admissionPrecondition: { expectedMatterRevision: step.matterRevision, expectedAuthorizationRevision: p.authorizationRevision,
      expectedReservationId: reservationId, expectedBudgetGeneration, approvalGrant: step.approvalGrant,
      approvalAttestation: step.approvalAttestation, idleOnly: !p.allowQueueMatchedBusy, allowQueueMatchedBusy: p.allowQueueMatchedBusy },
    provenanceBanner: banner, decoratedPrompt: [banner, ...defaults!.body].join("\n"),
    handoffPacket: defaults!.handoffPacket,
    redactionsApplied: [],
  });
  const checked = verifyPreparedDeliveryPayload({ decision: p, hostAuth, handoff, prepared, intent, now,
    trustedStepGrant: grant, trustedPlanRecord: store.getTrustedFrozenPlan(step.planId, step.matterId, step.matterRevision) });
  const lifecycle = handoff.mode === "portable_packet" ? handoff.handoffLifecycle : null;
  const packet = prepared.handoffPacket?.mode === "portable_packet" ? prepared.handoffPacket.packet : null;
  let ready = checked.ok;
  if (ready && packet) {
    try { await lifecycle!.persistPending(packet); }
    catch { ready = false; }
  }
  const admission = ready ? await store.admitAuthorizedBridgeSend({ contract: step, decision: p,
    hostAuth, budget, reservationId, now, admissionPrecondition: prepared.admissionPrecondition })
    : { ok: false as const, cause: "unauthorized_scope" as const };
  if (!admission.ok) {
    budget.releaseReservation(taskId, operationId, reservationId, "refused", now);
    if (ready && packet) await lifecycle!.markCancelled(packet.handoffId, admission.cause, now);
    const denied = { ...fail(admission.cause), reservationId };
    return (await store.commitAttemptResult(dispatchId, operationId, denied)).committed ? denied : fail("delivery_failed");
  }
  const charged = { reservationId, dispatchAdmittedSeq: admission.dispatchAdmittedSeq, admittedBudgetGeneration: admission.budgetGeneration };
  const uncertain = { ...fail("delivery_failed"), ...charged };
  if (admission.outcome !== "admitted_new") return uncertain;
  let receipt: DeliveryReceiptV2 = uncertain;
  try {
    const ack = snapshotPlainDataStrict(await transportDeliver(prepared));
    if (ack.outcomeKind === "transport_ack" && ack.operationId === operationId && ack.dispatchId === dispatchId) {
      if (ack.lateDeliveredAfterCancel) receipt = { ...uncertain, lateDeliveredAfterCancel: true };
      if (ack.queueTicket) await store.registerViolationNativeQueueTicket({ operationId, dispatchId, queueOwner: "bridge_native_queue",
        queueTicket: ack.queueTicket, budget });
      if (ack.transportStatus === "acked" && !ack.queueTicket && ack.nativeAccountScopePresent === true &&
        ack.nativeAccountScope === target.accountScope && ack.nativeComputerId === target.computerId &&
        ack.nativeEngine === target.engine && ack.nativeSessionId?.trim() && ack.deliveryId?.trim() && ack.nativeTurnId?.trim() &&
        (target.action === "open_new" || target.sessionId === ack.nativeSessionId) &&
        (ack.dispatchAdmittedSeq === undefined || ack.dispatchAdmittedSeq === admission.dispatchAdmittedSeq) &&
        (ack.admittedBudgetGeneration === undefined || ack.admittedBudgetGeneration === admission.budgetGeneration)) {
        const ref = { accountScope: target.accountScope, engine: target.engine, computerId: target.computerId, sessionId: ack.nativeSessionId };
        if (target.action === "open_new") {
          store.registerOpenNewNativeSession(operationId, dispatchId, ref, now);
          if (packet) await lifecycle!.registerOpenNewCreatedSession(packet.handoffId, ref);
        }
        let status: DeliveryReceiptV2["twoPhaseHandoffStatus"] = "pending";
        const cancelled = ack.lateDeliveredAfterCancel || (packet &&
          (await store.lookupOperation(operationId, dispatchId, now)).lookupStatus === "cancelled_or_revoked");
        if (packet && cancelled) {
          await lifecycle!.markCancelled(packet.handoffId, "late_delivery", now);
          status = "cancelled";
        } else if (packet && ack.handoffAcceptance) {
          const credential = ack.handoffAcceptance;
          if (credential.handoffId !== packet.handoffId || credential.operationId !== operationId ||
            credential.matterId !== step.matterId || credential.acknowledgedRevision !== step.matterRevision ||
            credential.acceptedWorkspaceDir !== step.workspaceDir || !sameSessionRef(ref, credential.acceptedBy))
            throw Error("wrong_handoff");
          const accepted = await lifecycle!.markAccepted(credential, step.matterRevision, false);
          status = accepted.accepted ? "accepted" : "rejected";
        }
        receipt = { ...base, ...charged, status: "confirmed", cause: null, nativeDelivered: {
          accountScopePresent: true, accountScope: target.accountScope, computerId: target.computerId, engine: target.engine,
          sessionId: ack.nativeSessionId, deliveryId: ack.deliveryId, nativeTurnId: ack.nativeTurnId },
          ...(cancelled && { lateDeliveredAfterCancel: true }),
          handoffTelemetry: { ...base.handoffTelemetry, injectedTokens: packet?.estimatedTokens ??
            (prepared.handoffPacket.mode === "hot_brief" ? prepared.handoffPacket.briefTokens : 0),
            truncated: packet?.fidelity.truncated ?? false, omittedItems: packet?.fidelity.omittedItems ?? [],
            redactionCount: prepared.redactionsApplied.length },
          ...(packet && { handoffId: packet.handoffId, twoPhaseHandoffStatus: status,
            handoffAcceptance: status === "accepted" ? ack.handoffAcceptance : null }) };
      }
    }
  } catch { /* Keep the uncertain receipt, including any late delivery indication. */ }
  const committed = await store.commitAttemptResult(dispatchId, operationId, receipt);
  if (committed.committed) return receipt;
  return committed.recordedLateFactAfterCancel || receipt.lateDeliveredAfterCancel
    ? { ...uncertain, lateDeliveredAfterCancel: true } : uncertain;
}

type Execution = Extract<VerificationAndDeliveryInputV2, { executionKind: "planned_execution" }>["executions"][number];
export class SimulatedTerminalBundleAdapter {
  complete(delivery: DeliveryReceiptV2, execution: Execution, fault?: "disconnect" | "cancel" | "reconnect") {
    if (delivery.operationId !== execution.operationId || delivery.dispatchId !== execution.dispatchId ||
      delivery.nativeDelivered?.nativeTurnId !== execution.nativeTurnId) throw new Error("terminal_identity_mismatch");
    return snapshotPlainDataStrict({ execution: fault === "cancel" ? { ...execution, terminalStatus: "cancelled" as const } : execution,
      delivery: fault === "disconnect" ? { ...delivery, status: "delivery_uncertain" as const, nativeDelivered: null,
        cause: "delivery_failed" as const } : fault === "reconnect" ? { ...delivery,
          verifiedAt: Math.max(delivery.verifiedAt, (execution.nativeExecutedAt ?? delivery.verifiedAt) + 1) } : delivery });
  }
}

export class ConsentAwareNullFeedbackSink {
  readonly outboundCount = 0;
  #accepted = 0;
  get acceptedCount() { return this.#accepted; }
  accept(_signal: SingleDeliveryReportV2["outcomeSignalFor09"], consent: HostAuthContext["learningConsentMode"]) {
    if (consent === "off") return false;
    this.#accepted++;
    return true;
  }
}

/** Forward only the native identity confirmed by the handoff executor. Admission
 * sequence numbers and reservation IDs are local to their respective ledgers. */
export function verifiedHandoffAck(payload: PreparedDeliveryPayload,
  receipt: HandoffReceipt): VerifiedRawBridgeDeliveryAck {
  const { operationId, dispatchId, target, stepContract: step } = payload;
  const n = receipt.nativeDelivered, selected = receipt.selectedTarget;
  const acceptance = receipt.handoffAcceptance;
  const identity = { operationId, dispatchId, outcomeKind: "transport_ack" as const };
  if (receipt.status !== "confirmed" || receipt.identityMismatchAlert.mismatched || receipt.lateDeliveredAfterCancel ||
      receipt.queueTicket !== null || receipt.queueOwner !== "none" || !receipt.reservationId?.trim() ||
      !Number.isSafeInteger(receipt.dispatchAdmittedSeq) || (receipt.dispatchAdmittedSeq ?? 0) <= 0 ||
      receipt.operationId !== operationId || receipt.dispatchId !== dispatchId || receipt.userRequestId !== payload.userRequestId ||
      receipt.stepId !== step.stepId || receipt.matterRevision !== step.matterRevision ||
      selected.action !== target.action || selected.sessionId !== target.sessionId || selected.engine !== target.engine ||
      selected.computerId !== target.computerId || selected.accountScope !== target.accountScope ||
      n?.accountScopePresent !== true || n.accountScope !== target.accountScope || n.engine !== target.engine ||
      n.computerId !== target.computerId || !n.sessionId?.trim() || !n.nativeTurnId?.trim() || !n.deliveryId?.trim() ||
      (target.action !== "open_new" && target.sessionId !== n.sessionId) ||
      payload.handoffPacket.mode !== receipt.handoffTelemetry.mode ||
      receipt.sentContentDigest !== handoffContentDigest(payload) ||
      (payload.handoffPacket.mode === "portable_packet" ? receipt.handoffId !== payload.handoffPacket.handoffId ||
        receipt.twoPhaseHandoffStatus !== "accepted" || acceptance?.acceptedWorkspaceDir !== step.workspaceDir :
        receipt.twoPhaseHandoffStatus !== "not_applicable" || receipt.handoffAcceptance)) {
    return { ...identity, transportStatus: "uncertain" };
  }
  return { ...identity, transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: n.accountScope,
    nativeEngine: n.engine, nativeComputerId: n.computerId, nativeSessionId: n.sessionId, nativeTurnId: n.nativeTurnId,
    deliveryId: n.deliveryId, ...(acceptance?.acceptedWorkspaceDir && { handoffAcceptance: { ...acceptance, acceptedWorkspaceDir: acceptance.acceptedWorkspaceDir } }) };
}
