import { createHash, randomUUID } from "node:crypto";
import type { TaskBudgetController } from "./budget.js";
import { isDeepStrictEqual } from "node:util";
import {
  handoffContentDigest, handoffConstraintLines, portableHandoffLines,
  redactValueDeepV2, detectUnredactedSecretsDeepV2, type HandoffDeliveryProof, detectUnredactedSecretsV2, type DequeueProof, type DequeueReservation, buildPortableHandoffPacketV2, decoratePromptWithProvenanceV2, estimateHandoffTokensV2,
  evaluateHandoffSourceEvidenceBundle, redactTextDeepV2, sessionRefsEqual, stripProvenanceBanners,
  validatePortableHandoffPacketV2, verifyDispatchTargetAuthorization, verifyNativeDeliveryIdentity, verifyStepAuthorization7Way,
  type DeliveryReceiptV2 as Receipt, type HandoffDispatchDecisionPacketV2 as Decision,
  type DispatchExecutionInputV2, type HandoffDispatchOperationStorePort as DispatchOperationStorePort, type HandoffAcceptanceCredential,
  type HandoffLifecyclePort, type HostAuthContext, type PortableHandoffPacketV2, type PortableMatterHandoffStatus,
  type HandoffBudgetEventRecord as BudgetEventRecord, type PreparedDeliveryPayload, type RawBridgeDeliveryAck, type SessionRef, type HandoffTaskBudgetPort as TaskBudgetPort,
} from "./portable/contracts-v2.js";

// Checkpoints carry a serializable identity, not the runtime authority itself.
// A copy of ledger events cannot recreate the emitting ledger's identity.
const authorityIds = new WeakMap<object, string>();
function authorityId(budget: TaskBudgetPort) {
  return runtimeId(budget.budgetAuthority ?? budget);
}

function runtimeId(authority: object) {
  let id = authorityIds.get(authority);
  if (!id) authorityIds.set(authority, id = randomUUID());
  return id;
}

function sameAuthority(a: TaskBudgetPort, b: TaskBudgetPort) {
  return a === b || (!!a.budgetAuthority && a.budgetAuthority === b.budgetAuthority);
}

function packetDigest(packet: PortableHandoffPacketV2) {
  return canonicalDigest(packet);
}

// The queue can refresh its dispatch, cost and authorization, not the task.
function queueDigest(decision: Decision, digest: string) {
  const { dispatchId, decisionKind, decidedAt, dequeue, costEstimate, authorizationRevision, stepContract, ...route } = decision;
  const { approvalGrant, expectedAuthorizationRevision, brief, ...content } = stepContract;
  return canonicalDigest({ route, content, brief: stripProvenanceBanners(brief, []).strippedText, packetDigest: digest });
}

function canonicalDigest(packet: unknown) {
  const canonical = JSON.stringify(packet, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash("sha256").update(canonical).digest("hex");
}

function readLiveMatter(lifecycle: HandoffLifecyclePort, matterId: string) {
  try { return lifecycle.readMatterState?.(matterId) ?? null; }
  catch { return null; }
}

function matchesDelivery(packet: PortableHandoffPacketV2, proof: HandoffDeliveryProof) {
  const ref = proof.targetRef;
  return !!ref?.sessionId?.trim() && packet.operationId === proof.operationId && packet.matterId === proof.matterId &&
    packet.matterRevision === proof.matterRevision && packet.to.accountScope === ref.accountScope &&
    sessionRefsEqual({ ...packet.to, sessionId: packet.to.sessionId ?? ref.sessionId }, ref) &&
    packetDigest(packet) === proof.packetDigest;
}

class OwnedBindingError extends Error {}
class StaleMatterRevision extends Error {}

const canBind = Symbol("canBind");
const observedResolution = Symbol("observedResolution");
const matchesNativeSession = Symbol("matchesNativeSession");
const matchesHandoff = Symbol("matchesHandoff");
const matchesRecoveredDelivery = Symbol("matchesRecoveredDelivery");
const observeRecovery = Symbol("observeRecovery");
const restoreQueueBinding = Symbol("restoreQueueBinding");
type Pending = { digest: string; deliveryEligible?: HandoffDeliveryProof; packet: PortableHandoffPacketV2; status: PortableMatterHandoffStatus; sessionId: string | null };
export class InMemoryHandoffLifecyclePort implements HandoffLifecyclePort {
  // Reconstructing a packet does not grant the local rights of its creator.
  // Keep the original writer when recovery shares its lifecycle.
  private readonly observers = new Map<string, {
    operationId: string; digest: string; authority?: object; store: InMemoryDispatchOperationStore;
  }>();

  private matches(id: string, operationId: string, digest: string, store: DispatchOperationStorePort) {
    const entry = this.entries.get(id);
    return entry?.packet.handoffId === id && entry.packet.operationId === operationId && entry.digest === digest &&
      (entry.packet.to.sessionId !== null || entry.sessionId === null ||
        (store instanceof InMemoryDispatchOperationStore && store[matchesNativeSession](operationId, entry)));
  }

  [matchesRecoveredDelivery](id: string, proof: HandoffDeliveryProof) {
    const entry = this.entries.get(id);
    return !!entry && entry.digest === proof.packetDigest && matchesDelivery(entry.packet, proof) &&
      (entry.sessionId === null || entry.sessionId === proof.targetRef.sessionId) &&
      (!entry.deliveryEligible || isDeepStrictEqual(entry.deliveryEligible, proof));
  }

  [observeRecovery](id: string, operationId: string, digest: string, store: InMemoryDispatchOperationStore) {
    if (this.operations.get(id)?.store === store) this.operations.delete(id);
    const verified = store[matchesHandoff](operationId, id, digest);
    const matches = verified && this.matches(id, operationId, digest, store);
    if (this.operations.has(id)) return matches;
    const current = this.observers.get(id);
    const authority = verified ? store.authorityFor(operationId) : undefined;
    // A missing or unrelated ledger can establish a read-only fence, but
    // cannot displace a verified source for the packet already in memory.
    if (current?.authority && this.matches(id, current.operationId, current.digest, current.store))
      return matches && current.authority === authority;
    if (!current || matches) this.observers.set(id, { operationId, digest, store, authority });
    return matches;
  }

  private readonly operations = new Map<string, { store: DispatchOperationStorePort; operationId: string; digest: string; dispatchId: string; queuedAtBudgetSeq: number; authority?: object }>();
  bindOperation(id: string, operationId: string, store: DispatchOperationStorePort, dispatchId: string,
    previousDispatchId?: string, queuedAtBudgetSeq = 0, initialPacket?: PortableHandoffPacketV2) {
    const permitted = () => store instanceof InMemoryDispatchOperationStore
      ? store[canBind](operationId, id, dispatchId, this) : !this.observers.has(id);
    if (!permitted()) return false;
    if (initialPacket) {
      if (initialPacket.operationId !== operationId || initialPacket.handoffId !== id) return false;
      // A validated first binding retains H03 even if the revision advanced
      // inside bindOperation. Publication still requires a live revision.
      this.ensurePending(initialPacket, true);
    }
    const entry = this.entries.get(id);
    if (!entry && store.isOperationCancelled(operationId)) return false;
    if (!entry || entry.packet.operationId !== operationId) throw new Error("handoff operation mismatch");
    if (entry.status !== "pending" || this.boundToAnotherWriter(id, store)) return false;
    // Recovery may rebind the same dispatch, or advance exactly one queue
    // generation. A frozen reader cannot replace a newer queued successor.
    const current = this.operations.get(id);
    const authority = store instanceof InMemoryDispatchOperationStore ? store.authorityFor(operationId) : undefined;
    if (current) {
      // Matching event sequences cannot prove that two controllers share a live ledger.
      if (current.authority && current.authority !== authority) return false;
      if (current.dispatchId === dispatchId) {
        // A ready checkpoint predates a subsequent enqueue even though both share a dispatch id.
        if (current.queuedAtBudgetSeq > queuedAtBudgetSeq) return false;
      } else if (current.dispatchId !== previousDispatchId || !current.queuedAtBudgetSeq) return false;
    }
    // ensurePending can synchronously change ownership through a matter read.
    if (!permitted()) return false;
    const observer = this.observers.get(id);
    if (observer && (!this.matches(id, observer.operationId, observer.digest, observer.store) ||
        (observer.authority && observer.authority !== authority))) return false;
    this.operations.set(id, { store, operationId, digest: entry.digest, dispatchId, queuedAtBudgetSeq, authority });
    this.observers.delete(id);
    return true;
  }

  [restoreQueueBinding](id: string, store: DispatchOperationStorePort, successor: string, dispatchId: string, seq: number) {
    const current = this.operations.get(id);
    if (current?.store !== store || current.dispatchId !== successor || current.queuedAtBudgetSeq ||
        this.entries.get(id)?.status !== "pending") return false;
    return () => { this.operations.set(id, { ...current, dispatchId, queuedAtBudgetSeq: seq }); };
  }

  isPendingDispatch(id: string, operationId: string, dispatchId: string) {
    const entry = this.syncResolution(id);
    return entry?.status === "pending" && entry.packet.operationId === operationId &&
      this.operations.get(id)?.dispatchId === dispatchId;
  }

  ownsPending(id: string, operationId: string, store: DispatchOperationStorePort, dispatchId: string) {
    return this.isPendingDispatch(id, operationId, dispatchId) && this.operations.get(id)?.store === store;
  }

  boundToAnotherWriter(id: string, store: DispatchOperationStorePort) {
    const current = this.operations.get(id)?.store, entry = this.entries.get(id);
    if (!entry || !current || current === store) return false;
    // The recovering reader may have a frozen budget replica. Consult the
    // bound writer before allowing that reader to replace or cancel it.
    return !!entry.deliveryEligible || (current instanceof InMemoryDispatchOperationStore &&
      current.hasActiveWriter(entry.packet.operationId));
  }

  // Recovery may observe and cancel the exact delivery without replacing the
  // writer that certified it. Neither a copied ledger nor a matching id suffices.
  deliveryStatus(id: string, authority: object | undefined, proof: HandoffDeliveryProof) {
    const entry = this.entries.get(id), binding = this.operations.get(id);
    // bindDeliveredHandoff already verified this proof against the original writer.
    if (!authority || binding?.authority !== authority || binding.dispatchId !== proof.dispatchId ||
        !entry || !this.matches(id, proof.operationId, proof.packetDigest, binding.store) ||
        !isDeepStrictEqual(entry.deliveryEligible, proof)) return undefined;
    return this.syncResolution(id)?.status;
  }

  bindDeliveredHandoff(id: string, proof: HandoffDeliveryProof) {
    const entry = this.entries.get(id);
    const store = this.operations.get(id)?.store;
    if (!entry || entry.status !== "pending" || !store || !matchesDelivery(entry.packet, proof) ||
        !isDeepStrictEqual(store.deliveryProof(proof.operationId, id), proof)) return false;
    const live = this.readMatterState(entry.packet.matterId);
    if (!live || live.cancelled || live.matterRevision !== proof.matterRevision ||
        (entry.packet.to.sessionId === null && !this.bindOpenNewNativeSession(id, proof.targetRef.sessionId)) ||
        entry.sessionId !== proof.targetRef.sessionId) return false;
    entry.deliveryEligible = structuredClone(proof);
    this.syncResolution(id);
    return true;
  }
  private readonly entries = new Map<string, Pending>();
  private readonly matters = new Map<string, { matterRevision: number; cancelled: boolean }>();
  constructor(private readonly provider?: NonNullable<HandoffLifecyclePort["readMatterState"]>) {}

  updateMatterState(id: string, matterRevision: number, cancelled: boolean) {
    const prior = this.matters.get(id);
    if (!prior || (!prior.cancelled && prior.matterRevision <= matterRevision))
      this.matters.set(id, { matterRevision, cancelled });
  }

  readMatterState(id: string) {
    try { return this.provider ? this.provider(id) : this.matters.get(id) ?? null; }
    catch { return null; }
  }

  async persistPending(packet: PortableHandoffPacketV2) {
    this.ensurePending(packet);
  }

  private ensurePending(packet: PortableHandoffPacketV2, binding = false) {
    const live = this.readMatterState(packet.matterId);
    if (!live || live.cancelled) throw new Error("inactive matter");
    if (!binding && live.matterRevision !== packet.matterRevision) throw new StaleMatterRevision();
    const old = this.entries.get(packet.handoffId);
    if (old) {
      if (old.status !== "pending" || !isDeepStrictEqual(old.packet, packet)) throw new Error("handoff already exists");
      return;
    }
    if (!validatePortableHandoffPacketV2(packet).valid) throw new Error("invalid handoff");
    const copy = structuredClone(packet);
    this.entries.set(packet.handoffId, { packet: copy, digest: packetDigest(copy), status: "pending", sessionId: packet.to.sessionId });
  }

  bindOpenNewNativeSession(id: string, sessionId: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.status !== "pending" || entry.packet.to.sessionId !== null || !sessionId.trim() ||
        (entry.sessionId !== null && entry.sessionId !== sessionId)) return false;
    entry.sessionId = sessionId;
    return true;
  }

  // All three terminal paths compare the same entry and binding after
  // reentrant reads. The final comparison itself calls no provider or store.
  private isPending(entry: Pending, binding: object | undefined) {
    const id = entry.packet.handoffId;
    return entry.status === "pending" && this.entries.get(id) === entry && this.operations.get(id) === binding;
  }

  private syncResolution(id: string) {
    const entry = this.entries.get(id), binding = this.operations.get(id);
    if (entry?.status === "pending") {
      const observer = this.observers.get(id);
      const source = binding ?? observer;
      if (!source || !this.matches(id, source.operationId, source.digest, source.store)) return entry;
      const terminal = binding ? binding.store.deliveryResolution(source.operationId, binding.dispatchId)
        : observer?.authority && observer.store.authorityFor(source.operationId) === observer.authority
          ? observer.store[observedResolution](source.operationId, id, source.digest) : null;
      if (terminal && this.matches(id, source.operationId, source.digest, source.store) &&
          this.observers.get(id) === observer && this.isPending(entry, binding)) entry.status = terminal;
    }
    return entry;
  }

  async markAccepted(c: HandoffAcceptanceCredential, revision: number, cancelled: boolean): ReturnType<HandoffLifecyclePort["markAccepted"]> {
    const entry = this.syncResolution(c.handoffId);
    if (!entry) return { accepted: false, reason: "not_found" };
    const { packet, sessionId } = entry;
    const binding = this.operations.get(packet.handoffId);
    const stillPending = () => this.isPending(entry, binding);
    const live = this.readMatterState(packet.matterId);
    const operation = binding?.store;
    if (!operation) return { accepted: false, reason: "operation_mismatch" };
    if ((cancelled || live?.cancelled || operation.isOperationCancelled(packet.operationId)) && entry.status === "pending") {
      await this.markCancelled(c.handoffId, "matter_cancelled", Date.now());
      return { accepted: false, reason: "already_resolved_or_cancelled" };
    }
    if (entry.status !== "pending") return { accepted: false, reason: "already_resolved_or_cancelled" };
    if (!live || live.matterRevision !== revision || revision !== packet.matterRevision || c.acknowledgedRevision !== revision) return { accepted: false, reason: "stale_revision" };
    if (c.operationId !== packet.operationId || c.matterId !== packet.matterId) return { accepted: false, reason: "operation_mismatch" };
    if (!entry.deliveryEligible || !matchesDelivery(packet, entry.deliveryEligible) || !isDeepStrictEqual(entry.deliveryEligible, operation.deliveryProof(packet.operationId, c.handoffId)))
      return { accepted: false, reason: "not_delivered" };
    if (sessionRefsEqual(packet.from.ref, c.acceptedBy)) return { accepted: false, reason: "self_target" };
    if (!sessionId || c.acceptedBy.accountScope !== packet.to.accountScope || !sessionRefsEqual({ ...packet.to, sessionId }, c.acceptedBy)) return { accepted: false, reason: "target_mismatch" };
    if (!operation.commitHandoffAcceptance(c, entry.deliveryEligible, stillPending)) {
      this.syncResolution(c.handoffId);
      return { accepted: false, reason: "already_resolved_or_cancelled" };
    }
    entry.status = "accepted";
    return { accepted: true, packet: structuredClone(packet) };
  }

  async markRejected(id: string, revision: number, _reason: string, _at: number) {
    const entry = this.syncResolution(id);
    const binding = this.operations.get(id);
    if (!entry || this.observers.has(id) || revision !== entry.packet.matterRevision || !this.isPending(entry, binding)) return false;
    // A delivered handoff can be reconstructed by another reader. Only a
    // durable terminal fact can close it. Pre-delivery failures stay local.
    const committed = binding?.store.commitHandoffRejection?.(entry.packet.operationId, id, binding.dispatchId);
    if (committed === false || (entry.deliveryEligible && !committed)) {
      this.syncResolution(id);
      return false;
    }
    entry.status = "rejected";
    return true;
  }

  async markCancelled(id: string, _reason: string, _at: number, ownsPending?: () => boolean) {
    const entry = this.syncResolution(id);
    if (entry?.status !== "pending") return false;
    const binding = this.operations.get(id);
    if ((ownsPending && !ownsPending()) || this.observers.has(id) || !this.isPending(entry, binding)) return false;
    if (binding && !ownsPending) {
      await binding.store.markOperationCancelled(entry.packet.operationId,
        entry.packet.matterId, entry.packet.matterRevision, _at);
      return this.syncResolution(id)?.status === "cancelled";
    }
    entry.status = "cancelled";
    return true;
  }

  async recoverPending(id: string) {
    const entry = this.syncResolution(id);
    return entry ? { status: entry.status, packet: structuredClone(entry.packet) } : null;
  }
}

function initial(d: Decision): Receipt {
  if (!d.selectedTarget) throw new Error("Precondition: selected target required");
  return { dispatchId: d.dispatchId, operationId: d.operationId, userRequestId: d.userRequestId,
    matterRevision: d.stepContract.matterRevision, stepId: d.stepContract.stepId, reservationId: null,
    dispatchAdmittedSeq: null, verifiedAt: Date.now(), status: "delivery_uncertain", queueOwner: "none", queueTicket: null,
    requestedTarget: d.requestedTarget, selectedTarget: d.selectedTarget, nativeDelivered: null,
    identityMismatchAlert: { mismatched: false, diffs: [] }, twoPhaseHandoffStatus: "not_applicable",
    handoffTelemetry: { mode: d.handoffMode, injectedTokens: 0, truncated: false, omittedItems: [], redactionCount: 0, preservesNegations: true } };
}

type RecoveryOptions = {
  hostAuthProvider?: () => HostAuthContext;
  verifyBridgeDequeue?: (proof: DequeueProof, decision: Decision) => boolean;
  budget?: TaskBudgetPort;
  handoffLifecycle?: HandoffLifecyclePort;
};
type Attempt = { deliveryConflict?: true; packetDigest?: string; contentDigest?: string; queueDigest?: string; preparedBriefDigest?: string; queueLifecycleId?: string; queueAuthorityId?: string; previousDispatchId?: string; executorId?: string; successorOwner?: string; observer?: boolean; sourceSession?: SessionRef; deliveryEligible?: HandoffDeliveryProof; decision: Decision; receipt: Receipt; ack?: RawBridgeDeliveryAck; queuedRef?: SessionRef;
  observedQueueDispatchId?: string; queuedAtBudgetSeq?: number; claiming?: { decision: Decision; proof: DequeueProof; successorOwner: string }; ready?: DequeueReservation; admitted?: number; closed?: boolean; budget?: TaskBudgetPort };
function targetAllowed(d: Decision, auth: HostAuthContext) {
  const t = d.selectedTarget, step = d.stepContract;
  return !!t && d.operationId === step.operationId && t.accountScope === auth.accountScope &&
    (t.action === "open_new" ? t.sessionId === null : !!t.sessionId?.trim()) &&
    !step.excludeEngines.includes(t.engine) && (!step.pinnedEngine || step.pinnedEngine === t.engine) &&
    (d.requestedTarget.pinLevel !== "none" || d.requestedTarget.defaultComputerId === auth.defaultComputerId) &&
    verifyDispatchTargetAuthorization(d, auth).ok;
}

// A replay can be newer than the operation checkpoint. Require the original
// reservation and admission chain even if a later event closed the hold.
function reservationHistory(budget: TaskBudgetPort, d: Decision, id: string) {
  let generation: number | undefined, admitted: number | undefined, executorDigest: string | undefined;
  let confirmed = false, pendingPreWrite = false, boundAdmission = false, terminal: "released" | "settled" | undefined;
  for (const e of budget.listEvents(d.taskId)) {
    if (e.type === "budget.resumed_approved" && generation && !confirmed) terminal = "released";
    if (!("reservationId" in e) || e.reservationId !== id) continue;
    if (e.taskId !== d.taskId || e.operationId !== d.operationId || terminal) return null;
    switch (e.type) {
      case "budget.reserved":
        if (generation !== undefined || e.seq !== e.reservedSeq) return null;
        if (e.dispatchId && e.dispatchId !== d.dispatchId) return null;
        generation = e.budgetGeneration;
        executorDigest = e.executorDigest;
        break;
      case "budget.execution_claimed":
        if (!generation || admitted || executorDigest !== e.previousExecutorDigest) return null;
        executorDigest = e.executorDigest;
        break;
      case "budget.send_admitted":
        if (admitted || e.dispatchId !== d.dispatchId || e.budgetGeneration !== generation ||
            e.seq !== e.dispatchAdmittedSeq) return null;
        if (executorDigest && e.executorDigest && executorDigest !== e.executorDigest) return null;
        executorDigest ??= e.executorDigest;
        boundAdmission = !!e.executorDigest;
        admitted = e.dispatchAdmittedSeq;
        confirmed = !e.pendingBridgeConfirmation;
        break;
      case "budget.send_confirmed":
        if (!admitted || confirmed || pendingPreWrite || e.dispatchAdmittedSeq !== admitted ||
            (executorDigest && executorDigest !== e.executorDigest)) return null;
        executorDigest ??= e.executorDigest;
        pendingPreWrite = !!e.pendingPreWrite;
        confirmed = !pendingPreWrite;
        break;
      case "budget.send_finalized":
        if (!pendingPreWrite || e.dispatchAdmittedSeq !== admitted ||
            ((boundAdmission || e.executorDigest) && e.executorDigest !== executorDigest)) return null;
        pendingPreWrite = false;
        confirmed = true;
        break;
      case "budget.receipt":
        if (!confirmed || e.dispatchAdmittedSeq !== admitted || e.budgetGeneration !== generation) return null;
        terminal = "settled";
        break;
      case "budget.released":
        if ((boundAdmission || e.executorDigest) && e.executorDigest !== executorDigest) return null;
        terminal = "released";
        break;
    }
  }
  return generation === undefined ? null : { generation, admitted, confirmed, pendingPreWrite, terminal, executorDigest };
}

// A derived proof cannot choose the native session on recovery. Rebuild
// its target from the original ACK and the exact admitted reservation.
function deliveryEvidence(a: Attempt, id: string, handoffId: string | undefined): HandoffDeliveryProof | null {
  const { ack, decision: d, receipt } = a;
  const target = d.selectedTarget;
  if (a.deliveryConflict || !target || !receipt.reservationId || !a.admitted ||
      !handoffId || receipt.handoffId !== handoffId || !a.packetDigest ||
      ack?.transportStatus !== "acked" || ack.detail === "matter_revision_stale" ||
      id !== d.operationId || receipt.operationId !== id || receipt.dispatchId !== d.dispatchId ||
      receipt.matterRevision !== d.stepContract.matterRevision || receipt.dispatchAdmittedSeq !== a.admitted ||
      !isDeepStrictEqual(receipt.selectedTarget, target)) return null;
  const identity = verifyNativeDeliveryIdentity({ expectedAction: target.action, requestedOperationId: id,
    requestedDispatchId: d.dispatchId, selectedTarget: target, hostAuthAccountScope: target.accountScope,
    sourceSession: a.sourceSession, ack });
  if (!identity.verified || !isDeepStrictEqual(receipt.nativeDelivered, identity.nativeDelivered) ||
      !isDeepStrictEqual(receipt.identityMismatchAlert, identity.identityMismatchAlert)) return null;
  return { operationId: id, dispatchId: d.dispatchId, matterId: d.stepContract.matterId,
    matterRevision: receipt.matterRevision, packetDigest: a.packetDigest, targetRef: {
      accountScope: target.accountScope, computerId: target.computerId, engine: target.engine,
      sessionId: identity.nativeDelivered.sessionId! } };
}

function matchesDeliveryEvidence(a: Attempt, id: string, handoffId: string | undefined) {
  return !!a.deliveryEligible && isDeepStrictEqual(deliveryEvidence(a, id, handoffId), a.deliveryEligible);
}

function verifiedDelivery(a: Attempt, id: string, handoffId: string | undefined, generation?: number) {
  if (!a.budget || !a.receipt.reservationId || !matchesDeliveryEvidence(a, id, handoffId)) return false;
  const history = reservationHistory(a.budget, a.decision, a.receipt.reservationId);
  return !!history?.confirmed && history.terminal !== "released" && history.admitted === a.admitted &&
    (generation === undefined || generation === history.generation);
}

function uncertainDelivery(receipt: Receipt): Receipt {
  return { ...receipt, status: "delivery_uncertain", nativeDelivered: null,
    twoPhaseHandoffStatus: "pending", handoffAcceptance: null,
    identityMismatchAlert: { mismatched: true, diffs: ["checkpoint_delivery_identity"] },
    checkBeforeRetryHint: { operationId: receipt.operationId, lookupPath: "lookupOperation" } };
}

function invalidateDelivery(a: Attempt) {
  a.deliveryConflict = a.observer = a.closed = true;
  a.budget = a.ready = a.executorId = a.successorOwner = undefined;
  a.receipt = uncertainDelivery(a.receipt);
}

// Only credentials matching the current ledger claim can release or checkpoint a hold.
function matchingOwner(digest: string | undefined, executorId?: string, successorOwner?: string) {
  return [executorId, successorOwner].find(owner => owner && createHash("sha256").update(owner).digest("hex") === digest);
}

function releaseHold(budget: TaskBudgetPort, taskId: string, operationId: string, reservationId: string,
  reason: "refused" | "cancelled", executorId?: string) {
  if (!executorId) return budget.releaseReservation(taskId, operationId, reservationId, reason);
  budget.releaseControlledReservation({ taskId, operationId, reservationId, reason, executorId });
  // A competing claim rotates the digest. Only an unchanged, still-live
  // reservation is evidence that a controlled release was silently dropped.
  const events = budget.listEvents(taskId);
  const last = [...events].reverse().find(e =>
    "reservationId" in e && e.reservationId === reservationId && e.operationId === operationId);
  if (last && last.type !== "budget.released" && last.type !== "budget.receipt" &&
      last.type !== "budget.send_finalized" && "executorDigest" in last &&
      matchingOwner(last.executorDigest, executorId) &&
      !events.some(e => e.type === "budget.resumed_approved" && e.seq > last.seq))
    throw new Error("reservation_release_conflict");
}

// Notification failures occur after append. Reread the persisted outcome
// before deciding whether the original release actually failed.
function releaseUnsent(budget: TaskBudgetPort, taskId: string, operationId: string, id: string,
  reason: "refused" | "cancelled" = "refused", executorId?: string) {
  const events = budget.listEvents(taskId);
  if (events.some(e => "reservationId" in e && e.reservationId === id &&
      (e.type === "budget.send_confirmed" || e.type === "budget.receipt" || e.type === "budget.released"))) return;
  try { releaseHold(budget, taskId, operationId, id, reason, executorId); }
  catch (error) {
    if (!budget.listEvents(taskId).some(e => e.type === "budget.released" &&
        e.operationId === operationId && e.reservationId === id)) throw error;
  }
}

function ownsInitialReservation(event: BudgetEventRecord, decision: Decision, executorId: string) {
  return event.type === "budget.reserved" && event.operationId === decision.operationId &&
    event.dispatchId === decision.dispatchId && event.executorDigest === createHash("sha256").update(executorId).digest("hex");
}

function matchesSuccessor(event: BudgetEventRecord, proof: Pick<DequeueProof, "previousDispatchId" | "queueTicket">, dispatchId?: string) {
  if (event.type !== "budget.reserved" || !("successor" in event)) return false;
  const binding = event.successor as { dispatchId: string; previousDispatchId: string; queueTicket: string };
  return binding?.previousDispatchId === proof.previousDispatchId && binding.queueTicket === proof.queueTicket &&
    (!dispatchId || binding.dispatchId === dispatchId);
}

// A sibling ledger may have an identical prefix but a different terminal
// event. Never project it onto a live or deferred queue.
function matchesQueueBudget(a: Attempt, budget: TaskBudgetPort) {
  if (!a.budget && !a.queueAuthorityId) return false;
  if (a.queueAuthorityId && authorityId(budget) !== a.queueAuthorityId) return false;
  const previous = a.budget;
  if (previous && !a.observer && !sameAuthority(previous, budget)) return false;
  const live = budget.listEvents(a.decision.taskId);
  if ((live.at(-1)?.seq ?? 0) < (a.queuedAtBudgetSeq ?? 0)) return false;
  return !previous || previous === budget || a.observer ||
    previous.listEvents(a.decision.taskId).every((event, i) => isDeepStrictEqual(event, live[i]));
}

// A lost reply is not a lost revocation. Only the exact ticket's durable
// transition can resolve an ambiguous result.
function revokeTicket(budget: TaskBudgetPort, taskId: string, operationId: string,
  dispatchId: string, ticket: string, reason?: "cancelled" | "stale_revision") {
  if (!budget.revokeQueueTicket) throw new Error("budget_port_required_for_queue_cancellation");
  try {
    if (budget.revokeQueueTicket(taskId, operationId, dispatchId, ticket, reason)) return reason ?? "cancelled";
  } catch (error) {
    const digest = createHash("sha256").update(ticket).digest("hex");
    const event = [...budget.listEvents(taskId)].reverse().find(e =>
      (e.type === "budget.queue_revoked" || e.type === "budget.queue_enqueued") &&
      e.operationId === operationId && e.previousDispatchId === dispatchId && e.queueTicketDigest === digest);
    if (event?.type !== "budget.queue_revoked") throw error;
    return event.reason ?? "cancelled";
  }
  return null;
}

// A queue ticket is spent as soon as its successor reservation commits.
// The ledger may have advanced beyond both the queue and ready checkpoints.
function reconcileTicket(a: Attempt, budget: TaskBudgetPort) {
  // A delivered checkpoint has an exact reservation and admission. Queue
  // reconciliation must not replace them with another ledger entry.
  if (a.deliveryEligible) return false;
  if ((a.receipt.status !== "queued" && !a.ready && !a.observer) || !matchesQueueBudget(a, budget)) return false;
  const { taskId, operationId } = a.decision;
  let events = budget.listEvents(taskId).filter(e => e.seq > (a.queuedAtBudgetSeq ?? 0) &&
    "operationId" in e && e.operationId === operationId);
  const revoked = a.receipt.status === "queued" && events.find(e => e.type === "budget.queue_revoked" &&
      e.previousDispatchId === a.receipt.dispatchId && a.receipt.queueTicket &&
      e.queueTicketDigest === createHash("sha256").update(a.receipt.queueTicket).digest("hex"));
  if (revoked && revoked.type === "budget.queue_revoked") {
    const stale = revoked.reason === "stale_revision";
    a.closed = true;
    a.queuedRef = undefined;
    a.ack = { operationId, dispatchId: a.receipt.dispatchId, transportStatus: stale ? "target_unavailable" : "cancelled" };
    a.receipt = { ...a.receipt, status: stale ? "target_unavailable" : "cancelled", queueOwner: "none", queueTicket: null,
      ...(!stale && a.receipt.handoffId ? { twoPhaseHandoffStatus: "cancelled" as const } : {}) };
    a.budget = budget;
    return true;
  }
  if (a.receipt.status === "queued" && a.receipt.queueTicket) {
    const digest = createHash("sha256").update(a.receipt.queueTicket).digest("hex");
    const issued = [...events].reverse().find(e => e.type === "budget.queue_enqueued" &&
      e.previousDispatchId === a.receipt.dispatchId && e.queueTicketDigest === digest);
    if (issued) {
      a.queuedAtBudgetSeq = issued.seq;
      events = events.filter(e => e.seq > issued.seq);
    }
  }
  const voided = new Set(events.flatMap(e => e.type === "budget.released" ? [e.reservationId] : []));
  const confirmed = [...events].reverse().find(e => e.type === "budget.send_confirmed" && !voided.has(e.reservationId));
  const successor = [...events].reverse().find(e => e.type === "budget.reserved" &&
    (confirmed?.type !== "budget.send_confirmed" || e.reservationId === confirmed.reservationId));
  if (successor?.type !== "budget.reserved") return false;
  const reservationId = successor.reservationId;
  const admission = events.find(e => e.type === "budget.send_admitted" && e.reservationId === reservationId);
  const claimed = events.some(e => e.type === "budget.execution_claimed" && e.reservationId === reservationId);
  if (a.ready?.reservationId === reservationId && !claimed && !admission && !confirmed && !voided.has(reservationId)) return false;
  const dispatchId = admission?.type === "budget.send_admitted" ? admission.dispatchId : successor.dispatchId ?? a.decision.dispatchId;
  const decision = { ...a.decision, dispatchId };
  const history = reservationHistory(budget, decision, reservationId);
  if (!history) throw new Error("reservation_budget_mismatch");
  // Resolve a queued reader's original dispatch only through the exact
  // successor consumed from its ticket. Never alias arbitrary dispatch ids.
  if (a.receipt.status === "queued" && a.receipt.queueTicket) {
    const first = events.find(e => e.type === "budget.reserved");
    if (first?.type !== "budget.reserved" || !matchesSuccessor(first, {
      previousDispatchId: a.receipt.dispatchId, queueTicket: a.receipt.queueTicket,
    }, first.dispatchId)) return false;
    a.observedQueueDispatchId = a.receipt.dispatchId;
  }
  // Reconciliation grants visibility, never the right to rebind or cancel.
  a.observer = true;
  // A competing queue reader observes the winner before its write. Only
  // that claimant owns the hold and can release it on an aborted send.
  if (a.receipt.status === "queued" && !history.terminal && !history.confirmed) {
    a.budget = budget;
    return true;
  }
  if (history.terminal === "released") history.confirmed = false;
  a.closed = true;
  a.ready = undefined;
  a.queuedRef = undefined;
  a.queuedAtBudgetSeq = undefined;
  const cancelled = events.some(e => (e.type === "budget.operation_cancelled" && e.dispatchId === dispatchId) ||
    (e.type === "budget.queue_revoked" && e.reason !== "stale_revision" && e.previousDispatchId === dispatchId) ||
    (e.type === "budget.released" && e.reservationId === reservationId && e.reason === "cancelled"));
  a.ack = { operationId, dispatchId, transportStatus: cancelled ? "cancelled" : history.confirmed ? "uncertain" : "target_unavailable" };
  a.decision = decision;
  a.budget = budget;
  a.admitted = history.confirmed ? history.admitted : undefined;
  a.receipt = { ...a.receipt, dispatchId, reservationId, dispatchAdmittedSeq: a.admitted ?? null,
    status: cancelled ? "cancelled" : history.confirmed ? "delivery_uncertain" : "target_unavailable", queueOwner: "none", queueTicket: null,
    ...(cancelled && a.receipt.handoffId ? { twoPhaseHandoffStatus: "cancelled" as const } : {}),
    ...(history.confirmed && !cancelled ? { checkBeforeRetryHint: { operationId, lookupPath: "lookupOperation" as const } } : {}) };
  return true;
}

function dequeuedAttempt(previous: Receipt, refreshed: Decision, hold: { reservationId: string; budgetGeneration: number }) {
  const { reservationId, budgetGeneration } = hold;
  const decision = { ...refreshed, dequeue: { reservationId, budgetGeneration } };
  const ready = { ok: true as const, reservationId, dispatchId: decision.dispatchId, budgetGeneration, refreshedDecision: decision };
  return { decision, ready, previousDispatchId: previous.dispatchId, receipt: { ...initial(decision), handoffId: previous.handoffId,
    twoPhaseHandoffStatus: previous.twoPhaseHandoffStatus, reservationId } };
}

export class InMemoryDispatchOperationStore implements DispatchOperationStorePort {
  // Observers retain the packet identity across restarts, never a lifecycle
  // writer binding. Dispatch identity and the observer flag live on Attempt.
  private readonly recoveredDeliveries = new Map<string, InMemoryHandoffLifecyclePort>();
  private readonly observedHandoffs = new Map<string, { handoffId: string; digest: string }>();
  private readonly operationHandoffMap = new Map<string, { handoffId: string; dispatchId: string; lifecycle: HandoffLifecyclePort; digest: string; deferred?: boolean; observesDelivery?: () => boolean }>();
  constructor(private readonly hostAuthProvider?: () => HostAuthContext,
    private readonly attempts = new Map<string, Attempt>(),
    private readonly verifyBridgeDequeue?: (proof: DequeueProof, decision: Decision) => boolean) {}

  /** Export only serializable state. The host supplies a fresh authority and budget on recovery. */
  checkpoint() {
    return structuredClone({
      attempts: [...this.attempts.keys()].map(id => {
        let { budget, claiming, executorId, ...state } = this.currentAttempt(id)!;
        // A reservation observer may checkpoint before reserveBudget returns.
        // Materialize the same claim using the already committed ledger entry.
        let interrupted = false;
        if (budget && !state.receipt.reservationId && (claiming || executorId)) {
          const event = [...budget.listEvents(state.decision.taskId)].reverse().find(e =>
            e.type === "budget.reserved" && e.operationId === id && (claiming
              ? matchesSuccessor(e, claiming.proof, claiming.decision.dispatchId)
              : !!executorId && ownsInitialReservation(e, state.decision, executorId)));
          if (event?.type === "budget.reserved") {
            const history = reservationHistory(budget, claiming?.decision ?? state.decision, event.reservationId);
            if (history && !history.terminal) {
              interrupted = true;
              if (claiming) {
                if (state.receipt.status === "queued") state = { ...dequeuedAttempt(state.receipt, claiming.decision, event), packetDigest: state.packetDigest };
                else {
                  state.previousDispatchId = claiming.proof.previousDispatchId;
                  state.decision = claiming.decision;
                  state.receipt = { ...state.receipt, dispatchId: claiming.decision.dispatchId, reservationId: event.reservationId };
                }
                state.successorOwner = claiming.successorOwner;
              } else state.receipt = { ...state.receipt, reservationId: event.reservationId };
            }
          }
        }
        const held = state.ready?.reservationId ?? state.receipt.reservationId;
        const history = held && budget ? reservationHistory(budget, state.decision, held) : null;
        const outstanding = !!held && !!budget && !history?.terminal;
        // A settled delivery still needs its credential until acceptance or cancellation.
        const claimOwner = history && (!history.terminal || (history.confirmed && state.deliveryEligible &&
          state.receipt.twoPhaseHandoffStatus === "pending"))
          ? matchingOwner(history.executorDigest, executorId, state.successorOwner) : undefined;
        if (budget) state.queueAuthorityId ??= authorityId(budget);
        return [id, { ...state, outstanding, interrupted, generation: history?.generation, claimOwner }] as const;
      }),
      handoffs: [...new Map([...this.observedHandoffs, ...this.operationHandoffMap])]
        .map(([id, link]) => [id, link.handoffId, link.digest] as const),
    });
  }

  static recover(checkpoint: ReturnType<InMemoryDispatchOperationStore["checkpoint"]>,
    options: RecoveryOptions | (() => HostAuthContext) = {}, legacyBudget?: TaskBudgetPort) {
    const opts: RecoveryOptions = typeof options === "function" ? { hostAuthProvider: options, budget: legacyBudget } : options;
    const store = new InMemoryDispatchOperationStore(opts.hostAuthProvider, new Map(), opts.verifyBridgeDequeue);
    const links = [...(checkpoint.handoffs ?? [])];
    if (links.length && !opts.handoffLifecycle)
      throw new Error("pending handoff requires its lifecycle on recovery");
    for (const [id, { outstanding, interrupted, generation, claimOwner, ...saved }] of structuredClone(checkpoint.attempts)) {
      const state: Attempt = saved;
      const shared = opts.budget && state.queueAuthorityId === authorityId(opts.budget) ? opts.budget : undefined;
      // Verify local evidence even when a replica cannot establish ledger authority.
      // Never let a missing link leave an unbound lifecycle free to reject locally.
      if (!state.receipt) {
        state.receipt = { ...initial(state.decision), handoffId: links.find(([operation]) => operation === id)?.[1] };
        invalidateDelivery(state);
      }
      if (state.deliveryConflict || state.deliveryEligible ||
          (state.receipt.status === "confirmed" && state.decision.handoffMode === "portable_packet")) {
        const savedLinks = links.filter(([operation]) => operation === id);
        const handoffId = state.receipt.handoffId;
        const lifecycle = opts.handoffLifecycle;
        if (handoffId && !savedLinks.some(([, h]) => h === handoffId))
          links.push([id, handoffId, state.packetDigest ?? ""]);
        if (!handoffId || !state.deliveryEligible || savedLinks.length !== 1 || savedLinks[0][1] !== handoffId ||
            savedLinks[0][2] !== state.packetDigest || !matchesDeliveryEvidence(state, id, handoffId) ||
            !(lifecycle instanceof InMemoryHandoffLifecyclePort) ||
            !lifecycle[matchesRecoveredDelivery](handoffId, state.deliveryEligible) ||
            (shared && !verifiedDelivery({ ...state, budget: shared }, id, handoffId, generation))) {
          invalidateDelivery(state);
          store.attempts.set(id, state);
          continue;
        }
        store.recoveredDeliveries.set(id, lifecycle);
      }
      if (outstanding && !opts.budget) throw new Error("budget_port_required_for_active_reservations");
      // Never consult a replica for ownership, release or settlement. An
      // unspent ticket may attach its original controller at dequeue.
      if (!shared) {
        if (state.receipt.status !== "queued" || !state.queueAuthorityId) {
          state.observer = state.closed = true;
          state.successorOwner = undefined;
          if (state.ready) {
            state.ready = undefined;
            state.receipt = { ...state.receipt, status: "target_unavailable" };
          }
        }
        store.attempts.set(id, state);
        continue;
      }
      if (reconcileTicket(state, shared)) {
        store.attempts.set(id, state);
        continue;
      }
      const held = state.ready?.reservationId ?? state.receipt.reservationId;
      if (held && !state.observer) {
        const budget = shared;
        const history = reservationHistory(budget, state.decision, held);
        if (!history || id !== state.decision.operationId || (generation !== undefined && generation !== history.generation) ||
            (state.admitted && history.admitted !== state.admitted))
          throw new Error("reservation_budget_mismatch");
        // The original transport can still cross its write gate. A copy
        // without its claim may neither release the hold nor bind a writer.
        const owner = matchingOwner(history.executorDigest, claimOwner);
        if (!history.terminal && history.executorDigest && !owner) {
          state.observer = state.closed = true;
          state.ready = undefined;
          state.successorOwner = undefined;
          store.attempts.set(id, { ...state, budget });
          continue;
        }
        const cancelled = state.receipt.status === "cancelled";
        if (!history.terminal && !history.confirmed && (cancelled || interrupted || !state.ready)) {
          // Cancellation can fence a paused owner, but never void a confirmation.
          releaseHold(budget, state.decision.taskId, id, held, "cancelled", owner);
          if (reservationHistory(budget, state.decision, held)?.terminal !== "released")
            throw new Error("reservation_recovery_conflict");
        }
        if (interrupted || (history.terminal ? outstanding !== false : !state.ready && !history.confirmed)) {
          state.ready = undefined;
          state.closed = true;
          if (!history.confirmed || history.terminal === "released") {
            state.admitted = undefined;
            state.receipt = { ...state.receipt, dispatchAdmittedSeq: null,
              status: cancelled ? "cancelled" : "target_unavailable", queueTicket: null, queueOwner: "none" };
          }
        }
        if (history.confirmed && history.terminal !== "released") {
          if (owner) {
            state.executorId = owner;
            if (!history.terminal) budget.recoverSettlementOwner?.(state.decision.taskId, id, held, owner);
          }
          state.admitted = history.admitted;
          state.receipt = { ...state.receipt, dispatchAdmittedSeq: history.admitted! };
        }
      }
      store.attempts.set(id, { ...state, budget: shared });
    }
    if (!opts.handoffLifecycle) return store;
    for (const [id, handoffId, digest] of links) {
      const attempt = store.attempts.get(id);
      if (!attempt) continue;
      store.observedHandoffs.set(id, { handoffId, digest });
      if (opts.handoffLifecycle instanceof InMemoryHandoffLifecyclePort &&
          !opts.handoffLifecycle[observeRecovery](handoffId, id, digest, store)) {
        if (attempt.deliveryEligible && attempt.budget) invalidateDelivery(attempt);
        attempt.observer = true;
        attempt.ready = undefined;
        continue;
      }
      // A durable rejection needs no new writer. Rebinding an already
      // resolved lifecycle would discard the verified transport receipt.
      if (store.deliveryResolution(id, attempt.decision.dispatchId) === "rejected") continue;
      if (attempt.observer) continue;
      if (!attempt.executorId && !attempt.ready && attempt.receipt.status !== "queued" &&
          attempt.budget?.listEvents(attempt.decision.taskId).some(e =>
            (e.type === "budget.send_finalized" || (e.type === "budget.reserved" && e.executorDigest &&
              !attempt.receipt.reservationId && e.dispatchId === attempt.decision.dispatchId)) && e.operationId === id)) {
        attempt.observer = true;
        continue;
      }
      if (store.isOperationCancelled(id)) {
        if (!store.canManageHandoff(id, handoffId, opts.handoffLifecycle) ||
            !opts.handoffLifecycle.bindOperation(handoffId, id, store, attempt.decision.dispatchId, attempt.previousDispatchId, attempt.queuedAtBudgetSeq)) continue;
        store.operationHandoffMap.set(id, { handoffId, dispatchId: attempt.decision.dispatchId, lifecycle: opts.handoffLifecycle, digest });
        void store.cleanupCancelled(id).catch(() => { /* retain the cleanup for retry */ });
        continue;
      }
      const lifecycle = opts.handoffLifecycle;
      const delivered = attempt.deliveryEligible, receipt = attempt.receipt;
      if ((attempt.ready || receipt.status === "queued") && attempt.queueLifecycleId !== runtimeId(lifecycle)) {
        attempt.observer = true;
        attempt.ready = undefined;
        // Preserve the issued ticket and its sequence internally for a
        // reader created before any successor reservation exists.
        if (receipt.status !== "queued")
          attempt.receipt = { ...receipt, status: "target_unavailable", queueOwner: "none", queueTicket: null };
        continue;
      }
      if (receipt.status === "queued" && !attempt.budget) {
        store.operationHandoffMap.set(id, { handoffId, dispatchId: receipt.dispatchId, lifecycle, digest, deferred: true });
        continue;
      }
      if (receipt.status === "confirmed" && receipt.handoffId === handoffId && receipt.reservationId &&
          delivered?.packetDigest === digest && delivered.operationId === id && delivered.dispatchId === receipt.dispatchId &&
          attempt.ack?.transportStatus === "acked" && lifecycle instanceof InMemoryHandoffLifecyclePort && opts.budget) {
        const history = reservationHistory(opts.budget, attempt.decision, receipt.reservationId);
        const status = lifecycle.deliveryStatus(handoffId, store.authorityFor(id), delivered);
        if (history?.confirmed && history.terminal !== "released" && history.admitted === receipt.dispatchAdmittedSeq &&
            (status === "pending" || status === "accepted" || status === "rejected")) {
          attempt.receipt = { ...receipt, twoPhaseHandoffStatus: status };
          store.operationHandoffMap.set(id, { handoffId, dispatchId: receipt.dispatchId, lifecycle, digest,
            observesDelivery: () => lifecycle.deliveryStatus(handoffId, store.authorityFor(id), delivered) === "pending" });
          continue;
        }
      }
      // A rebuilt lifecycle still needs the verified binding to project the
      // terminal fact. It cannot authorize another acceptance.
      if (["accepted", "rejected"].includes(receipt.twoPhaseHandoffStatus) && !opts.budget) continue;
      if (!store.linkHandoff(id, handoffId, opts.handoffLifecycle, digest)) {
        attempt.observer = true;
        attempt.closed = true;
        attempt.ready = undefined;
        if (attempt.receipt.status !== "queued")
          attempt.receipt = { ...attempt.receipt, status: "target_unavailable" };
        continue;
      }
      const proof = store.deliveryProof(id, handoffId);
      if (proof) opts.handoffLifecycle.bindDeliveredHandoff(handoffId, proof);
    }
    return store;
  }

  deliveryResolution(id: string, dispatchId: string) {
    const a = this.attempts.get(id);
    if (a?.observer && a.budget && !a.claiming &&
        (a.receipt.status === "queued" || a.observedQueueDispatchId === dispatchId)) {
      this.reconcile(a, a.budget);
      if (dispatchId === a.observedQueueDispatchId) dispatchId = a.decision.dispatchId;
    }
    const events = a?.budget?.listEvents(a.decision.taskId) ?? [];
    const hold = events.find(e => e.type === "budget.reserved" && e.operationId === id && e.dispatchId === dispatchId);
    const terminal = events.find(e =>
      (e.type === "budget.queue_revoked" && e.reason !== "stale_revision" && e.operationId === id && e.previousDispatchId === dispatchId) ||
      (e.type === "budget.released" && e.operationId === id && e.reason === "cancelled" &&
        hold?.type === "budget.reserved" && hold.reservationId === e.reservationId) ||
      (e.type === "budget.operation_cancelled" || e.type === "budget.handoff_accepted" || e.type === "budget.handoff_rejected") &&
      e.operationId === id && e.dispatchId === dispatchId);
    if (terminal?.type === "budget.handoff_rejected") return "rejected" as const;
    if (terminal?.type === "budget.handoff_accepted") return "accepted" as const;
    return terminal ? "cancelled" as const : null;
  }

  commitHandoffRejection(operationId: string, handoffId: string, dispatchId: string) {
    const a = this.currentAttempt(operationId);
    const link = this.operationHandoffMap.get(operationId);
    if (!a || a.observer || link?.handoffId !== handoffId || link.dispatchId !== dispatchId ||
        a.decision.dispatchId !== dispatchId) return false;
    // Native writes become durable before the transport ACK supplies a
    // delivery proof. Only a genuinely unsent attempt may reject locally.
    const reservationId = a.receipt.reservationId;
    const history = a.budget && reservationId ? reservationHistory(a.budget, a.decision, reservationId) : null;
    if (!history?.confirmed || history.terminal === "released") {
      // An older checkpoint may predate even the reservation. Absence of
      // local proof cannot override a later write on the same operation.
      if (!a.budget || a.deliveryEligible || (a.admitted && !history) ||
          a.budget.listEvents(a.decision.taskId).some(e => e.type === "budget.send_finalized" &&
            e.operationId === operationId)) return false;
      return undefined;
    }
    if (!a.budget?.rejectDelivered || !reservationId || !a.executorId || !a.admitted ||
        history.admitted !== a.admitted || !matchingOwner(history.executorDigest, a.executorId) ||
        (a.deliveryEligible && (a.deliveryEligible.dispatchId !== dispatchId ||
          a.deliveryEligible.packetDigest !== link.digest))) return false;
    return a.budget.rejectDelivered({ taskId: a.decision.taskId, operationId, dispatchId,
      reservationId, executorId: a.executorId });
  }

  commitHandoffAcceptance(c: HandoffAcceptanceCredential, proof: HandoffDeliveryProof, stillPending?: () => boolean) {
    const a = this.currentAttempt(c.operationId);
    const link = this.operationHandoffMap.get(c.operationId);
    if (!a?.budget || !a.executorId || a.observer || !a.receipt.reservationId || !link || !stillPending) return false;
    return a.budget.acceptDelivered({ taskId: a.decision.taskId, operationId: c.operationId,
      dispatchId: proof.dispatchId, reservationId: a.receipt.reservationId, executorId: a.executorId }, () => {
      try {
        if (!link.lifecycle.ownsPending(c.handoffId, c.operationId, this, proof.dispatchId) ||
            c.matterId !== proof.matterId || c.acknowledgedRevision !== proof.matterRevision ||
            !sessionRefsEqual(c.acceptedBy, proof.targetRef) ||
            !isDeepStrictEqual(this.deliveryProof(c.operationId, c.handoffId), proof)) return false;
        const live = link.lifecycle.readMatterState?.(proof.matterId);
        return !!live && !live.cancelled && live.matterRevision === proof.matterRevision &&
          this.operationHandoffMap.get(c.operationId) === link && stillPending();
      } catch { return false; }
    });
  }

  [canBind](id: string, handoffId: string, dispatchId: string, lifecycle: HandoffLifecyclePort) {
    const a = this.attempts.get(id);
    if (!a || a.observer || !a.budget || (a.receipt.handoffId && a.receipt.handoffId !== handoffId)) return false;
    if (a.claiming?.decision.dispatchId === dispatchId) return true;
    if (a.decision.dispatchId !== dispatchId || !this.canManageHandoff(id, handoffId, lifecycle)) return false;
    const held = a.ready?.reservationId ?? a.receipt.reservationId;
    if (!held) return !!a.executorId || a.receipt.status === "queued" || a.receipt.status === "cancelled";
    const history = reservationHistory(a.budget, a.decision, held);
    return !!history && (history.terminal === "released" || !history.executorDigest ||
      !!matchingOwner(history.executorDigest, a.executorId, a.successorOwner));
  }

  [matchesNativeSession](id: string, entry: Pending) {
    const a = this.attempts.get(id), proof = a?.deliveryEligible;
    return !!a && !!proof && verifiedDelivery(a, id, entry.packet.handoffId) &&
      proof.targetRef.sessionId === entry.sessionId && matchesDelivery(entry.packet, proof);
  }

  [matchesHandoff](id: string, handoffId: string, digest: string) {
    const a = this.attempts.get(id), link = this.observedHandoffs.get(id);
    return !a?.deliveryConflict && a?.decision.operationId === id && a.receipt.handoffId === handoffId &&
      a.packetDigest === digest && link?.handoffId === handoffId && link.digest === digest &&
      (!a.deliveryEligible || verifiedDelivery(a, id, handoffId)) &&
      (!a.contentDigest || a.contentDigest === digest);
  }

  [observedResolution](id: string, handoffId: string, digest: string) {
    if (!this[matchesHandoff](id, handoffId, digest)) return null;
    // Reconcile against the original ledger before selecting the dispatch.
    // A queued reader can outlive several successors.
    const a = this.currentAttempt(id);
    return a ? this.deliveryResolution(id, a.decision.dispatchId) : null;
  }

  private observeAttempt(id: string) {
    const link = this.operationHandoffMap.get(id);
    if (!link) return;
    this.observedHandoffs.set(id, { handoffId: link.handoffId, digest: link.digest });
    if (link.lifecycle instanceof InMemoryHandoffLifecyclePort)
      link.lifecycle[observeRecovery](link.handoffId, id, link.digest, this);
    this.operationHandoffMap.delete(id);
  }

  private reconcile(a: Attempt, budget: TaskBudgetPort) {
    const changed = reconcileTicket(a, budget);
    if (a.observer) this.observeAttempt(a.decision.operationId);
    return changed;
  }

  private currentAttempt(id: string) {
    const a = this.attempts.get(id);
    const lifecycle = this.recoveredDeliveries.get(id);
    if (a?.deliveryEligible && lifecycle && !a.deliveryConflict &&
        !lifecycle[matchesRecoveredDelivery](a.receipt.handoffId!, a.deliveryEligible)) invalidateDelivery(a);
    if (a?.deliveryConflict) return a;
    // reserveAttempt clears ready before the exclusive ledger claim. Losing
    // that claim is permanent, even if the winning executor later requeues.
    if (a?.budget && a.previousDispatchId && a.executorId && !a.observer && a.receipt.reservationId) {
      const claim = a.budget.listEvents(a.decision.taskId).find(e => e.type === "budget.execution_claimed" &&
        e.operationId === id && e.reservationId === a.receipt.reservationId);
      if (claim?.type === "budget.execution_claimed" && !matchingOwner(claim.executorDigest, a.executorId)) {
        a.observer = true;
        this.observeAttempt(id);
      }
    }
    if (a?.budget && !a.claiming && (a.ready || a.receipt.status === "queued" ||
        (a.observer && a.receipt.reservationId && !a.deliveryEligible)))
      this.reconcile(a, a.budget);
    if (!a || (a.receipt.status !== "confirmed" && !a.admitted)) return a;
    const resolution = this.deliveryResolution(id, a.decision.dispatchId);
    if (resolution === "cancelled") {
      a.receipt = { ...a.receipt, status: "cancelled", checkBeforeRetryHint: undefined,
        ...(a.receipt.handoffId ? { twoPhaseHandoffStatus: "cancelled" as const } : {}) };
      if (!a.deliveryEligible) a.ack = { operationId: id, dispatchId: a.decision.dispatchId, transportStatus: "cancelled" };
    } else if (resolution === "rejected" && !a.deliveryEligible) {
      // A rejection is not transport evidence for a pre-ACK checkpoint.
      a.receipt = { ...a.receipt, twoPhaseHandoffStatus: "rejected" };
    } else if (resolution === "accepted" || resolution === "rejected") {
      a.closed = true;
      a.receipt = { ...a.receipt, status: "confirmed", twoPhaseHandoffStatus: resolution, checkBeforeRetryHint: undefined };
      if (a.ack?.transportStatus !== "acked") a.ack = { operationId: id, dispatchId: a.decision.dispatchId, transportStatus: "acked" };
    }
    return a;
  }

  isOperationCancelled(id: string) {
    return this.currentAttempt(id)?.receipt.status === "cancelled";
  }

  authorityFor(id: string) {
    const budget = this.attempts.get(id)?.budget;
    return budget?.budgetAuthority ?? budget;
  }

  hasActiveWriter(id: string) {
    const a = this.attempts.get(id), held = a?.receipt.reservationId;
    if (!a || !a.budget || a.observer || a.ready) return false;
    if (!held) return !!a.executorId && !a.closed;
    const history = reservationHistory(a.budget, a.decision, held);
    if (!history || history.terminal === "released") return false;
    return !!a.deliveryEligible || (!!a.admitted && history.confirmed) || !!matchingOwner(history.executorDigest, a.executorId);
  }

  private canManageHandoff(id: string, handoffId: string, lifecycle: HandoffLifecyclePort) {
    const a = this.attempts.get(id);
    if (!a || a.observer || (lifecycle instanceof InMemoryHandoffLifecyclePort &&
        lifecycle.boundToAnotherWriter(handoffId, this))) return false;
    const events = a.budget?.listEvents(a.decision.taskId) ?? [];
    const latest = [...events].reverse().find(e => e.type === "budget.reserved" && e.operationId === id);
    if (latest?.type !== "budget.reserved") return true;
    if (a.claiming && matchesSuccessor(latest, a.claiming.proof, a.claiming.decision.dispatchId)) return true;
    if (a.receipt.status === "queued") return latest.seq <= (a.queuedAtBudgetSeq ?? 0);
    if (latest.dispatchId && latest.dispatchId !== a.decision.dispatchId) return false;
    const claim = events.find(e => e.type === "budget.execution_claimed" && e.reservationId === latest.reservationId);
    if (claim?.type === "budget.execution_claimed" && a.ready) return false;
    return true;
  }

  linkHandoff(id: string, handoffId: string, lifecycle: HandoffLifecyclePort, digest: string,
    sourceSession?: SessionRef, registerOwnership?: (ownsPending: () => boolean) => void, initialPacket?: PortableHandoffPacketV2, preparedBrief?: string) {
    const a = this.attempts.get(id);
    const old = this.operationHandoffMap.get(id);
    if (!a || this.isOperationCancelled(id) || (old && (old.handoffId !== handoffId || old.lifecycle !== lifecycle || old.digest !== digest)))
      throw new Error("conflicting handoff");
    const { dispatchId } = a.decision;
    if (a.packetDigest !== undefined && a.packetDigest !== digest) return false;
    if (a.queueDigest && a.queueDigest !== queueDigest(a.decision, digest)) return false;
    if (initialPacket) {
      if (preparedBrief === undefined || packetDigest(initialPacket) !== digest) return false;
      const briefDigest = canonicalDigest(preparedBrief);
      if (a.preparedBriefDigest && a.preparedBriefDigest !== briefDigest) return false;
      a.preparedBriefDigest = briefDigest;
    }
    if (!this.canManageHandoff(id, handoffId, lifecycle)) return false;
    let bindingFailed = false;
    try {
      if (!lifecycle.bindOperation(handoffId, id, this, dispatchId, a.previousDispatchId, a.queuedAtBudgetSeq, initialPacket)) return false;
    } catch (error) {
      if (error instanceof StaleMatterRevision) throw error;
      // A failed reply may follow a successful bind. Retain only the exact
      // writer's link for cancellation, never a competing store's handoff.
      if (!initialPacket || !lifecycle.ownsPending(handoffId, id, this, dispatchId)) throw error;
      bindingFailed = true;
    }
    // Keep the validated packet identity independent of the checkpoint's
    // lifecycle links, including the interval before a native ACK exists.
    a.packetDigest = digest;
    // Capture the actual store, even when the host exposes bound port methods.
    registerOwnership?.(() => {
      // Ownership checks can synchronously advance or cancel the matter.
      if (!lifecycle.ownsPending(handoffId, id, this, dispatchId)) return false;
      const live = lifecycle.readMatterState?.(a.decision.stepContract.matterId);
      if (!live) throw new Error("matter_state_unavailable");
      return !live.cancelled && live.matterRevision === a.receipt.matterRevision;
    });
    if (sourceSession) a.sourceSession = structuredClone(sourceSession);
    this.operationHandoffMap.set(id, { handoffId, dispatchId, lifecycle, digest });
    a.receipt = { ...a.receipt, handoffId, twoPhaseHandoffStatus: "pending" };
    if (bindingFailed) throw new OwnedBindingError("handoff binding failed after ownership transfer");
    return true;
  }

  async reserveAttempt(d: Decision, budget?: TaskBudgetPort, executorId?: string): ReturnType<DispatchOperationStorePort["reserveAttempt"]> {
    const old = this.currentAttempt(d.operationId);
    if (old?.deliveryEligible && !old.budget)
      return { outcome: "conflict_existing", existing: uncertainDelivery(structuredClone(old.receipt)) };
    if (old?.claiming) return { outcome: "conflict_existing", existing: structuredClone(old.receipt) };
    if (old) {
      if (budget && (old.ready || old.receipt.status === "queued")) {
        if (matchesQueueBudget(old, budget)) {
          if (!this.reconcile(old, budget) && !old.observer) old.budget = budget;
        } else if (old.receipt.status === "queued") {
          return { outcome: "conflict_existing", existing: { ...structuredClone(old.receipt),
            status: "target_unavailable", queueOwner: "none", queueTicket: null } };
        }
      }
      if (old.observer && old.receipt.status === "queued")
        return { outcome: "conflict_existing", existing: { ...structuredClone(old.receipt), status: "target_unavailable", queueOwner: "none", queueTicket: null } };
      if (old.ready && old.decision.handoffMode === "portable_packet" && !this.operationHandoffMap.has(d.operationId))
        return { outcome: "conflict_existing", existing: { ...structuredClone(old.receipt), status: "target_unavailable" } };
      if (old.ready && isDeepStrictEqual(d, old.decision)) {
        const dequeueReservation = old.ready;
        old.ready = undefined;
        old.executorId = executorId;
        return { outcome: "reserved", dequeueReservation, successorOwner: old.successorOwner };
      }
      if (old.ready && old.decision.dispatchId === d.dispatchId) {
        // A conflicting claim must not strand a dequeue hold. A duplicate
        // after a successful claim has no ready slot and cannot release it.
        await this.markOperationCancelled(d.operationId, old.decision.stepContract.matterId,
          old.receipt.matterRevision, Date.now());
      }
      return { outcome: "conflict_existing", existing: structuredClone(old.receipt) };
    }
    this.attempts.set(d.operationId, { budget, executorId, decision: structuredClone(d), receipt: structuredClone(initial(d)) });
    return { outcome: "reserved" };
  }

  bindExecutor(d: Decision, budget: TaskBudgetPort, executorId: string) {
    const a = this.attempts.get(d.operationId);
    if (!a || a.closed || a.observer || a.ready || !executorId || !isDeepStrictEqual(a.decision, d) ||
        (a.executorId && a.executorId !== executorId) || (a.budget && a.budget !== budget)) return false;
    a.budget = budget;
    a.executorId = executorId;
    return true;
  }

  ownsReservation(id: string, reservationId: string, budget: TaskBudgetPort) {
    const a = this.attempts.get(id);
    return !!a && !a.closed && a.budget === budget && a.receipt.reservationId === reservationId;
  }

  deliveryProof(id: string, handoffId: string) {
    const a = this.currentAttempt(id);
    return a?.receipt.status === "confirmed" && a.receipt.handoffId === handoffId && a.deliveryEligible &&
      this.operationHandoffMap.get(id)?.digest === a.packetDigest && verifiedDelivery(a, id, handoffId)
      ? structuredClone(a.deliveryEligible) : null;
  }

  admit(d: Decision, seq: number, reservationId: string, executorId: string) {
    const a = this.attempts.get(d.operationId);
    if (!a || a.closed || a.admitted || a.decision.dispatchId !== d.dispatchId ||
        a.receipt.reservationId !== reservationId || !a.budget?.verifyReservationActive(d.taskId, d.operationId, reservationId)) return false;
    if (a.executorId !== executorId) return false;
    a.admitted = seq;
    a.receipt = { ...a.receipt, dispatchAdmittedSeq: seq, reservationId };
    return true;
  }

  recordAck(d: Decision, ack: RawBridgeDeliveryAck) {
    const a = this.attempts.get(d.operationId);
    if (a && !a.deliveryEligible && a.decision.dispatchId === d.dispatchId && ack.operationId === d.operationId && ack.dispatchId === d.dispatchId)
      a.ack = structuredClone(ack);
  }

  async commitAttemptResult(dispatchId: string, operationId: string, receipt: Receipt) {
    const a = this.currentAttempt(operationId);
    const no = { committed: false, recordedLateFactAfterCancel: false };
    if (!a || a.decision.dispatchId !== dispatchId || receipt.operationId !== operationId || receipt.dispatchId !== dispatchId) return no;
    if (!receipt.dispatchAdmittedSeq && !a.closed) a.admitted = undefined;
    if (a.receipt.status === "cancelled") {
      if (receipt.status === "cancelled" && !a.receipt.lateDeliveredAfterCancel) {
        a.receipt = { ...structuredClone(receipt), status: "cancelled", queueOwner: "none", queueTicket: null,
          lateDeliveredAfterCancel: !!a.admitted && a.admitted === receipt.dispatchAdmittedSeq && !!receipt.lateDeliveredAfterCancel };
        return { committed: true, recordedLateFactAfterCancel: !!a.receipt.lateDeliveredAfterCancel };
      }
      if (!a.admitted || a.admitted !== receipt.dispatchAdmittedSeq || a.receipt.lateDeliveredAfterCancel ||
          !(receipt.status === "confirmed" || receipt.lateDeliveredAfterCancel)) return no;
      a.receipt = { ...a.receipt, nativeDelivered: structuredClone(receipt.nativeDelivered), lateDeliveredAfterCancel: true };
      return { committed: false, recordedLateFactAfterCancel: true };
    }
    if (a.closed || a.receipt.twoPhaseHandoffStatus === "accepted") return no;
    if (!a.admitted && a.receipt.reservationId && a.budget)
      releaseUnsent(a.budget, a.decision.taskId, operationId, a.receipt.reservationId, "refused", a.successorOwner);
    a.closed = true;
    const link = this.operationHandoffMap.get(operationId);
    if (link && receipt.status === "confirmed" && a.admitted && a.admitted === receipt.dispatchAdmittedSeq &&
        a.ack?.transportStatus === "acked" && a.ack.detail !== "matter_revision_stale" && receipt.handoffId === link.handoffId) {
      const proof = deliveryEvidence({ ...a, receipt }, operationId, link.handoffId);
      const live = readLiveMatter(link.lifecycle, a.decision.stepContract.matterId);
      if (proof?.packetDigest === link.digest && live && !live.cancelled && live.matterRevision === proof.matterRevision)
        a.deliveryEligible = proof;
    }
    // Never publish a confirmed portable handoff without a usable proof.
    if (link && receipt.status === "confirmed" && !a.deliveryEligible) {
      await this.markOperationCancelled(operationId, a.decision.stepContract.matterId, receipt.matterRevision, Date.now());
      return no;
    }
    if (receipt.twoPhaseHandoffStatus === "rejected" && !a.admitted) this.operationHandoffMap.delete(operationId);
    a.receipt = structuredClone(link && !receipt.handoffId ?
      { ...receipt, handoffId: link.handoffId, twoPhaseHandoffStatus: "pending" as const } : receipt);
    return { committed: true, recordedLateFactAfterCancel: false };
  }

  private queueMatter(link: { lifecycle: HandoffLifecyclePort; handoffId: string }, d: Decision) {
    try {
      if (!link.lifecycle.ownsPending(link.handoffId, d.operationId, this, d.dispatchId)) return "cancelled";
      const live = link.lifecycle.readMatterState?.(d.stepContract.matterId);
      if (!live || live.cancelled) return "cancelled";
      return live.matterRevision === d.stepContract.matterRevision ? "active" : "stale";
    } catch { return "cancelled"; }
  }

  async enqueueAtomic(d: Decision, ref: SessionRef, owner: Exclude<Receipt["queueOwner"], "none">, ticket: string, contentDigest?: string) {
    const a = this.attempts.get(d.operationId);
    if (!a || a.decision.dispatchId !== d.dispatchId || !ticket.trim() ||
        !sessionRefsEqual({ ...a.receipt.selectedTarget, sessionId: a.receipt.selectedTarget.sessionId ?? "" }, ref))
      throw new Error("invalid queue target or ticket");
    if (!a.closed) {
      const link = this.operationHandoffMap.get(d.operationId);
      if (a.decision.handoffMode === "portable_packet" && !link) throw new Error("missing portable handoff");
      if (link) a.queueLifecycleId = runtimeId(link.lifecycle);
      if (!contentDigest || (a.contentDigest && a.contentDigest !== contentDigest))
        throw new Error("missing or changed queue content");
      a.contentDigest = contentDigest;
      a.queueDigest = queueDigest(a.decision, contentDigest);
      if (owner !== "local_session_queue" && owner !== "bridge_native_queue") throw new Error("invalid queue owner");
      const abortQueue = async (state: "cancelled" | "stale", issued: boolean) => {
        if (issued) {
          const revoked = revokeTicket(a.budget!, d.taskId, d.operationId, d.dispatchId, ticket,
            state === "stale" ? "stale_revision" : "cancelled");
          if (revoked) state = revoked === "stale_revision" ? "stale" : "cancelled";
        }
        if (!a.closed && state === "stale") {
          a.closed = true;
          a.admitted = undefined;
          a.ack = { operationId: d.operationId, dispatchId: d.dispatchId, transportStatus: "target_unavailable" };
          a.receipt = { ...a.receipt, status: "target_unavailable", queueTicket: null, queueOwner: "none",
            reservationId: null, dispatchAdmittedSeq: null };
        } else if (!a.closed) {
          await this.markOperationCancelled(d.operationId, d.stepContract.matterId, d.stepContract.matterRevision, Date.now());
        }
        return structuredClone(a.receipt);
      };
      const state = link ? this.queueMatter(link, a.decision) : "active";
      if (a.closed) return structuredClone(a.receipt);
      if (state !== "active") return abortQueue(state, false);
      if (!a.budget?.revokeQueueTicket || !a.budget.recordQueueEnqueue) return abortQueue("stale", false);
      try {
        if (!a.budget.recordQueueEnqueue(d.taskId, d.operationId, d.dispatchId, ticket, a.executorId))
          return abortQueue("stale", false);
      } catch {
        // A lost response does not prove a failed append. Use the same
        // issuance lookup and consumption checks as the normal path.
      }
      if (a.closed) return abortQueue("cancelled", true);
      const digest = createHash("sha256").update(ticket).digest("hex");
      const issued = [...a.budget.listEvents(d.taskId)].reverse().find(e => e.type === "budget.queue_enqueued" &&
        e.operationId === d.operationId && e.previousDispatchId === d.dispatchId && e.queueTicketDigest === digest);
      if (!issued) return abortQueue("stale", false);
      const seq = issued.seq;
      if (link) {
        let bound = false;
        try {
          bound = link.lifecycle.bindOperation(link.handoffId, d.operationId, this, d.dispatchId, a.previousDispatchId, seq);
        } catch { /* Compensate the issuance before publishing a queue receipt. */ }
        const current = bound && !a.closed ? this.queueMatter(link, a.decision) : "cancelled";
        if (a.closed) return abortQueue("cancelled", true);
        if (current !== "active") return abortQueue(current, true);
      }
      a.closed = true;
      a.executorId = undefined;
      a.queuedRef = structuredClone(ref);
      a.queuedAtBudgetSeq = seq;
      a.admitted = undefined;
      a.receipt = { ...a.receipt, status: "queued", queueOwner: owner, queueTicket: ticket, reservationId: null, dispatchAdmittedSeq: null };
      // Binding can synchronously revoke the issuance or claim its successor.
      if (this.reconcile(a, a.budget) && a.receipt.status === "queued") {
        a.queuedRef = undefined;
        a.ack = { operationId: d.operationId, dispatchId: d.dispatchId, transportStatus: "target_unavailable" };
        a.receipt = { ...a.receipt, status: "target_unavailable", queueOwner: "none", queueTicket: null };
      }
    }
    return structuredClone(a.receipt);
  }

  async reReserveOnDequeue(ref: SessionRef, decision: Decision, budget: TaskBudgetPort, ticket?: DequeueProof,
    liveInput?: Parameters<DispatchOperationStorePort["reReserveOnDequeue"]>[4]) {
    if (!liveInput) return { ok: false as const, reason: "handoff_content_mismatch" };
    const refreshed = structuredClone(decision), proof = structuredClone(ticket);
    const a = this.attempts.get(refreshed.operationId), t = refreshed.selectedTarget;
    if (a?.claiming) return { ok: false as const, reason: "queue_ticket_already_consumed" };
    if (!budget.releaseControlledReservation) return { ok: false as const, reason: "atomic_dequeue_unavailable" };
    if (a?.receipt.status === "queued") {
      if (!matchesQueueBudget(a, budget))
        return { ok: false as const, reason: "reservation_budget_mismatch" };
      if (this.reconcile(a, budget))
        return { ok: false as const, reason: "queue_ticket_already_consumed" };
      if (a.observer) return { ok: false as const, reason: "target_unavailable" };
      a.budget = budget;
    }
    const auth = this.hostAuthProvider?.();
    if (!a || a.receipt.status !== "queued" || !sessionRefsEqual(a.queuedRef, ref) || !t?.sessionId ||
        !sessionRefsEqual({ ...t, sessionId: t.sessionId }, ref) || refreshed.taskId !== a.decision.taskId ||
        refreshed.stepContract.matterId !== a.decision.stepContract.matterId || refreshed.stepContract.stepId !== a.receipt.stepId)
      return { ok: false as const, reason: "not_queued" };
    if (!proof || proof.previousDispatchId !== a.receipt.dispatchId || proof.queueOwner !== a.receipt.queueOwner ||
        proof.queueTicket !== a.receipt.queueTicket ||
        (proof.queueOwner === "bridge_native_queue" && !this.verifyBridgeDequeue?.(structuredClone(proof), structuredClone(refreshed))))
      return { ok: false as const, reason: "invalid_queue_proof" };
    if (refreshed.handoffMode !== a.decision.handoffMode)
      return { ok: false as const, reason: "handoff_mode_mismatch" };
    let deferred = this.operationHandoffMap.get(refreshed.operationId);
    if (refreshed.handoffMode === "portable_packet" && !deferred)
      return { ok: false as const, reason: "target_unavailable" };
    if (!a.contentDigest || a.queueDigest !== queueDigest(refreshed, a.contentDigest))
      return { ok: false as const, reason: "handoff_content_mismatch" };
    if (deferred?.deferred) {
      if (!this.linkHandoff(refreshed.operationId, deferred.handoffId, deferred.lifecycle, deferred.digest))
        return { ok: false as const, reason: "target_unavailable" };
      deferred = this.operationHandoffMap.get(refreshed.operationId);
    }
    if (deferred) {
      const live = readLiveMatter(deferred.lifecycle, a.decision.stepContract.matterId);
      if (!live || live.cancelled || live.matterRevision !== a.receipt.matterRevision ||
          refreshed.stepContract.matterRevision !== a.receipt.matterRevision ||
          !deferred.lifecycle.isPendingDispatch(deferred.handoffId, refreshed.operationId, proof.previousDispatchId))
        return { ok: false as const, reason: "revoked" };
    }
    if (refreshed.decisionKind === "refuse" || refreshed.decisionKind === "clarify" ||
        refreshed.stepContract.matterRevision < a.receipt.matterRevision ||
        !auth || !targetAllowed(refreshed, auth) || !verifyStepAuthorization7Way(refreshed.stepContract, auth, true, Date.now()).ok) {
      await this.markOperationCancelled(refreshed.operationId, a.decision.stepContract.matterId, a.receipt.matterRevision, Date.now());
      return { ok: false as const, reason: "revoked" };
    }
    // Rebuild after all host and lifecycle callbacks. A mismatch leaves
    // the original ticket untouched, including on a restored queue.
    // Snapshot only data. Rechecking it under the budget lock must not call
    // the host's evidence or lifecycle ports a second time.
    const content = () => {
      const { handoff, hostAuth, trustedRecord, provenanceLabel } = liveInput;
      const { evidence, ...body } = handoff;
      return canonicalDigest({ body: { ...body, handoffLifecycle: undefined },
        evidence: { ...evidence, snapshotPort: undefined }, hostAuth, trustedRecord, provenanceLabel });
    };
    const source = liveInput.handoff?.evidence;
    if (!source) return { ok: false as const, reason: "handoff_content_mismatch" };
    const snapshot = "snapshotPort" in source ? source.snapshotPort : undefined;
    let prepared, digest: string;
    try {
      digest = content();
      prepared = prepare({ ...liveInput, decision: refreshed });
    } catch { return { ok: false as const, reason: "handoff_content_mismatch" }; }
    if (!prepared || !isDeepStrictEqual(decision, refreshed) || !isDeepStrictEqual(ticket, proof) ||
        !isDeepStrictEqual(liveInput.hostAuth, auth) ||
        (liveInput.handoff.mode === "portable_packet" && (liveInput.handoff.handoffLifecycle !== deferred?.lifecycle ||
          canonicalDigest(prepared.stepContract.brief) !== a.preparedBriefDigest)) ||
        queueDigest(refreshed, preparedDigest(prepared)) !== a.queueDigest)
      return { ok: false as const, reason: "handoff_content_mismatch" };
    if (this.attempts.get(refreshed.operationId) !== a || this.isOperationCancelled(refreshed.operationId))
      return { ok: false as const, reason: "queue_ticket_already_consumed" };
    const claiming: Decision = structuredClone({ ...refreshed, decisionKind: "dispatch_now", dispatchId: randomUUID() });
    const successorOwner = randomUUID();
    a.claiming = { decision: claiming, proof: structuredClone(proof), successorOwner };
    a.budget = budget;
    // Host callbacks above may have synchronously consumed the same ticket.
    if (this.reconcile(a, budget)) {
      a.claiming = undefined;
      return { ok: false as const, reason: "queue_ticket_already_consumed" };
    }
    const contentCurrent = () => {
      try {
        const { handoff } = liveInput;
        return isDeepStrictEqual(decision, refreshed) && isDeepStrictEqual(ticket, proof) &&
          (handoff.mode !== "portable_packet" || handoff.handoffLifecycle === deferred?.lifecycle) &&
          ("snapshotPort" in handoff.evidence ? handoff.evidence.snapshotPort : undefined) === snapshot &&
          content() === digest;
      } catch { return false; }
    };
    const port = budget as TaskBudgetPort & Partial<Pick<TaskBudgetController, "reserveSuccessor">>;
    try {
      if (!port.reserveSuccessor) return { ok: false as const, reason: "atomic_dequeue_unavailable" };
      let rollback: ((restore: (previous: string, ticket: string, seq: number) => false | (() => void)) => boolean) | undefined;
      let transferred = !a.receipt.handoffId;
      const r = port.reserveSuccessor(claiming.taskId, claiming.operationId, claiming.costEstimate.budget1xTokens, {
        previousDispatchId: proof.previousDispatchId, queueTicket: proof.queueTicket, dispatchId: claiming.dispatchId, executorId: successorOwner,
      }, restore => {
        rollback = restore;
        const link = this.operationHandoffMap.get(claiming.operationId);
        if (!link) return !a.receipt.handoffId;
        try {
          if (!link.lifecycle.bindOperation(link.handoffId, claiming.operationId, this, claiming.dispatchId,
              proof.previousDispatchId)) return false;
        } catch { return false; }
        link.dispatchId = claiming.dispatchId;
        transferred = true;
        return true;
      }, contentCurrent);
      // A refused transfer already released the successor under the budget
      // lock. Cancel the original binding while this claim still owns it.
      if (!transferred && (rollback || r.allowed)) {
        if (r.allowed) releaseHold(budget, claiming.taskId, claiming.operationId, r.reservationId, "cancelled", successorOwner);
        await this.markOperationCancelled(claiming.operationId, claiming.stepContract.matterId,
          claiming.stepContract.matterRevision, Date.now());
        return { ok: false as const, reason: "target_unavailable" };
      }
      if (this.attempts.get(refreshed.operationId) !== a || this.isOperationCancelled(refreshed.operationId) ||
          a.receipt.queueTicket !== proof.queueTicket || a.receipt.dispatchId !== proof.previousDispatchId) {
        if (r.allowed) releaseHold(budget, refreshed.taskId, refreshed.operationId, r.reservationId, "cancelled", successorOwner);
        return { ok: false as const, reason: "operation_cancelled" };
      }
      if (!r.allowed) {
        if (r.reason === "queue_ticket_already_consumed") this.reconcile(a, budget);
        return { ok: false as const, reason: r.reason };
      }
      if (deferred) {
        const state = this.queueMatter(deferred, claiming);
        if (state !== "active") {
          const stale = state === "stale";
          releaseHold(budget, claiming.taskId, claiming.operationId, r.reservationId, stale ? "refused" : "cancelled", successorOwner);
          this.reconcile(a, budget);
          return { ok: false as const, reason: stale ? "target_unavailable" : "revoked" };
        }
      }
      if (this.attempts.get(claiming.operationId) !== a || a.receipt.status !== "queued" ||
          a.receipt.queueTicket !== proof.queueTicket || this.operationHandoffMap.get(claiming.operationId) !== deferred) {
        releaseHold(budget, claiming.taskId, claiming.operationId, r.reservationId, "cancelled", successorOwner);
        return { ok: false as const, reason: "operation_cancelled" };
      }
      // Lifecycle callbacks can recover the hold, rotate its owner or halt
      // the budget. Commit ready only from the latest matching ledger claim.
      const active = budget.verifyReservationActive(claiming.taskId, claiming.operationId, r.reservationId);
      const view = budget.readonlyView(claiming.taskId);
      const history = reservationHistory(budget, claiming, r.reservationId);
      const owns = matchingOwner(history?.executorDigest, successorOwner);
      if (!active || view.halted || view.budgetGeneration !== r.budgetGeneration || !owns ||
          history?.generation !== r.budgetGeneration || history.terminal || history.admitted ||
          a.receipt.queueTicket !== proof.queueTicket || this.attempts.get(claiming.operationId) !== a) {
        if (owns && !history?.terminal && !history?.admitted)
          releaseHold(budget, claiming.taskId, claiming.operationId, r.reservationId, "cancelled", successorOwner);
        this.reconcile(a, budget);
        return { ok: false as const, reason: "reservation_inactive" };
      }
      if (!contentCurrent()) {
        const restored = rollback?.((previous, ticket, seq) => {
          if (this.attempts.get(claiming.operationId) !== a || a.observer || a.claiming?.successorOwner !== successorOwner ||
              a.receipt.status !== "queued" || a.receipt.queueTicket !== ticket || a.receipt.dispatchId !== previous ||
              a.receipt.queueOwner !== proof.queueOwner || this.operationHandoffMap.get(claiming.operationId) !== deferred) return false;
          const restore = deferred?.lifecycle instanceof InMemoryHandoffLifecyclePort &&
            deferred.lifecycle[restoreQueueBinding](deferred.handoffId, this, claiming.dispatchId, previous, seq);
          if (deferred && !restore) return false;
          return () => {
            if (restore) restore();
            if (deferred) deferred.dispatchId = previous;
            a.queuedAtBudgetSeq = seq;
          };
        });
        if (!restored) releaseHold(budget, claiming.taskId, claiming.operationId, r.reservationId, "cancelled", successorOwner);
        return { ok: false as const, reason: "handoff_content_mismatch" };
      }
      const next = dequeuedAttempt(a.receipt, claiming, r);
      this.attempts.set(claiming.operationId, { ...structuredClone(next), budget, successorOwner, queueLifecycleId: a.queueLifecycleId,
        packetDigest: a.packetDigest, contentDigest: a.contentDigest, queueDigest: a.queueDigest, preparedBriefDigest: a.preparedBriefDigest });
      return { ...next.ready, decision: next.decision };
    } catch (error) {
      // An observer can throw after the append. Never roll back another
      // reader's reservation, even when it was appended during our attempt.
      const own = budget.listEvents(claiming.taskId).find(e =>
        e.type === "budget.reserved" && e.operationId === claiming.operationId &&
        matchesSuccessor(e, proof, claiming.dispatchId));
      if (own?.type === "budget.reserved") {
        const cancelled = this.markOperationCancelled(claiming.operationId, claiming.stepContract.matterId,
          claiming.stepContract.matterRevision, Date.now());
        try { releaseUnsent(budget, claiming.taskId, claiming.operationId, own.reservationId, "refused", successorOwner); }
        finally { await cancelled; }
      }
      throw error;
    } finally {
      a.claiming = undefined;
    }
  }

  private async cleanupCancelled(id: string) {
    const link = this.operationHandoffMap.get(id);
    if (!link) return;
    const resolution = this.deliveryResolution(id, link.dispatchId);
    // The in-memory lifecycle projects the ledger on read. Keep the link so
    // a checkpoint can also close a freshly reconstructed pending entry.
    if (resolution === "accepted" || resolution === "rejected" || (resolution === "cancelled" && link.lifecycle instanceof InMemoryHandoffLifecyclePort)) return;
    const attempt = this.attempts.get(id)!;
    const ownsPending = link.observesDelivery ?? (() => this.canManageHandoff(id, link.handoffId, link.lifecycle) &&
      link.lifecycle.ownsPending(link.handoffId, id, this, link.dispatchId));
    try {
      if (ownsPending() && await link.lifecycle.markCancelled(link.handoffId, "operation_cancelled", attempt.receipt.verifiedAt, ownsPending) &&
          this.operationHandoffMap.get(id) === link) this.operationHandoffMap.delete(id);
    } catch { /* Keep the link for retry without losing the committed receipt. */ }
  }

  async markOperationCancelled(id: string, matterId: string, revision: number, at: number) {
    const a = this.currentAttempt(id);
    if (!a || a.observer || a.decision.stepContract.matterId !== matterId || revision < a.receipt.matterRevision) return;
    if (a.receipt.status === "cancelled") {
      const held = a.receipt.reservationId;
      if (held && a.budget) {
        const history = reservationHistory(a.budget, a.decision, held);
        const owner = matchingOwner(history?.executorDigest, a.executorId, a.successorOwner);
        if (owner && history && !history.confirmed && !history.terminal)
          releaseHold(a.budget, a.decision.taskId, id, held, "cancelled", owner);
      }
      return this.cleanupCancelled(id);
    }
    if (a.receipt.twoPhaseHandoffStatus === "accepted" || a.receipt.twoPhaseHandoffStatus === "rejected") return;
    const held = a.receipt.reservationId;
    if (a.receipt.status === "queued" && a.receipt.queueTicket && a.receipt.queueOwner !== "none") {
      if (!a.budget) return;
      const proof = { previousDispatchId: a.receipt.dispatchId, queueTicket: a.receipt.queueTicket, queueOwner: a.receipt.queueOwner };
      const revoked = revokeTicket(a.budget, a.decision.taskId, id, proof.previousDispatchId, proof.queueTicket);
      if (revoked !== "cancelled") {
        const claim = a.claiming;
        const own = claim && a.budget.listEvents(a.decision.taskId).some(e => e.type === "budget.reserved" &&
          e.operationId === id && matchesSuccessor(e, proof, claim.decision.dispatchId));
        if (!own) {
          this.reconcile(a, a.budget);
          return;
        }
      }
    }
    const history = held && a.budget ? reservationHistory(a.budget, a.decision, held) : null;
    const executor = matchingOwner(history?.executorDigest, a.executorId, a.successorOwner);
    if (history?.executorDigest && !executor && history.terminal !== "released") {
      if (a.budget && !this.reconcile(a, a.budget)) {
        a.observer = a.closed = true;
        a.ready = undefined;
      }
      this.observeAttempt(id);
      return;
    }
    const link = this.operationHandoffMap.get(id);
    if (history?.confirmed && history.terminal !== "released" && held && a.budget) {
      if (!executor || !a.budget.cancelDelivered({ taskId: a.decision.taskId, operationId: id,
          dispatchId: a.decision.dispatchId, reservationId: held, executorId: executor })) return;
    }
    if (!held && !a.claiming && a.executorId && !a.observer)
      a.budget?.cancelBeforeReserve(a.decision.taskId, id, a.decision.dispatchId, a.executorId);
    a.ready = undefined;
    a.closed = true;
    a.queuedRef = undefined;
    a.receipt = { ...a.receipt, verifiedAt: at, status: "cancelled", queueOwner: "none", queueTicket: null,
      ...(link ? { handoffId: link.handoffId, twoPhaseHandoffStatus: "cancelled" as const } : {}) };
    if (!a.deliveryEligible) a.ack = { operationId: id, dispatchId: a.decision.dispatchId, transportStatus: "cancelled" };
    // Cancellation can release a pending pre-write confirmation, never a finalized send.
    if (held && a.budget && (!a.admitted || (executor && history && !history.confirmed && !history.terminal))) {
      a.admitted = undefined;
      a.receipt = { ...a.receipt, dispatchAdmittedSeq: null };
      if (executor) {
        releaseHold(a.budget, a.decision.taskId, id, held, "cancelled", executor);
        const history = reservationHistory(a.budget, a.decision, held);
        if (!history || (!history.terminal && !history.confirmed &&
            history.executorDigest === createHash("sha256").update(executor).digest("hex")))
          throw new Error("reservation_release_conflict");
      } else releaseUnsent(a.budget, a.decision.taskId, id, held, "cancelled");
    }
    // A reservation subscriber can cancel before reserveSuccessor returns
    // its new id. Close that exact claim before yielding to any observer.
    const claim = a.claiming;
    if (claim && a.budget) {
      const successor = a.budget.listEvents(a.decision.taskId).find(e => e.type === "budget.reserved" &&
        e.operationId === id && matchesSuccessor(e, claim.proof, claim.decision.dispatchId));
      if (successor?.type === "budget.reserved") {
        a.previousDispatchId = claim.proof.previousDispatchId;
        a.decision = claim.decision;
        a.receipt = { ...a.receipt, dispatchId: claim.decision.dispatchId, reservationId: successor.reservationId };
        a.ack = { operationId: id, dispatchId: claim.decision.dispatchId, transportStatus: "cancelled" };
        a.successorOwner = claim.successorOwner;
        releaseHold(a.budget, a.decision.taskId, id, successor.reservationId, "cancelled", claim.successorOwner);
      }
    }
    await this.cleanupCancelled(id);
  }

  isAuthorizedAndActive(...[step, d, host, budget, id, now, contentDigest]: Parameters<DispatchOperationStorePort["isAuthorizedAndActive"]>) {
    const a = this.attempts.get(d.operationId);
    if (!a || a.closed || !isDeepStrictEqual(a.decision, d) || !isDeepStrictEqual(step, d.stepContract)) return { ok: false as const, cause: "cancelled" as const };
    if (a.queueDigest && (!contentDigest || a.queueDigest !== queueDigest(d, contentDigest)))
      return { ok: false as const, cause: "revoked" as const };
    const auth = this.hostAuthProvider?.() ?? host;
    if (id && !a.admitted) {
      if (a.budget && a.budget !== budget) return { ok: false as const, cause: "revoked" as const };
      a.budget = budget;
      a.receipt = { ...a.receipt, reservationId: id };
    }
    const link = this.operationHandoffMap.get(d.operationId);
    if (link) {
      if (d.handoffMode !== "portable_packet" || !link.lifecycle.ownsPending(link.handoffId, d.operationId, this, d.dispatchId))
        return { ok: false as const, cause: "cancelled" as const };
      if (a.previousDispatchId) {
        const live = link.lifecycle.readMatterState?.(a.decision.stepContract.matterId);
        if (!live) throw new Error("matter_state_unavailable");
        if (live.cancelled || live.matterRevision !== a.receipt.matterRevision)
          return { ok: false as const, cause: "cancelled" as const };
      }
    }
    if (!targetAllowed(d, auth)) return { ok: false as const, cause: "revoked" as const };
    return verifyStepAuthorization7Way(step, auth, id === null || budget.verifyReservationActive(d.taskId, d.operationId, id), now);
  }

  recordAcceptance(receipt: Receipt) {
    const a = this.attempts.get(receipt.operationId);
    if (a?.ack?.transportStatus !== "acked" || a.decision.dispatchId !== receipt.dispatchId ||
        receipt.status !== "confirmed" || (receipt.twoPhaseHandoffStatus !== "accepted" &&
        receipt.twoPhaseHandoffStatus !== "rejected") ||
        this.deliveryResolution(receipt.operationId, receipt.dispatchId) !== receipt.twoPhaseHandoffStatus) return;
    // A rejection can be committed while the original ACK is in flight,
    // bypassing commitAttemptResult. Retain the same transport evidence.
    if (!a.deliveryEligible && a.decision.handoffMode === "portable_packet") {
      const proof = deliveryEvidence({ ...a, receipt }, receipt.operationId, receipt.handoffId);
      if (!proof) return;
      a.deliveryEligible = proof;
    }
    a.closed = true;
    a.receipt = structuredClone(receipt);
  }

  async lookupOperation(id: string) {
    const a = this.currentAttempt(id);
    if (!a) return null;
    if (a.receipt.status === "cancelled") return { operationId: id, dispatchId: a.decision.dispatchId,
      transportStatus: "cancelled" as const, lateDeliveredAfterCancel: a.receipt.lateDeliveredAfterCancel };
    if (a.receipt.status === "queued") return { operationId: id, dispatchId: a.decision.dispatchId,
      transportStatus: "queued" as const, queueTicket: a.observer ? null : a.receipt.queueTicket };
    if (a.deliveryConflict || (a.deliveryEligible && (!a.budget || a.receipt.identityMismatchAlert.mismatched)))
      return { operationId: id, dispatchId: a.decision.dispatchId, transportStatus: "uncertain" as const };
    return structuredClone(a.ack ?? null);
  }
}

function prepare(input: Pick<DispatchExecutionInputV2, "decision" | "handoff" | "hostAuth" | "trustedRecord" | "provenanceLabel">) {
  const { decision: d, handoff: h, hostAuth } = input;
  const labels = input.provenanceLabel ? [input.provenanceLabel.trim()] : [];
  const t = d.selectedTarget!, s = d.stepContract;
  if (!targetAllowed(d, hostAuth) || h.mode !== d.handoffMode || !stripProvenanceBanners(s.brief, labels).strippedText) return null;
  if (h.evidence.evidenceStatus === "not_applicable_open_new_no_prior_history" &&
      (d.requestedTarget.sessionId || d.candidates.length)) return null;
  const evidence = evaluateHandoffSourceEvidenceBundle(h.evidence, d, hostAuth, t.action, h.mode, input.trustedRecord);
  if (!evidence.ok) return null;
  const slice = evidence.verifiedSlice;
  if (h.evidence.evidenceStatus === "from_source_snapshot") {
    const { sourceConstraintsHeadCount: head, sourceTotalConstraintsCount: total, retrievalHint } = h.evidence;
    if (!slice || slice.ref.accountScope !== hostAuth.accountScope || !Number.isSafeInteger(total) || !Number.isSafeInteger(head) || head < 0 || head > total ||
        slice.unreadableNotice || slice.estimatedTokens > (retrievalHint?.maxEvidenceTokens ?? 16000) ||
        new Set(slice.items.filter(i => i.kind === "constraint" || i.kind === "negation").map(i => i.itemId)).size < total) return null;
  }
  const constraints = [...new Set([...s.hardConstraints, ...(slice?.items ?? [])
    .filter(i => i.protected || i.kind === "constraint" || i.kind === "negation").map(i => i.text)])];
  const redactions: PreparedDeliveryPayload["redactionsApplied"][number][] = [];
  function clean(text: string) {
    const safe = redactTextDeepV2(stripProvenanceBanners(text, labels).strippedText);
    redactions.push(...safe.redactions);
    return safe.text;
  }
  const brief = clean(s.brief);
  const stepContract: Decision["stepContract"] = {
    planId: s.planId, matterId: s.matterId, matterRevision: s.matterRevision, stepId: s.stepId,
    operationId: s.operationId, index: s.index, act: s.act, kind: s.kind, size: s.size,
    role: s.role, participantId: s.participantId, workspaceDir: s.workspaceDir, brief,
    acceptanceCriteria: s.acceptanceCriteria, hardConstraints: s.hardConstraints, forbiddenActions: s.forbiddenActions,
    touchScope: s.touchScope, readOnly: s.readOnly, clarified: s.clarified,
    requiresConfirmBeforeSideEffect: s.requiresConfirmBeforeSideEffect, expectedAuthorizationRevision: s.expectedAuthorizationRevision,
    approvalGrant: s.approvalGrant, excludeEngines: s.excludeEngines, pinnedEngine: s.pinnedEngine,
    requiresPledge: s.requiresPledge, inputs: s.inputs, requiredForAcceptance: s.requiredForAcceptance,
    cancelledInRevision: s.cancelledInRevision,
  };
  let body: string;
  let packet: PreparedDeliveryPayload["handoffPacket"];
  if (h.mode === "portable_packet") {
    const p = h.portableHandoff;
    if (!slice || !sessionRefsEqual(p.from.ref, slice.ref) || p.sourceEvidenceDigest !== slice.snapshotDigest ||
        p.to.accountScope !== t.accountScope || p.to.engine !== t.engine || p.to.computerId !== t.computerId ||
        p.to.sessionId !== t.sessionId || p.operationId !== d.operationId || p.matterId !== s.matterId ||
        p.matterRevision !== s.matterRevision) return null;
    const protectedConstraintsAndNegations = [...p.protectedConstraintsAndNegations.map(clean),
      ...handoffConstraintLines(constraints.map(clean), s.forbiddenActions.map(clean))];
    const built = buildPortableHandoffPacketV2({ ...p, protectedConstraintsAndNegations, sections: {
      ...p.sections, hardConstraints: [...p.sections.hardConstraints, ...protectedConstraintsAndNegations] } });
    if (!built.ok || !validatePortableHandoffPacketV2(built.packet).valid) return null;
    redactions.push(...built.packet.redactions);
    packet = { mode: h.mode, packet: built.packet, handoffId: p.handoffId };
    body = [brief, ...portableHandoffLines(built.packet.sections)].join("\n");
  } else {
    const hardConstraints = constraints.map(clean), forbiddenActions = s.forbiddenActions.map(clean);
    const context = handoffConstraintLines(hardConstraints, forbiddenActions);
    if (h.mode === "hot_brief") {
      const briefText = [clean(h.briefText), ...context].join("\n");
      const briefTokens = estimateHandoffTokensV2(briefText);
      if (!(h.briefTokens >= 0 && h.briefTokens <= 10000) || briefTokens > 10000) return null;
      packet = { mode: h.mode, briefText, briefTokens, preservesNegations: true };
      body = [brief, briefText].join("\n");
    } else {
      packet = { mode: h.mode, stepBrief: brief, hardConstraints, forbiddenActions };
      body = [brief, ...context].join("\n");
    }
  }
  const prompt = decoratePromptWithProvenanceV2({ dispatchId: d.dispatchId, operationId: d.operationId,
    matterId: s.matterId, matterRevision: s.matterRevision, label: input.provenanceLabel }, body);
  if (!prompt.ok || /[\r\n]/.test(prompt.banner)) return null;
  return { stepContract, handoffPacket: packet, decoratedPrompt: prompt.decoratedPrompt, provenanceBanner: prompt.banner, redactionsApplied: redactions };
}

function preparedDigest(prepared: NonNullable<ReturnType<typeof prepare>>) {
  const packet = prepared.handoffPacket;
  return packet.mode === "portable_packet" ? packetDigest(packet.packet) :
    canonicalDigest({ brief: prepared.stepContract.brief, packet });
}

export async function prepareQueuedHandoff(input: DispatchExecutionInputV2) {
  const { decision, handoff, operationStore } = input;
  let boundId: string | undefined;
  const stale = (): { stale: Receipt } => ({ stale: { ...initial(decision), status: "target_unavailable",
    ...(boundId ? { handoffId: boundId, twoPhaseHandoffStatus: "pending" as const } : {}) } });
  try {
    const prepared = prepare(input);
    if (!prepared) return false;
    const hp = prepared.handoffPacket;
    if (hp.mode !== "portable_packet") return preparedDigest(prepared);
    if (handoff.mode !== "portable_packet") return false;
    const lifecycle = handoff.handoffLifecycle;
    let ownsPending: () => boolean = () => false;
    if (!operationStore.linkHandoff(decision.operationId, hp.handoffId, lifecycle, packetDigest(hp.packet),
        hp.packet.from.ref, check => { ownsPending = check; }, hp.packet, prepared.stepContract.brief)) return false;
    boundId = hp.handoffId;
    await lifecycle.persistPending(hp.packet);
    const owned = ownsPending();
    const live = lifecycle.readMatterState?.(hp.packet.matterId);
    if (!live || live.cancelled || operationStore.isOperationCancelled(decision.operationId)) return false;
    if (live.matterRevision !== hp.packet.matterRevision) return stale();
    return owned && preparedDigest(prepared);
  } catch (error) { return error instanceof StaleMatterRevision ? stale() : false; }
}

function boundedText(text: string) {
  if (text.length > 64_000) throw new Error("unsafe_unredactable_payload");
  return text;
}

function sanitizePayload(payload: Omit<PreparedDeliveryPayload, "dispatchAdmittedSeq" | "expectedPromptSha256">) {
  if (!["owner", "worker", "reviewer"].includes(payload.stepContract.role)) throw new Error("invalid step role");
  boundedText(JSON.stringify(payload));
  const records = [...payload.redactionsApplied];
  const clean = redactValueDeepV2(payload, records) as typeof payload;
  // Redaction must never substitute an authorization, route or reservation.
  for (const field of ["admissionPrecondition", "target", "dispatchId", "operationId", "reservationId"] as const)
    if (!isDeepStrictEqual(clean[field], payload[field])) throw new Error("unsafe routing metadata");
  if (payload.handoffPacket.mode === "portable_packet" &&
      (clean.handoffPacket.mode !== "portable_packet" ||
       packetDigest(clean.handoffPacket.packet) !== packetDigest(payload.handoffPacket.packet)))
    throw new Error("handoff_packet_changed_after_persistence");
  const result = { ...clean, redactionsApplied: records };
  if (detectUnredactedSecretsDeepV2(result.decoratedPrompt).length || detectUnredactedSecretsV2(boundedText(JSON.stringify(result))).length) throw new Error("unsafe_unredactable_payload");
  return { ...result, expectedPromptSha256: createHash("sha256").update(result.decoratedPrompt).digest("hex") };
}

export async function executeDispatchV2(input: DispatchExecutionInputV2): Promise<Receipt> {
  const { decision: d, budget } = input;
  const { taskId, dispatchId, operationId } = d;
  const executorId = randomUUID();
  const end = !d.dequeue && !input.dequeueReservation
    ? budget.beginInitialDispatch?.(taskId, operationId, dispatchId, executorId) : undefined;
  try { return await executeOwnedDispatch(input, executorId, !!end); }
  finally { end?.(); }
}

async function executeOwnedDispatch(input: DispatchExecutionInputV2, executorId: string, initialOwner: boolean): Promise<Receipt> {
  const { decision: d, handoff, budget, operationStore: store, hostAuth } = input;
  const { selectedTarget: target, taskId, dispatchId, operationId, stepContract: step } = d;
  if (d.decisionKind !== "dispatch_now" || !target) throw new Error("Precondition: dispatch_now with selected target required");
  const attempt = await store.reserveAttempt(d, budget, executorId);
  // A duplicate has acquired no ownership, regardless of the supplied ticket.
  if (attempt.outcome === "conflict_existing") return attempt.existing;
  const issued = d.dequeue && { ...d.dequeue, dispatchId, refreshedDecision: d, ok: true as const };
  const dequeue = attempt.dequeueReservation ?? input.dequeueReservation ?? issued;
  let receipt = initial(d);
  let reservationId = dequeue?.reservationId ?? null;
  let checkOwnership = () => handoff.mode !== "portable_packet";
  let lifecycleUnavailable = false;
  const ownsPending = () => {
    try { return checkOwnership(); }
    catch { lifecycleUnavailable = true; return false; }
  };
  function classifyMatter() {
    if (lifecycleUnavailable || handoff.mode !== "portable_packet") return;
    const live = readLiveMatter(handoff.handoffLifecycle, step.matterId);
    lifecycleUnavailable = !live || live.cancelled;
    staleRevision = !!live && !live.cancelled && live.matterRevision !== step.matterRevision;
  }
  const inactiveHandoff = () => {
    classifyMatter();
    return finish(staleRevision ? "target_unavailable" : "cancelled");
  };
  const cancelPending = async () => {
    if (handoff.mode === "portable_packet" && receipt.handoffId && ownsPending()) {
      try { await handoff.handoffLifecycle.markCancelled(receipt.handoffId, "cancelled", Date.now(), ownsPending); }
      catch { return; } // The operation store retains its cleanup link.
      receipt = { ...receipt, twoPhaseHandoffStatus: "cancelled" };
    }
  };
  let written = false;
  let staleRevision = false;
  const sharedAccepted = () => written && store.deliveryResolution(operationId, dispatchId) === "accepted";
  const acceptedReceipt = (): Receipt => ({ ...receipt, reservationId, status: "confirmed",
    twoPhaseHandoffStatus: "accepted", verifiedAt: Date.now(), checkBeforeRetryHint: undefined });
  function rejectionUnavailable() {
    if (lifecycleUnavailable) return true;
    const live = handoff.mode === "portable_packet" && readLiveMatter(handoff.handoffLifecycle, step.matterId);
    return !live || live.cancelled;
  }
  async function rejectPending(lifecycle: HandoffLifecyclePort, id: string) {
    try {
      if (await lifecycle.markRejected(id, step.matterRevision, "target_unavailable", Date.now())) return true;
    } catch { /* The lifecycle may have committed before losing its response. */ }
    try {
      const entry = await lifecycle.recoverPending(id);
      return entry?.status === "rejected" && entry.packet.operationId === operationId &&
        entry.packet.matterRevision === step.matterRevision;
    } catch { return false; }
  }
  async function finish(status: Receipt["status"], changes: Partial<Receipt> = {}): Promise<Receipt> {
    if (sharedAccepted()) return acceptedReceipt();
    const rejecting = !staleRevision && status === "target_unavailable" && receipt.handoffId && handoff.mode === "portable_packet";
    const canReject = rejecting && ownsPending();
    if (rejecting && !canReject && !written && rejectionUnavailable()) status = "cancelled";
    if (reservationId && !written && !changes.lateDeliveredAfterCancel && (status === "target_unavailable" || status === "cancelled" || status === "delivery_uncertain"))
      releaseUnsent(budget, taskId, operationId, reservationId, status === "cancelled" ? "cancelled" : "refused", executorId);
    if (canReject && receipt.handoffId && handoff.mode === "portable_packet") {
      // Release subscribers can change ownership or advance the matter.
      if (!ownsPending()) {
        if (!written && rejectionUnavailable()) status = "cancelled";
      } else if (await rejectPending(handoff.handoffLifecycle, receipt.handoffId)) {
        receipt = { ...receipt, twoPhaseHandoffStatus: "rejected" };
      } else if (!written) status = "cancelled";
    }
    if (status === "cancelled") {
      if (receipt.handoffId) receipt = { ...receipt, twoPhaseHandoffStatus: "cancelled" };
      await store.markOperationCancelled(operationId, step.matterId, step.matterRevision, Date.now());
      if (store.deliveryResolution(operationId, dispatchId) !== "cancelled") await cancelPending();
    }
    receipt = { ...receipt, ...changes, reservationId, status, verifiedAt: Date.now(),
      ...(status === "delivery_uncertain" ? { checkBeforeRetryHint: { operationId, lookupPath: "lookupOperation" } } : {}) };
    const projectRejection = () => {
      if (written && store.deliveryResolution(operationId, dispatchId) === "rejected")
        receipt = { ...receipt, twoPhaseHandoffStatus: "rejected" };
    };
    projectRejection();
    const result = await store.commitAttemptResult(dispatchId, operationId, receipt);
    if (sharedAccepted()) return acceptedReceipt();
    projectRejection();
    if (!result.committed && status !== "cancelled") {
      await cancelPending();
      return { ...receipt, status: "cancelled", lateDeliveredAfterCancel: result.recordedLateFactAfterCancel };
    }
    return receipt;
  }

  // Only legacy orphaned holds lack both an executor and a successor ticket.
  const legacyOrphan = (id: string) => budget.listEvents(taskId).some(e =>
    e.type === "budget.reserved" && e.operationId === operationId && e.reservationId === id &&
    !e.executorDigest && !("successor" in e));
  if (dequeue && reservationId && !store.ownsReservation(operationId, reservationId, budget)) {
    // A store-issued hold belongs to its issuing ledger. Only the store can
    // close it here, even if the replacement ledger contains a copy.
    if (attempt.dequeueReservation || !legacyOrphan(reservationId)) reservationId = null;
    return finish("target_unavailable");
  }
  if (dequeue && (dequeue.dispatchId !== dispatchId || !Number.isSafeInteger(dequeue.budgetGeneration) ||
      [issued, input.dequeueReservation].some(other => other && (other.reservationId !== dequeue.reservationId ||
        other.budgetGeneration !== dequeue.budgetGeneration || other.dispatchId !== dispatchId || !isDeepStrictEqual(other.refreshedDecision, d))) ||
      !isDeepStrictEqual(dequeue.refreshedDecision, d) || !reservationId || !budget.verifyReservationActive(taskId, operationId, reservationId))) {
    return finish("target_unavailable");
  }
  // A forwarding port may omit the optional reserveAttempt arguments. Confirm
  // the actual attempt has both capabilities before either ledger mutation.
  if (!dequeue && (!initialOwner || !budget.reserveControlledBudget || !budget.releaseControlledReservation)) return finish("target_unavailable");
  if (!dequeue && store.isOperationCancelled(operationId)) {
    budget.cancelBeforeReserve(taskId, operationId, dispatchId, executorId);
    return finish("cancelled");
  }
  if (!store.bindExecutor?.(d, budget, executorId)) return finish("target_unavailable");
  if (dequeue && reservationId) {
    // An operation checkpoint can be opened by multiple executors. Only the
    // owner of this ledger claim may prepare, cancel or release the hold.
    if (!budget.claimReadyReservation) return finish("target_unavailable");
    try {
      if (!budget.claimReadyReservation(taskId, operationId, reservationId, executorId, attempt.successorOwner)) {
        // The successor credential can release only an unclaimed hold. A winning
        // claim has already rotated its digest under the same ledger lock.
        if (attempt.successorOwner)
          releaseUnsent(budget, taskId, operationId, reservationId, "refused", attempt.successorOwner);
        const history = reservationHistory(budget, d, reservationId);
        const claimed = budget.listEvents(taskId).some(e => e.type === "budget.execution_claimed" &&
          e.operationId === operationId && e.reservationId === reservationId);
        // When a wrapper omitted the successor credential, commitAttemptResult
        // still has the original credential and can close the unclaimed hold.
        if (!claimed || history?.terminal === "released" || matchingOwner(history?.executorDigest, executorId))
          return finish("target_unavailable");
        return { ...receipt, status: "delivery_uncertain", reservationId,
          checkBeforeRetryHint: { operationId, lookupPath: "lookupOperation" } };
      }
    } catch {
      releaseUnsent(budget, taskId, operationId, reservationId, "refused", executorId);
      return finish("target_unavailable");
    }
  }
  if (!dequeue) {
    if (budget.listEvents(taskId).some(e => e.type === "budget.operation_cancelled" && e.operationId === operationId))
      return finish("cancelled");
    // A port that dropped its dequeue result must not receive a second hold.
    const unclaimed = new Set<string>();
    for (const event of budget.listEvents(taskId)) {
      if (event.type === "budget.reserved" && event.operationId === operationId) unclaimed.add(event.reservationId);
      if (event.type === "budget.released") unclaimed.delete(event.reservationId);
    }
    if (unclaimed.size) {
      for (const id of unclaimed) if (legacyOrphan(id)) budget.releaseReservation(taskId, operationId, id, "refused");
      return finish("target_unavailable");
    }
  }
  let prepared;
  try { prepared = prepare(input); } catch { return finish("target_unavailable"); }
  if (!prepared) {
    const mismatched = !targetAllowed(d, hostAuth);
    return finish("target_unavailable", { identityMismatchAlert: { mismatched, diffs: mismatched ? ["target_authorization"] : [] } });
  }
  const hp = prepared.handoffPacket;
  const contentDigest = preparedDigest(prepared);
  const sourceSession = handoff.evidence.evidenceStatus === "from_source_snapshot"
    ? structuredClone(handoff.evidence.sourceRef) : null;
  if (hp.mode === "portable_packet" && handoff.mode === "portable_packet") {
    // The queue already persisted and bound this handoff. Classify a normal
    // revision change before re-binding can report it as a persistence failure.
    if (dequeue) {
      classifyMatter();
      if (lifecycleUnavailable || staleRevision) {
        receipt = { ...receipt, handoffId: hp.handoffId, twoPhaseHandoffStatus: "pending" };
        return finish(staleRevision ? "target_unavailable" : "cancelled");
      }
    }
    // Establish the creator binding before persistence yields control. A
    // cancellation in the await gap can then close only its own pending entry.
    try {
      if (!store.linkHandoff(operationId, hp.handoffId, handoff.handoffLifecycle, packetDigest(hp.packet),
          hp.packet.from.ref, check => { checkOwnership = check; }, hp.packet, prepared.stepContract.brief))
        return finish("target_unavailable");
      receipt = { ...receipt, handoffId: hp.handoffId, twoPhaseHandoffStatus: "pending" };
      if (!ownsPending()) return inactiveHandoff();
      await handoff.handoffLifecycle.persistPending(hp.packet);
    } catch (error) {
      if (error instanceof StaleMatterRevision) {
        staleRevision = true;
        if (dequeue) receipt = { ...receipt, handoffId: hp.handoffId, twoPhaseHandoffStatus: "pending" };
        return finish("target_unavailable");
      }
      if (error instanceof OwnedBindingError) {
        receipt = { ...receipt, handoffId: hp.handoffId, twoPhaseHandoffStatus: "pending" };
        return finish("cancelled");
      }
      if (receipt.handoffId || dequeue) return finish("cancelled");
      return finish(store.isOperationCancelled(operationId) ? "cancelled" : "target_unavailable");
    }
    if (store.isOperationCancelled(operationId)) return finish("cancelled");
    if (!ownsPending()) return inactiveHandoff();
  }
  receipt = { ...receipt, handoffTelemetry: { mode: hp.mode, preservesNegations: true,
    injectedTokens: estimateHandoffTokensV2(prepared.decoratedPrompt), redactionCount: prepared.redactionsApplied.reduce((n, r) => n + r.count, 0),
    truncated: hp.mode === "portable_packet" && hp.packet.fidelity.truncated,
    omittedItems: hp.mode === "portable_packet" ? hp.packet.fidelity.omittedItems : [] } };
  let generation = dequeue?.budgetGeneration ?? budget.readonlyView(taskId).budgetGeneration;
  if (!reservationId) {
    let reserved;
    try {
      reserved = budget.reserveControlledBudget({ taskId, operationId, estimatedTokens: d.costEstimate.budget1xTokens,
        dispatchId, executorId });
    } catch {
      const own = budget.listEvents(taskId).find(e => ownsInitialReservation(e, d, executorId));
      if (own?.type === "budget.reserved") releaseUnsent(budget, taskId, operationId, own.reservationId, "refused", executorId);
      return finish("target_unavailable");
    }
    if (!reserved.allowed) {
      if (reserved.reason === "operation_already_reserved") receipt = { ...receipt, handoffId: undefined };
      return finish("target_unavailable");
    }
    reservationId = reserved.reservationId;
    if (!budget.listEvents(taskId).some(e => e.type === "budget.reserved" &&
        e.reservationId === reservationId && ownsInitialReservation(e, d, executorId)))
      return finish("target_unavailable");
    generation = reserved.budgetGeneration;
  }
  let auth;
  try { auth = await store.isAuthorizedAndActive(step, d, hostAuth, budget, reservationId, Date.now(), contentDigest); }
  catch { return finish("cancelled"); }
  if (!auth.ok) return inactiveHandoff();
  if (handoff.mode === "portable_packet") {
    const live = readLiveMatter(handoff.handoffLifecycle, step.matterId);
    if (!live || live.cancelled || store.isOperationCancelled(operationId)) return finish("cancelled");
    if (live.matterRevision !== step.matterRevision) {
      staleRevision = true;
      return finish("target_unavailable");
    }
  }
  const raw = structuredClone({ ...prepared, operationId, dispatchId, userRequestId: d.userRequestId,
    target, reservationId, admissionPrecondition: {
      idleOnly: target.action !== "open_new" || !step.readOnly || step.requiresConfirmBeforeSideEffect,
      expectedMatterRevision: step.matterRevision, expectedAuthorizationRevision: d.authorizationRevision,
      expectedBudgetGeneration: generation, expectedReservationId: reservationId, approvalGrant: step.approvalGrant,
    } });
  let payload;
  try { payload = sanitizePayload(raw); } catch { return finish("target_unavailable"); }
  receipt = { ...receipt, handoffTelemetry: { ...receipt.handoffTelemetry,
    redactionCount: payload.redactionsApplied.reduce((sum, record) => sum + record.count, 0) } };
  if (typeof budget.confirmBridgeSend !== "function" || typeof budget.finalizeBridgeSend !== "function" ||
      typeof store.admit !== "function") return finish("target_unavailable");
  let gate;
  try { gate = budget.admitBridgeSend(taskId, operationId, dispatchId, reservationId, generation, executorId); }
  catch { return finish("target_unavailable"); }
  if (!gate.admitted) return finish("cancelled");
  const { dispatchAdmittedSeq } = gate;
  const delivery = Object.freeze({ ...payload, dispatchAdmittedSeq });
  const sentContentDigest = handoffContentDigest(delivery);
  const held = reservationId;
  let open = true;
  function stillActive() {
    classifyMatter();
    if (lifecycleUnavailable || staleRevision) return false;
    try {
      if (!store.isAuthorizedAndActive(step, d, input.hostAuth, budget, held, Date.now(), contentDigest).ok) {
        classifyMatter();
        return false;
      }
    } catch { lifecycleUnavailable = true; return false; }
    const view = budget.readonlyView(taskId);
    return !store.isOperationCancelled(operationId) && !view.halted && view.budgetGeneration === generation &&
      view.usedTokens + view.reservedTokens <= view.maxTokens && budget.verifyReservationActive(taskId, operationId, held);
  }
  let transportActive = true, pending = false;
  const rollbackUnwritten = () => {
    if (!transportActive || (!written && !pending)) return;
    pending = false;
    written = false;
    receipt = { ...receipt, dispatchAdmittedSeq: null };
    releaseHold(budget, taskId, operationId, held, "refused", executorId);
  };
  const admitWrite = (checkBridge?: () => boolean, registerUnwritten?: (rollback: () => void) => void,
    registerCommit?: (commit: () => boolean) => void) => {
    if (!open) return false;
    open = false;
    if (typeof registerCommit !== "function") {
      releaseUnsent(budget, taskId, operationId, held, "refused", executorId);
      return false;
    }
    if (!stillActive() || !store.admit(d, dispatchAdmittedSeq, held, executorId)) return false;
    pending = true;
    let deferred = false, committing = false;
    const finalize = budget.finalizeBridgeSend.bind(budget);
    const close = () => {
      pending = false;
      if (!written) releaseHold(budget, taskId, operationId, held, lifecycleUnavailable ? "cancelled" : "refused", executorId);
    };
    const commit = () => {
      if (committing || !transportActive || !pending) return false;
      committing = true;
      try {
        if (!stillActive()) return false;
        if (checkBridge && (!checkBridge() || !stillActive() || !checkBridge() || !stillActive())) return false;
        if (!ownsPending()) {
          classifyMatter();
          if (!staleRevision) lifecycleUnavailable = true;
          return false;
        }
        if (!finalize(taskId, operationId, held, dispatchAdmittedSeq, executorId)) return false;
        written = true;
        receipt = { ...receipt, reservationId: held, dispatchAdmittedSeq, sentContentDigest };
        return true;
      } finally { close(); }
    };
    try {
      if (!budget.confirmBridgeSend(taskId, operationId, held, dispatchAdmittedSeq, executorId, true)) return false;
      registerUnwritten?.(rollbackUnwritten);
      registerCommit(() => deferred && commit());
      if ((checkBridge && !checkBridge()) || !stillActive()) return false;
      deferred = true;
      return true;
    } finally {
      if (!deferred && pending) close();
    }
  };
  let ack: RawBridgeDeliveryAck;
  try {
    boundedText(JSON.stringify(delivery));
    ack = await input.transportDeliver(delivery, admitWrite);
  } catch { ack = { operationId, dispatchId, transportStatus: "uncertain" }; }
  finally {
    open = false;
    transportActive = false;
    if (pending && !written)
      releaseHold(budget, taskId, operationId, held, "refused", executorId);
  }
  if (sharedAccepted()) return acceptedReceipt();
  if (staleRevision) return finish("target_unavailable");
  if (!written && lifecycleUnavailable) return inactiveHandoff();
  if (!ack || ack.operationId !== operationId || ack.dispatchId !== dispatchId) {
    store.recordAck(d, { operationId, dispatchId, transportStatus: "uncertain" });
    return finish("delivery_uncertain", { identityMismatchAlert: { mismatched: true, diffs: ["operationId/dispatchId"] } });
  }
  if (written && !["acked", "cancelled", "uncertain"].includes(ack.transportStatus)) return finish("delivery_uncertain");
  // Never publish a positive ACK to lookupOperation before checking its destination.
  const verifiedAck = ack.transportStatus === "acked" ? verifyNativeDeliveryIdentity({
    expectedAction: target.action, requestedOperationId: operationId, requestedDispatchId: dispatchId,
    selectedTarget: target, hostAuthAccountScope: hostAuth.accountScope, sourceSession, ack,
  }) : undefined;
  store.recordAck(d, verifiedAck && (!written || !verifiedAck.verified) ? { ...ack, transportStatus: "uncertain" } : ack);
  if (ack.detail === "matter_revision_stale" && !written && ack.transportStatus !== "cancelled" &&
      !store.isOperationCancelled(operationId) && handoff.mode === "portable_packet" &&
      readLiveMatter(handoff.handoffLifecycle, step.matterId)?.cancelled === false) {
    staleRevision = true;
    return finish("target_unavailable");
  }
  switch (ack.transportStatus) {
    case "acked": {
      const { nativeDelivered, identityMismatchAlert, verified } = verifiedAck!;
      if (!verified) return finish("delivery_uncertain", { nativeDelivered, identityMismatchAlert });
      if (!written) return finish("delivery_uncertain");
      const resolvedAck = (): Receipt | null => {
        const resolution = store.deliveryResolution(operationId, dispatchId);
        if (resolution === "accepted") return acceptedReceipt();
        if (resolution === "rejected") {
          const rejected: Receipt = { ...receipt, nativeDelivered, status: "confirmed", twoPhaseHandoffStatus: "rejected" };
          store.recordAcceptance?.(rejected);
          return rejected;
        }
        return null;
      };
      const cancelAck = () => resolvedAck() ?? finish("cancelled", { nativeDelivered, lateDeliveredAfterCancel: true });
      const reconcileAck = () => {
        const terminal = resolvedAck();
        if (terminal) return terminal;
        const live = handoff.mode === "portable_packet" ? readLiveMatter(handoff.handoffLifecycle, step.matterId) : null;
        const afterRead = resolvedAck();
        if (afterRead) return afterRead;
        if (store.isOperationCancelled(operationId) || (handoff.mode === "portable_packet" &&
            (!live || live.cancelled || live.matterRevision !== step.matterRevision)))
          return cancelAck();
        return null;
      };
      const terminal = reconcileAck();
      if (terminal) return terminal;
      if (handoff.mode !== "portable_packet") return finish("confirmed", { nativeDelivered });
      try {
        const confirmed = await finish("confirmed", { nativeDelivered });
        if (sharedAccepted()) return acceptedReceipt();
        if (confirmed.status !== "confirmed" || !confirmed.handoffId) return cancelAck();
        const afterCommit = reconcileAck();
        if (afterCommit) return afterCommit;
        const lifecycle = handoff.handoffLifecycle;
        const proof = store.deliveryProof(operationId, confirmed.handoffId);
        if (!proof || !lifecycle.bindDeliveredHandoff(confirmed.handoffId, proof)) return cancelAck();
        const afterBinding = reconcileAck();
        if (afterBinding) return afterBinding;
        const c = ack.handoffAcceptance;
        if (c && c.handoffId === confirmed.handoffId && c.acceptedBy.sessionId === nativeDelivered.sessionId) {
          const result = await lifecycle.markAccepted(c, step.matterRevision, false);
          if (!result.accepted && result.reason === "already_resolved_or_cancelled") return cancelAck();
          if (!result.accepted || !sharedAccepted()) return reconcileAck() ?? confirmed;
          const accepted = { ...confirmed, twoPhaseHandoffStatus: "accepted" as const, handoffAcceptance: c };
          store.recordAcceptance?.(accepted);
          return accepted;
        }
        return reconcileAck() ?? confirmed;
      } catch {
        // Only a durable acceptance can survive a failed ACK callback.
        return cancelAck();
      }
    }
    case "queued":
    case "busy": {
      const bridge = ack.transportStatus === "queued";
      if (bridge && (!ack.queueTicket?.trim() || !target.sessionId)) return finish("delivery_uncertain");
      if (!target.sessionId || (!bridge && (d.requestedTarget.pinLevel !== "session" || ack.detail === "approval_required" ||
          !verifyStepAuthorization7Way(step, hostAuth, true, Date.now()).ok)))
        return finish("target_unavailable");
      releaseUnsent(budget, taskId, operationId, reservationId, "refused", executorId);
      const queued = await store.enqueueAtomic(d, { ...target, sessionId: target.sessionId },
        bridge ? "bridge_native_queue" : "local_session_queue", bridge ? ack.queueTicket! : randomUUID(), contentDigest);
      if (queued.status === "cancelled") await cancelPending();
      return queued;
    }
    case "waiting_user": case "lease_conflict": case "target_unavailable": return finish("target_unavailable");
    case "revoked": return finish("cancelled");
    case "cancelled": {
      const late = ack.lateDeliveredAfterCancel === true && written;
      return finish("cancelled", { lateDeliveredAfterCancel: late });
    }
    default: return finish("delivery_uncertain");
  }
}
