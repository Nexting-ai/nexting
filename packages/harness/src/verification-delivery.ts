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
