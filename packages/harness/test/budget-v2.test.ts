import { expect, test } from "vitest";
import {
  InMemoryTaskBudgetLedger, InMemoryDispatchOperationStore, bridgeReceiptBase, executeBridgeDispatchWithBudget,
  estimatePortableHandoffPacketTokens, type PreparedDeliveryPayload, type SessionSnapshotPortV2,
  VALID_BUDGET_RELEASE_REASONS, type BudgetOverrideGrant, type PortableTokenReceipt,
  type PortableReservationAttribution, type DispatchDecisionPacketV2,
} from "../src/index.js";
import { fixture, host, raw, scenario } from "./verification-fixture.js";

const owner: PortableReservationAttribution = { engine: "cc", nativeSessionId: "session", category: "scheduler",
  phaseTag: "plan", participantId: "planner", stepId: "plan" };

function ledger() {
  const b = new InMemoryTaskBudgetLedger({ now: () => 1 });
  b.configureTask("t", 500);
  return b;
}
function start(b = ledger()) {
  const r = b.reserveBudget("t", "op", "planner_call", "inv", 400, 1, owner);
  if (!r.allowed) throw Error(r.reason);
  const a = b.admitModelCall("t", "op", "planner_call", "inv", r.reservationId, 1);
  if (!a.admitted) throw Error(a.reason);
  const p: PortableTokenReceipt = { ...owner, taskId: "t", reservationId: r.reservationId, dispatchAdmittedSeq: a.dispatchAdmittedSeq,
    callKind: "planner_call", operationId: "op", invocationId: "inv", receiptId: "original", budgetGeneration: 1,
    nativeUsageRef: "ref", tokens: 100, rawUsage: raw, at: 4 };
  return { b, r, p };
}

test("V04 rejects invalid calls and stale generations before spending or halting", () => {
  const b = ledger();
  const initial = b.snapshot();
  for (const tokens of [0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => b.configureTask("t", tokens)).toThrow();
    expect(b.reserveBudget("t", "op", "planner_call", "inv", tokens, 1).allowed).toBe(false);
  }
  for (const kind of ["fallback", "deterministic_rule", "other"]) {
    expect(b.reserveBudget("t", "op", kind as never, "inv", 1, 1)).toMatchObject({ reason: "invalid_call_kind" });
    expect(b.admitModelCall("t", "op", kind as never, "inv", "none", 1)).toMatchObject({ reason: "invalid_call_kind" });
  }
  expect(b.reserveBudget("t", "op", "planner_call", "inv", 501, 2)).toMatchObject({ reason: "generation_mismatch" });
  expect(b.admitModelCall("t", "op", "planner_call", "inv", "missing", 2)).toMatchObject({ reason: "generation_mismatch" });
  expect(b.admitModelCall("t", "op", "bridge_dispatch" as never, "inv", "missing", 1))
    .toMatchObject({ reason: "bridge_dispatch_requires_authorized_store" });
  expect(b.configureTask("t", 500).usedTokens).toBe(0);
  expect(() => b.configureTask("t", 501)).toThrow();
  expect(b.snapshot()).toEqual(initial);
  for (const name of ["admitBridgeSend", "syncOpenNewNativeSession", "markUnconfirmedCancelHold",
    "releaseUnconfirmedCancelHold", "syncUnresolvedRiskHold", "markReservationUnconfirmedCancelHeld",
    "releaseUnconfirmedCancelReservation", "ensureUnconfirmedCancelRiskHold"]) expect(name in b).toBe(false);
});

test.each([
  ["planner_call", "scheduler", "plan"], ["brief_summary", "scheduler", "drain"],
  ["brief_summary", "scheduler", "handoff"], ["independent_review", "verification", "review"],
] as const)("binds %s to %s/%s before admission", (kind, category, phaseTag) => {
  const b = ledger(), a = { ...owner, category, phaseTag };
  expect(b.reserveBudget("t", "op", kind, "i", 30, 1, { ...a, nativeSessionId: null })).toMatchObject({ reason: "invalid_attribution" });
  const r = b.reserveBudget("t", "op", kind, "i", 30, 1);
  if (!r.allowed) throw Error(r.reason);
  expect(b.admitModelCall("t", "op", kind, "i", r.reservationId, 1)).toMatchObject({ reason: "invalid_attribution" });
  expect(b.reserveBudget("t", "op", kind, "i", 30, 1, a)).toMatchObject({ alreadyReserved: true, reservedSeq: r.reservedSeq });
  a.nativeSessionId = "changed";
  expect(b.admitModelCall("t", "op", kind, "i", r.reservationId, 1)).toMatchObject({ outcome: "admitted_new" });
  expect(b.admitModelCall("t", "op", kind, "i", r.reservationId, 1, a)).toMatchObject({ reason: "invalid_attribution" });
  expect(b.admitModelCall("t", "op", kind, "i", r.reservationId, 1)).toMatchObject({ outcome: "already_admitted" });
  for (const reason of VALID_BUDGET_RELEASE_REASONS) b.releaseReservation("t", "op", r.reservationId, reason);
  expect(b.readonlyView("t").reservedTokens).toBe(30);
});

test("pending and reconciled facts freeze owner, native reference and final receipt identity", () => {
  const { b, p } = start();
  const pending = { ...p, tokens: null, usageIncomplete: true as const, rawUsage: null };
  expect(b.settleBudget(pending).duplicate).toBe(false);
  expect(b.settleBudget(pending).duplicate).toBe(true);
  expect(b.readonlyView("t").reservedTokens).toBe(400);
  const final = { ...p, receiptId: "new", reconcilesReceiptId: p.receiptId };
  for (const change of [{ participantId: "other" }, { stepId: "other" }, { engine: "codex" }, { phaseTag: "review" },
    { category: "execution" }, { nativeSessionId: null }, { nativeUsageRef: "other" }, { tokens: 101 }, { at: NaN },
    { rawUsage: { ...raw, output: -1 } }, { reconcilesReceiptId: "wrong" }]) {
    const before = b.snapshot();
    expect(b.settleBudget({ ...final, ...change } as PortableTokenReceipt).settledAs).toMatch(/^rejected/);
    expect(b.snapshot()).toEqual(before);
  }
  expect(b.settleBudget(final).settledAs).toBe("active");
  expect(b.settleBudget({ ...final, receiptId: "other" }).settledAs).toMatch(/^rejected/);
  expect(InMemoryTaskBudgetLedger.fromSnapshot(b.snapshot()).settleBudget(final).duplicate).toBe(true);
  expect(b.readonlyView("t")).toMatchObject({ usedTokens: 100, reservedTokens: 0 });
});

test("direct settlement replays ignore key order but preserve amounts", () => {
  const { b, p } = start();
  b.settleBudget(p);
  const reversed = Object.fromEntries(Object.entries(raw).reverse()) as typeof raw;
  expect(b.settleBudget({ ...p, receiptId: "retry", rawUsage: reversed }).duplicate).toBe(true);
  expect(b.settleBudget({ ...p, tokens: 0 }).settledAs).toMatch(/^rejected/);
  expect(b.listEvents("t").filter(e => e.type === "budget.receipt")).toHaveLength(1);
});

test("trusted resume is single use and late consumption can halt the new generation", () => {
  const { b, p, r } = start();
  expect(b.reserveBudget("t", "extra", "planner_call", "next", 101, 1)).toMatchObject({ reason: "budget_exceeded" });
  const grant: BudgetOverrideGrant = { grantKind: "budget_override", grantId: "g", approvedByUserId: host.userId,
    accountScope: null, hostAuthAssertionRef: "assertion", taskId: "t", budgetGeneration: 1, grantedAt: 1,
    expiresAt: 6, grantedBy: "user", oldMaxTokens: 500, newMaxTokens: 600 };
  const trusted = { ...grant, issuedByHost: true as const };
  const denied = InMemoryTaskBudgetLedger.fromSnapshot(b.snapshot(), { getTrustedBudgetGrant: () => null });
  expect(denied.approveBudgetResume("t", grant, host, 3, trusted).resumed).toBe(false);
  expect(b.approveBudgetResume("t", { ...grant, grantedAt: undefined } as never, host, 3, trusted).resumed).toBe(false);
  expect(denied.snapshot()).toEqual(b.snapshot());
  for (const now of [NaN, -1, 0, 6, Infinity]) expect(b.approveBudgetResume("t", grant, host, now, trusted).resumed).toBe(false);
  for (const change of [{ newMaxTokens: 601 }, { grantedAt: 2 }, { expiresAt: null }, { approvedByUserId: "other" }])
    expect(b.approveBudgetResume("t", { ...grant, ...change }, host, 3, trusted).resumed).toBe(false);
  expect(b.approveBudgetResume("t", grant, host, 3, trusted).resumed).toBe(true);
  expect(b.approveBudgetResume("t", grant, host, 3, trusted).resumed).toBe(false);
  expect(b.admitModelCall("t", "op", "planner_call", "inv", r.reservationId, 1)).toMatchObject({ reason: "generation_mismatch" });
  expect(b.settleBudget({ ...p, tokens: 610, rawUsage: null })).toMatchObject({ haltedNow: true, settledAs: "admitted_late_in_flight" });
  expect(InMemoryTaskBudgetLedger.fromSnapshot(b.snapshot()).readonlyView("t")).toMatchObject({ halted: true,
    hasUnresolvedRiskHold: false, budgetGeneration: 2, usedTokens: 610 });
});

test("corrupt journal or derived index quarantines even a reserve replay", () => {
  const { b, p } = start();
  b.settleBudget(p);
  const original = b.snapshot();
  const changes = [
    { type: "budget.bogus" }, { seq: 1 }, { at: -1 }, { admittedPostHaltLateSettlement: true },
    { originalAdmitGeneration: 0 }, { nativeSessionId: undefined }, { nativeSessionId: null }, { tokens: 99 },
  ];
  for (const key of ["byCallKey", "receiptOwners", "nativeUsageRefOwners", "reservations", ...changes]) {
    const snapshot = structuredClone(original), t = snapshot.tasks[0];
    if (typeof key === "string") Object.assign(t, { [key]: [] });
    else Object.assign(t.events.at(-1)!, key);
    const restored = InMemoryTaskBudgetLedger.fromSnapshot(snapshot);
    expect(restored.readonlyView("t").hasUnresolvedRiskHold).toBe(true);
    expect(restored.reserveBudget("t", "op", "planner_call", "inv", 400, 1)).toMatchObject({ reason: "task_halted" });
    expect(restored.settleBudget(p).settledAs).toMatch(/^rejected/);
  }
});

test("bridge session is bound once after admission and a stale null pending cannot replay", async () => {
  const { budget, packet: p, store } = fixture();
  const ref = { accountScope: null, computerId: "desk", engine: "codex" as const, sessionId: "native" };
  const bind = () => store.registerOpenNewNativeSession("worker", "attempt", ref, 26);
  await store.reserveAttempt(p);
  expect(bind).toThrow();
  const r = budget.reserveBudget("task", "worker", "bridge_dispatch", "attempt", 1000, 1, undefined, 24);
  if (!r.allowed) throw Error(r.reason);
  const input = { budget, contract: p.stepContract, decision: p, hostAuth: host, reservationId: r.reservationId,
    now: 25, admissionPrecondition: { expectedMatterRevision: 1, expectedAuthorizationRevision: 1,
      expectedBudgetGeneration: 1, expectedReservationId: r.reservationId, allowQueueMatchedBusy: false, idleOnly: true,
      approvalGrant: null, approvalAttestation: null } };
  const a = await store.admitAuthorizedBridgeSend(input);
  if (!a.ok) throw Error(a.cause);
  expect((await store.admitAuthorizedBridgeSend(input))).toMatchObject({ outcome: "already_admitted" });
  const pending: PortableTokenReceipt = { ...owner, participantId: "worker", engine: "codex", operationId: "worker",
    stepId: "step", taskId: "task", category: "execution", phaseTag: "dispatch", invocationId: "attempt",
    callKind: "bridge_dispatch", tokens: null, usageIncomplete: true, at: 25, nativeSessionId: null, rawUsage: null,
    receiptId: "r", reservationId: r.reservationId, dispatchAdmittedSeq: a.dispatchAdmittedSeq, budgetGeneration: 1, nativeUsageRef: null };
  expect(budget.settleBudget({ ...pending, nativeSessionId: "native" }).settledAs).toMatch(/^rejected/);
  expect(budget.settleBudget(pending).settledAs).toBe("active");
  expect(budget.settleBudget(pending).duplicate).toBe(true);
  bind(); bind();
  expect(budget.settleBudget(pending).settledAs).toMatch(/^rejected/);
  const { usageIncomplete, ...fixed } = pending;
  expect(budget.settleBudget({ ...fixed, nativeSessionId: "native", tokens: 100, rawUsage: raw, at: 27 }).settledAs).toBe("active");
  expect(budget.listEvents("task").filter(e => e.type === "budget.native_session_bound")).toHaveLength(1);
});

test("queue consumes a matching live ticket once and refuses mutated scope", async () => {
  const { budget, packet, store } = fixture("task", "read", true);
  const ref = { accountScope: null, computerId: "desk", engine: "codex" as const, sessionId: "native" };
  const intent = { allowQueueMatchedBusy: true };
  const r = budget.reserveBudget("task", "worker", "bridge_dispatch", "attempt", 1000, 1);
  if (!r.allowed) throw Error(r.reason);
  await store.reserveAttempt(packet, intent, host);
  await store.enqueueAtomic(packet, ref, "local_session_queue", "ticket", r, intent, host);
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
  const next = { ...packet, dispatchId: "next" };
  const q = { operationId: "worker", previousDispatchId: "attempt", queueOwner: "local_session_queue" as const,
    queueTicket: "ticket", budget, targetRef: ref, hostAuth: host, now: 26, refreshedDecision: next };
  for (const change of [{ userRequestId: "other" }, { handoffMode: "hot_brief" as const }])
    expect((await store.reReserveOnDequeue({ ...q, refreshedDecision: { ...next, ...change } })).ok).toBe(false);
  expect((await store.reReserveOnDequeue(q)).ok).toBe(true);
  expect((await store.reReserveOnDequeue(q)).ok).toBe(false);
});

test("pending cancellation holds historical amount across restart until every ticket clears", async () => {
  const { budget, packet, trusted } = fixture();
  let remove = false;
  const store = new InMemoryDispatchOperationStore(budget, { plans: [trusted], cancelTicket: () => remove ? "removed" : "cancel_failed" });
  await store.reserveAttempt(packet);
  const ticket = { operationId: "worker", dispatchId: "attempt", queueOwner: "bridge_native_queue" as const };
  for (const queueTicket of ["one", "two"]) await store.registerViolationNativeQueueTicket({ ...ticket, queueTicket });
  await store.markOperationCancelled("worker", "task", 1, 25);
  expect(budget.readonlyView("task").reservedTokens).toBe(1000);
  remove = true;
  const recovered = InMemoryDispatchOperationStore.fromSnapshot(store.snapshot(), budget);
  for (const [queueTicket, remaining] of [["wrong", 1000], ["one", 1000], ["two", 0]] as const) {
    await recovered.cancelAndConfirmQueueTicket({ ...ticket, queueTicket });
    expect(budget.readonlyView("task").reservedTokens).toBe(remaining);
  }
  expect(budget.reserveBudget("task", "worker", "bridge_dispatch", "other", 5, 1)).toMatchObject({ reason: "invocation_released_or_revoked" });
});

test("verified undelivered proof is single-use and retry cannot alter the original step", async () => {
  const { packet, store, budget } = fixture();
  await store.reserveAttempt(packet);
  const d = { ...bridgeReceiptBase(packet, 25), status: "target_unavailable" as const, cause: "computer_offline" as const };
  expect((await store.commitAttemptResult("attempt", "worker", d)).committed).toBe(true);
  const proof = await store.lookupOperation("worker");
  const retry = (nextPacket: DispatchDecisionPacketV2) => store.retryUnconfirmedAttempt({ operationId: "worker",
    previousDispatchId: "attempt", verificationLookup: proof, nextPacket, budget, matterCancelled: false });
  const next = { ...packet, dispatchId: "second" };
  expect((await retry({ ...next, userRequestId: "tampered" })).outcome).toBe("rejected");
  expect((await retry(next)).outcome).toBe("retried");
  expect((await retry(next)).outcome).toBe("rejected");
  const sent = await scenario();
  expect((await sent.store.lookupOperation("worker")).lookupStatus).toBe("delivered_or_active");
});

test("dispatch refuses mismatched attribution without invoking transport", async () => {
  const { packet, budget, store } = fixture();
  budget.reserveBudget("task", "worker", "bridge_dispatch", "attempt", 1000, 1, {
    ...owner, nativeSessionId: null, category: "execution", phaseTag: "dispatch" });
  let sends = 0;
  const d = await executeBridgeDispatchWithBudget({ budget, decision: packet, operationStore: store, hostAuth: host,
    now: 25, intent: { allowQueueMatchedBusy: false }, handoff: { mode: "delta_only",
      evidence: { evidenceStatus: "not_applicable_open_new_no_prior_history" } },
    transportDeliver: async () => { sends++; throw Error("unexpected"); } });
  expect(d.cause).toBe("invalid_attribution");
  expect(sends).toBe(0);
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
});

test("H08 cancellation tops up a small reservation only once and fails closed on missing history", async () => {
  const { budget, packet, store } = fixture();
  const r = budget.reserveBudget("task", "worker", "bridge_dispatch", "attempt", 200, 1, undefined, 24);
  if (!r.allowed) throw Error(r.reason);
  await store.reserveAttempt(packet);
  const ticket = { operationId: "worker", dispatchId: "attempt", queueOwner: "bridge_native_queue" as const };
  for (const queueTicket of ["a", "b", "a"]) await store.registerViolationNativeQueueTicket({ ...ticket, queueTicket });
  budget.releaseReservation("task", "worker", r.reservationId, "cancelled", 26);
  expect(budget.readonlyView("task").reservedTokens).toBe(1000);
  const snapshot = structuredClone(store.snapshot());
  Reflect.deleteProperty(snapshot.attempts[0].packet, "costEstimate");
  const restored = InMemoryTaskBudgetLedger.fromSnapshot(budget.snapshot());
  const recovered = InMemoryDispatchOperationStore.fromSnapshot(snapshot, restored);
  expect(restored.readonlyView("task").hasUnresolvedRiskHold).toBe(true);
  expect(restored.reserveBudget("task", "other", "planner_call", "i", 1, 1)).toMatchObject({ reason: "task_halted" });
  for (const queueTicket of ["a", "b"]) {
    await recovered.cancelAndConfirmQueueTicket({ ...ticket, queueTicket });
    expect(restored.readonlyView("task").hasUnresolvedRiskHold).toBe(queueTicket === "a");
    await store.cancelAndConfirmQueueTicket({ ...ticket, queueTicket });
    expect(budget.readonlyView("task").reservedTokens).toBe(queueTicket === "a" ? 1000 : 0);
  }
});

test("late delivery after cancellation records a fact without claiming successful commit", async () => {
  const { budget, packet, store } = fixture();
  const result = await executeBridgeDispatchWithBudget({ operationStore: store, budget, decision: packet,
    now: 25, intent: { allowQueueMatchedBusy: false }, hostAuth: host,
    handoff: { mode: "delta_only", evidence: { evidenceStatus: "not_applicable_open_new_no_prior_history" } },
    transportDeliver: async payload => {
      await store.markOperationCancelled("worker", "task", 1, 26);
      return { outcomeKind: "transport_ack", operationId: payload.operationId, dispatchId: payload.dispatchId,
        transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: null,
        nativeComputerId: "desk", nativeEngine: "codex", nativeSessionId: "native", deliveryId: "delivery", nativeTurnId: "turn" };
    },
  });
  expect(result.status).toBe("delivery_uncertain");
  expect((await store.lookupOperation("worker")).lookupStatus).toBe("delivered_or_active");
  expect((await store.reserveAttempt(packet)).outcome).toBe("conflict_cancelled_tombstone");
  expect(budget.readonlyView("task").reservedTokens).toBe(1000);
});

test("a planner invocation cannot also fund an independent review", () => {
  const { b, p } = start();
  const before = b.snapshot();
  expect(b.reserveBudget("t", "review", "independent_review", p.invocationId, 1, 1,
    { ...owner, phaseTag: "review", category: "verification" })).toMatchObject({ reason: "reservation_already_bound_to_other_invocation" });
  expect(b.snapshot()).toEqual(before);
  expect(b.settleBudget(p).settledAs).toBe("active");
});

function history() {
  const ref = { accountScope: null, computerId: "desk", engine: "codex" as const, sessionId: "native" };
  const snapshotDigest = "a".repeat(64);
  const card = { ref, snapshotDigest, constraintsHead: [], protectedHeadManifest: [], protectedTailManifest: [],
    touchedFiles: [], ambiguousFiles: [], constraintsHeadCount: 0, totalConstraintsCount: 0 };
  const evidence = { evidenceStatus: "from_source_snapshot", sourceRef: ref, sourceConstraintsHeadCount: 0,
    sourceTotalConstraintsCount: 0, evidenceResult: { status: "ok", slice: { ref, snapshotDigest, authorizationRevision: 1,
      readAt: 23, items: [], estimatedTokens: 0, truncated: false, omittedCount: 0, protectedItemsOmitted: false } } } as const;
  return { ref, evidence, snapshotDigest, sourceEvidenceContract: { historyRequired: true as const,
    frozenSourceSnapshotDigest: snapshotDigest, frozenSourceCards: [card] } };
}

test.each(["dequeue", "retry"])("a registered %s attempt admits one concurrent transport", async kind => {
  const queued = kind === "dequeue";
  const { packet, budget, store } = fixture("task", "read", queued);
  const { ref, sourceEvidenceContract, evidence } = history();
  const first = { ...packet, sourceEvidenceContract };
  const next = { ...first, dispatchId: "next" };
  const intent = { allowQueueMatchedBusy: queued };
  await store.reserveAttempt(first, intent, host);
  const r = budget.reserveBudget("task", "worker", "bridge_dispatch", "attempt", 1000, 1, undefined, 24);
  if (!r.allowed) throw Error(r.reason);
  if (queued) {
    await store.enqueueAtomic(first, ref, "local_session_queue", "ticket", r, intent, host);
    expect(await store.reReserveOnDequeue({ operationId: "worker", previousDispatchId: "attempt",
      queueOwner: "local_session_queue", queueTicket: "ticket", budget, targetRef: ref, hostAuth: host, now: 26,
      refreshedDecision: next })).toMatchObject({ ok: true });
  } else {
    await store.commitAttemptResult("attempt", "worker", { ...bridgeReceiptBase(first, 25), reservationId: r.reservationId,
      status: "target_unavailable", cause: "computer_offline" });
    expect(await store.retryUnconfirmedAttempt({ operationId: "worker", previousDispatchId: "attempt",
      verificationLookup: await store.lookupOperation("worker"), nextPacket: next, budget, matterCancelled: false }))
      .toMatchObject({ outcome: "retried" });
  }
  let sends = 0;
  const send = () => executeBridgeDispatchWithBudget({ operationStore: store, decision: next, budget, intent, hostAuth: host,
    now: 27, handoff: { mode: "delta_only", evidence }, transportDeliver: async payload => {
      sends++;
      return { outcomeKind: "transport_ack", operationId: payload.operationId, dispatchId: payload.dispatchId,
        transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: null, nativeComputerId: "desk",
        nativeEngine: "codex", nativeSessionId: queued ? "native" : "new", deliveryId: "delivery", nativeTurnId: "turn" };
    } });
  const results = await Promise.all([send(), send()]);
  expect(sends, JSON.stringify(results)).toBe(1);
  expect(results.filter(d => d.status === "confirmed")).toHaveLength(1);
  expect(budget.verifyReservationActive("task", "worker", r.reservationId)).toBe(false);
  expect(budget.readonlyView("task").reservedTokens).toBe(1000);
});

test("hot brief uses the selected mode and keeps late transport evidence", async () => {
  const { packet, budget, store } = fixture();
  const briefText = "Keep the original file";
  const { estimatePortableHandoffTextTokens } = await import("../src/index.js");
  let prompt = "";
  const receipt = await executeBridgeDispatchWithBudget({ operationStore: store, decision: { ...packet, handoffMode: "hot_brief" },
    budget, intent: { allowQueueMatchedBusy: false }, hostAuth: host, now: 25,
    handoff: { mode: "hot_brief", briefText, briefTokens: estimatePortableHandoffTextTokens(briefText),
      evidence: { evidenceStatus: "not_applicable_open_new_no_prior_history" } },
    transportDeliver: async payload => {
      prompt = payload.decoratedPrompt;
      return { outcomeKind: "transport_ack", operationId: payload.operationId, dispatchId: payload.dispatchId,
        transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: null, nativeComputerId: "desk",
        nativeEngine: "codex", nativeSessionId: "new", deliveryId: "delivery", nativeTurnId: "turn", lateDeliveredAfterCancel: true };
    } });
  expect(prompt).toContain(briefText);
  expect(receipt).toMatchObject({ status: "confirmed", lateDeliveredAfterCancel: true, handoffTelemetry: { mode: "hot_brief" } });
});

test("portable handoff freezes evidence without copying ports or dropping protected-only constraints", async () => {
  const { packet, budget, store } = fixture();
  const { ref, snapshotDigest, sourceEvidenceContract, evidence } = history();
  const order: string[] = [];
  const snapshotPort: SessionSnapshotPortV2 = {
    enumerateAuthorizedSnapshots() { throw Error("unexpected enumeration"); },
    async refreshForDispatch() { throw Error("unexpected refresh"); },
    getEvidenceSlice() { throw Error("unexpected read"); },
  };
  const constraint = "Do not change the original file";
  let delivered: PreparedDeliveryPayload;
  const sections = { goal: "Review this file", hardConstraints: [], verifiedFacts: [], openQuestions: [],
    touchedFiles: [], failedAttempts: [], verificationCommands: [], remainingSteps: [], evidenceRefs: [] };
  let pending: import("../src/index.js").PortableHandoffPacketV2;
  const lifecycle: import("../src/index.js").HandoffLifecyclePort = {
    async persistPending(p) { pending = p; order.push("pending"); },
    async registerOpenNewCreatedSession(_, target) { order.push(target.sessionId); },
    async markAccepted(c) { order.push(c.handoffId); return { accepted: true, packet: pending }; },
    async markRejected() { return false; }, async markCancelled() { return false; },
    async recoverPending() { return null; }, async getSessionResponsibilities() { return []; },
  };
  const decision = { ...packet, sourceEvidenceContract, handoffMode: "portable_packet" as const };
  const handoff = { mode: "portable_packet" as const, evidence: { ...evidence, snapshotPort }, handoffLifecycle: lifecycle, portableHandoff: {
      handoffId: "handoff", matterId: "task", matterRevision: 1, operationId: "worker", createdAtMs: 24,
      from: { ref, workspaceDir: "/sample", role: "source" }, to: { ...ref, sessionId: null, workspaceDir: "/sample", role: "worker" },
      reason: "user_requested" as const, sourceEvidenceDigest: snapshotDigest, sections, protectedConstraintsAndNegations: [constraint] } };
  const input = { decision, handoff, intent: { allowQueueMatchedBusy: false }, hostAuth: host, now: 25 };
  const result = executeBridgeDispatchWithBudget({ ...input, operationStore: store, budget,
    transportDeliver: async payload => {
      delivered = payload;
      order.push("transport");
      return { outcomeKind: "transport_ack", operationId: payload.operationId, dispatchId: payload.dispatchId,
        transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: null, nativeComputerId: "desk",
        nativeEngine: "codex", nativeSessionId: "created", deliveryId: "delivery", nativeTurnId: "turn",
        handoffAcceptance: { handoffId: "handoff", matterId: "task", acknowledgedRevision: 1, acceptedBy: { ...ref, sessionId: "created" },
          acceptedWorkspaceDir: "/sample", operationId: "worker", acceptedAt: 25 } };
    } });
  sections.goal = "changed";
  expect(await result).toMatchObject({ status: "confirmed", twoPhaseHandoffStatus: "accepted" });
  expect(order).toEqual(["pending", "transport", "created", "handoff"]);
  expect(pending!.sections.goal).toBe("Review this file");
  expect(Object.isFrozen(pending!.sections)).toBe(true);
  expect(Object.isFrozen(snapshotPort)).toBe(false);
  expect(pending!.sections.hardConstraints).toEqual([constraint]);
  expect(delivered!.decoratedPrompt).toContain(constraint);
  sections.goal = pending!.sections.goal;
  for (const constraints of [[constraint], ["Change the original file"], [constraint, "Unrelated instruction"]]) {
    const other = fixture();
    const changed = { ...pending!, sections: { ...pending!.sections, hardConstraints: constraints } };
    const prepared: PreparedDeliveryPayload = { ...delivered!, handoffPacket: { mode: "portable_packet",
      handoffId: changed.handoffId, packet: { ...changed, estimatedTokens: estimatePortableHandoffPacketTokens(changed) } } };
    let sent = false;
    await executeBridgeDispatchWithBudget({ ...input, prepared, operationStore: other.store, budget: other.budget,
      transportDeliver: async () => { sent = true; throw Error("stop after validation"); } });
    expect(sent).toBe(constraints.length === 1 && constraints[0] === constraint);
  }
});

test("a retry voucher cannot advance the active attempt after a same-generation halt", async () => {
  const { packet, budget, store } = fixture();
  await store.reserveAttempt(packet);
  const r = budget.reserveBudget("task", "worker", "bridge_dispatch", "attempt", 1000, 1);
  if (!r.allowed) throw Error(r.reason);
  await store.commitAttemptResult("attempt", "worker", { ...bridgeReceiptBase(packet, 25), reservationId: r.reservationId,
    status: "target_unavailable", cause: "computer_offline" });
  const verificationLookup = await store.lookupOperation("worker");
  expect(verificationLookup.lookupStatus).toBe("verified_undelivered");
  expect(budget.reserveBudget("task", "other", "planner_call", "overspend", 3000, 1)).toMatchObject({ reason: "budget_exceeded" });
  expect(budget.readonlyView("task")).toMatchObject({ halted: true, budgetGeneration: 1 });
  const before = [store.snapshot(), budget.snapshot()];
  expect(await store.retryUnconfirmedAttempt({ operationId: "worker", previousDispatchId: "attempt", verificationLookup,
    nextPacket: { ...packet, dispatchId: "next" }, budget, matterCancelled: false }))
    .toEqual({ outcome: "rejected", reason: "budget_halted_terminal" });
  expect([store.snapshot(), budget.snapshot()]).toEqual(before);
});
