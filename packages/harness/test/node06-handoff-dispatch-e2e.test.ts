import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { expect, test, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  executeDispatchV2, InMemoryHandoffOperationStore as InMemoryDispatchOperationStore, InMemoryHandoffLifecyclePort, Ledger,
  TaskBudgetController, SessionSnapshotStore, filterHumanMessage, RunRecorder, buildPortableHandoffPacketV2, redactTextDeepV2, detectUnredactedSecretsDeepV2,
  portableHandoffV2ToV1, portableHandoffV1ToV2, validatePortableHandoffPacketV2,
  type DispatchExecutionInputV2, type HostAuthContext, type PortableTokenReceipt, type PreparedDeliveryPayload,
  type RawBridgeDeliveryAck, type PortableHandoffInput, type DispatchDecisionPacketV2,
} from "../src/index.js";
import { DispatchDecisionEngine, stripProvenanceBanners, verifyNativeDeliveryIdentity, verifyDispatchTargetAuthorization } from "../src/index.js";
import { verifyDispatchMarkerInFiles } from "../src/bench/real-adapter.js";
import { checkRedLines } from "../src/bench/redlines.js";
import { parseBudgetEvent, parseDispatch } from "../src/bench/artifacts.js";
import { parseBenchTaskSet } from "../src/bench/tasks.js";
import { readClaudeCodeSession } from "../src/native/claude-code.js";
import { readCodexSession } from "../src/native/codex.js";

type WriteGate = Parameters<DispatchExecutionInputV2["transportDeliver"]>[1];
function commitWrite(gate: WriteGate, check: () => boolean = () => true, rollback?: Parameters<WriteGate>[1]) {
  let commit: (() => boolean) | undefined;
  return gate(check, rollback, fn => { commit = fn; }) && commit?.() === true;
}

const auth: HostAuthContext = { userId: "owner", projectKey: "project", accountScope: null,
  authorizedComputerIds: ["mac", "other"], authorizedEngines: ["cc", "codex"], defaultComputerId: "mac",
  currentAuthorizationRevision: 3, currentLearningRevocationVersion: 0, learningConsentMode: "off" };
const ref = { accountScope: null, engine: "codex", computerId: "mac", sessionId: "source" } as const;
const destination = { ...ref, sessionId: "destination" };
const old = "[Dispatched by Next | id=previous | task=t | engine=cc | action=open_new | target=new]";
const banner = "[Next 派来｜id=current｜matter=m@r1｜op=o]";
const constraints = Array.from({ length: 10 }, (_, n) => "禁止删除文件" + n);
function setup(mode: DispatchDecisionPacketV2["handoffMode"] = "delta_only", open = false, sourceLines = constraints) {
  const snapshots = new SessionSnapshotStore();
  snapshots.apply({ type: "turn_started", ...ref, workspaceDir: "/work", humanMessage: sourceLines.join("\n") });
  const snapshotDigest = snapshots.evidenceDigest(ref)!;
  const full = snapshots.getEvidenceSlice(auth, ref, { accountScope: null }, snapshotDigest, 3);
  if (full.status !== "ok") throw new Error(full.status);
  const refill = vi.fn(snapshots.getEvidenceSlice);
  const evidence = { evidenceStatus: "from_source_snapshot" as const, sourceRef: ref, sourceConstraintsHeadCount: 8,
    sourceTotalConstraintsCount: 10, evidenceResult: { status: "ok" as const,
      slice: { ...full.slice, items: full.slice.items.slice(0, 8), protectedItemsOmitted: true } },
    snapshotPort: { ...snapshots, getEvidenceSlice: refill, enumerateAuthorizedSnapshots: vi.fn(), refreshForDispatch: vi.fn() } };
  const selectedTarget = { ...destination, action: open ? "open_new" as const : "resume_hot" as const,
    sessionId: open ? null : destination.sessionId, model: null };
  const decision: DispatchDecisionPacketV2 = { dispatchId: "d", operationId: "op", taskId: "task", userRequestId: "request",
    snapshotDigest, authorizationRevision: 3, policyVersion: "v", decidedAt: 10, decisionKind: "dispatch_now",
    requestedTarget: { ...selectedTarget, pinLevel: open ? "none" : "session", defaultComputerId: "mac",
      allowCrossComputer: false, allowEngineFallback: false }, selectedTarget, candidates: [],
    costEstimate: { budget1xTokens: 50, billing8xTokens: null }, handoffMode: mode, reason: "test",
    stepContract: { matterId: "m", matterRevision: 2, planId: "plan", stepId: "step", operationId: "op",
      index: 0, act: "read", kind: "research", size: "S", role: "worker", participantId: "worker",
      workspaceDir: "/work", brief: old + "\n" + banner + "\nreview", acceptanceCriteria: [], hardConstraints: [],
      forbiddenActions: ["write"], touchScope: [], readOnly: true, clarified: true, requiresConfirmBeforeSideEffect: false,
      expectedAuthorizationRevision: 3, approvalGrant: null, excludeEngines: [], requiresPledge: false, inputs: [],
      requiredForAcceptance: true } };
  const packet: PortableHandoffInput = { handoffId: "h", operationId: "op", matterId: "m", matterRevision: 2,
    createdAtMs: 100, from: { ref, workspaceDir: "/work", role: "owner" }, to: { ...selectedTarget, role: "worker" },
    reason: "user_requested", protectedConstraintsAndNegations: [], sourceEvidenceDigest: snapshotDigest,
    sections: { goal: "review", hardConstraints: [], verifiedFacts: [], openQuestions: [], touchedFiles: [],
      failedAttempts: ["do not repeat"], verificationCommands: [], remainingSteps: [], evidenceRefs: [] } };
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  const budget = new TaskBudgetController();
  budget.configureTask("task", 100);
  const ack: RawBridgeDeliveryAck = { operationId: "op", dispatchId: "d", transportStatus: "acked",
    nativeAccountScopePresent: true, nativeAccountScope: null, nativeComputerId: "mac", nativeEngine: "codex",
    nativeSessionId: "destination", nativeTurnId: "turn" };
  const send = vi.fn(async (p: PreparedDeliveryPayload, admitWrite: WriteGate) => {
    if (!commitWrite(admitWrite)) return { ...ack, transportStatus: "revoked" as const };
    return { ...ack, dispatchId: p.dispatchId, operationId: p.operationId };
  });
  const store = new InMemoryDispatchOperationStore(() => input.hostAuth);
  const input: DispatchExecutionInputV2 = { decision, budget, hostAuth: auth, operationStore: store, transportDeliver: send,
    handoff: mode === "portable_packet" ? { mode, portableHandoff: packet, handoffLifecycle: lifecycle, evidence }
      : mode === "hot_brief" ? { mode, briefText: "prior", briefTokens: 2, evidence } : { mode, evidence } };
  return { input, store, evidence, snapshots, packet, budget, lifecycle, send, refill, ack, decision, selectedTarget };
}

for (const mode of ["delta_only", "hot_brief", "portable_packet"] as const) {
  test(mode + " restores the protected tail once and sends one header", async () => {
    const f = setup(mode);
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(f.refill).toHaveBeenCalledTimes(1);
    const payload = f.send.mock.calls[0][0];
    expect(payload.expectedPromptSha256).toBe(createHash("sha256").update(payload.decoratedPrompt).digest("hex"));
    expect(payload.admissionPrecondition.idleOnly).toBe(true);
    expect(payload.decoratedPrompt.match(/id=/g)).toHaveLength(1);
    expect(payload.decoratedPrompt).toContain("id=d");
    for (const line of constraints) expect(payload.decoratedPrompt).toContain(line);
  });
  test.each(["budget", "stale", "scope", "missing", "wrong", "exception"]) (mode + " blocks %s evidence", async cause => {
    const f = setup(mode);
    if (cause === "budget") Object.assign(f.evidence, { retrievalHint: { accountScope: null, maxEvidenceTokens: 1 } });
    if (cause === "stale") f.snapshots.apply({ type: "turn_completed", sessionId: ref.sessionId });
    if (cause === "scope") Object.assign(f.evidence, { sourceRef: { ...ref, accountScope: "foreign" } });
    if (cause === "missing") Object.assign(f.evidence, { snapshotPort: undefined });
    if (cause === "wrong") Object.assign(f.evidence, { sourceRef: destination });
    if (cause === "exception") f.refill.mockImplementation(() => { throw new Error("offline"); });
    expect((await executeDispatchV2(f.input)).status).toBe("target_unavailable");
    expect(f.send).not.toHaveBeenCalled();
    expect(f.refill.mock.calls.length).toBeLessThanOrEqual(1);
    expect(f.budget.listEvents("task")).toHaveLength(1);
  });
}

test("snapshot isolation before reading a different account, computer, engine or revision", () => {
  const f = setup();
  for (const change of [{ accountScope: "foreign" }, { authorizedComputerIds: [] }, { authorizedEngines: [] }, { currentAuthorizationRevision: 4 }])
    expect(f.snapshots.getEvidenceSlice({ ...auth, ...change }, ref, { accountScope: null }, f.decision.snapshotDigest, 3).status).toBe("rejected_unauthorized");
});

test("redaction metadata and timestamps survive both portable adapters", () => {
  const f = setup("portable_packet");
  const sample = "Z".repeat(16);
  const pemMarker = (kind: string) => ["-----", kind, " PRIVATE KEY-----"].join("");
  const secrets = [[pemMarker("BEGIN"), "example", pemMarker("END")].join("\n"), "Bearer " + sample,
    "sk-" + sample, "ghp_" + sample, "AKIA" + sample, "xoxb-" + sample, "AIza" + "A".repeat(35),
    "eyJ" + sample + ".eyJ" + sample + "." + sample, "pxk_" + sample, "whsec_" + sample,
    "https://user:" + sample + "@example.invalid", "DB_PASSWORD=" + sample];
  const result = buildPortableHandoffPacketV2({ ...f.packet, sections: { ...f.packet.sections, verifiedFacts: secrets } });
  if (!result.ok) throw new Error(result.message);
  const restored = portableHandoffV1ToV2(portableHandoffV2ToV1(result.packet), { operationId: "op", fromAccountScope: null,
    toAccountScope: null, fromWorkspaceDir: "/work" });
  expect(new Set(restored.redactions.map(r => r.kind)).size).toBe(12);
  expect(restored.redactions).toEqual(result.packet.redactions);
  expect(restored.createdAtMs).toBe(100);
  expect(validatePortableHandoffPacketV2(restored).valid).toBe(true);
  for (const secret of secrets) expect(JSON.stringify(restored)).not.toContain(secret);
});

const credential = { operationId: "op", matterId: "m", acknowledgedRevision: 2, handoffId: "h", acceptedBy: destination, acceptedAt: 100 };
test.each([true, false])("pending handoff recovery and exact native binding, new=%s", async open => {
  const f = setup("portable_packet", open);
  f.input.transportDeliver = async (p, admitWrite) => {
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
    return { ...await f.send(p, admitWrite), handoffAcceptance: { ...credential, acceptedBy: { ...destination, sessionId: "wrong" } } };
  };
  expect((await executeDispatchV2(f.input)).twoPhaseHandoffStatus).toBe("pending");
  for (const change of [{ acknowledgedRevision: 1 }, { operationId: "other" }, { acceptedBy: ref }, { acceptedBy: { ...destination, sessionId: "wrong" } }])
    expect((await f.lifecycle.markAccepted({ ...credential, ...change }, 2, false)).accepted).toBe(false);
  expect((await f.lifecycle.markAccepted(credential, 3, false)).accepted).toBe(false);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
});
test("cancelled handoff stays cancelled, oversized constraints never leave", async () => {
  const f = setup("portable_packet");
  await executeDispatchV2(f.input);
  await f.lifecycle.markCancelled("h", "stop", 200);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  const g = setup("portable_packet");
  Object.assign(g.packet, { protectedConstraintsAndNegations: ["禁止".repeat(50000)] });
  expect((await executeDispatchV2(g.input)).status).toBe("target_unavailable");
  expect(g.send).not.toHaveBeenCalled();
});

test.each(["waiting_user", "target_unavailable", "lease_conflict", "busy", "revoked", "cancelled"] as const)("terminal %s releases reservation", async transportStatus => {
  const f = setup("delta_only", true);
  f.input.transportDeliver = async () => ({ ...f.ack, transportStatus });
  expect((await executeDispatchV2(f.input)).status).toBe(["revoked", "cancelled"].includes(transportStatus) ? "cancelled" : "target_unavailable");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});
test.each(["busy", "queued"] as const)("exclusive queue and one fresh dequeue after %s", async transportStatus => {
  const f = setup();
  f.input.transportDeliver = async () => ({ ...f.ack, transportStatus, queueTicket: "native" });
  const queued = await executeDispatchV2(f.input);
  expect(queued.queueOwner).toBe(transportStatus === "busy" ? "local_session_queue" : "bridge_native_queue");
  expect(queued.queueTicket).toBeTruthy();
  expect((await f.store.enqueueAtomic(f.decision, destination, "local_session_queue", "different")).queueTicket).toEqual(queued.queueTicket);
  if (queued.queueOwner === "none") throw new Error("expected queue");
  const proof = { previousDispatchId: "d", queueOwner: queued.queueOwner, queueTicket: queued.queueTicket! };
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, { ...proof, queueTicket: "wrong" }, f.input)).ok).toBe(false);
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (transportStatus === "queued") { expect(next.ok).toBe(false); return; }
  if (!next.ok) throw new Error(next.reason);
  expect(next.dispatchId).not.toBe("d");
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, { previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket! }, f.input)).ok).toBe(false);
  expect((await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: f.send })).status).toBe("confirmed");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
});
test("dequeue checks latest authorization and never replays cancelled work", async () => {
  const f = setup();
  f.input.transportDeliver = async () => ({ ...f.ack, transportStatus: "busy" });
  const queued = await executeDispatchV2(f.input);
  f.input.hostAuth = { ...auth, authorizedEngines: [] };
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, { previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket! }, f.input)).ok).toBe(false);
  expect((await executeDispatchV2(f.input)).status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});
test("in-flight confirmation after cancellation records only a late fact", async () => {
  const f = setup();
  f.input.transportDeliver = async (_, admitWrite) => {
    commitWrite(admitWrite);
    await f.store.markOperationCancelled("op", "m", 2, 200);
    return f.ack;
  };
  expect(await executeDispatchV2(f.input)).toMatchObject({ status: "cancelled", lateDeliveredAfterCancel: true });
  expect(await f.store.lookupOperation("op")).toMatchObject({ transportStatus: "cancelled", lateDeliveredAfterCancel: true });
});
test("uncertain delivery is looked up without retry, parallel operations remain independent", async () => {
  const f = setup();
  const offline = vi.fn(async () => { throw new Error("lost ack"); });
  const uncertain = await executeDispatchV2({ ...f.input, transportDeliver: offline });
  expect(uncertain.checkBeforeRetryHint?.operationId).toBe("op");
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("uncertain");
  const next = { ...f.decision, dispatchId: "next", operationId: "next", stepContract: { ...f.decision.stepContract, operationId: "next", stepId: "parallel" } };
  await Promise.all([executeDispatchV2(f.input), ...[1, 2].map(() => executeDispatchV2({ ...f.input, decision: next }))]);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(offline).toHaveBeenCalledTimes(1);
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.reserved")).toHaveLength(2);
});
test.each([{ nativeAccountScopePresent: undefined }, { nativeAccountScope: undefined }, { nativeAccountScope: "other" },
  { nativeComputerId: "other" }, { nativeSessionId: "" }, { nativeSessionId: "other" }, { nativeTurnId: null },
  { nativeEngine: "cc" }, { operationId: "other" }, { dispatchId: "other" }] as const)("identity mismatch %j never confirms", async change => {
  const f = setup();
  f.input.transportDeliver = async () => ({ ...f.ack, ...change });
  expect(await executeDispatchV2(f.input)).toMatchObject({ status: "delivery_uncertain", identityMismatchAlert: { mismatched: true } });
});
test("new native session required, selection remains unmodified", async () => {
  for (const nativeSessionId of ["", "new"]) {
    const f = setup("delta_only", true);
    f.input.transportDeliver = async (p, admitWrite) => {
      expect(p.admissionPrecondition.idleOnly).toBe(false);
      commitWrite(admitWrite);
      return { ...f.ack, nativeSessionId };
    };
    expect(await executeDispatchV2(f.input)).toMatchObject({ status: nativeSessionId ? "confirmed" : "delivery_uncertain", selectedTarget: { sessionId: null } });
  }
});
test.each(["computer", "default", "engine", "pin", "audit", "banner", "approval"])("preflight blocks %s", async fault => {
  const f = setup("delta_only", fault === "default" || fault === "audit");
  if (fault === "computer" || fault === "default") f.input.hostAuth = { ...auth, authorizedComputerIds: [] };
  if (fault === "engine") f.input.hostAuth = { ...auth, authorizedEngines: [] };
  if (fault === "pin") Object.assign(f.decision.requestedTarget, { pinLevel: "engine", engine: "cc", allowEngineFallback: true });
  if (fault === "audit") {
    Object.assign(f.decision.requestedTarget, { allowCrossComputer: true });
    Object.assign(f.selectedTarget, { computerId: "other" });
  }
  if (fault === "banner") Object.assign(f.decision.stepContract, { brief: old });
  if (fault === "approval") Object.assign(f.decision.stepContract, { requiresConfirmBeforeSideEffect: true });
  await executeDispatchV2(f.input);
  expect(f.send).not.toHaveBeenCalled();
});
test.each(["dispatched", "queued", "target_unavailable", "delivery_uncertain", "budget_exceeded", "clarify", "cancelled", "approval_required"])("status roundtrip %s", status => {
  const row = JSON.parse(JSON.stringify({ dispatchId: "d", taskId: "t", engine: "cc", createdAt: 1, status }));
  expect(parseDispatch(row).status).toBe(status);
  expect(parseBenchTaskSet({ name: "set", tasks: [{ id: "t", prompt: "work", workspaceDir: "/work", expectedDispatch: { status } }] }).tasks[0].expectedDispatch?.status).toBe(status);
});

test("ledger replay binds post-halt settlement to a persisted admission and consumes user grants once", () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-ledger-"));
  try {
    const restore = () => new TaskBudgetController({ ledger: new Ledger(join(dir, "events.jsonl")) });
    const b = restore();
    const generation = b.configureTask("t", 100).budgetGeneration;
    b.configureTask("t", 100);
    expect(() => b.configureTask("t", 200)).toThrow();
    const hold = (op: string) => {
      const r = b.reserveBudget("t", op, 20);
      if (!r.allowed) throw new Error(r.reason);
      return r.reservationId;
    };
    const active = hold("active"), waiting = hold("waiting"), released = hold("released");
    expect(b.admitBridgeSend("t", "active", "d", active, generation + 1).admitted).toBe(false);
    const admission = b.admitBridgeSend("t", "active", "d", active, generation, "active-owner");
    if (!admission.admitted) throw new Error(admission.reason);
    expect(b.confirmBridgeSend("t", "active", active, admission.dispatchAdmittedSeq, "active-owner")).toBe(true);
    expect(b.finalizeBridgeSend("t", "active", active, admission.dispatchAdmittedSeq, "active-owner")).toBe(true);
    expect(b.admitBridgeSend("t", "active", "d", active, generation).admitted).toBe(false);
    b.admitBridgeSend("t", "released", "other", released, generation);
    b.releaseReservation("t", "released", released, "refused");
    expect(b.reserveBudget("t", "over", 61).allowed).toBe(false);
    const after = restore();
    expect(after.admitBridgeSend("t", "waiting", "new", waiting, generation).admitted).toBe(false);
    const receipt: PortableTokenReceipt = { taskId: "t", receiptId: "r", operationId: "active", stepId: "s",
      participantId: "p", reservationId: active, dispatchAdmittedSeq: admission.dispatchAdmittedSeq, budgetGeneration: generation,
      category: "execution", phaseTag: "dispatch", engine: "cc", nativeSessionId: null,
      nativeUsageRef: null, rawUsage: null, tokens: 7, at: Date.now(), incurredBeforeHaltHint: false };
    for (const change of [{ reservationId: null }, { reservationId: waiting, operationId: "waiting" },
      { reservationId: released, operationId: "released" }, { budgetGeneration: generation + 1 }, { operationId: "fake" }])
      expect(after.settleBudget({ ...receipt, ...change, incurredBeforeHaltHint: true, dispatchAdmittedSeq: 1 }).settledAs)
        .toBe("rejected_unreserved_or_unadmitted_post_halt");
    expect(after.settleBudget(receipt, "active-owner").settledAs).toBe("admitted_late_in_flight");
    expect(restore().settleBudget(receipt).duplicate).toBe(true);
    const grant = { grantKind: "budget_override" as const, grantId: "once", taskId: "t", accountScope: null,
      approvedByUserId: "owner", hostAuthAssertionRef: "assertion", oldMaxTokens: 100, newMaxTokens: 200,
      budgetGeneration: generation, grantedAt: 10, expiresAt: 20, grantedBy: "user" as const };
    for (const change of [{ accountScope: "bad" }, { approvedByUserId: "other" }, { expiresAt: 15 },
      { taskId: "foreign" }, { oldMaxTokens: 10 }, { newMaxTokens: 99 }, { budgetGeneration: 0 }])
      expect(after.approveBudgetResume("t", { ...grant, ...change }, auth, 15).resumed).toBe(false);
    expect(after.approveBudgetResume("t", grant, auth, 15).resumed).toBe(false);
    expect(() => after.registerHostAuthAssertion({ ...grant, hostAuthAssertionRef: " " })).toThrow();
    after.registerHostAuthAssertion(grant);
    expect(after.approveBudgetResume("t", { ...grant, newMaxTokens: 999 }, auth, 15).resumed).toBe(false);
    expect(after.approveBudgetResume("t", grant, auth, 15).resumed).toBe(true);
    const resumed = restore();
    expect(resumed.readonlyView("t")).toMatchObject({ usedTokens: 7, reservedTokens: 0, halted: false, maxTokens: 200 });
    resumed.reserveBudget("t", "over", 201);
    expect(resumed.approveBudgetResume("t", { ...grant, oldMaxTokens: 200, newMaxTokens: 300, budgetGeneration: generation + 1 }, auth, 15).resumed).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("native transcript readers remove both headers, wrong and missing receipt IDs never reach artifacts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-native-"));
  try {
    const recorder = new RunRecorder(dir);
    for (const sessionId of [undefined, "", "  ", "other"]) {
      const result = recorder.wrapDeliver(() => ({ status: "delivered", sessionId }))({
        dispatchId: "d", taskId: "t", sessionId: "destination", computerId: "mac", engine: "cc",
        action: "resume_hot", decoratedPrompt: "body" });
      expect(result.status).toBe("delivery_uncertain");
    }
    for (const computerId of [undefined, "", "  ", "other"]) {
      const deliver = recorder.wrapDeliver(() => ({ status: "delivered", sessionId: "destination", computerId }));
      expect(deliver({ dispatchId: "d", taskId: "t", sessionId: "destination", computerId: "mac",
        engine: "cc", action: "resume_hot", decoratedPrompt: "body" }).status).toBe("delivery_uncertain");
    }
    recorder.close();
    expect(readFileSync(join(dir, "deliveries.jsonl"), "utf8")).toBe("");
    const full = "real request " + "x".repeat(2100) + "\n禁止丢弃末尾";
    const text = old + "\n" + banner + "\n\n" + full;
    expect(filterHumanMessage(old + "\n" + banner)).toBeNull();
    const write = (name: string, rows: unknown[]) => {
      const file = join(dir, name + ".jsonl");
      writeFileSync(file, rows.map(row => JSON.stringify({ timestamp: new Date().toISOString(), cwd: dir, ...row as object })).join("\n"));
      return file;
    };
    const claude = await readClaudeCodeSession(write("claude", [{ type: "user", message: { role: "user", content: text } },
      { type: "assistant", message: { role: "assistant", content: "ok" } }]), { computerId: "mac" });
    const codex = await readCodexSession(write("codex", [{ type: "session_meta", payload: { id: "codex", cwd: dir } },
      { type: "event_msg", payload: { type: "task_started" } }, { type: "event_msg", payload: { type: "user_message", message: text } }]), { computerId: "mac" });
    for (const native of [claude, codex]) {
      expect(native.events.find(e => e.type === "turn_started")?.humanMessage).toBe(full);
      const store = new SessionSnapshotStore();
      store.register(native.seed, native.firstAt);
      for (const event of native.events) store.apply(event);
      const source = { ...native.seed, accountScope: null };
      const slice = store.getEvidenceSlice(auth, source, { accountScope: null }, store.evidenceDigest(source)!, 3);
      expect(slice).toMatchObject({ status: "ok", slice: { items: [{ text: "禁止丢弃末尾" }], protectedItemsOmitted: false } });
      expect(store.get(source.sessionId)?.lastHumanMessage).toHaveLength(2000);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["refuse", "clarify", "enqueue"] as const)("non-transport decision %s cannot reserve or send", async decisionKind => {
  const f = setup();
  await expect(executeDispatchV2({ ...f.input, decision: { ...f.decision, decisionKind } })).rejects.toThrow("Precondition");
  expect(f.budget.listEvents("task")).toHaveLength(1);
  expect(f.send).not.toHaveBeenCalled();
});

test("queue checkpoint restores exactly one dispatch and cancellation survives recovery", async () => {
  const f = setup();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const restored = InMemoryDispatchOperationStore.recover(JSON.parse(JSON.stringify(f.store.checkpoint())), () => auth, f.budget);
  expect(await restored.lookupOperation("op")).toMatchObject({ transportStatus: "queued", queueTicket: queued.queueTicket });
  const next = await restored.reReserveOnDequeue(destination, f.decision, f.budget, { previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket! }, f.input);
  if (!next.ok) throw new Error(next.reason);
  await restored.markOperationCancelled("op", "m", 2, 10);
  const cancelled = InMemoryDispatchOperationStore.recover(restored.checkpoint(), () => auth, f.budget);
  expect((await executeDispatchV2({ ...f.input, operationStore: cancelled, decision: next.decision })).status).toBe("cancelled");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["none", "engine"])("trusted default and audit required for %s pin", pinLevel => {
  const { decision, selectedTarget } = setup("delta_only", true);
  Object.assign(decision.requestedTarget, { pinLevel, computerId: null });
  Object.assign(selectedTarget, { computerId: "other" });
  const allowed = () => verifyDispatchTargetAuthorization(decision, auth).ok;
  expect(allowed()).toBe(false);
  Object.assign(decision.requestedTarget, { allowCrossComputer: true });
  expect(allowed()).toBe(false);
  Object.assign(selectedTarget, { userVisibleAuditNote: "other machine" });
  expect(allowed()).toBe(true);
  Object.assign(decision.requestedTarget, { defaultComputerId: "other" });
  expect(allowed()).toBe(false);
});

test("writes require a user grant even without an explicit confirmation flag", async () => {
  const f = setup();
  Object.assign(f.decision.stepContract, { readOnly: false, touchScope: ["src"] });
  expect((await executeDispatchV2(f.input)).status).toBe("cancelled");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_admitted")).toBe(false);
});

test("explicit null scope differs from omitted native identity", () => {
  const { selectedTarget, ack } = setup();
  const verify = (a: RawBridgeDeliveryAck) => verifyNativeDeliveryIdentity({ expectedAction: selectedTarget.action,
    requestedOperationId: "op", requestedDispatchId: "d", selectedTarget, hostAuthAccountScope: null, ack: a });
  expect(verify(ack).verified).toBe(true);
  const { nativeAccountScope, ...missing } = ack;
  expect(verify(missing).verified).toBe(false);
});

test.each(["hash", "text", "duplicate", "count", "cost"])("refuses false evidence completeness: %s", fault => {
  const f = setup();
  const slice = f.evidence.evidenceResult.slice;
  Object.assign(f.evidence, { sourceConstraintsHeadCount: 8, sourceTotalConstraintsCount: fault === "count" ? 9 : 8,
    snapshotPort: undefined, retrievalHint: { accountScope: null, maxEvidenceTokens: fault === "cost" ? 1 : 1500 } });
  if (fault === "count") Object.assign(f.evidence, { sourceConstraintsHeadCount: 9 });
  Object.assign(slice, { protectedItemsOmitted: false, estimatedTokens: 0 });
  if (fault === "hash") Object.assign(slice.items[0], { sha256: "" });
  if (fault === "text") Object.assign(slice.items[0], { text: "forged" });
  if (fault === "duplicate") slice.items.push(slice.items[0]!);
  return executeDispatchV2(f.input).then(result => {
    expect(result.status).toBe("target_unavailable");
    expect(f.send).not.toHaveBeenCalled();
  });
});

test.each([true, false])("matter changes during delivery block acceptance, cancelled=%s", async cancelled => {
  const f = setup("portable_packet");
  f.input.transportDeliver = async (_, admitWrite) => {
    commitWrite(admitWrite);
    f.lifecycle.updateMatterState("m", 3, cancelled);
    return { ...f.ack, handoffAcceptance: credential };
  };
  const status = "cancelled";
  expect((await executeDispatchV2(f.input)).twoPhaseHandoffStatus).toBe(status);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe(status);
});

test.each(["revoked", "waiting_user"] as const)("definite %s closes pending handoff", async transportStatus => {
  const f = setup("portable_packet");
  await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus }) });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe(transportStatus === "revoked" ? "cancelled" : "rejected");
});

test("serialized transport removes lowercase bearer secrets from every contract field", async () => {
  const f = setup("portable_packet");
  const secret = "Bearer " + "x".repeat(12);
  Object.assign(f.decision.stepContract, { brief: secret, hardConstraints: [secret], forbiddenActions: [secret], acceptanceCriteria: [secret] });
  await executeDispatchV2(f.input);
  const payload = f.send.mock.calls[0][0];
  expect(JSON.stringify(payload)).not.toContain(secret);
  expect(payload.redactionsApplied.length).toBeGreaterThanOrEqual(4);
  const g = setup("portable_packet");
  Object.assign(g.decision.stepContract, { role: secret });
  await executeDispatchV2(g.input);
  expect(g.send).not.toHaveBeenCalled();
  expect((await g.lifecycle.recoverPending("h"))?.status).toBe("rejected");
  expect(g.budget.listEvents("task").some(e => e.type === "budget.send_admitted")).toBe(false);
});

test.each([true, false])("late settlement requires a confirmed send, late cancellation=%s", async late => {
  const f = setup();
  f.input.transportDeliver = async (_, admitWrite) => {
    if (late) commitWrite(admitWrite);
    f.budget.haltExceeded("task");
    if (!late) throw new Error("disconnected before admission");
    return { ...f.ack, transportStatus: "cancelled", lateDeliveredAfterCancel: true };
  };
  const result = await executeDispatchV2(f.input);
  expect(result.status).toBe(late ? "cancelled" : "delivery_uncertain");
  const usage: PortableTokenReceipt = { receiptId: "usage", taskId: "task", operationId: "op", stepId: "step",
    participantId: "worker", reservationId: result.reservationId, dispatchAdmittedSeq: result.dispatchAdmittedSeq,
    budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "destination",
    nativeUsageRef: null, rawUsage: null, tokens: 5, at: Date.now(), incurredBeforeHaltHint: true };
  expect(f.budget.settleBudget(usage).settledAs).toBe(late ? "admitted_late_in_flight" : "rejected_unreserved_or_unadmitted_post_halt");
  expect(f.budget.settleBudget({ ...usage, receiptId: "again" }).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  f.budget.recordReceipt({ taskId: "task", receiptId: "legacy", tokens: 100 });
  expect(f.budget.readonlyView("task").usedTokens).toBe(late ? 5 : 0);
});

test("budget refusal persists a single halt before any smaller attempt", async () => {
  const f = setup();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  for (let i = 0; i < 2; i++) await engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision,
    decisionKind: "refuse", refusal: { status: "budget_exceeded", cause: "budget_exceeded" } } });
  expect(f.budget.reserveBudget("task", "tiny", 1).allowed).toBe(false);
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.halted")).toHaveLength(1);
});

test("same session id on different hosts and engines has separate protected evidence", () => {
  const { snapshots, decision } = setup();
  for (const other of [{ ...ref, computerId: "other" }, { ...ref, engine: "cc" as const }]) {
    snapshots.apply({ type: "turn_started", ...other, workspaceDir: "/work", humanMessage: "禁止跨域" });
    const slice = snapshots.getEvidenceSlice(auth, other, { accountScope: null }, snapshots.evidenceDigest(other)!, 3);
    if (slice.status !== "ok") throw new Error(slice.status);
    expect(slice.slice.items.map(i => i.text)).toEqual(["禁止跨域"]);
  }
  expect(snapshots.apply({ type: "turn_completed", sessionId: ref.sessionId })).toBeNull();
  expect(snapshots.evidenceDigest(ref)).toBe(decision.snapshotDigest);
});

test("only complete leading headers with an approved label are stripped", () => {
  const custom = banner.replace("Next 派来", "Runner");
  const body = ["[记录｜id=123]", "body", banner, old].join("\n");
  expect(stripProvenanceBanners(custom + "\n" + body, ["Runner"]).strippedText).toBe(body);
  expect(stripProvenanceBanners(custom, []).strippedCount).toBe(0);
  expect(filterHumanMessage(custom + "\nrequest")).toContain(custom);
  expect(filterHumanMessage(custom + "\nrequest", "Runner")).toBe("request");
  const store = new SessionSnapshotStore({ provenanceLabel: "Runner" });
  expect(store.apply({ type: "turn_started", ...ref, workspaceDir: "/work", humanMessage: custom + "\nrequest" })?.lastHumanMessage).toBe("request");
  expect(filterHumanMessage(body)).toContain(banner);
  const f = setup("portable_packet");
  const fact = "omittable ".repeat(20000);
  const result = buildPortableHandoffPacketV2({ ...f.packet, sections: { ...f.packet.sections, verifiedFacts: [fact] } });
  if (!result.ok) throw new Error(result.message);
  expect(result.packet.fidelity.omittedItems[0]).toMatch(/^verifiedFacts#1 \[len=\d+\]$/);
});

test("native dispatch evidence must be a user header with an exact id", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-marker-"));
  try {
    const file = join(dir, "turns.jsonl");
    for (const [role, content, expected] of [["assistant", banner, false], ["tool", banner, false],
      ["user", banner.replace("current", "current0"), false], ["user", banner, true]] as const) {
      writeFileSync(file, JSON.stringify({ type: "user", message: { role, content } }));
      expect(verifyDispatchMarkerInFiles([file], "current")).toBe(expected);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ledger replay distinguishes confirmed late use, approved resume and incomplete usage", () => {
  const admission = { operationId: "op", reservationId: "held", dispatchAdmittedSeq: 2 };
  const events = [
    { type: "budget.configured", maxTokens: 10 },
    { type: "budget.send_admitted", ...admission, dispatchId: "d", pendingBridgeConfirmation: true },
    { type: "budget.send_confirmed", ...admission },
    { type: "budget.halted", haltSeq: 4 },
    { type: "budget.receipt", ...admission, receiptId: "late", tokens: 3 },
    { type: "budget.resumed_approved", overrideGrantId: "grant", oldMaxTokens: 10, newMaxTokens: 20, budgetGeneration: 2 },
    { type: "budget.receipt", receiptId: "unknown", tokens: null, budgetGeneration: 2 },
  ];
  const run = { dispatches: [], deliveries: [], taskEvents: [], vendorUsageByTask: { task: 10 },
    budget: events.map((e, i) => parseBudgetEvent({ taskId: "task", at: i, budgetGeneration: 1, ...e })!) };
  expect(checkRedLines(run)[3].violations).toEqual([]);
  expect(checkRedLines(run)[4].unchecked).toEqual(["task"]);
  const [confirmation] = run.budget.splice(2, 1);
  run.budget.splice(3, 0, confirmation!);
  expect(checkRedLines(run)[3].violations).toHaveLength(1);
});

test("a public port wrapper consumes the dequeue reservation once and rejects stale tickets", async () => {
  const f = setup();
  const busy = async (p: PreparedDeliveryPayload) => ({ ...f.ack, dispatchId: p.dispatchId, transportStatus: "busy" as const });
  const first = await executeDispatchV2({ ...f.input, transportDeliver: busy });
  const proof = { previousDispatchId: first.dispatchId, queueOwner: "local_session_queue" as const, queueTicket: first.queueTicket! };
  const s = f.store;
  const port: DispatchExecutionInputV2["operationStore"] = {
    reserveAttempt: async d => {
      const result = await s.reserveAttempt(d);
      return result.outcome === "reserved" ? { outcome: "reserved", successorOwner: result.successorOwner } : result;
    },
    commitHandoffRejection: s.commitHandoffRejection.bind(s),
    deliveryResolution: s.deliveryResolution.bind(s), commitHandoffAcceptance: s.commitHandoffAcceptance.bind(s),
    bindExecutor: s.bindExecutor.bind(s), admit: s.admit.bind(s), recordAck: s.recordAck.bind(s), deliveryProof: s.deliveryProof.bind(s),
    ownsReservation: s.ownsReservation.bind(s), linkHandoff: s.linkHandoff.bind(s), isOperationCancelled: s.isOperationCancelled.bind(s),
    commitAttemptResult: s.commitAttemptResult.bind(s), enqueueAtomic: s.enqueueAtomic.bind(s),
    reReserveOnDequeue: s.reReserveOnDequeue.bind(s), markOperationCancelled: s.markOperationCancelled.bind(s),
    isAuthorizedAndActive: s.isAuthorizedAndActive.bind(s), lookupOperation: s.lookupOperation.bind(s),
  };
  const next = await port.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok || !next.refreshedDecision) throw new Error("missing dequeue metadata");
  const reserve = vi.spyOn(f.budget, "reserveBudget");
  const second = await executeDispatchV2({ ...f.input, decision: next.refreshedDecision, operationStore: port,
    transportDeliver: busy });
  expect(second.status).toBe("queued");
  expect(second.queueTicket).not.toBe(first.queueTicket);
  expect((await port.reReserveOnDequeue(destination, next.refreshedDecision, f.budget, proof, f.input)).ok).toBe(false);
  expect(reserve).not.toHaveBeenCalled();
});

test("an unpinned request cannot redefine the default machine", async () => {
  const f = setup("delta_only", true);
  Object.assign(f.decision.requestedTarget, { computerId: "other" });
  Object.assign(f.selectedTarget, { computerId: "other" });
  await executeDispatchV2(f.input);
  expect(f.send).not.toHaveBeenCalled();
  Object.assign(f.decision.requestedTarget, { allowCrossComputer: true });
  expect(verifyDispatchTargetAuthorization(f.decision, auth).ok).toBe(false);
});

test.each(["delta_only", "hot_brief", "portable_packet"] as const)("truncated %s must use authoritative evidence", async mode => {
  for (const available of [true, false]) {
    const f = setup(mode);
    const result = f.snapshots.getEvidenceSlice(auth, ref, { accountScope: null }, f.decision.snapshotDigest, 3);
    if (result.status !== "ok") throw new Error(result.status);
    const text = "禁止伪造";
    Object.assign(result.slice.items[9], { text, sha256: createHash("sha256").update(text).digest("hex") });
    Object.assign(f.evidence, { evidenceResult: result, ...(!available ? { snapshotPort: undefined } : {}) });
    await executeDispatchV2(f.input);
    expect(f.refill).toHaveBeenCalledTimes(available ? 1 : 0);
    expect(f.send).not.toHaveBeenCalled();
  }
});

test("nested credentials in step strings never reach transport", async () => {
  const f = setup();
  const secret = "sensitive-value-abcdef";
  const nested = JSON.stringify({ password: secret });
  Object.assign(f.decision.stepContract, { act: nested, workspaceDir: nested, participantId: nested, title: nested });
  await executeDispatchV2(f.input);
  const payload = f.send.mock.calls[0][0];
  expect(JSON.stringify(payload)).not.toContain(secret);
  expect(payload.redactionsApplied.length).toBeGreaterThanOrEqual(3);
});

test.each([false, true])("queued cancellation closes its linked handoff, recovered=%s", async recovered => {
  const f = setup("portable_packet");
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  expect(queued).toMatchObject({ status: "queued", handoffId: "h", twoPhaseHandoffStatus: "pending" });
  const store = recovered ? InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    hostAuthProvider: () => auth, handoffLifecycle: f.lifecycle, budget: f.budget,
  }) : f.store;
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  await store.markOperationCancelled("op", "m", 2, 10);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

test("a recovered bridge ticket requires fresh verification and is consumed once", async () => {
  const f = setup();
  await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "queued", queueTicket: "native" }) });
  const verifyBridgeDequeue = vi.fn(() => true);
  const store = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { hostAuthProvider: () => auth, verifyBridgeDequeue });
  const proof = { queueOwner: "bridge_native_queue" as const, previousDispatchId: "d", queueTicket: "native" };
  expect((await store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(true);
  expect((await store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
  expect(verifyBridgeDequeue).toHaveBeenCalledOnce();
});

test("missing dequeue metadata releases the orphaned reservation", async () => {
  const f = setup();
  const r = f.budget.reserveBudget("task", "op", 50);
  if (!r.allowed) throw new Error(r.reason);
  const dequeueReservation = { ok: true, reservationId: r.reservationId } as NonNullable<DispatchExecutionInputV2["dequeueReservation"]>;
  await executeDispatchV2({ ...f.input, dequeueReservation });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

function resume(b: TaskBudgetController) {
  const grant = { grantKind: "budget_override" as const, grantId: "once", taskId: "task", accountScope: null,
    approvedByUserId: "owner", hostAuthAssertionRef: "assertion", oldMaxTokens: 100, newMaxTokens: 200,
    budgetGeneration: 1, grantedAt: 10, expiresAt: 20, grantedBy: "user" as const };
  b.registerHostAuthAssertion(grant);
  expect(b.approveBudgetResume("task", grant, auth, 15).resumed).toBe(true);
}

test("old refusal replay cannot halt a recovered budget generation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "budget-replay-"));
  try {
    const f = setup();
    const open = () => new TaskBudgetController({ ledger: new Ledger(join(dir, "ledger.jsonl")) });
    const refuse = (budget: TaskBudgetController) => new DispatchDecisionEngine({ snapshots: f.snapshots, budget })
      .dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "refuse",
        refusal: { status: "budget_exceeded", cause: "budget_exceeded" } } });
    const b = open();
    b.configureTask("task", 100);
    await refuse(b);
    resume(b);
    expect((await refuse(open())).status).toBe("budget_exceeded");
    expect(open().readonlyView("task")).toMatchObject({ halted: false, budgetGeneration: 2 });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unconfirmed five-argument admission is unusable after halt and resume", async () => {
  const f = setup();
  const admit = f.budget.admitBridgeSend.bind(f.budget);
  f.budget.admitBridgeSend = (task, op, d, id, gen) => admit(task, op, d, id, gen);
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async () => { throw new Error("offline"); } });
  f.budget.haltExceeded("task");
  const receipt: PortableTokenReceipt = { receiptId: "missing", taskId: "task", operationId: "op", stepId: "step",
    participantId: "worker", reservationId: result.reservationId, dispatchAdmittedSeq: result.dispatchAdmittedSeq,
    budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: null,
    nativeUsageRef: null, rawUsage: null, tokens: 5, at: 15 };
  expect(f.budget.settleBudget(receipt).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  resume(f.budget);
  expect(f.budget.settleBudget(receipt).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("native evidence binds the full banner and excludes earlier turns", () => {
  const dir = mkdtempSync(join(tmpdir(), "marker-"));
  try {
    const file = join(dir, "turn.jsonl");
    writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: banner } }));
    const expected = { operationId: "o", matterId: "m", matterRevision: 1 };
    expect(verifyDispatchMarkerInFiles([file], "current", expected)).toBe(true);
    for (const change of [{ operationId: "x" }, { matterId: "x" }, { matterRevision: 2 }])
      expect(verifyDispatchMarkerInFiles([file], "current", { ...expected, ...change })).toBe(false);
    expect(verifyDispatchMarkerInFiles([file], "current", { ...expected, offsets: new Map([[file, readFileSync(file).length]]) })).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("delivery while halted is legal for confirmed pre-halt admission settled after resume", () => {
  const a = { operationId: "op", reservationId: "held", dispatchAdmittedSeq: 3 };
  const events = [
    { type: "budget.configured", at: 1, maxTokens: 100 },
    { type: "budget.send_admitted", at: 3, ...a, dispatchId: "d" },
    { type: "budget.halted", at: 4, haltSeq: 4 },
    { type: "budget.resumed_approved", at: 10, overrideGrantId: "grant", oldMaxTokens: 100, newMaxTokens: 200, budgetGeneration: 2 },
    { type: "budget.receipt", at: 15, ...a, receiptId: "late", tokens: 7 },
  ];
  const run = { dispatches: [], deliveries: [{ deliveryId: null, taskId: "task", requestId: null,
    sessionId: "s", engine: "cc" as const, computerId: "mac", dispatchId: "d", at: 7 }], taskEvents: [], vendorUsageByTask: null,
    budget: events.map(e => parseBudgetEvent({ taskId: "task", budgetGeneration: 1, seq: e.at, ...e })!) };
  expect(checkRedLines(run)[3].violations).toEqual([]);
  run.budget.splice(1, 1);
  const violations = checkRedLines(run)[3].violations;
  expect(violations.map(v => v.ids)).toEqual([["task", "late"], ["task", "d"]]);
});

test("conflicting claims close only the unconsumed dequeue reservation", async () => {
  const f = setup();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    queueOwner: "local_session_queue", queueTicket: queued.queueTicket!, previousDispatchId: "d",
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const decision = { ...next.refreshedDecision, dequeue: undefined };
  expect((await executeDispatchV2({ ...f.input, decision })).status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.send).not.toHaveBeenCalled();
});

test("a completely lost dequeue result never produces a second hold", async () => {
  const f = setup();
  f.budget.reserveBudget("task", "op", 50);
  const reserve = vi.spyOn(f.budget, "reserveBudget");
  expect((await executeDispatchV2(f.input)).status).toBe("target_unavailable");
  expect(reserve).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("an incomplete budget port is rejected before transport", async () => {
  const f = setup();
  Object.assign(f.budget, { confirmBridgeSend: undefined });
  await executeDispatchV2(f.input);
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a complete evidence head must match the frozen protected hash set", async () => {
  for (const valid of [false, true]) {
    const f = setup();
    const result = f.snapshots.getEvidenceSlice(auth, ref, { accountScope: null }, f.decision.snapshotDigest, 3);
    if (result.status !== "ok") throw new Error(result.status);
    const hashes = result.slice.items.map(item => item.sha256);
    if (!valid) hashes[0] = "0".repeat(64);
    Object.assign(f.evidence, { sourceConstraintsHeadCount: 10, expectedProtectedItemHashes: hashes,
      evidenceResult: result, snapshotPort: undefined });
    await executeDispatchV2({ ...f.input, trustedRecord: { snapshotDigest: f.decision.snapshotDigest, sourceRef: ref,
      authorizationRevision: 3, totalConstraintsCount: 10, itemHashes: hashes } });
    expect(f.send).toHaveBeenCalledTimes(valid ? 1 : 0);
  }
});

test("engine pins cannot override the trusted default machine", async () => {
  const f = setup("delta_only", true);
  Object.assign(f.decision.requestedTarget, { pinLevel: "engine", computerId: "other" });
  Object.assign(f.selectedTarget, { computerId: "other" });
  expect((await executeDispatchV2(f.input)).status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  Object.assign(f.decision.requestedTarget, { allowCrossComputer: true });
  expect(verifyDispatchTargetAuthorization(f.decision, auth).ok).toBe(false);
  Object.assign(f.selectedTarget, { userVisibleAuditNote: "switch" });
  expect(verifyDispatchTargetAuthorization(f.decision, auth).ok).toBe(true);
});

test.each(["delta_only", "portable_packet"] as const)("recursively removes escaped JSON secrets in %s", async mode => {
  const f = setup(mode);
  const password = "nested-private-example";
  const inner = JSON.stringify({ password });
  Object.assign(f.decision.stepContract, { act: JSON.stringify({ data: [JSON.stringify(inner)] }) });
  expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
  expect(JSON.stringify(f.send.mock.calls[0][0])).not.toContain(password);
});

test.each(["depth", "size"])("rejects payload exceeding %s bound", async limit => {
  const f = setup();
  let act = "x".repeat(limit === "size" ? 64001 : 1);
  if (limit === "depth") for (let i = 0; i < 9; i++) act = JSON.stringify({ data: act });
  Object.assign(f.decision.stepContract, { act });
  await executeDispatchV2(f.input);
  expect(f.send).not.toHaveBeenCalled();
});

async function dequeuedPacket() {
  const f = setup("portable_packet");
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  return { ...f, next };
}

test("dequeue preparation failure preserves the cancellation link across restart", async () => {
  const f = await dequeuedPacket();
  f.refill.mockImplementation(() => { throw new Error("snapshot unavailable"); });
  const blocked = await executeDispatchV2({ ...f.input, decision: f.next.refreshedDecision });
  expect(blocked.status).toBe("target_unavailable");
  const checkpoint = JSON.parse(JSON.stringify(f.store.checkpoint()));
  expect(() => InMemoryDispatchOperationStore.recover(checkpoint, { budget: f.budget })).toThrow(/lifecycle/);
  const recovered = InMemoryDispatchOperationStore.recover(checkpoint, { handoffLifecycle: f.lifecycle, budget: f.budget });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  await recovered.markOperationCancelled("op", "m", 2, 100);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

test("restoring a live dequeue requires its budget and releases the hold on cancel", async () => {
  const f = await dequeuedPacket();
  const checkpoint = f.store.checkpoint();
  expect(() => InMemoryDispatchOperationStore.recover(checkpoint, { handoffLifecycle: f.lifecycle }))
    .toThrow("budget_port_required_for_active_reservations");
  const recovered = InMemoryDispatchOperationStore.recover(checkpoint, { handoffLifecycle: f.lifecycle, budget: f.budget });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  await recovered.markOperationCancelled("op", "m", 2, 100);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["before", "bridge"])("a stale revision remains pending at %s", async stage => {
  const f = setup("portable_packet");
  if (stage === "before") {
    const persist = f.lifecycle.persistPending.bind(f.lifecycle);
    f.lifecycle.persistPending = async packet => {
      await persist(packet);
      f.lifecycle.updateMatterState("m", 3, false);
    };
  } else {
    f.input.transportDeliver = async () => ({ ...f.ack, transportStatus: "revoked", detail: "matter_revision_stale" });
  }
  const blocked = await executeDispatchV2(f.input);
  expect(blocked).toMatchObject({ status: "target_unavailable", twoPhaseHandoffStatus: "pending" });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.store.isOperationCancelled("op")).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
});

test("budget halt after transport preparation prevents physical admission and settlement", async () => {
  const f = setup();
  let allowed: boolean | undefined;
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async (p, admitWrite) => {
    f.budget.haltExceeded("task");
    allowed = commitWrite(admitWrite);
    return f.ack;
  } });
  expect(allowed).toBe(false);
  expect(result.status).not.toBe("confirmed");
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_confirmed")).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["acked", "cancelled", "wrapped"] as const)("physical admission survives halt and resume before %s", async transportStatus => {
  const f = setup();
  const operationStore = new Proxy(f.store, { get(store, key) {
    const method = Reflect.get(store, key);
    return typeof method === "function" ? method.bind(store) : method;
  } });
  const result = await executeDispatchV2({ ...f.input, operationStore, transportDeliver: async (_, admitWrite) => {
    if (!commitWrite(admitWrite)) throw new Error("write blocked");
    f.budget.haltExceeded("task");
    resume(f.budget);
    if (transportStatus === "wrapped") {
      await operationStore.markOperationCancelled("op", "m", 2, 100);
      return f.ack;
    }
    return { ...f.ack, transportStatus, lateDeliveredAfterCancel: transportStatus === "cancelled" };
  } });
  expect(result.status).toBe(transportStatus === "acked" ? "confirmed" : "cancelled");
  if (transportStatus !== "acked") expect(result.lateDeliveredAfterCancel).toBe(true);
  expect(f.budget.readonlyView("task")).toMatchObject({ budgetGeneration: 2, reservedTokens: 50 });
  const receipt: PortableTokenReceipt = { receiptId: "late", taskId: "task", stepId: "step", operationId: "op", participantId: "worker",
    reservationId: result.reservationId, dispatchAdmittedSeq: result.dispatchAdmittedSeq, budgetGeneration: 1,
    category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "destination", nativeUsageRef: null,
    rawUsage: null, tokens: 5, at: Date.now() };
  f.budget.settleBudget(receipt);
  expect(f.budget.settleBudget(receipt).duplicate).toBe(true);
  expect(f.budget.readonlyView("task")).toMatchObject({ usedTokens: 5, reservedTokens: 0 });
});

test.each(["delta_only", "hot_brief", "portable_packet"] as const)("rejects self-attested complete %s evidence", async mode => {
  const f = setup(mode);
  const result = f.snapshots.getEvidenceSlice(auth, ref, { accountScope: null }, f.decision.snapshotDigest, 3);
  if (result.status !== "ok") throw new Error(result.status);
  const text = "禁止伪造完整证据";
  const hash = createHash("sha256").update(text).digest("hex");
  Object.assign(result.slice.items[9], { text, sha256: hash, itemId: hash });
  Object.assign(f.evidence, { sourceConstraintsHeadCount: 10, evidenceResult: result, snapshotPort: undefined,
    expectedProtectedItemHashes: result.slice.items.map(i => i.sha256) });
  await executeDispatchV2(f.input);
  expect(f.send).not.toHaveBeenCalled();
});

test("a tentative sequence cannot confirm after halt or resume", () => {
  const f = setup();
  const hold = f.budget.reserveBudget("task", "op", 20);
  if (!hold.allowed) throw new Error(hold.reason);
  const gate = f.budget.admitBridgeSend("task", "op", "d", hold.reservationId, hold.budgetGeneration);
  if (!gate.admitted) throw new Error(gate.reason);
  f.budget.haltExceeded("task");
  const confirm = () => f.budget.confirmBridgeSend("task", "op", hold.reservationId, gate.dispatchAdmittedSeq);
  expect(confirm()).toBe(false);
  resume(f.budget);
  expect(confirm()).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a gate cannot be reused after an uncertain transport has returned", async () => {
  const f = setup();
  let late!: WriteGate;
  await executeDispatchV2({ ...f.input, transportDeliver: async (_, admitWrite) => {
    late = admitWrite;
    return { ...f.ack, transportStatus: "uncertain" };
  } });
  expect(commitWrite(late)).toBe(false);
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_confirmed")).toBe(false);
});

for (const mode of ["delta_only", "hot_brief", "portable_packet"] as const) {
  test(mode + " redacts whole quoted values and embedded JSON fragments", async () => {
    const f = setup(mode);
    const secret = "plain phrase, with } punctuation!";
    const inner = JSON.stringify({ password: secret, api_key: "$SAFE" });
    const act = "note: " + JSON.stringify([{ data: inner }]) + " next " + inner + " token='" + secret + "'";
    Object.assign(f.decision.stepContract, { act, brief: inner });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const payload = JSON.stringify(f.send.mock.calls[0][0]);
    expect(payload).not.toContain("plain phrase");
    expect(payload).not.toContain("punctuation!");
    expect(payload).toContain("$SAFE");
    expect(payload).toContain("[REDACTED:env_secret]");
  });

  test(mode + " verifies even a purportedly empty snapshot", async () => {
    const f = setup(mode);
    Object.assign(f.evidence.evidenceResult.slice, { items: [], protectedItemsOmitted: false });
    Object.assign(f.evidence, { sourceConstraintsHeadCount: 0, sourceTotalConstraintsCount: 0 });
    await executeDispatchV2(f.input);
    expect(f.refill).toHaveBeenCalledOnce();
    expect(f.send).not.toHaveBeenCalled();
    Object.assign(f.evidence, { snapshotPort: undefined });
    await executeDispatchV2({ ...f.input, operationStore: new InMemoryDispatchOperationStore() });
    expect(f.send).not.toHaveBeenCalled();
    const empty = setup(mode, false, ["review the draft"]);
    expect(empty.evidence.evidenceResult.slice.items).toHaveLength(0);
    Object.assign(empty.evidence, { snapshotPort: undefined, sourceConstraintsHeadCount: 0, sourceTotalConstraintsCount: 0 });
    Object.assign(empty.evidence.evidenceResult.slice, { protectedItemsOmitted: false });
    await executeDispatchV2({ ...empty.input, trustedRecord: { snapshotDigest: empty.decision.snapshotDigest,
      sourceRef: ref, authorizationRevision: 3, totalConstraintsCount: 0, itemHashes: [] } });
    expect(empty.send).toHaveBeenCalledOnce();
  });
}

test("a verified open session remains eligible across recovery with a fresh lifecycle", async () => {
  const f = setup("portable_packet", true);
  await executeDispatchV2(f.input);
  const checkpoint = JSON.parse(JSON.stringify(f.store.checkpoint()));
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  expect(() => InMemoryDispatchOperationStore.recover(checkpoint, { handoffLifecycle: lifecycle })).toThrow(/budget_port_required/);
  InMemoryDispatchOperationStore.recover(checkpoint, { budget: f.budget, handoffLifecycle: lifecycle });
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test("a confirmation subscriber can halt before the engine write without reusing a sequence", async () => {
  const f = setup();
  const ledger = new Ledger(null);
  const budget = new TaskBudgetController({ ledger });
  budget.configureTask("task", 100);
  const writes = vi.fn();
  ledger.subscribe(event => {
    if (event.type === "budget.send_confirmed") budget.haltExceeded("task");
  });
  const result = await executeDispatchV2({ ...f.input, budget, transportDeliver: async (_, admitWrite) => {
    if (commitWrite(admitWrite)) writes();
    return f.ack;
  } });
  expect(writes).not.toHaveBeenCalled();
  expect(result.status).not.toBe("confirmed");
  expect(budget.listEvents("task").map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(new TaskBudgetController({ ledger }).readonlyView("task")).toMatchObject({ halted: true, reservedTokens: 0 });
});

test("a recovered dequeue releases the original hold on budget substitution", async () => {
  const f = await dequeuedPacket();
  const store = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget: f.budget, handoffLifecycle: f.lifecycle });
  const substitute = new TaskBudgetController();
  const result = await executeDispatchV2({ ...f.input, operationStore: store, decision: f.next.decision, budget: substitute });
  expect(result.status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(() => InMemoryDispatchOperationStore.recover(store.checkpoint(), { handoffLifecycle: f.lifecycle })).not.toThrow();
});

test("a legacy operation wrapper without physical admission cannot send", async () => {
  const f = setup();
  const operationStore = new Proxy(f.store, {
    get: (store, key) => key === "admit" ? undefined : Reflect.get(store, key),
  });
  expect((await executeDispatchV2({ ...f.input, operationStore })).status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a malformed embedded credential never leaves the dispatch boundary", async () => {
  const f = setup();
  Object.assign(f.decision.stepContract, { act: 'note: {"password":"unfinished value' });
  expect((await executeDispatchV2(f.input)).status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
});

for (const mode of ["delta_only", "hot_brief", "portable_packet"] as const) {
  test(mode + " scrubs encoded fragments and compound secret values", async () => {
    const f = setup(mode);
    const password = "sensitive phrase } including punctuation";
    const json = JSON.stringify({ password: [password, { data: password }], token: { values: [password] } });
    const escaped = JSON.stringify(json);
    Object.assign(f.decision.stepContract, { brief: "note " + escaped + " also " + JSON.stringify(escaped) + " plain " + json });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const sent = JSON.stringify(f.send.mock.calls[0][0]);
    expect(sent).not.toContain("sensitive phrase");
    expect(sent).toContain("[REDACTED:env_secret]");
  });

  test(mode + " preserves bracketed prose, links and code", async () => {
    const f = setup(mode);
    const brief = "[" + [2026, 12, 14].join("-") + "] [1-3] [notes](path) if (a[0]) { return values[1-3]; }";
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(f.send.mock.calls[0][0].decoratedPrompt).toContain(brief);
  });

  test(mode + " rejects unrelated empty frozen records", async () => {
    const f = setup(mode);
    Object.assign(f.evidence.evidenceResult.slice, { items: [], protectedItemsOmitted: false });
    Object.assign(f.evidence, { sourceConstraintsHeadCount: 0, sourceTotalConstraintsCount: 0, snapshotPort: undefined });
    const base = { snapshotDigest: f.decision.snapshotDigest, sourceRef: ref, authorizationRevision: 3,
      totalConstraintsCount: 0, itemHashes: [] };
    for (const changes of [{ snapshotDigest: "other" }, { sourceRef: destination }, { authorizationRevision: 2 },
      { totalConstraintsCount: 10 }, { itemHashes: ["extra"] }]) {
      const input = { ...f.input, operationStore: new InMemoryDispatchOperationStore(), trustedRecord: { ...base, ...changes },
        trustedProtectedItemHashes: [] };
      expect((await executeDispatchV2(input)).status).toBe("target_unavailable");
    }
    expect(f.send).not.toHaveBeenCalled();
  });
}

test.each(["computer", "goal", "matter"])("a recovered delivery proof cannot authorize a changed %s", async change => {
  const f = setup("portable_packet");
  await executeDispatchV2(f.input);
  const packet = (await f.lifecycle.recoverPending("h"))!.packet;
  if (change === "computer") Object.assign(packet.to, { computerId: "other" });
  if (change === "goal") Object.assign(packet.sections, { goal: "different task" });
  if (change === "matter") Object.assign(packet, { matterId: "other" });
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState(packet.matterId, 2, false);
  await lifecycle.persistPending(packet);
  InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget: f.budget, handoffLifecycle: lifecycle });
  expect((await lifecycle.markAccepted({ ...credential, matterId: packet.matterId,
    acceptedBy: { ...destination, computerId: packet.to.computerId } }, 2, false)).accepted).toBe(false);
});

function observedDispatch(open = false) {
  const f = setup("portable_packet", open);
  const ledger = new Ledger(null);
  const budget = new TaskBudgetController({ ledger });
  budget.configureTask("task", 100);
  return { ...f, ledger, budget, input: { ...f.input, budget } };
}

test.each(["cancel", "advance", "revoke", "usage"])("notification blocks native write after %s", async change => {
  const f = observedDispatch();
  const write = vi.fn();
  f.ledger.subscribe(event => {
    if (event.type !== "budget.send_confirmed") return;
    if (change === "cancel") f.lifecycle.updateMatterState("m", 2, true);
    if (change === "advance") f.lifecycle.updateMatterState("m", 3, false);
    if (change === "revoke") f.input.hostAuth = { ...auth, authorizedComputerIds: [] };
    if (change === "usage") f.budget.settleBudget({ taskId: "task", receiptId: "other", tokens: 60, stepId: "other",
      operationId: "other", participantId: "other", reservationId: null, dispatchAdmittedSeq: null,
      budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: null,
      nativeUsageRef: null, rawUsage: null, at: Date.now() });
  });
  const result = await executeDispatchV2({ ...f.input, operationStore: new InMemoryDispatchOperationStore(() => f.input.hostAuth),
    transportDeliver: async (_, admitWrite) => {
      if (commitWrite(admitWrite)) write();
      return { ...f.ack, transportStatus: "revoked" };
    } });
  expect(write).not.toHaveBeenCalled();
  expect(result.status).not.toBe("confirmed");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  if (change === "usage") expect(f.budget.readonlyView("task").halted).toBe(true);
  if (change === "advance") expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
});

test("checkpoint captured by the confirmation listener retains in-flight usage", async () => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>;
  f.ledger.subscribe(event => { if (event.type === "budget.send_confirmed") saved = f.store.checkpoint(); });
  const receipt = await executeDispatchV2(f.input);
  expect(receipt.status).toBe("confirmed");
  const recovered = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: f.lifecycle });
  await recovered.markOperationCancelled("op", "m", 2, 99);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  f.budget.haltExceeded("task");
  expect(f.budget.settleBudget({ receiptId: "late", taskId: "task", stepId: "step", operationId: "op", participantId: "worker",
    reservationId: receipt.reservationId, dispatchAdmittedSeq: receipt.dispatchAdmittedSeq, budgetGeneration: 1,
    category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "destination", nativeUsageRef: null,
    rawUsage: null, tokens: 5, at: Date.now() }).settledAs).toBe("admitted_late_in_flight");
});

test.each([false, true])("a dequeue listener cannot duplicate or revive a claim, cancel=%s", async cancel => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const claim = () => f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  let second: ReturnType<typeof claim> | undefined;
  let during!: ReturnType<typeof f.store.checkpoint>;
  f.ledger.subscribe(event => {
    if (event.type !== "budget.reserved" || second) return;
    during = f.store.checkpoint();
    second = claim();
    if (cancel) void f.store.markOperationCancelled("op", "m", 2, 99);
  });
  const first = await claim();
  expect(await second).toEqual({ ok: false, reason: "queue_ticket_already_consumed" });
  if (cancel) expect(first).toEqual({ ok: false, reason: "operation_cancelled" });
  else {
    expect(first.ok).toBe(true);
    expect(() => InMemoryDispatchOperationStore.recover(during, { handoffLifecycle: f.lifecycle })).toThrow(/budget_port_required/);
    expect(during.attempts[0][1].ready).toEqual(f.store.checkpoint().attempts[0][1].ready);
  }
  expect(f.budget.readonlyView("task").reservedTokens).toBe(cancel ? 0 : 50);
  const store = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget: f.budget, handoffLifecycle: f.lifecycle });
  await store.markOperationCancelled("op", "m", 2, 100);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

for (const mode of ["delta_only", "hot_brief", "portable_packet"] as const) {
  test(mode + " preserves large integers, duplicate fields and original JSON layout", async () => {
    const f = setup(mode);
    const raw = '{ "id" : 9007199254740993, "id":1.00e+4, "text": "keep" }';
    const brief = "handle " + raw + " or " + JSON.stringify(raw);
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(f.send.mock.calls[0][0].decoratedPrompt).toContain(brief);
  });

  test(mode + " splices only sensitive literals inside escaped indented JSON", async () => {
    const f = setup(mode);
    const raw = JSON.stringify({ password: "hidden phrase", label: "keep", id: 1 }, null, "\t").replace(": 1", ": 9007199254740993");
    const brief = "note " + JSON.stringify(raw).replace("keep", "\\u006beep") + " again " + JSON.stringify(JSON.stringify(raw));
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const payload = f.send.mock.calls[0][0];
    expect(JSON.stringify(payload)).not.toContain("hidden phrase");
    expect(payload.decoratedPrompt).toContain(brief.replaceAll("hidden phrase", "[REDACTED:env_secret]"));
  });

  test(mode + " removes complete secret values regardless of type and rejects placeholder prefixes", async () => {
    const f = setup(mode);
    const values = [1234, true, [1234, 5678], { "private property": "nested" }, "[REDACTED:x]leaked_secret"];
    const brief = values.map(value => '{ "password": ' + JSON.stringify(value) + ', "id": 9007199254740993 }').join(" ");
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const payload = f.send.mock.calls[0][0];
    expect(payload.decoratedPrompt).toContain(values.map(() => '{ "password": "[REDACTED:env_secret]", "id": 9007199254740993 }').join(" "));
    expect(JSON.stringify(payload)).not.toMatch(/private property|leaked_secret|5678/);
  });
}

test.each(["settled", "released"])("a confirmation checkpoint reconciles a later %s hold", async outcome => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>;
  f.ledger.subscribe(event => {
    if (event.type !== "budget.send_confirmed") return;
    saved = f.store.checkpoint();
    if (outcome === "released") f.lifecycle.updateMatterState("m", 3, false);
  });
  const result = await executeDispatchV2(f.input);
  if (outcome === "settled") f.budget.settleBudget({ taskId: "task", receiptId: "used", tokens: 9, stepId: "step",
    operationId: "op", participantId: "worker", reservationId: result.reservationId, dispatchAdmittedSeq: result.dispatchAdmittedSeq,
    budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "destination",
    nativeUsageRef: null, rawUsage: null, at: Date.now() });
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const foreign = new TaskBudgetController();
  const read = vi.spyOn(foreign, "listEvents");
  const detached = InMemoryDispatchOperationStore.recover(saved, { budget: foreign, handoffLifecycle: f.lifecycle });
  expect(detached.authorityFor("op")).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  const restored = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  expect(restored.checkpoint().attempts[0][1].outstanding).toBe(false);
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["first", "dequeue", "confirm"])("recover a cancellation inside the %s notification", async stage => {
  const f = observedDispatch();
  const queued = stage === "dequeue" ? await executeDispatchV2({ ...f.input,
    transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) }) : null;
  let saved!: ReturnType<typeof f.store.checkpoint>;
  let snapshot!: TaskBudgetController;
  f.ledger.subscribe(event => {
    if (event.type !== (stage === "confirm" ? "budget.send_confirmed" : "budget.reserved")) return;
    void f.store.markOperationCancelled("op", "m", 2, 120);
    saved = f.store.checkpoint();
    snapshot = new TaskBudgetController({ ledger: f.ledger });
  });
  if (queued) await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  else await executeDispatchV2(f.input);
  const fresh = new InMemoryHandoffLifecyclePort();
  fresh.updateMatterState("m", 2, false);
  await fresh.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const store = InMemoryDispatchOperationStore.recover(saved, { budget: snapshot, handoffLifecycle: fresh });
  expect(store.isOperationCancelled("op")).toBe(true);
  expect(snapshot.readonlyView("task").reservedTokens).toBe(0);
  expect((await fresh.recoverPending("h"))?.status).toBe("cancelled");
});

test("an initial reservation checkpoint tracks and releases the orphan on recovery", async () => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>;
  let snapshot!: TaskBudgetController;
  f.ledger.subscribe(event => {
    if (event.type !== "budget.reserved") return;
    saved = f.store.checkpoint();
    snapshot = new TaskBudgetController({ ledger: f.ledger });
    InMemoryDispatchOperationStore.recover(saved, { budget: snapshot, handoffLifecycle: f.lifecycle });
  });
  await executeDispatchV2(f.input);
  expect(saved.attempts[0][1].outstanding).toBe(true);
  expect(snapshot.readonlyView("task").reservedTokens).toBe(0);
});

test.each([true, false])("a throwing reservation subscriber leaves no hold, dequeue=%s", async dequeue => {
  const f = observedDispatch();
  const queued = dequeue ? await executeDispatchV2({ ...f.input,
    transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) }) : null;
  const remove = f.ledger.subscribe(event => { if (event.type === "budget.reserved") throw new Error("subscriber"); });
  const run = () => f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued!.queueTicket!,
  }, f.input);
  if (queued) await run().catch(() => undefined);
  else await executeDispatchV2(f.input).catch(() => undefined);
  remove();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  if (queued) expect((await run()).ok).toBe(false);
  await f.store.markOperationCancelled("op", "m", 2, 99);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

for (const mode of ["delta_only", "hot_brief", "portable_packet"] as const) {
  test(mode + " removes standalone encoded assignments and unicode quote delimiters", async () => {
    const f = setup(mode);
    const secret = "example phrase with spaces";
    const assignment = 'password="' + secret + '"';
    const brief = ["note", JSON.stringify(assignment), JSON.stringify(JSON.stringify(assignment)),
      assignment.replaceAll('"', "\\u0022"), JSON.stringify({ password: secret }).replaceAll('"', "\\u0022")].join(" then ");
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(JSON.stringify(f.send.mock.calls[0][0])).not.toContain("example phrase");
  });

  test(mode + " accepts balanced references only", async () => {
    const f = setup(mode);
    const brief = JSON.stringify([{ password: "$" + "{SAMPLE_PLAINTEXT" }, { password: "$SAMPLE_PLAINTEXT}" },
      { password: "$SAFE" }, { password: "$" + "{SAFE}" }]);
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const payload = f.send.mock.calls[0][0];
    expect(JSON.stringify(payload)).not.toContain("SAMPLE_PLAINTEXT");
    expect(payload.decoratedPrompt).toContain("$SAFE");
    expect(payload.decoratedPrompt).toContain("$" + "{SAFE}");
  });

  test(mode + " retains business fields and only redacts credential segments", async () => {
    const f = setup(mode);
    const keep = '{ "secretaryId": 1234, "passwordRequired": true, "passwordEnabled": false, "tokenCount": 9007199254740993, "maxTokens": 1000000, "secretaryName": "person" }';
    const brief = keep + " " + JSON.stringify({ userPassword: "bad value", clientSecret: "bad value", accessToken: "bad value" });
    Object.assign(f.decision.stepContract, { brief });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(f.send.mock.calls[0][0].decoratedPrompt).toContain(keep);
    expect(JSON.stringify(f.send.mock.calls[0][0])).not.toContain("bad value");
  });
}

test("standalone packet construction and validation inspect embedded JSON in all sections", () => {
  const { packet } = setup("portable_packet");
  const raw = "note " + JSON.stringify(JSON.stringify({ password: "standalone private value" }, null, 2));
  const result = buildPortableHandoffPacketV2({ ...packet, sections: { ...packet.sections, goal: raw, failedAttempts: [raw] } });
  if (!result.ok) throw new Error(result.message);
  expect(JSON.stringify(result.packet)).not.toContain("standalone private value");
  expect(validatePortableHandoffPacketV2(result.packet).valid).toBe(true);
  for (const sections of [{ goal: raw }, { verificationCommands: [raw] }])
    expect(validatePortableHandoffPacketV2({ ...result.packet, sections: { ...result.packet.sections, ...sections } }).valid).toBe(false);
  expect(validatePortableHandoffPacketV2({ ...result.packet, from: { ...packet.from, workspaceDir: raw } }).valid).toBe(false);
});

test.each(["queued", "ready"])("a stale %s checkpoint cannot send twice or release an in-flight hold", async stage => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  let checkpoint = f.store.checkpoint();
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  if (stage === "ready") checkpoint = f.store.checkpoint();
  const sent = await executeDispatchV2({ ...f.input, decision: next.decision });
  expect(sent.status).toBe("confirmed");
  const replay = () => InMemoryDispatchOperationStore.recover(checkpoint, {
    hostAuthProvider: () => auth, budget: f.budget, handoffLifecycle: f.lifecycle,
  });
  const store = replay();
  expect((await store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
  const retry = await executeDispatchV2({ ...f.input, decision: next.decision, operationStore: store, dequeueReservation: next });
  expect(retry.status).not.toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.budget.settleBudget({ taskId: "task", receiptId: "used", tokens: 8, stepId: "step", operationId: "op",
    participantId: "worker", reservationId: sent.reservationId, dispatchAdmittedSeq: sent.dispatchAdmittedSeq,
    budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "destination",
    nativeUsageRef: null, rawUsage: null, at: Date.now() }).settledAs).toBe("active");
  expect((await replay().reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
});

test("an admission observer failure closes the attempt without sending or stranding a hold", async () => {
  const f = observedDispatch();
  f.ledger.subscribe(event => {
    if (event.type === "budget.send_admitted" || event.type === "budget.released") throw new Error("listener");
  });
  for (let i = 0; i < 2; i++) expect((await executeDispatchV2(f.input)).status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("dequeue remains consumed when both reservation and release observers throw", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const checkpoint = f.store.checkpoint();
  const claim = (store: typeof f.store) => store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  const remove = f.ledger.subscribe(event => {
    if (event.type === "budget.reserved" || event.type === "budget.released") throw new Error("listener");
  });
  await claim(f.store).catch(() => undefined);
  remove();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.store.isOperationCancelled("op")).toBe(true);
  expect((await claim(f.store)).ok).toBe(false);
  const replay = InMemoryDispatchOperationStore.recover(checkpoint, { budget: f.budget, hostAuthProvider: () => auth, handoffLifecycle: f.lifecycle });
  expect((await claim(replay)).ok).toBe(false);
});

test("public text helpers cover nested escaped delimiters without shortening a secret", () => {
  for (const raw of ["note " + JSON.stringify('password="some \\"quoted\\" private tail"'),
    "{\\u0022password\\u0022:1234}", "note \\u0070assword=hidden_value"]) {
    expect(detectUnredactedSecretsDeepV2(raw)).toContain("env_secret");
    const safe = redactTextDeepV2(raw).text;
    expect(safe).not.toMatch(/private tail|1234|hidden_value/);
    expect(detectUnredactedSecretsDeepV2(safe)).toEqual([]);
  }
  expect(detectUnredactedSecretsDeepV2("password=\\u0022unfinished")).toContain("env_secret");
});

for (const mode of ["delta_only", "hot_brief", "portable_packet"] as const) {
  test.each(["backtick", "unicode", "tab", "format", "url", "slash", "object", "array", "segments", "basic", "header", "encoded-key", "encoded-equals", "encoded-both", "deep-object", "deep-array"]) (mode + " inspects %s credentials in prose and packets", async kind => {
    const marker = kind === "basic" || kind === "header" ? Buffer.from("a:b").toString("base64") : "test_marker";
    const raw = kind === "basic" ? "Authorization: Basic " + marker :
      kind === "header" ? JSON.stringify({ Authorization: "Basic " + marker }) :
      kind === "segments" ? JSON.stringify({ DB_PASSWORD1_BACKUP: marker, apiKey2Value: marker, privateKey2Pem: marker }) :
      kind === "deep-object" ? JSON.stringify({ nested: [{ "pass\\u0077ord": { value: marker } }] }) :
      kind === "deep-array" ? JSON.stringify([{ nested: { "pass\\\\u0077ord": [marker] } }]) :
      kind === "encoded-key" ? "pass\\u0077ord=" + JSON.stringify({ value: marker }) :
      kind === "encoded-equals" ? "password\\u003d" + JSON.stringify([marker]) :
      kind === "encoded-both" ? "pass\\\\u0077ord \\u003a\\t " + JSON.stringify([{ value: marker }]) :
      kind === "object" ? "password=" + JSON.stringify({ value: marker }) :
      kind === "array" ? "password=" + JSON.stringify([marker]) :
      kind === "url" ? 'note "https:\\/\\/user:' + marker + '@example.com"' :
      kind === "slash" ? 'note "Bearer abcd\\/' + marker + '"' :
      kind === "backtick" ? "password=\x60" + marker + " with spaces\x60" :
      kind === "format" ? JSON.stringify({ SECRET_KEY_BASE: marker, privateKeyPem: marker, DB_PASSWORD_1: marker }) :
      "note " + JSON.stringify("Authorization: Bearer" + (kind === "unicode" ? "\\u0020" : "\\t") + marker);
    expect(detectUnredactedSecretsDeepV2(raw).length).toBeGreaterThan(0);
    const safe = redactTextDeepV2(raw).text;
    expect(safe).not.toContain(marker);
    expect(detectUnredactedSecretsDeepV2(safe)).toEqual([]);
    const f = setup(mode);
    const packet = buildPortableHandoffPacketV2({ ...f.packet, sections: { ...f.packet.sections, goal: raw } });
    if (!packet.ok) throw new Error(packet.message);
    expect(JSON.stringify(packet.packet)).not.toContain(marker);
    expect(validatePortableHandoffPacketV2({ ...packet.packet, sections: { ...packet.packet.sections, goal: raw } }).valid).toBe(false);
    const billing = '{ "pricePerToken": 0.010, "totalCostPerToken": 2, "isToken": true, "usesToken": false }';
    Object.assign(f.decision.stepContract, { brief: raw + " " + billing });
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(JSON.stringify(f.send.mock.calls[0][0])).not.toContain(marker);
    expect(f.send.mock.calls[0][0].decoratedPrompt).toContain(billing);
  });
}

test.each([true, false])("reconciles a consumed ticket and its ack with a newer ledger, stale=%s", async stale => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const checkpoint = f.store.checkpoint();
  const frozen = snapshotBudget(f.ledger);
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, decision: next.decision })).status).toBe("confirmed");
  const restored = InMemoryDispatchOperationStore.recover(checkpoint, { budget: stale ? frozen : f.budget,
    handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  expect((await restored.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
  const lookup = await restored.lookupOperation("op");
  expect(lookup).toMatchObject({ dispatchId: next.dispatchId, transportStatus: "uncertain" });
  expect(lookup?.queueTicket).toBeFalsy();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
});

test.each(["queued", "busy"] as const)("a throwing release observer does not lose %s", async transportStatus => {
  const f = observedDispatch();
  f.ledger.subscribe(e => { if (e.type === "budget.released") throw new Error("observer"); });
  const send = vi.fn(async () => ({ ...f.ack, transportStatus, queueTicket: "ticket" }));
  const first = await executeDispatchV2({ ...f.input, transportDeliver: send });
  expect(first.status).toBe("queued");
  expect(await executeDispatchV2({ ...f.input, transportDeliver: send })).toEqual(first);
  expect(send).toHaveBeenCalledOnce();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

function usageFor(result: Pick<Awaited<ReturnType<typeof executeDispatchV2>>, "reservationId" | "dispatchAdmittedSeq">): PortableTokenReceipt {
  return { taskId: "task", receiptId: "usage", tokens: 8, stepId: "step", operationId: "op", participantId: "worker",
    reservationId: result.reservationId, dispatchAdmittedSeq: result.dispatchAdmittedSeq, budgetGeneration: 1,
    category: "execution", phaseTag: "dispatch", engine: "codex", nativeSessionId: "destination",
    nativeUsageRef: null, rawUsage: null, at: Date.now() };
}

test.each([50, 100])("receipt listeners see the halt commit with %i tokens and cannot abort late settlement", async tokens => {
  const f = observedDispatch();
  const usage = usageFor(await executeDispatchV2(f.input));
  const seen: string[] = [];
  f.ledger.subscribe(event => { if (event.type === "budget.receipt") throw new Error("observer"); });
  f.ledger.subscribe(event => { if (f.budget.readonlyView("task").halted) seen.push(event.type); });
  f.budget.settleBudget({ ...usage, receiptId: "other", operationId: "other", tokens, reservationId: null, dispatchAdmittedSeq: null });
  expect(seen).toEqual(["budget.receipt", "budget.halted"]);
  const restored = new TaskBudgetController({ ledger: f.ledger });
  expect(restored.settleBudget({ ...usage, tokens: 0 }).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget: restored, handoffLifecycle: f.lifecycle });
  expect(restored.settleBudget(usage).settledAs).toBe("admitted_late_in_flight");
});

test("legacy receipts commit usage before notification despite an observer failure", async () => {
  const f = observedDispatch();
  f.ledger.subscribe(event => { if (event.type === "budget.receipt") throw new Error("observer"); });
  f.budget.recordReceipt({ taskId: "task", receiptId: "usage", tokens: 95 });
  expect(f.budget.readonlyView("task").usedTokens).toBe(95);
  expect(new TaskBudgetController({ ledger: f.ledger }).readonlyView("task")).toEqual(f.budget.readonlyView("task"));
  expect((await executeDispatchV2(f.input)).status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
});

test.each([false, true])("mismatched explicit admission cannot consume a receipt, halted=%s", async halted => {
  const f = observedDispatch();
  const usage = usageFor(await executeDispatchV2(f.input));
  if (halted) f.budget.haltExceeded("task");
  expect(f.budget.settleBudget({ ...usage, dispatchAdmittedSeq: usage.dispatchAdmittedSeq! + 10 }).settledAs)
    .toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  expect(f.budget.settleBudget(usage)).toMatchObject({ duplicate: false, settledAs: halted ? "admitted_late_in_flight" : "active" });
});

test("a replayed ledger can claim an unused ticket from the original view", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const restored = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: f.budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth,
  });
  const replay = new TaskBudgetController({ ledger: f.ledger });
  const next = await restored.reReserveOnDequeue(destination, f.decision, replay, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  expect(next.ok).toBe(true);
  expect(replay.readonlyView("task").reservedTokens).toBe(50);
  await restored.markOperationCancelled("op", "m", 2, 50);
  expect(replay.readonlyView("task").reservedTokens).toBe(0);
});

test("opening a session cannot certify the source session", async () => {
  const f = setup("portable_packet", true);
  Object.assign(f.ack, { nativeSessionId: ref.sessionId });
  expect((await executeDispatchV2(f.input)).status).toBe("delivery_uncertain");
  expect(f.store.deliveryProof("op", "h")).toBeNull();
});

function snapshotBudget(source: Ledger) {
  const ledger = new Ledger(null);
  for (const e of source.all()) ledger.append(e.type, { ...e }, e.at);
  return new TaskBudgetController({ ledger });
}

test("controllers observe another writer's halt immediately", () => {
  const f = observedDispatch(), second = new TaskBudgetController({ ledger: f.ledger });
  f.budget.reserveBudget("task", "overspend", 101);
  expect(second.reserveBudget("task", "another", 1).allowed).toBe(false);
  expect(second.listEvents("task")).toEqual(f.budget.listEvents("task"));
});

test.each(["queued", "ready", "frozen ready"])("a second controller cannot spend a %s checkpoint twice", async stage => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const saved = f.store.checkpoint();
  const other = new TaskBudgetController({ ledger: f.ledger });
  const queuedStore = InMemoryDispatchOperationStore.recover(saved,
    { budget: other, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  const replay = stage === "queued" ? queuedStore : InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: stage === "ready" ? other : snapshotBudget(f.ledger), handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const result = await executeDispatchV2({ ...f.input, decision: next.decision });
  expect(result.status).toBe("confirmed");
  if (stage === "queued") expect((await replay.reReserveOnDequeue(destination, f.decision, other, proof, f.input)).ok).toBe(false);
  else expect((await executeDispatchV2({ ...f.input, decision: next.decision, operationStore: replay })).status)
    .toBe(stage === "ready" ? "delivery_uncertain" : "target_unavailable");
  expect(f.send).toHaveBeenCalledOnce();
  expect(snapshotBudget(f.ledger).readonlyView("task").reservedTokens).toBe(50);
  f.budget.settleBudget(usageFor(result));
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["busy", "queued"] as const)("void confirmation before %s cannot spend its ticket", async transportStatus => {
  const f = observedDispatch();
  f.input.transportDeliver = async (_, gate) => {
    expect(commitWrite(gate, () => false)).toBe(false);
    return { ...f.ack, transportStatus, queueTicket: "ticket" };
  };
  const first = await executeDispatchV2(f.input);
  expect(first.status).toBe("queued");
  expect(await executeDispatchV2(f.input)).toEqual(first);
});

test("a concurrent queue claimant cannot release the winning controller's hold", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const other = new TaskBudgetController({ ledger: f.ledger });
  const replay = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: other, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const [first, second] = await Promise.all([
    f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input),
    replay.reReserveOnDequeue(destination, f.decision, other, proof, f.input),
  ]);
  if (!first.ok) throw new Error(first.reason);
  expect(second.ok).toBe(false);
  expect(other.readonlyView("task").reservedTokens).toBe(50);
  expect((await executeDispatchV2({ ...f.input, decision: first.decision })).status).toBe("confirmed");
  const events = other.listEvents("task");
  expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
  expect(events.filter(e => e.type === "budget.send_confirmed")).toHaveLength(1);
});

test.each([true, false])("only one recovered executor owns a ready reservation, cancel competitor early=%s", async early => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const saved = f.store.checkpoint();
  const inputs = [0, 1].map(() => {
    const budget = new TaskBudgetController({ ledger: f.ledger });
    const operationStore = InMemoryDispatchOperationStore.recover(saved,
      { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
    return { ...f.input, budget, operationStore, decision: next.decision };
  });
  const running = inputs.map(executeDispatchV2);
  if (early) {
    await Promise.resolve();
    await inputs[1].operationStore.markOperationCancelled("op", "m", 2, 100);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  }
  const results = await Promise.all(running);
  expect(results.filter(r => r.status === "confirmed")).toHaveLength(1);
  expect(f.send).toHaveBeenCalledOnce();
  const winner = results.find(r => r.status === "confirmed")!;
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  for (const { operationStore, budget } of inputs) {
    await operationStore.markOperationCancelled("op", "m", 2, 100);
    budget.releaseReservation("task", "op", next.reservationId, "cancelled");
  }
  expect(snapshotBudget(f.ledger).readonlyView("task").reservedTokens).toBe(50);
  expect(f.budget.settleBudget(usageFor(winner)).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  const executor = inputs[results.indexOf(winner)];
  expect(executor.budget.settleBudget(usageFor(winner)).settledAs).toBe("active");
  expect(f.budget.readonlyView("task")).toMatchObject({ reservedTokens: 0, usedTokens: 8 });
});

test("a legacy budget port cannot execute a ready checkpoint without an atomic claim", async () => {
  const f = await dequeuedPacket();
  Object.assign(f.budget, { claimReadyReservation: undefined });
  const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: f.budget, handoffLifecycle: f.lifecycle });
  expect((await executeDispatchV2({ ...f.input, operationStore, decision: f.next.decision })).status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a delayed rollback cannot void a completed transport", async () => {
  const f = observedDispatch();
  let rollback!: () => void;
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async (_, gate) => {
    expect(commitWrite(gate, () => true, undo => { rollback = undo; })).toBe(true);
    return f.ack;
  } });
  rollback();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test("independent open file ledgers serialize a single execution claim", () => {
  const dir = mkdtempSync(join(tmpdir(), "shared-budget-"));
  try {
    const path = join(dir, "events.jsonl");
    const first = new Ledger(path);
    const a = new TaskBudgetController({ ledger: first });
    const generation = a.configureTask("task", 100).budgetGeneration;
    const hold = a.reserveBudget("task", "op", 50);
    if (!hold.allowed) throw new Error(hold.reason);
    const second = new Ledger(path);
    const b = new TaskBudgetController({ ledger: second });
    const execute = (budget: TaskBudgetController, executor: string) => {
      if (!budget.claimReadyReservation("task", "op", hold.reservationId, executor)) return false;
      const gate = budget.admitBridgeSend("task", "op", executor, hold.reservationId, generation, executor);
      return gate.admitted && budget.confirmBridgeSend("task", "op", hold.reservationId, gate.dispatchAdmittedSeq, executor) &&
        budget.finalizeBridgeSend("task", "op", hold.reservationId, gate.dispatchAdmittedSeq, executor);
    };
    expect(execute(a, "one")).toBe(true);
    expect(execute(b, "two")).toBe(false);
    expect(second.all()).toEqual(first.all());
    expect(b.readonlyView("task").reservedTokens).toBe(50);
    const events = readFileSync(path, "utf8").trim().split("\n").map(s => JSON.parse(s));
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter(e => e.type === "budget.send_confirmed")).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recovering a checkpoint taken by the claimant fences its pre-admission execution", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  let saved!: ReturnType<typeof f.store.checkpoint>;
  f.ledger.subscribe(event => { if (event.type === "budget.execution_claimed") saved = f.store.checkpoint(); });
  const zombie = executeDispatchV2({ ...f.input, decision: next.decision });
  await Promise.resolve();
  expect(saved).toBeDefined();
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const recovered = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  await recovered.markOperationCancelled("op", "m", 2, 100);
  await zombie;
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.send).not.toHaveBeenCalled();
  expect(budget.listEvents("task").some(e => e.type === "budget.send_admitted" && e.reservationId === next.reservationId)).toBe(false);
});

test("the last authorization callback cannot invalidate a completed bridge check", async () => {
  const f = observedDispatch();
  let checks = 0, allowed = true;
  const operationStore = new InMemoryDispatchOperationStore(() => {
    if (checks >= 2) allowed = false;
    return auth;
  });
  const write = vi.fn();
  await executeDispatchV2({ ...f.input, operationStore, transportDeliver: async (_, gate) => {
    if (commitWrite(gate, () => { checks++; return allowed; })) write();
    return { ...f.ack, transportStatus: "uncertain" };
  } });
  expect(write).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("revoked confirmation cannot be settled by a reentrant observer", async () => {
  const f = observedDispatch();
  const operationStore = new InMemoryDispatchOperationStore(() => f.input.hostAuth);
  const other = new TaskBudgetController({ ledger: f.ledger });
  const settlements: string[] = [];
  f.ledger.subscribe(e => { if (e.type === "budget.send_confirmed") f.input.hostAuth = { ...auth, authorizedEngines: [] }; });
  f.ledger.subscribe(e => {
    if (e.type !== "budget.send_confirmed") return;
    for (const budget of [other, f.budget]) settlements.push(budget.settleBudget(usageFor({
      reservationId: String(e.reservationId), dispatchAdmittedSeq: Number(e.dispatchAdmittedSeq),
    })).settledAs);
  });
  const write = vi.fn();
  await executeDispatchV2({ ...f.input, operationStore, transportDeliver: async (_, gate) => {
    if (commitWrite(gate)) write();
    return { ...f.ack, transportStatus: "uncertain" };
  } });
  expect(settlements).toEqual(Array(2).fill("rejected_unreserved_or_unadmitted_post_halt"));
  expect(write).not.toHaveBeenCalled();
  expect(f.budget.listEvents("task").at(-1)?.type).toBe("budget.released");
  expect(f.budget.readonlyView("task")).toMatchObject({ usedTokens: 0, reservedTokens: 0 });
});

test("separate processes cannot both claim the same file-backed reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-process-"));
  try {
    const path = join(dir, "events.jsonl");
    const budget = new TaskBudgetController({ ledger: new Ledger(path) });
    budget.configureTask("task", 100);
    const hold = budget.reserveBudget("task", "op", 50);
    if (!hold.allowed) throw new Error(hold.reason);
    const source = `
      import { writeFileSync, existsSync } from "node:fs";
      import { Ledger, TaskBudgetController } from "./src/index.ts";
      const [file, reservation, owner, peer] = process.argv.slice(1);
      const b = new TaskBudgetController({ ledger: new Ledger(file) });
      writeFileSync(file + owner, "");
      const deadline = Date.now() + 5000;
      while (!existsSync(file + peer)) {
        if (Date.now() > deadline) throw new Error("peer not ready");
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const won = b.claimReadyReservation("task", "op", reservation, owner);
      if (won) {
        const gate = b.admitBridgeSend("task", "op", owner, reservation, 1, owner);
        if (!gate.admitted || !b.confirmBridgeSend("task", "op", reservation, gate.dispatchAdmittedSeq, owner) ||
            !b.finalizeBridgeSend("task", "op", reservation, gate.dispatchAdmittedSeq, owner))
          throw new Error("winner lost its reservation");
      }
      process.stdout.write(String(won));
    `;
    const run = (owner: string, peer: string) => promisify(execFile)(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", source, path, hold.reservationId, owner, peer],
      { cwd: new URL("../", import.meta.url), timeout: 15000 });
    const results = await Promise.allSettled([run("first", "second"), run("second", "first")]);
    expect(results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value.stdout;
    }).sort()).toEqual(["false", "true"]);
    const events = budget.listEvents("task");
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.filter(e => e.type === "budget.execution_claimed")).toHaveLength(1);
    expect(events.filter(e => e.type === "budget.send_confirmed")).toHaveLength(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 20000);

test("a pending bridge check can only settle after the gate returns", async () => {
  const f = observedDispatch();
  const attempts: string[] = [];
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async (payload, gate) => {
    expect(commitWrite(gate, () => {
      attempts.push(f.budget.settleBudget(usageFor(payload)).settledAs);
      return true;
    })).toBe(true);
    return f.ack;
  } });
  expect(attempts.length).toBeGreaterThan(0);
  expect(attempts.every(s => s === "rejected_unreserved_or_unadmitted_post_halt")).toBe(true);
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test.each(["reserve", "admit", "confirm"])("shared ledger rechecks competing %s under the writer lock", phase => {
  const dir = mkdtempSync(join(tmpdir(), "interleaved-budget-"));
  try {
    const file = join(dir, "events.jsonl"), ledger = new Ledger(file);
    const a = new TaskBudgetController({ ledger });
    const b = new TaskBudgetController({ ledger: new Ledger(file) });
    a.configureTask("task", 100);
    const r = a.reserveBudget("task", "op", 50);
    if (!r.allowed) throw new Error(r.reason);
    const admit = (c: TaskBudgetController) => c.admitBridgeSend("task", "op", "d", r.reservationId, 1, "shared-owner");
    const confirm = (c: TaskBudgetController) => c.confirmBridgeSend("task", "op", r.reservationId, 3, "shared-owner");
    if (phase === "confirm") expect(admit(a).admitted).toBe(true);
    const attempt = (c: TaskBudgetController) => phase === "admit" ? admit(c).admitted :
      phase === "confirm" ? confirm(c) : c.reserveBudget("task", "second", 40).allowed;
    const lock = ledger.withDeferredNotifications.bind(ledger);
    vi.spyOn(ledger, "withDeferredNotifications").mockImplementationOnce((...args) => {
      expect(attempt(b)).toBe(true);
      a.readonlyView("task");
      lock(...args);
    });
    expect(attempt(a)).toBe(false);
    expect(a.readonlyView("task").reservedTokens).toBe(phase === "reserve" ? 90 : 50);
    const events = b.listEvents("task");
    for (const type of ["budget.send_admitted", "budget.send_confirmed"])
      expect(events.filter(e => e.type === type).length).toBeLessThanOrEqual(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("shared ledger consumes the queued successor once across an interleaved recovery", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const other = new TaskBudgetController({ ledger: f.ledger });
  const replay = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: other, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  let winner!: ReturnType<typeof replay.reReserveOnDequeue>;
  const lock = f.ledger.withDeferredNotifications.bind(f.ledger);
  vi.spyOn(f.ledger, "withDeferredNotifications").mockImplementationOnce((...args) => {
    winner = replay.reReserveOnDequeue(destination, f.decision, other, proof, f.input);
    f.budget.readonlyView("task");
    lock(...args);
  });
  const loser = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  const next = await winner;
  if (!next.ok) throw new Error(next.reason);
  expect(loser).toEqual({ ok: false, reason: "queue_ticket_already_consumed" });
  expect((await executeDispatchV2({ ...f.input, budget: other, operationStore: replay, decision: next.decision })).status).toBe("confirmed");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  expect(other.listEvents("task").filter(e => e.type === "budget.send_finalized")).toHaveLength(1);
});

test("an interrupted pre-write checkpoint can reclaim only the unfinalized hold", async () => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>, snapshot!: TaskBudgetController;
  f.ledger.subscribe(e => {
    if (e.type === "budget.send_confirmed") {
      saved = f.store.checkpoint();
      snapshot = new TaskBudgetController({ ledger: f.ledger });
      InMemoryDispatchOperationStore.recover(saved, { budget: snapshot, handoffLifecycle: f.lifecycle });
    }
  });
  const result = await executeDispatchV2(f.input);
  expect(snapshot.readonlyView("task").reservedTokens).toBe(0);
  expect(snapshot.listEvents("task").at(-1)?.type).toBe("budget.released");
  expect(result.status).not.toBe("confirmed");
});

test("a hanging dequeued transport frees its claimed hold immediately on cancellation", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  let resume!: () => void, entered!: () => void, allowed = true;
  const wait = new Promise<void>(resolve => { resume = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const run = executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: async (_, gate) => {
    entered();
    await wait;
    allowed = commitWrite(gate);
    return { ...f.ack, transportStatus: "cancelled" };
  } });
  await started;
  await f.store.markOperationCancelled("op", "m", 2, 100);
  const held = f.budget.readonlyView("task").reservedTokens;
  resume();
  await run;
  expect(allowed).toBe(false);
  expect(held).toBe(0);
});

test("a legacy port without atomic successor binding cannot consume a queue ticket", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  Object.defineProperty(f.budget, "reserveSuccessor", { value: undefined, configurable: true });
  const before = f.budget.listEvents("task");
  expect(await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input))
    .toEqual({ ok: false, reason: "atomic_dequeue_unavailable" });
  expect(f.budget.listEvents("task")).toEqual(before);
  Reflect.deleteProperty(f.budget, "reserveSuccessor");
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  const replay = snapshotBudget(f.ledger);
  expect(replay.listEvents("task").at(-1)).toMatchObject({ type: "budget.reserved", reservationId: next.reservationId,
    successor: { previousDispatchId: "d", queueTicket: proof.queueTicket, dispatchId: next.dispatchId } });
  expect(replay.reserveSuccessor("task", "op", 50, { ...proof, dispatchId: "duplicate", executorId: "other" }))
    .toEqual({ allowed: false, reason: "queue_ticket_already_consumed" });
  expect(replay.readonlyView("task").reservedTokens).toBe(50);
});

test("single-phase budget ports cannot enter controlled transport", async () => {
  const f = observedDispatch();
  Object.assign(f.budget, { finalizeBridgeSend: undefined });
  const receipt = await executeDispatchV2(f.input);
  expect(f.send).not.toHaveBeenCalled();
  expect(receipt.status).toBe("target_unavailable");
  expect(f.budget.readonlyView("task")).toMatchObject({ usedTokens: 0, reservedTokens: 0 });
  expect(f.budget.listEvents("task").at(-1)?.type).toBe("budget.released");
});

test("normal admission binds the executor before another ledger reader can confirm", () => {
  const { budget, ledger } = observedDispatch();
  const r = budget.reserveBudget("task", "op", 50);
  if (!r.allowed) throw new Error(r.reason);
  const gate = budget.admitBridgeSend("task", "op", "d", r.reservationId, 1, "owner");
  if (!gate.admitted) throw new Error(gate.reason);
  const seq = gate.dispatchAdmittedSeq;
  const other = new TaskBudgetController({ ledger });
  const usage = usageFor({ reservationId: r.reservationId, dispatchAdmittedSeq: seq });
  expect(other.confirmBridgeSend("task", "op", r.reservationId, seq, "stranger")).toBe(false);
  other.releaseReservation("task", "op", r.reservationId, "cancelled", "stranger");
  expect(budget.confirmBridgeSend("task", "op", r.reservationId, seq, "owner", true)).toBe(true);
  expect(other.finalizeBridgeSend("task", "op", r.reservationId, seq, "stranger")).toBe(false);
  expect(other.settleBudget(usage).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(budget.finalizeBridgeSend("task", "op", r.reservationId, seq, "owner")).toBe(true);
  expect(other.settleBudget({ ...usage, tokens: 0 }).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(other.settleBudget(usage, "owner").settledAs).toBe("active");
});

test.each(["budget.reserved", "budget.send_admitted"])("lagging normal checkpoint at %s can fence a pending confirmation", async stage => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>, snapshot!: TaskBudgetController;
  f.ledger.subscribe(e => {
    if (e.type === stage) saved = f.store.checkpoint();
    if (e.type !== "budget.send_confirmed") return;
    snapshot = new TaskBudgetController({ ledger: f.ledger });
    InMemoryDispatchOperationStore.recover(saved, { budget: snapshot, handoffLifecycle: f.lifecycle });
  });
  const result = await executeDispatchV2(f.input);
  expect(snapshot.readonlyView("task").reservedTokens).toBe(0);
  expect(snapshot.listEvents("task").at(-1)?.type).toBe("budget.released");
  expect(result.status).not.toBe("confirmed");
});

test.each(["conflict", "cancel", "unrelated", "foreign"])("losing queue reader cannot release an unclaimed successor via %s", async mode => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const opts = { budget: f.budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth };
  const loser = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), opts);
  const winner = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!winner.ok) throw new Error(winner.reason);
  expect((await loser.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
  if (mode === "foreign") {
    await executeDispatchV2({ ...f.input, decision: winner.decision, operationStore: new InMemoryDispatchOperationStore(() => auth),
      dequeueReservation: winner });
  } else if (mode === "unrelated") {
    await executeDispatchV2({ ...f.input, operationStore: new InMemoryDispatchOperationStore(() => auth) });
  } else if (mode === "conflict") {
    await executeDispatchV2({ ...f.input, decision: winner.decision, operationStore: loser, dequeueReservation: winner });
  } else {
    await loser.markOperationCancelled("op", "m", 2, 100);
    const saved = loser.checkpoint();
    InMemoryDispatchOperationStore.recover(saved, opts);
    expect(saved.attempts[0][1].receipt.reservationId).toBeNull();
  }
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  expect((await executeDispatchV2({ ...f.input, decision: winner.decision })).status).toBe("confirmed");
  expect(f.send).toHaveBeenCalledOnce();
});

test("implicit admission ownership remains local to one budget controller", () => {
  const { budget, ledger } = observedDispatch();
  const r = budget.reserveBudget("task", "op", 50);
  if (!r.allowed) throw new Error(r.reason);
  const gate = budget.admitBridgeSend("task", "op", "d", r.reservationId, 1);
  if (!gate.admitted) throw new Error(gate.reason);
  const other = new TaskBudgetController({ ledger });
  other.releaseReservation("task", "op", r.reservationId, "refused");
  expect(other.confirmBridgeSend("task", "op", r.reservationId, gate.dispatchAdmittedSeq)).toBe(false);
  expect(budget.confirmBridgeSend("task", "op", r.reservationId, gate.dispatchAdmittedSeq)).toBe(true);
  expect(budget.finalizeBridgeSend("task", "op", r.reservationId, gate.dispatchAdmittedSeq)).toBe(true);
});

test.each([0, 2])("missing commit callback rejects a wrapper forwarding %i arguments", async count => {
  const f = observedDispatch();
  const write = vi.fn();
  await executeDispatchV2({ ...f.input, transportDeliver: async (_, gate) => {
    if (count === 0 ? gate() : gate(() => true, () => {})) write();
    return { ...f.ack, transportStatus: "revoked" };
  } });
  expect(write).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task")).toMatchObject({ usedTokens: 0, reservedTokens: 0 });
  expect(f.budget.listEvents("task").map(e => e.type)).toEqual([
    "budget.configured", "budget.reserved", "budget.send_admitted", "budget.released",
  ]);
});

test("dropping the pre-write flag cannot open settlement before the explicit commit", async () => {
  const f = observedDispatch(), other = new TaskBudgetController({ ledger: f.ledger });
  const confirm = f.budget.confirmBridgeSend.bind(f.budget);
  f.budget.confirmBridgeSend = (t, op, id, seq, owner) => confirm(t, op, id, seq, owner);
  let settlement = "", allowed = true;
  await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) => {
    let commit!: () => boolean;
    const prepared = gate(() => {
      settlement = other.settleBudget(usageFor(p)).settledAs;
      return false;
    }, undefined, fn => { commit = fn; });
    allowed = prepared && commit();
    return { ...f.ack, transportStatus: "revoked" };
  } });
  expect(settlement).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(allowed).toBe(false);
  expect(other.readonlyView("task")).toMatchObject({ usedTokens: 0, reservedTokens: 0 });
});

test.each(["admit", "release", "claim"])("unclaimed successor rejects foreign %s", async action => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const other = new TaskBudgetController({ ledger: f.ledger });
  if (action === "admit") {
    for (const dispatch of ["foreign", next.dispatchId])
      expect(other.admitBridgeSend("task", "op", dispatch, next.reservationId, 1, "other").admitted).toBe(false);
  } else if (action === "release") other.releaseReservation("task", "op", next.reservationId, "refused");
  else expect(other.claimReadyReservation("task", "op", next.reservationId, "other")).toBe(false);
  expect(other.readonlyView("task").reservedTokens).toBe(50);
  expect((await executeDispatchV2({ ...f.input, decision: next.decision })).status).toBe("confirmed");
});

test.each(["serial", "concurrent", "settled"])("normal operation dedup across %s checkpoint readers", async mode => {
  const f = observedDispatch(), saved = f.store.checkpoint();
  const firstBudget = new TaskBudgetController({ ledger: f.ledger });
  const run = (dispatchId: string) => {
    const budget = dispatchId === "first" ? firstBudget : new TaskBudgetController({ ledger: f.ledger });
    const operationStore = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
    return executeDispatchV2({ ...f.input, operationStore, budget, decision: { ...f.decision, dispatchId } });
  };
  const first = run("first");
  if (mode !== "concurrent") {
    const receipt = await first;
    if (mode === "settled") expect(firstBudget.settleBudget(usageFor(receipt)).settledAs).toBe("active");
  }
  const results = await Promise.all([first, run("second")]);
  expect(results.filter(r => r.status === "confirmed")).toHaveLength(1);
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.reserved")).toHaveLength(1);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(mode === "settled" ? 0 : 50);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test.each([false, true])("stale queued reader cannot overwrite a delivered handoff, cancel=%s", async cancel => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const saved = f.store.checkpoint();
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, decision: next.decision })).status).toBe("confirmed");
  const stale = InMemoryDispatchOperationStore.recover(saved, { budget: new TaskBudgetController({ ledger: f.ledger }),
    handoffLifecycle: f.lifecycle });
  if (cancel) await stale.markOperationCancelled("op", "m", 2, 100);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test.each(["reserved", "admitted", "finalized", "settled", "queued"])("normal budget dedup survives a %s operation", stage => {
  const { ledger, budget } = observedDispatch();
  const other = new TaskBudgetController({ ledger });
  const r = budget.reserveBudget("task", "op", 50, { dispatchId: "first", executorId: "owner" });
  if (!r.allowed) throw new Error(r.reason);
  if (stage !== "reserved") {
    const gate = budget.admitBridgeSend("task", "op", "first", r.reservationId, 1, "owner");
    if (!gate.admitted) throw new Error(gate.reason);
    const seq = gate.dispatchAdmittedSeq;
    if (stage === "queued") budget.releaseReservation("task", "op", r.reservationId, "refused", "owner");
    if (stage === "finalized" || stage === "settled") {
      expect(budget.confirmBridgeSend("task", "op", r.reservationId, seq, "owner", false)).toBe(true);
      expect(budget.finalizeBridgeSend("task", "op", r.reservationId, seq, "owner")).toBe(true);
      if (stage === "settled") expect(budget.settleBudget(usageFor({ reservationId: r.reservationId, dispatchAdmittedSeq: seq })).settledAs).toBe("active");
    }
  }
  expect(other.reserveBudget("task", "op", 50, { dispatchId: "second", executorId: "different" }).allowed).toBe(false);
  expect(other.listEvents("task").filter(e => e.type === "budget.reserved")).toHaveLength(1);
  expect(other.readonlyView("task").halted).toBe(false);
});

test("a frozen queue reader cannot cancel an active writer before its acknowledgment", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const saved = f.store.checkpoint(), frozen = snapshotBudget(f.ledger);
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const owner = f.store.checkpoint().attempts[0][1].successorOwner;
  expect(owner).toBeTruthy();
  const result = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: async (payload, gate) => {
    const ack = await f.send(payload, gate);
    const stale = InMemoryDispatchOperationStore.recover(saved, { budget: frozen, handoffLifecycle: f.lifecycle });
    await stale.markOperationCancelled("op", "m", 2, 100);
    return ack;
  } });
  expect(result.status).toBe("confirmed");
  expect(JSON.stringify([next, f.ledger.all(), f.send.mock.calls, result])).not.toContain(owner!);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test("deferred commit without a bridge check revalidates the matter", async () => {
  const f = observedDispatch();
  let allowed: boolean | undefined;
  await executeDispatchV2({ ...f.input, transportDeliver: async (_, gate) => {
    let commit!: () => boolean;
    if (gate(undefined, undefined, fn => { commit = fn; })) {
      f.lifecycle.updateMatterState("m", 2, true);
      allowed = commit();
    }
    return { ...f.ack, transportStatus: allowed ? "acked" : "revoked" };
  } });
  expect(allowed).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.budget.listEvents("task").at(-1)?.type).toBe("budget.released");
});

test("null admission cannot preempt pending controlled settlement", async () => {
  const f = observedDispatch();
  let outcome;
  f.ledger.subscribe(e => {
    if (e.type === "budget.send_confirmed") outcome = f.budget.settleBudget(usageFor({
      reservationId: null, dispatchAdmittedSeq: null })).settledAs;
  });
  const result = await executeDispatchV2(f.input);
  expect(outcome).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(f.budget.settleBudget(usageFor(result))).toMatchObject({ duplicate: false, settledAs: "active" });
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("unissued ticket cannot consume a released dispatch", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const other = new TaskBudgetController({ ledger: f.ledger });
  expect(other.reserveSuccessor("task", "op", 50, { previousDispatchId: "d", queueTicket: "unissued",
    dispatchId: "fake", executorId: "other" })).toEqual({ allowed: false, reason: "invalid_queue_proof" });
  const issued = f.ledger.all().find(e => e.type === "budget.queue_enqueued")!;
  expect(issued).toMatchObject({ queueTicketDigest: createHash("sha256").update(queued.queueTicket!).digest("hex") });
  expect(JSON.stringify(issued)).not.toContain(queued.queueTicket!);
  expect(parseBudgetEvent(issued)?.type).toBe("budget.queue_enqueued");
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input)).ok).toBe(true);
});

test("direct enqueue can be dequeued and delivered exactly once", async () => {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const queued = await engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } });
  expect(queued.status).toBe("queued");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(new TaskBudgetController({ ledger: f.ledger }).reserveBudget("task", "op", 50).allowed).toBe(false);
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.receipt!.queueTicket! };
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, decision: next.decision })).status).toBe("confirmed");
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
  expect(f.send).toHaveBeenCalledOnce();
});

test.each([true, false])("frozen queued copy cannot send or reject winner, recover early=%s", async early => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const saved = f.store.checkpoint(), frozen = snapshotBudget(f.ledger);
  const recover = () => InMemoryDispatchOperationStore.recover(saved, { budget: frozen, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const stale = early ? recover() : null;
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, decision: next.decision })).status).toBe("confirmed");
  const operationStore = stale ?? recover();
  const replay = await operationStore.reReserveOnDequeue(destination, f.decision, frozen, proof, f.input);
  if (replay.ok) expect((await executeDispatchV2({ ...f.input, operationStore, budget: frozen,
    decision: replay.decision })).status).toBe("target_unavailable");
  await operationStore.markOperationCancelled("op", "m", 2, 100);
  expect(f.send).toHaveBeenCalledOnce();
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test.each(["delta_only", "hot_brief"] as const)("queue cancellation fences an earlier %s checkpoint", async mode => {
  const f = setup(mode);
  const ledger = new Ledger(null), budget = new TaskBudgetController({ ledger });
  const queued = await executeDispatchV2({ ...f.input, budget, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const saved = f.store.checkpoint();
  await f.store.markOperationCancelled("op", "m", 2, 100);
  const replay = new TaskBudgetController({ ledger });
  const stale = InMemoryDispatchOperationStore.recover(saved, { budget: replay, hostAuthProvider: () => auth });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  expect(await stale.lookupOperation("op")).toMatchObject({ transportStatus: "cancelled" });
  const next = await stale.reReserveOnDequeue(destination, f.decision, replay, proof, f.input);
  expect(next.ok).toBe(false);
  expect(replay.reserveSuccessor("task", "op", 50, { ...proof, dispatchId: "late", executorId: "late" }).allowed).toBe(false);
  expect(replay.readonlyView("task").reservedTokens).toBe(0);
});

test("stale queue reader cannot cancel a successor during persistence", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const stale = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: snapshotBudget(f.ledger), handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const persist = f.lifecycle.persistPending.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "persistPending").mockImplementation(async packet => {
    await persist(packet);
    await stale.markOperationCancelled("op", "m", 2, 100);
  });
  expect((await executeDispatchV2({ ...f.input, decision: next.decision })).status).toBe("confirmed");
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test.each(["persistence", "commit", "final bridge check"])("shared handoff cancellation before %s blocks the winner's write", async stage => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const persist = f.lifecycle.persistPending.bind(f.lifecycle);
  if (stage === "persistence") vi.spyOn(f.lifecycle, "persistPending").mockImplementation(async packet => {
    await persist(packet);
    await f.lifecycle.markCancelled("h", "cancel", 100);
  });
  const write = vi.fn();
  const result = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: async (payload, gate) => {
    let commit!: () => boolean;
    let checks = 0;
    const check = () => {
      if (++checks === 3) void f.lifecycle.markCancelled("h", "cancel", 100);
      return true;
    };
    if (gate(stage === "final bridge check" ? check : undefined, undefined, fn => { commit = fn; })) {
      if (stage === "commit") await f.lifecycle.markCancelled("h", "cancel", 100);
      if (commit()) write();
    }
    return { ...f.ack, dispatchId: payload.dispatchId, transportStatus: write.mock.calls.length ? "acked" : "target_unavailable" };
  } });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(write).not.toHaveBeenCalled();
  expect(result.status).toBe("cancelled");
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("bound operation port preserves settlement authority in a serialized checkpoint", async () => {
  const f = observedDispatch();
  const operationStore = new Proxy(f.store, { get(store, key) {
    const value = Reflect.get(store, key);
    return typeof value === "function" ? value.bind(store) : value;
  } });
  const result = await executeDispatchV2({ ...f.input, operationStore });
  expect(result.status).toBe("confirmed");
  const saved = JSON.parse(JSON.stringify(f.store.checkpoint()));
  const budget = new TaskBudgetController({ ledger: f.ledger });
  expect(budget.settleBudget(usageFor(result)).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  expect(budget.settleBudget(usageFor(result)).settledAs).toBe("active");
  expect(budget.readonlyView("task")).toMatchObject({ reservedTokens: 0, usedTokens: 8 });
});

test.each(["direct", "busy"])("throwing queue observer leaves a recoverable single-use %s ticket", async mode => {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  f.ledger.subscribe(event => { if (event.type === "budget.queue_enqueued") throw new Error("subscriber"); });
  const queued = mode === "direct" ? (await engine.dispatchStepDecisionV2({
    ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } })).receipt! :
    await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  expect(queued.status).toBe("queued");
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const store = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  expect((await store.reReserveOnDequeue(destination, f.decision, budget, proof, f.input)).ok).toBe(true);
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
});

test.each([false, true])("wrapped transport checkpoint fences a paused executor before admitWrite, dequeue=%s", async dequeue => {
  const f = observedDispatch();
  let decision = f.decision;
  if (dequeue) {
    const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
    const next = await f.store.reReserveOnDequeue(destination, decision, f.budget, {
      previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
    }, f.input);
    if (!next.ok) throw new Error(next.reason);
    decision = next.decision;
  }
  const operationStore = new Proxy(f.store, { get(store, key) {
    const value = Reflect.get(store, key);
    return typeof value === "function" ? value.bind(store) : value;
  } });
  let held: number | undefined, allowed: boolean | undefined;
  const result = await executeDispatchV2({ ...f.input, operationStore, decision, transportDeliver: async (payload, gate) => {
    const saved = JSON.parse(JSON.stringify(f.store.checkpoint()));
    const budget = new TaskBudgetController({ ledger: f.ledger });
    InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
    held = budget.readonlyView("task").reservedTokens;
    allowed = commitWrite(gate);
    return { ...f.ack, dispatchId: payload.dispatchId, transportStatus: allowed ? "acked" : "cancelled" };
  } });
  expect(held).toBe(0);
  expect(allowed).toBe(false);
  expect(result.status).not.toBe("confirmed");
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_finalized")).toBe(false);
});

test.each(["before", "after"])("frozen queue reader recovered %s requeue cannot cancel its successor", async stage => {
  const f = observedDispatch();
  const busy = async (p: PreparedDeliveryPayload) => ({ ...f.ack, dispatchId: p.dispatchId, transportStatus: "busy" as const });
  const first = await executeDispatchV2({ ...f.input, transportDeliver: busy });
  const saved = f.store.checkpoint(), budget = snapshotBudget(f.ledger);
  const recover = () => InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const stale = stage === "before" ? recover() : null;
  const dequeue = (queued: typeof first) => f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: queued.dispatchId, queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  const next = await dequeue(first);
  if (!next.ok) throw new Error(next.reason);
  const second = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: busy });
  expect(second.status).toBe("queued");
  const cancel = vi.spyOn(f.lifecycle, "markCancelled");
  await (stale ?? recover()).markOperationCancelled("op", "m", 2, 100);
  expect(cancel).not.toHaveBeenCalled();
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  const last = await dequeue(second);
  if (!last.ok) throw new Error(last.reason);
  expect((await executeDispatchV2({ ...f.input, decision: last.decision })).status).toBe("confirmed");
  expect(f.send).toHaveBeenCalledOnce();
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test("another store cannot enqueue a cancelled dispatch under the same identifiers", async () => {
  const f = observedDispatch();
  await executeDispatchV2({ ...f.input, transportDeliver: async () => {
    await f.store.markOperationCancelled("op", "m", 2, 100);
    return { ...f.ack, transportStatus: "cancelled" };
  } });
  expect(f.budget.listEvents("task").at(-1)).toMatchObject({ type: "budget.released", reason: "cancelled" });
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = new InMemoryDispatchOperationStore(() => auth);
  const engine = new DispatchDecisionEngine({ snapshots: f.snapshots, budget });
  const retry = await engine.dispatchStepDecisionV2({ ...f.input, operationStore,
    decision: { ...f.decision, decisionKind: "enqueue" } });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: retry.receipt?.queueTicket ?? "unissued" };
  const next = await operationStore.reReserveOnDequeue(destination, f.decision, budget, proof, f.input);
  expect([retry.status, next.ok, budget.readonlyView("task").reservedTokens]).toEqual(["target_unavailable", false, 0]);
  expect(budget.listEvents("task").some(e => e.type === "budget.queue_enqueued")).toBe(false);
});

test.each(["queue_expired", "cancelled", "refused"] as const)("a ledger reader cannot mint a fresh ticket after %s", reason => {
  const { budget } = observedDispatch();
  const hold = budget.reserveBudget("task", "op", 50, { dispatchId: "d", executorId: "owner" });
  if (!hold.allowed) throw new Error(hold.reason);
  budget.releaseReservation("task", "op", hold.reservationId, reason, "owner");
  expect(budget.recordQueueEnqueue("task", "op", "d", "ticket")).toBe(false);
  if (reason !== "refused") expect(budget.recordQueueEnqueue("task", "op", "d", "ticket", "owner")).toBe(false);
});

test("the current queue owner can cancel between dequeue and the next handoff binding", async () => {
  const f = await dequeuedPacket();
  await f.store.markOperationCancelled("op", "m", 2, 100);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a frozen reader cannot fork a competing successor from a superseded queue ticket", async () => {
  const f = observedDispatch();
  const busy = async (p: PreparedDeliveryPayload) => ({ ...f.ack, dispatchId: p.dispatchId, transportStatus: "busy" as const });
  const first = await executeDispatchV2({ ...f.input, transportDeliver: busy });
  const budget = snapshotBudget(f.ledger);
  const stale = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const proof = { previousDispatchId: first.dispatchId, queueOwner: "local_session_queue" as const, queueTicket: first.queueTicket! };
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  const second = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: busy });
  const fork = await stale.reReserveOnDequeue(destination, f.decision, budget, proof, f.input);
  if (fork.ok) await executeDispatchV2({ ...f.input, decision: fork.decision, operationStore: stale, budget });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.lifecycle.ownsPending("h", "op", f.store, second.dispatchId)).toBe(true);
});

test.each(["return", "notification"])("dequeue owns cancellation immediately at %s despite a frozen queue reader", async stage => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const budget = snapshotBudget(f.ledger);
  const stale = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const proof = { previousDispatchId: queued.dispatchId, queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  if (stage === "notification") f.ledger.subscribe(e => {
    if (e.type === "budget.reserved") void f.store.markOperationCancelled("op", "m", 2, 100);
  });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  if (stage === "return") {
    if (!next.ok) throw new Error(next.reason);
    await f.store.markOperationCancelled("op", "m", 2, 100);
  } else expect(next.ok).toBe(false);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  const retry = await stale.reReserveOnDequeue(destination, f.decision, budget, proof, f.input);
  expect(retry.ok).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["cancel", "execute"])("frozen ready checkpoint cannot %s after the same dispatch requeues", async action => {
  const f = observedDispatch();
  const busy = async (p: PreparedDeliveryPayload) => ({ ...f.ack, dispatchId: p.dispatchId, transportStatus: "busy" as const });
  const first = await executeDispatchV2({ ...f.input, transportDeliver: busy });
  const dequeue = (r: typeof first) => f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: r.dispatchId, queueOwner: "local_session_queue", queueTicket: r.queueTicket!,
  }, f.input);
  const next = await dequeue(first);
  if (!next.ok) throw new Error(next.reason);
  const saved = f.store.checkpoint(), budget = snapshotBudget(f.ledger);
  const second = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: busy });
  expect(second.status).toBe("queued");
  const stale = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  if (action === "cancel") await stale.markOperationCancelled("op", "m", 2, 100);
  else await executeDispatchV2({ ...f.input, decision: next.decision, operationStore: stale, budget });
  expect(f.send).not.toHaveBeenCalled();
  expect(f.lifecycle.ownsPending("h", "op", f.store, second.dispatchId)).toBe(true);
  const last = await dequeue(second);
  if (!last.ok) throw new Error(last.reason);
  expect((await executeDispatchV2({ ...f.input, decision: last.decision })).status).toBe("confirmed");
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test("cancellation during initial persistence closes the creator's handoff and survives restart", async () => {
  const f = observedDispatch();
  const persist = f.lifecycle.persistPending.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "persistPending").mockImplementationOnce(async packet => {
    await persist(packet);
    await f.store.markOperationCancelled("op", "m", 2, 100);
  });
  expect((await executeDispatchV2(f.input)).status).toBe("cancelled");
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  const budget = new TaskBudgetController({ ledger: f.ledger });
  for (const lifecycle of [f.lifecycle, new InMemoryHandoffLifecyclePort()]) {
    lifecycle.updateMatterState("m", 2, false);
    if (f.input.handoff.mode !== "portable_packet") throw new Error("missing handoff");
    const result = await executeDispatchV2({ ...f.input, budget, operationStore: new InMemoryDispatchOperationStore(() => auth),
      handoff: { ...f.input.handoff, handoffLifecycle: lifecycle } });
    expect(result.status).not.toBe("confirmed");
  }
  expect(f.send).not.toHaveBeenCalled();
  expect(budget.reserveBudget("task", "op", 1).allowed).toBe(false);
  expect(budget.recordQueueEnqueue("task", "op", "d", "ticket")).toBe(false);
});

test.each(["budget.reserved", "budget.execution_claimed"])("decision-only wrapper checkpoints the owner inside %s", async stage => {
  const f = observedDispatch();
  let decision = f.decision;
  if (stage === "budget.execution_claimed") {
    const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
    const next = await f.store.reReserveOnDequeue(destination, decision, f.budget, {
      previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
    }, f.input);
    if (!next.ok) throw new Error(next.reason);
    decision = next.decision;
  }
  const operationStore = new Proxy(f.store, { get(store, key) {
    if (key === "reserveAttempt") return (d: DispatchDecisionPacketV2) => store.reserveAttempt(d);
    const value = Reflect.get(store, key);
    return typeof value === "function" ? value.bind(store) : value;
  } });
  let saved!: ReturnType<typeof f.store.checkpoint>, budget!: TaskBudgetController;
  f.ledger.subscribe(e => {
    if (e.type === stage) {
      saved = JSON.parse(JSON.stringify(f.store.checkpoint()));
      budget = new TaskBudgetController({ ledger: f.ledger });
      InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
    }
  });
  await executeDispatchV2({ ...f.input, decision, operationStore });
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
  const owner = saved.attempts[0][1].claimOwner;
  expect(owner).toBeTruthy();
  expect(JSON.stringify(f.ledger.all())).not.toContain(owner!);
});

test("dequeue refuses a budget wrapper that skips the ownership transfer", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const reserve = f.budget.reserveSuccessor.bind(f.budget);
  vi.spyOn(f.budget, "reserveSuccessor").mockImplementation((task, operation, tokens, proof) =>
    reserve(task, operation, tokens, proof));
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: queued.dispatchId, queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  expect(next.ok).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("dispatch refuses a store without an executor binding before reserving", async () => {
  const f = observedDispatch();
  const operationStore = new Proxy(f.store, { get(store, key) {
    if (key === "bindExecutor") return undefined;
    const value = Reflect.get(store, key);
    return typeof value === "function" ? value.bind(store) : value;
  } });
  expect((await executeDispatchV2({ ...f.input, operationStore })).status).toBe("target_unavailable");
  expect(f.budget.listEvents("task").some(e => e.type === "budget.reserved")).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
});

test("a frozen same-stage ready reader cannot outlive cancellation by the original owner", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: queued.dispatchId, queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const budget = snapshotBudget(f.ledger);
  const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  await f.store.markOperationCancelled("op", "m", 2, 100);
  const result = await executeDispatchV2({ ...f.input, decision: next.decision, operationStore, budget });
  expect(result.status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["reserveAttempt", "halted", "refused"])("pre-reservation cancellation fences replay after %s", async stage => {
  const f = observedDispatch();
  if (stage === "reserveAttempt") {
    const running = executeDispatchV2(f.input);
    await f.store.markOperationCancelled("op", "m", 2, 100);
    await running;
  } else {
    if (stage === "refused") f.budget.haltExceeded("task", "other");
    f.budget.haltExceeded("task", "op");
    const grant = { grantKind: "budget_override" as const, grantId: "once", taskId: "task", accountScope: null,
      approvedByUserId: "owner", hostAuthAssertionRef: "assertion", oldMaxTokens: 100, newMaxTokens: 200,
      budgetGeneration: f.budget.readonlyView("task").budgetGeneration, grantedAt: 10, expiresAt: 20, grantedBy: "user" as const };
    f.budget.registerHostAuthAssertion(grant);
    expect(f.budget.approveBudgetResume("task", grant, auth, 15).resumed).toBe(true);
    const persist = f.lifecycle.persistPending.bind(f.lifecycle);
    vi.spyOn(f.lifecycle, "persistPending").mockImplementationOnce(async packet => {
      await persist(packet);
      await f.store.markOperationCancelled("op", "m", 2, 100);
    });
    expect((await executeDispatchV2(f.input)).status).toBe("cancelled");
  }
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  if (f.input.handoff.mode !== "portable_packet") throw new Error("missing handoff");
  const replay = await executeDispatchV2({ ...f.input, budget: new TaskBudgetController({ ledger: f.ledger }),
    operationStore: new InMemoryDispatchOperationStore(() => auth), handoff: { ...f.input.handoff, handoffLifecycle: lifecycle } });
  expect(replay.status).toBe("cancelled");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.operation_cancelled")).toHaveLength(1);
});

test.each(["checkpoint", "throw", "legacy"])("controlled reserve cannot lose its owner through a budget wrapper at %s", async stage => {
  const f = observedDispatch();
  const budget = new Proxy(f.budget, { get(controller, key) {
    if (key === "reserveBudget") return (task: string, op: string, tokens: number) => controller.reserveBudget(task, op, tokens);
    if (stage === "legacy" && key === "reserveControlledBudget") return undefined;
    const value = Reflect.get(controller, key);
    return typeof value === "function" ? value.bind(controller) : value;
  } });
  let saved!: ReturnType<typeof f.store.checkpoint>, snapshot!: TaskBudgetController;
  f.ledger.subscribe(e => {
    if (e.type !== "budget.reserved") return;
    saved = f.store.checkpoint();
    snapshot = new TaskBudgetController({ ledger: f.ledger });
    if (stage === "checkpoint") InMemoryDispatchOperationStore.recover(saved, { budget: snapshot, handoffLifecycle: f.lifecycle });
    if (stage === "throw") throw new Error("interrupted");
  });
  const result = await executeDispatchV2({ ...f.input, budget });
  if (stage === "checkpoint") {
    expect(snapshot.readonlyView("task").reservedTokens).toBe(0);
    expect(saved.attempts[0][1].claimOwner).toBeTruthy();
    expect(result.status).not.toBe("confirmed");
  } else {
    expect(result.status).toBe("target_unavailable");
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
    expect(f.send).not.toHaveBeenCalled();
    if (stage === "legacy") expect(saved).toBeUndefined();
  }
});

test("failed ready claim releases only the still-unclaimed successor when a wrapper drops its owner", async () => {
  const f = await dequeuedPacket();
  const claim = f.budget.claimReadyReservation.bind(f.budget);
  vi.spyOn(f.budget, "claimReadyReservation").mockImplementation((task, op, id, executor) => claim(task, op, id, executor));
  const result = await executeDispatchV2({ ...f.input, decision: f.next.decision });
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(result.status).toBe("target_unavailable");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.store.checkpoint().attempts[0][1].closed).toBe(true);
});

test("failed ready claim preserves a competing executor's already claimed hold", async () => {
  const f = await dequeuedPacket();
  const claim = f.budget.claimReadyReservation.bind(f.budget);
  vi.spyOn(f.budget, "claimReadyReservation").mockImplementationOnce((task, op, id, executor, successor) => {
    expect(claim(task, op, id, "competing-executor", successor)).toBe(true);
    return claim(task, op, id, executor, successor);
  });
  expect((await executeDispatchV2({ ...f.input, decision: f.next.decision })).status).toBe("delivery_uncertain");
  expect(f.send).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  f.budget.releaseReservation("task", "op", f.next.reservationId, "cancelled", "competing-executor");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("an unrelated controller cannot cancel the initial owner before persistence", async () => {
  const f = observedDispatch();
  const running = executeDispatchV2(f.input);
  const other = new TaskBudgetController({ ledger: f.ledger });
  other.cancelBeforeReserve("task", "op", "d", "unrelated");
  expect((await running).status).toBe("confirmed");
  expect(f.send).toHaveBeenCalledOnce();
  expect(other.listEvents("task").some(e => e.type === "budget.operation_cancelled")).toBe(false);
});

test("the store can close its hold when its wrapper omits the successor credential", async () => {
  const f = await dequeuedPacket();
  const reserve = f.store.reserveAttempt.bind(f.store);
  vi.spyOn(f.store, "reserveAttempt").mockImplementation(async (...args) => {
    const attempt = await reserve(...args);
    return attempt.outcome === "reserved" ? { ...attempt, successorOwner: undefined } : attempt;
  });
  const result = await executeDispatchV2({ ...f.input, decision: f.next.decision });
  expect(result.status).toBe("target_unavailable");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.send).not.toHaveBeenCalled();
});

for (const mode of ["direct", "delta_only", "hot_brief", "portable_packet"] as const) {
  test.each(["queued", "ready"])("a frozen " + mode + " %s checkpoint cannot execute a cancelled operation", async stage => {
    const f = setup(mode === "direct" ? "portable_packet" : mode);
    const ledger = new Ledger(null), budget = new TaskBudgetController({ ledger });
    const input = { ...f.input, budget };
    const engine = new DispatchDecisionEngine({ budget, snapshots: f.snapshots });
    const queued = mode === "direct" ? (await engine.dispatchStepDecisionV2({
      ...input, decision: { ...f.decision, decisionKind: "enqueue" } })).receipt! :
      await executeDispatchV2({ ...input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
    const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
    const next = stage === "ready" ? await f.store.reReserveOnDequeue(destination, f.decision, budget, proof, f.input) : null;
    if (next && !next.ok) throw new Error(next.reason);
    const saved = JSON.parse(JSON.stringify(f.store.checkpoint()));
    expect(saved.handoffs).toHaveLength(mode === "portable_packet" || mode === "direct" ? 1 : 0);
    const frozen = snapshotBudget(ledger);
    await f.store.markOperationCancelled("op", "m", 2, 100);
    const replay = InMemoryDispatchOperationStore.recover(saved, { budget: frozen, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
    const attempt = next ?? await replay.reReserveOnDequeue(destination, f.decision, frozen, proof, f.input);
    if (attempt.ok) await executeDispatchV2({ ...input, operationStore: replay, decision: attempt.decision, budget: frozen });
    expect(f.send).not.toHaveBeenCalled();
    expect(frozen.listEvents("task").some(e => e.type === "budget.execution_claimed")).toBe(false);
    expect(budget.readonlyView("task").reservedTokens).toBe(0);
  });
}

test("direct enqueue cancellation before reserveAttempt returns fences both replay routes", async () => {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const decision = { ...f.decision, decisionKind: "enqueue" as const };
  const first = engine.dispatchStepDecisionV2({ ...f.input, decision });
  await f.store.markOperationCancelled("op", "m", 2, 100);
  expect((await first).status).toBe("cancelled");
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const replay = new DispatchDecisionEngine({ budget, snapshots: f.snapshots });
  const run = (d: DispatchDecisionPacketV2) => replay.dispatchStepDecisionV2({
    ...f.input, decision: d, operationStore: new InMemoryDispatchOperationStore(() => auth) });
  expect((await run(decision)).status).not.toBe("queued");
  expect((await run(f.decision)).status).not.toBe("dispatched");
  expect(budget.listEvents("task").filter(e => e.type === "budget.operation_cancelled")).toHaveLength(1);
  expect(f.send).not.toHaveBeenCalled();
});

test.each([false, true])("controlled cleanup survives stripped claim and release credentials, competing=%s", async competing => {
  const f = await dequeuedPacket();
  const claim = f.budget.claimReadyReservation.bind(f.budget);
  const release = f.budget.releaseReservation.bind(f.budget);
  vi.spyOn(f.budget, "claimReadyReservation").mockImplementation((task, op, id, executor, owner) => {
    if (competing) expect(claim(task, op, id, "other", owner)).toBe(true);
    return claim(task, op, id, executor);
  });
  vi.spyOn(f.budget, "releaseReservation").mockImplementation((task, op, id, reason) => release(task, op, id, reason));
  const result = await executeDispatchV2({ ...f.input, decision: f.next.decision });
  expect(result.status).toBe(competing ? "delivery_uncertain" : "target_unavailable");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(competing ? 50 : 0);
  if (competing) release("task", "op", f.next.reservationId, "cancelled", "other");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.send).not.toHaveBeenCalled();
});

test.each(["duplicate", "cancel"])("confirmed checkpoint on the original lifecycle preserves %s semantics", async action => {
  const f = observedDispatch();
  const result = await executeDispatchV2(f.input);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = InMemoryDispatchOperationStore.recover(JSON.parse(JSON.stringify(f.store.checkpoint())),
    { handoffLifecycle: f.lifecycle, budget, hostAuthProvider: () => auth });
  expect((await operationStore.lookupOperation("op"))?.transportStatus).toBe("acked");
  if (action === "duplicate") {
    expect(await executeDispatchV2({ ...f.input, operationStore, budget })).toEqual(result);
    expect(operationStore.deliveryProof("op", "h")).toEqual(f.store.deliveryProof("op", "h"));
    expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  } else {
    await operationStore.markOperationCancelled("op", "m", 2, 100);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
    expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  }
  expect(f.send).toHaveBeenCalledOnce();
  expect(budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test("a deferred budget must match the original direct queue authority", async () => {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const queued = await engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.receipt!.queueTicket! };
  const store = InMemoryDispatchOperationStore.recover(JSON.parse(JSON.stringify(f.store.checkpoint())), { hostAuthProvider: () => auth, handoffLifecycle: f.lifecycle });
  expect((await store.reReserveOnDequeue(destination, f.decision, snapshotBudget(f.ledger), proof, f.input)).ok).toBe(false);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const next = await store.reReserveOnDequeue(destination, f.decision, budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  const operationStore = InMemoryDispatchOperationStore.recover(JSON.parse(JSON.stringify(store.checkpoint())), { budget, handoffLifecycle: f.lifecycle });
  expect((await executeDispatchV2({ ...f.input, budget, operationStore, decision: next.decision })).status).toBe("confirmed");
  expect(f.send).toHaveBeenCalledOnce();
});

test("direct enqueue rejects a competing ticket during the initial await", async () => {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const queued = engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } });
  const other = new TaskBudgetController({ ledger: f.ledger });
  other.cancelBeforeReserve("task", "op", "d", "stranger");
  expect(other.recordQueueEnqueue("task", "op", "d", "competing-ticket", "stranger")).toBe(false);
  expect((await queued).status).toBe("queued");
  expect(other.listEvents("task").some(e => e.type === "budget.operation_cancelled")).toBe(false);
});

test("a frozen delivered checkpoint cannot cancel the live pending handoff", async () => {
  const f = observedDispatch();
  const result = await executeDispatchV2(f.input);
  const replay = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: snapshotBudget(f.ledger), handoffLifecycle: f.lifecycle });
  await replay.markOperationCancelled("op", "m", 2, 100);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test("a deferred portable queue can bind after rejecting a frozen controller", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  expect((await operationStore.reReserveOnDequeue(destination, f.decision, snapshotBudget(f.ledger), proof, f.input)).ok).toBe(false);
  expect(f.lifecycle.ownsPending("h", "op", f.store, "d")).toBe(true);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const next = await operationStore.reReserveOnDequeue(destination, f.decision, budget, proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, operationStore, budget, decision: next.decision })).status).toBe("confirmed");
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(f.send).toHaveBeenCalledOnce();
});

test("asynchronous acceptance survives recovery of the pending delivery checkpoint", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  const saved = f.store.checkpoint();
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  expect(await executeDispatchV2({ ...f.input, operationStore, budget })).toMatchObject({
    status: "confirmed", twoPhaseHandoffStatus: "accepted", nativeDelivered: delivered.nativeDelivered });
  expect((await operationStore.lookupOperation("op"))?.transportStatus).toBe("acked");
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect(f.send).toHaveBeenCalledOnce();
});

test.each(["original", "fresh lifecycle", "settled"])("confirmed observer cancellation fences the %s after replay", async mode => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  if (mode === "settled") expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
  const saved = JSON.parse(JSON.stringify(f.store.checkpoint()));
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const observer = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  await observer.markOperationCancelled("op", "m", 2, 100);
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const operationStore = mode === "original" ? f.store : InMemoryDispatchOperationStore.recover(saved, {
    budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: lifecycle });
  if (mode !== "original") expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect(operationStore.isOperationCancelled("op")).toBe(true);
  expect(operationStore.deliveryProof("op", "h")).toBeNull();
  expect((await operationStore.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect((await executeDispatchV2({ ...f.input, operationStore })).status).toBe("cancelled");
  expect(f.send).toHaveBeenCalledOnce();
  expect(budget.listEvents("task").filter(e => e.type === "budget.operation_cancelled")).toHaveLength(1);
  if (mode !== "settled") expect(budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
  expect(budget.readonlyView("task")).toMatchObject({ usedTokens: 8, reservedTokens: 0 });
});

test("an existing confirmed reader follows asynchronous acceptance without revoking it", async () => {
  const f = observedDispatch();
  const result = await executeDispatchV2(f.input);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget, handoffLifecycle: f.lifecycle });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  await operationStore.markOperationCancelled("op", "m", 2, 110);
  for (const reader of [operationStore, f.store]) {
    expect(await executeDispatchV2({ ...f.input, operationStore: reader, budget })).toMatchObject({
      status: "confirmed", twoPhaseHandoffStatus: "accepted" });
  }
  expect(f.send).toHaveBeenCalledOnce();
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test("public delivery identifiers cannot cancel a confirmed handoff", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  const reader = new TaskBudgetController({ ledger: f.ledger });
  expect(reader.cancelDelivered({ taskId: "task", operationId: "op", dispatchId: delivered.dispatchId,
    reservationId: delivered.reservationId!, executorId: "unrelated" })).toBe(false);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test("a frozen delivery and a rebuilt lifecycle cannot restore cancelled acceptance rights", async () => {
  const f = observedDispatch();
  const result = await executeDispatchV2(f.input);
  const saved = f.store.checkpoint(), frozen = snapshotBudget(f.ledger);
  await f.store.markOperationCancelled("op", "m", 2, 100);
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const store = InMemoryDispatchOperationStore.recover(saved, { budget: frozen, handoffLifecycle: lifecycle });
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect(store.deliveryProof("op", "h")).toBeNull();
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test("settled delivery without a live budget cannot reauthorize a rebuilt handoff", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
  const saved = f.store.checkpoint();
  await f.store.markOperationCancelled("op", "m", 2, 100);
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  InMemoryDispatchOperationStore.recover(saved, { handoffLifecycle: lifecycle });
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
});

test.each(["before", "after", "settled"])("shared acceptance fences cancellation and a second lifecycle recovered %s", async stage => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  if (stage === "settled") expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
  const saved = JSON.parse(JSON.stringify(f.store.checkpoint()));
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const recover = () => InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: lifecycle });
  const early = stage === "before" ? recover() : undefined;
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  const operationStore = early ?? recover();
  await operationStore.markOperationCancelled("op", "m", 2, 110);
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("acked");
  expect((await lifecycle.recoverPending("h"))?.status).toBe("accepted");
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect(await executeDispatchV2({ ...f.input, operationStore, budget })).toMatchObject({
    status: "confirmed", twoPhaseHandoffStatus: "accepted" });
  expect(f.send).toHaveBeenCalledOnce();
  if (stage !== "settled") expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test("only one lifecycle can accept the same delivery", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: lifecycle });
  const accepted = await Promise.all([lifecycle, f.lifecycle].map(l => l.markAccepted(credential, 2, false)));
  expect(accepted.filter(r => r.accepted)).toHaveLength(1);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test.each(["downgrade", "cancelled", "revision"])("portable queue checks the original mode and matter before dequeue: %s", async stage => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  if (stage !== "downgrade") f.lifecycle.updateMatterState("m", stage === "revision" ? 3 : 2, stage === "cancelled");
  const d = stage === "downgrade" ? { ...f.decision, handoffMode: "delta_only" as const } : f.decision;
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const next = await f.store.reReserveOnDequeue(destination, d, f.budget, proof, f.input);
  expect(next.ok).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.send).not.toHaveBeenCalled();
  if (stage === "downgrade") {
    const valid = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
    expect(valid.ok).toBe(true);
    await f.store.markOperationCancelled("op", "m", 2, 110);
  }
});

test.each(["delta_only", "portable_packet"] as const)("a revoked clone cannot poison deferred %s reconciliation", async mode => {
  const f = setup(mode);
  const ledger = new Ledger(null), budget = new TaskBudgetController({ ledger });
  const queued = await executeDispatchV2({ ...f.input, budget, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const saved = f.store.checkpoint();
  const operationStore = InMemoryDispatchOperationStore.recover(saved, { handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const copy = snapshotBudget(ledger);
  expect(copy.revokeQueueTicket("task", "op", "d", queued.queueTicket!)).toBe(true);
  await executeDispatchV2({ ...f.input, operationStore, budget: copy });
  expect(operationStore.checkpoint()).toEqual(saved);
  const next = await operationStore.reReserveOnDequeue(destination, f.decision, budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, operationStore, budget, decision: next.decision })).status).toBe("confirmed");
  expect(f.send).toHaveBeenCalledOnce();
});

test.each(["queued", "ready"])("a %s checkpoint observes cancellation of a confirmed successor", async stage => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  let saved = f.store.checkpoint();
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  if (stage === "ready") saved = f.store.checkpoint();
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  await f.store.markOperationCancelled("op", "m", 2, 110);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  expect(operationStore.isOperationCancelled("op")).toBe(true);
  expect(await operationStore.lookupOperation("op")).toMatchObject({ dispatchId: next.dispatchId, transportStatus: "cancelled" });
  expect(await executeDispatchV2({ ...f.input, decision: next.decision, operationStore, budget })).toMatchObject({
    status: "cancelled", reservationId: delivered.reservationId, dispatchAdmittedSeq: delivered.dispatchAdmittedSeq });
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
  expect(f.send).toHaveBeenCalledOnce();
});

test("legacy receipt cannot strand a controlled hold after delivery cancellation", async () => {
  const f = observedDispatch();
  const result = await executeDispatchV2(f.input);
  await f.store.markOperationCancelled("op", "m", 2, 110);
  const usage = { ...usageFor(result), tokens: 8, engine: "codex" as const, nativeSessionId: "destination" };
  expect(() => f.budget.recordReceipt(usage)).toThrow(/settleBudget/);
  expect(f.budget.readonlyView("task")).toMatchObject({ usedTokens: 0, reservedTokens: 50 });
  expect(f.budget.settleBudget(usage)).toMatchObject({ duplicate: false, settledAs: "active" });
  expect(f.budget.readonlyView("task")).toMatchObject({ usedTokens: 8, reservedTokens: 0 });
});

test("a dequeued handoff rechecks the original matter after the last bridge callback", async () => {
  const f = await dequeuedPacket();
  const write = vi.fn();
  let checks = 0;
  await executeDispatchV2({ ...f.input, decision: f.next.decision, transportDeliver: async (payload, gate) => {
    if (commitWrite(gate, () => {
      if (++checks === 3) f.lifecycle.updateMatterState("m", 2, true);
      return true;
    })) write();
    return { ...f.ack, dispatchId: payload.dispatchId, transportStatus: write.mock.calls.length ? "acked" : "revoked" };
  } });
  expect(checks).toBe(3);
  expect(write).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a reconciled reader observes subsequent cancellation of the finalized successor", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const saved = f.store.checkpoint();
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  const reader = InMemoryDispatchOperationStore.recover(saved, {
    budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: f.lifecycle });
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("uncertain");
  await f.store.markOperationCancelled("op", "m", 2, 110);
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect(reader.isOperationCancelled("op")).toBe(true);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test("matter cancellation observed during acceptance fences another lifecycle", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: lifecycle });
  f.lifecycle.updateMatterState("m", 2, true);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect((await lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test("a cancelled lifecycle cannot consume a queued successor reservation", async () => {
  const f = observedDispatch();
  const queued = await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  await f.lifecycle.markCancelled("h", "stop", 120);
  const before = f.budget.listEvents("task");
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket!,
  }, f.input);
  expect(next.ok).toBe(false);
  expect(f.budget.listEvents("task")).toEqual(before);
});

test.each([true, false])("a clock callback cannot commit two delivery terminals, ledger=%s", async shared => {
  const f = setup("portable_packet");
  let cancel = false;
  const budget = new TaskBudgetController({ ledger: shared ? new Ledger(null) : null, now: () => {
    if (cancel) {
      cancel = false;
      void f.store.markOperationCancelled("op", "m", 2, 200);
    }
    return 100;
  } });
  const delivered = await executeDispatchV2({ ...f.input, budget });
  cancel = true;
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect(budget.listEvents("task").filter(e => e.type === "budget.handoff_accepted" ||
    e.type === "budget.operation_cancelled").map(e => e.type)).toEqual(["budget.operation_cancelled"]);
  expect(budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

async function portableQueueFixture(direct = false) {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const queued = direct ? (await engine.dispatchStepDecisionV2({ ...f.input,
    decision: { ...f.decision, decisionKind: "enqueue" } })).receipt! :
    await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  expect(queued.status).toBe("queued");
  const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
  const dequeue = () => f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
  return { ...f, queued, proof, dequeue };
}

test.each(["queued", "ready", "notification"])("lifecycle cancellation fences the %s hold across reconstruction", async stage => {
  const f = await portableQueueFixture();
  const fresh = new InMemoryHandoffLifecyclePort();
  fresh.updateMatterState("m", 2, false);
  await fresh.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const ready = stage === "ready" ? await f.dequeue() : null;
  if (ready && !ready.ok) throw new Error(ready.reason);
  const saved = f.store.checkpoint();
  if (stage === "notification") {
    let heldAtCancellation: number | undefined;
    f.ledger.subscribe(e => {
      if (e.type !== "budget.reserved") return;
      void f.lifecycle.markCancelled("h", "stop", 101);
      heldAtCancellation = f.budget.readonlyView("task").reservedTokens;
    });
    expect((await f.dequeue()).ok).toBe(false);
    expect(heldAtCancellation).toBe(0);
  } else expect(await f.lifecycle.markCancelled("h", "stop", 101)).toBe(true);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: fresh, hostAuthProvider: () => auth });
  const next = ready ?? await operationStore.reReserveOnDequeue(destination, f.decision, budget, f.proof, f.input);
  if (next.ok) await executeDispatchV2({ ...f.input, budget, operationStore, decision: next.decision,
    handoff: { ...f.input.handoff, handoffLifecycle: fresh } as DispatchExecutionInputV2["handoff"] });
  expect(f.send).not.toHaveBeenCalled();
  expect(operationStore.isOperationCancelled("op")).toBe(true);
  expect((await fresh.markAccepted(credential, 2, false)).accepted).toBe(false);
});

test.each(["cancel", "revision", "identity"])("direct portable enqueue preserves its original lifecycle: %s", async stage => {
  const f = await portableQueueFixture(true);
  if (stage !== "identity") f.lifecycle.updateMatterState("m", stage === "revision" ? 3 : 2, stage === "cancel");
  const next = await f.dequeue();
  if (next.ok) {
    const fresh = new InMemoryHandoffLifecyclePort();
    fresh.updateMatterState("m", 2, false);
    if (f.input.handoff.mode !== "portable_packet") throw new Error("missing packet");
    await executeDispatchV2({ ...f.input, decision: next.decision, handoff: { ...f.input.handoff, handoffLifecycle: fresh } });
  }
  expect(f.send).not.toHaveBeenCalled();
  expect(f.queued.handoffId).toBe("h");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["cancel", "advance"])("initial delivery rechecks the original matter after the last bridge callback: %s", async stage => {
  const f = observedDispatch();
  let checks = 0;
  const write = vi.fn();
  await executeDispatchV2({ ...f.input, transportDeliver: async (_, gate) => {
    if (commitWrite(gate, () => {
      if (++checks === 3) f.lifecycle.updateMatterState("m", stage === "advance" ? 3 : 2, stage === "cancel");
      return true;
    })) write();
    return { ...f.ack, transportStatus: write.mock.calls.length ? "acked" : "revoked" };
  } });
  expect(checks).toBe(3);
  expect(write).not.toHaveBeenCalled();
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_finalized")).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a finalized successor cancellation is visible before native ACK", async () => {
  const f = await portableQueueFixture();
  const saved = f.store.checkpoint();
  const next = await f.dequeue();
  if (!next.ok) throw new Error(next.reason);
  let observed: string | undefined;
  const late = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: async (payload, gate) => {
    const ack = await f.send(payload, gate);
    await f.store.markOperationCancelled("op", "m", 2, 110);
    const reader = InMemoryDispatchOperationStore.recover(saved, {
      budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: f.lifecycle });
    observed = (await reader.lookupOperation("op"))?.transportStatus;
    return ack;
  } });
  expect(observed).toBe("cancelled");
  expect(late).toMatchObject({ status: "cancelled", lateDeliveredAfterCancel: true });
  expect(f.budget.settleBudget(usageFor(late)).settledAs).toBe("active");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("a reconciled observer cannot locally cancel a subsequently accepted delivery", async () => {
  const f = await portableQueueFixture();
  const saved = f.store.checkpoint();
  const next = await f.dequeue();
  if (!next.ok) throw new Error(next.reason);
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const operationStore = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle });
  await operationStore.markOperationCancelled("op", "m", 2, 110);
  expect(operationStore.isOperationCancelled("op")).toBe(false);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect((await operationStore.lookupOperation("op"))?.transportStatus).toBe("acked");
  expect(await executeDispatchV2({ ...f.input, decision: next.decision, operationStore, budget }))
    .toMatchObject({ status: "confirmed", twoPhaseHandoffStatus: "accepted" });
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test("a wrong initial recovery budget leaves a portable queue available to the live controller", async () => {
  const f = await portableQueueFixture();
  const clone = snapshotBudget(f.ledger);
  expect(clone.revokeQueueTicket("task", "op", "d", f.proof.queueTicket)).toBe(true);
  const saved = f.store.checkpoint();
  const operationStore = InMemoryDispatchOperationStore.recover(saved, {
    budget: clone, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  expect(operationStore.checkpoint()).toEqual(saved);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const next = await operationStore.reReserveOnDequeue(destination, f.decision, budget, f.proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect((await executeDispatchV2({ ...f.input, operationStore, budget, decision: next.decision })).status).toBe("confirmed");
});

test("a legacy receipt ID collision cannot mask an outstanding controlled settlement", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  await f.store.markOperationCancelled("op", "m", 2, 100);
  const usage = usageFor(delivered);
  f.budget.recordReceipt({ taskId: "task", receiptId: usage.receiptId, tokens: 8 });
  const reader = new TaskBudgetController({ ledger: f.ledger });
  expect(reader.settleBudget(usage).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(f.budget.settleBudget(usage).duplicate).toBe(false);
  expect(reader.readonlyView("task")).toMatchObject({ reservedTokens: 0, usedTokens: 8 });
  expect(reader.settleBudget(usage).duplicate).toBe(true);
  expect(snapshotBudget(f.ledger).readonlyView("task")).toMatchObject({ reservedTokens: 0, usedTokens: 8 });
});

test("synchronous ACK acceptance retains a recoverable read-only proof", async () => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) =>
    ({ ...await f.send(p, gate), handoffAcceptance: credential }) });
  expect(delivered.twoPhaseHandoffStatus).toBe("accepted");
  const fresh = new InMemoryHandoffLifecyclePort();
  fresh.updateMatterState("m", 2, false);
  await fresh.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const reader = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: fresh });
  expect((await fresh.recoverPending("h"))?.status).toBe("accepted");
  expect(reader.deliveryProof("op", "h")).not.toBeNull();
  expect((await fresh.markAccepted(credential, 2, false)).accepted).toBe(false);
  await reader.markOperationCancelled("op", "m", 2, 200);
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("acked");
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test.each(["amount", "category", "binding"])("a conflicting %s cannot discharge another receipt", async kind => {
  const f = observedDispatch();
  const usage = usageFor(await executeDispatchV2(f.input));
  if (kind === "binding") {
    expect(f.budget.settleBudget({ ...usage, operationId: "other", reservationId: null, dispatchAdmittedSeq: null }).settledAs).toBe("active");
  } else {
    f.budget.recordReceipt({ taskId: "task", receiptId: usage.receiptId, tokens: kind === "amount" ? 7 : 8,
      category: kind === "category" ? "scheduler" : "execution" });
  }
  expect(f.budget.settleBudget(usage)).toMatchObject({ duplicate: false, settledAs: "rejected_unreserved_or_unadmitted_post_halt" });
  expect(f.budget.readonlyView("task").reservedTokens).toBeGreaterThan(0);
  expect(f.budget.settleBudget({ ...usage, receiptId: "other-usage" }).settledAs).toBe("active");
  expect(snapshotBudget(f.ledger).readonlyView("task")).toMatchObject({ reservedTokens: 0, usedTokens: kind === "amount" ? 15 : 16 });
});

test.each(["queued", "ready"])("a direct %s checkpoint cannot replace the original lifecycle", async stage => {
  const f = await portableQueueFixture(true);
  const next = stage === "ready" ? await f.dequeue() : null;
  const fresh = new InMemoryHandoffLifecyclePort();
  fresh.updateMatterState("m", 2, false);
  await fresh.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  f.lifecycle.updateMatterState("m", 3, true);
  const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: f.budget, hostAuthProvider: () => auth, handoffLifecycle: fresh });
  if (next?.ok) {
    expect((await executeDispatchV2({ ...f.input, operationStore, decision: next.decision,
      handoff: { ...f.input.handoff, handoffLifecycle: fresh } as DispatchExecutionInputV2["handoff"] })).status).toBe("target_unavailable");
  } else expect((await operationStore.reReserveOnDequeue(destination, f.decision, f.budget, f.proof, f.input)).ok).toBe(false);
  expect(f.send).not.toHaveBeenCalled();
  await f.store.markOperationCancelled("op", "m", 3, 110);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each([true, false])("final host authorization cannot change the initial matter, cancelled=%s", async cancelled => {
  const f = observedDispatch();
  let checks = 0;
  const operationStore = new InMemoryDispatchOperationStore(() => {
    if (checks === 3) f.lifecycle.updateMatterState("m", 3, cancelled);
    return auth;
  });
  const write = vi.fn();
  await executeDispatchV2({ ...f.input, operationStore, transportDeliver: async (_, gate) => {
    if (commitWrite(gate, () => { checks++; return true; })) write();
    return f.ack;
  } });
  expect(checks).toBe(3);
  expect(write).not.toHaveBeenCalled();
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_finalized")).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("final dequeue matter read cannot overwrite synchronous cancellation", async () => {
  const f = await portableQueueFixture();
  const read = f.lifecycle.readMatterState.bind(f.lifecycle);
  let armed = false;
  f.ledger.subscribe(e => { if (e.type === "budget.reserved") armed = true; });
  vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(id => {
    if (armed) {
      armed = false;
      void f.lifecycle.markCancelled("h", "stop", 103);
    }
    return read(id);
  });
  expect((await f.dequeue()).ok).toBe(false);
  expect(f.store.isOperationCancelled("op")).toBe(true);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each([true, false])("queued content cannot substitute a new brief, direct=%s", async direct => {
  const f = await portableQueueFixture(direct);
  const changed = { ...f.decision, stepContract: { ...f.decision.stepContract, brief: "a different task" } };
  const next = await f.store.reReserveOnDequeue(destination, changed, f.budget, f.proof, f.input);
  if (next.ok) await executeDispatchV2({ ...f.input, decision: next.decision });
  expect(f.send).not.toHaveBeenCalled();
  expect(next.ok).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.dequeue()).ok).toBe(true);
  await f.store.markOperationCancelled("op", "m", 2, 110);
});

test("an early queue replica cannot cancel after another reader consumes the ticket", async () => {
  const f = await portableQueueFixture();
  const stale = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const next = await f.dequeue();
  if (!next.ok) throw new Error(next.reason);
  await stale.markOperationCancelled("op", "m", 2, 110);
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(await stale.lookupOperation("op")).toMatchObject({ dispatchId: next.dispatchId, transportStatus: "acked" });
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

async function rebuildLifecycle(f: ReturnType<typeof observedDispatch>) {
  const fresh = new InMemoryHandoffLifecyclePort();
  fresh.updateMatterState("m", 2, false);
  await fresh.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  return fresh;
}

test.each(["replica", "original", "matter"])("pre-ACK cancellation by %s converges on a single late delivery", async source => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>;
  const late = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) => {
    const ack = await f.send(p, gate);
    saved = f.store.checkpoint();
    if (source === "matter") f.lifecycle.updateMatterState("m", 2, true);
    else {
      const owner = source === "original" ? f.store : InMemoryDispatchOperationStore.recover(saved,
        { budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: await rebuildLifecycle(f) });
      await owner.markOperationCancelled("op", "m", 2, 110);
    }
    return ack;
  } });
  expect(late).toMatchObject({ status: "cancelled", lateDeliveredAfterCancel: true, twoPhaseHandoffStatus: "cancelled" });
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  const fresh = await rebuildLifecycle(f);
  const reader = InMemoryDispatchOperationStore.recover(saved,
    { budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: fresh });
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect((await fresh.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.operation_cancelled")).toHaveLength(1);
  expect(f.budget.settleBudget(usageFor(late)).settledAs).toBe("active");
});

test("foreign authority cannot project a matching delivery id onto an accepted checkpoint", async () => {
  const f = observedDispatch(), other = observedDispatch();
  const original = await executeDispatchV2(f.input);
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  const foreign = await executeDispatchV2(other.input);
  await other.store.markOperationCancelled("op", "m", 2, 110);
  const reader = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), {
    budget: other.budget, handoffLifecycle: f.lifecycle });
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("uncertain");
  expect(reader.checkpoint().attempts[0][1].receipt.twoPhaseHandoffStatus).toBe("accepted");
  expect(f.budget.settleBudget(usageFor(original)).settledAs).toBe("active");
  expect(other.budget.settleBudget(usageFor(foreign)).settledAs).toBe("active");
});

test.each([false, true])("reservation clock re-entry cannot double reserve, ledger=%s", shared => {
  let armed = false;
  const results: boolean[] = [];
  const budget = new TaskBudgetController({ ledger: shared ? new Ledger(null) : null, now: () => {
    if (armed) {
      armed = false;
      results.push(budget.reserveBudget("task", "op", 20).allowed);
    }
    return 100;
  } });
  budget.configureTask("task", 100);
  armed = true;
  results.push(budget.reserveBudget("task", "op", 20).allowed);
  expect(results.sort()).toEqual([false, true]);
  expect(budget.readonlyView("task").reservedTokens).toBe(20);
  expect(budget.listEvents("task").map(e => e.seq)).toEqual([1, 2]);
});

test("legacy binding merges incomplete usage in live and replayed views", async () => {
  const f = observedDispatch();
  const usage = usageFor(await executeDispatchV2(f.input));
  f.budget.recordReceipt({ taskId: "task", receiptId: usage.receiptId, tokens: 8 });
  expect(f.budget.settleBudget({ ...usage, usageIncomplete: true })).toMatchObject({ duplicate: false, settledAs: "active" });
  for (const budget of [f.budget, snapshotBudget(f.ledger)]) {
    expect(budget.taskView("task")).toMatchObject({ receiptCount: 1, totalTokens: 8, usageIncomplete: true });
    expect(budget.readonlyView("task").reservedTokens).toBe(0);
  }
});

test("serialized queue binds the original route and content while allowing a new budget estimate", async () => {
  const f = await portableQueueFixture(true);
  const operationStore = InMemoryDispatchOperationStore.recover(JSON.parse(JSON.stringify(f.store.checkpoint())),
    { budget: f.budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  for (const change of [{ userRequestId: "new-request" }, { stepContract: { ...f.decision.stepContract, brief: "new brief" } }]) {
    expect((await operationStore.reReserveOnDequeue(destination, { ...f.decision, ...change }, f.budget, f.proof, f.input)).ok).toBe(false);
  }
  const next = await operationStore.reReserveOnDequeue(destination, { ...f.decision,
    costEstimate: { ...f.decision.costEstimate, budget1xTokens: 40 } }, f.budget, f.proof, f.input);
  if (!next.ok) throw new Error(next.reason);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(40);
  const delivered = await executeDispatchV2({ ...f.input, operationStore, decision: next.decision });
  expect(delivered.status).toBe("confirmed");
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

for (const mode of ["delta_only", "hot_brief"] as const) {
  test.each([true, false])("immutable " + mode + " queue content, direct=%s", async direct => {
    const f = setup(mode);
    const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
    const queued = direct ? (await engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } })).receipt! :
      await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
    const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
    const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget: f.budget, hostAuthProvider: () => auth });
    const changed = { ...f.decision, stepContract: { ...f.decision.stepContract, brief: "new task" } };
    expect((await operationStore.reReserveOnDequeue(destination, changed, f.budget, proof, f.input)).ok).toBe(false);
    const next = await operationStore.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
    if (!next.ok) throw new Error(next.reason);
    const handoff = f.input.handoff.mode === "hot_brief" ? { ...f.input.handoff, briefText: "new content" } : f.input.handoff;
    const result = await executeDispatchV2({ ...f.input, handoff, decision: next.decision, operationStore });
    expect(f.send).toHaveBeenCalledTimes(mode === "hot_brief" ? 0 : 1);
    if (mode === "delta_only") expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  });
}

test("post-write revision advance cancels the shared delivery and records late usage", async () => {
  const f = observedDispatch();
  const late = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) => {
    const ack = await f.send(p, gate);
    f.lifecycle.updateMatterState("m", 3, false);
    return ack;
  } });
  expect(late).toMatchObject({ status: "cancelled", twoPhaseHandoffStatus: "cancelled", lateDeliveredAfterCancel: true });
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.operation_cancelled")).toHaveLength(1);
  expect(f.budget.settleBudget(usageFor(late)).settledAs).toBe("active");
});

test.each(["recover", "halt"])("final dequeue read observes a concurrent %s", async action => {
  const f = await portableQueueFixture();
  const fresh = await rebuildLifecycle(f);
  const read = f.lifecycle.readMatterState.bind(f.lifecycle);
  let armed = false;
  f.ledger.subscribe(e => { if (e.type === "budget.reserved") armed = true; });
  vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(id => {
    if (armed) {
      armed = false;
      const budget = new TaskBudgetController({ ledger: f.ledger });
      if (action === "halt") budget.haltExceeded("task");
      else InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget, handoffLifecycle: fresh });
    }
    return read(id);
  });
  expect((await f.dequeue()).ok).toBe(false);
  expect(f.store.checkpoint().attempts[0][1].ready).toBeUndefined();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("ready replica cancellation tracks the claimed writer through acceptance", async () => {
  const f = await portableQueueFixture();
  const next = await f.dequeue();
  if (!next.ok) throw new Error(next.reason);
  const stale = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: f.lifecycle });
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision, transportDeliver: async (p, gate) => {
    await stale.markOperationCancelled("op", "m", 2, 110);
    return f.send(p, gate);
  } });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect((await stale.lookupOperation("op"))?.transportStatus).toBe("acked");
  expect(stale.isOperationCancelled("op")).toBe(false);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test.each(["acked", "uncertain", "cancelled"] as const)("shared acceptance outranks late %s transport", async transportStatus => {
  const f = observedDispatch();
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) => {
    const ack = await f.send(p, gate);
    const executorId = f.store.checkpoint().attempts[0][1].claimOwner!;
    f.budget.acceptDelivered({ taskId: "task", operationId: "op", dispatchId: "d", reservationId: p.reservationId, executorId });
    return { ...ack, transportStatus };
  } });
  expect(result).toMatchObject({ status: "confirmed", twoPhaseHandoffStatus: "accepted" });
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("acked");
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("accepted");
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test.each(["budget.reserved", "budget.send_admitted", "budget.send_confirmed"])("foreign finalized ledger cannot gain authority from %s", async phase => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>;
  f.ledger.subscribe(e => { if (e.type === phase) saved = f.store.checkpoint(); });
  const delivered = await executeDispatchV2(f.input);
  const budget = snapshotBudget(f.ledger);
  const reader = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: await rebuildLifecycle(f) });
  await reader.markOperationCancelled("op", "m", 2, 200);
  expect(budget.listEvents("task").at(-1)?.type).toBe("budget.send_finalized");
  expect(budget.settleBudget(usageFor(delivered)).settledAs).toBe("rejected_unreserved_or_unadmitted_post_halt");
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test.each([false, true])("ready release clock cannot strand a hold, ledger=%s", async shared => {
  const f = setup("portable_packet");
  let armed = false;
  const budget = new TaskBudgetController({ ledger: shared ? new Ledger(null) : null, now: () => {
    if (armed) { armed = false; budget.reserveBudget("task", "other", 1); }
    return 100;
  } });
  const queued = await executeDispatchV2({ ...f.input, budget, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
  const next = await f.store.reReserveOnDequeue(destination, f.decision, budget,
    { previousDispatchId: "d", queueOwner: "local_session_queue", queueTicket: queued.queueTicket! }, f.input);
  if (!next.ok) throw new Error(next.reason);
  armed = true;
  await f.store.markOperationCancelled("op", "m", 2, 110);
  expect(budget.readonlyView("task").reservedTokens).toBe(1);
});

test("redline replay merges incomplete usage when binding a legacy charge", async () => {
  const f = observedDispatch();
  const usage = usageFor(await executeDispatchV2(f.input));
  f.budget.recordReceipt({ taskId: "task", receiptId: usage.receiptId, tokens: 8 });
  f.budget.settleBudget({ ...usage, usageIncomplete: true });
  const budget = f.ledger.all().map(e => parseBudgetEvent(e)).filter(e => e !== null);
  const report = checkRedLines({ dispatches: [], deliveries: [], taskEvents: [], vendorUsageByTask: { task: 8 }, budget });
  expect(report[4].unchecked).toEqual(["task"]);
  expect(report[3].violations).toEqual([]);
});

test("retrying cancellation closes a ready hold after interrupted release", async () => {
  const f = await portableQueueFixture();
  const next = await f.dequeue();
  if (!next.ok) throw new Error(next.reason);
  vi.spyOn(f.budget, "releaseControlledReservation").mockImplementationOnce(() => { throw new Error("interrupted"); });
  await expect(f.store.markOperationCancelled("op", "m", 2, 100)).rejects.toThrow("interrupted");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(50);
  await f.store.markOperationCancelled("op", "m", 2, 110);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

for (const mode of ["hot_brief", "portable_packet"] as const) {
  test.each([true, false])("live " + mode + " mismatch preserves the original ticket, direct=%s", async direct => {
    const f = setup(mode);
    const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
    const queued = direct ? (await engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } })).receipt! :
      await executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
    const proof = { previousDispatchId: "d", queueOwner: "local_session_queue" as const, queueTicket: queued.queueTicket! };
    const h = f.input.handoff;
    const handoff = h.mode === "portable_packet" ? { ...h, portableHandoff: { ...h.portableHandoff,
      sections: { ...h.portableHandoff.sections, goal: "substitute" } } } : { ...h, briefText: "substitute" };
    const before = f.budget.listEvents("task");
    const rejected = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, { ...f.input, handoff });
    expect(rejected.ok).toBe(false);
    expect(f.budget.listEvents("task")).toEqual(before);
    const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input);
    if (!next.ok) throw new Error(next.reason);
    const sent = await executeDispatchV2({ ...f.input, decision: next.decision });
    expect(sent.status).toBe("confirmed");
    expect(f.budget.settleBudget(usageFor(sent)).settledAs).toBe("active");
  });
}

test("dequeue rejects a decision changed by lifecycle reentry without spending the ticket", async () => {
  const f = await portableQueueFixture();
  const decision = structuredClone(f.decision);
  vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(() => {
    Object.assign(decision.stepContract, { brief: "substitute" });
    return { matterRevision: 2, cancelled: false };
  });
  const before = f.budget.listEvents("task");
  expect((await f.store.reReserveOnDequeue(destination, decision, f.budget, f.proof, f.input)).ok).toBe(false);
  expect(f.budget.listEvents("task")).toEqual(before);
  expect((await f.dequeue()).ok).toBe(true);
  await f.store.markOperationCancelled("op", "m", 2, 110);
});

test.each(["bind", "accept", "await"])("ACK reconciliation observes a matter change during %s", async stage => {
  const f = observedDispatch();
  const bind = f.lifecycle.bindDeliveredHandoff.bind(f.lifecycle);
  const accept = f.lifecycle.markAccepted.bind(f.lifecycle);
  if (stage === "bind") vi.spyOn(f.lifecycle, "bindDeliveredHandoff").mockImplementation((id, proof) => {
    f.lifecycle.updateMatterState("m", 3, false);
    return bind(id, proof);
  });
  else vi.spyOn(f.lifecycle, "markAccepted").mockImplementation(async (...args) => {
    if (stage === "await") {
      await Promise.resolve();
      f.lifecycle.updateMatterState("m", 3, false);
      return { accepted: false, reason: "stale_revision" };
    }
    await f.store.markOperationCancelled("op", "m", 2, 200);
    return accept(...args);
  });
  const receipt = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) =>
    ({ ...await f.send(p, gate), handoffAcceptance: credential }) });
  expect(receipt).toMatchObject({ status: "cancelled", twoPhaseHandoffStatus: "cancelled", lateDeliveredAfterCancel: true });
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.operation_cancelled")).toHaveLength(1);
  expect(f.budget.settleBudget(usageFor(receipt)).settledAs).toBe("active");
});

test("stale ready cancellation follows the requeued successor through acceptance", async () => {
  const f = await portableQueueFixture();
  const first = await f.dequeue();
  if (!first.ok) throw new Error(first.reason);
  const stale = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: f.lifecycle });
  const queued = await executeDispatchV2({ ...f.input, decision: first.decision, transportDeliver: async p =>
    ({ ...f.ack, dispatchId: p.dispatchId, transportStatus: "busy" }) });
  await stale.markOperationCancelled("op", "m", 2, 110);
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    ...f.proof, previousDispatchId: queued.dispatchId, queueTicket: queued.queueTicket! }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(await stale.lookupOperation("op")).toMatchObject({ dispatchId: next.dispatchId, transportStatus: "acked" });
  expect(stale.isOperationCancelled("op")).toBe(false);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test("missing dequeue input or a changed proof cannot consume a ticket", async () => {
  const f = await portableQueueFixture();
  const before = f.budget.listEvents("task");
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, f.proof, undefined)).ok).toBe(false);
  const proof = { ...f.proof };
  vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(() => {
    proof.queueTicket = "replacement";
    return { matterRevision: 2, cancelled: false };
  });
  expect((await f.store.reReserveOnDequeue(destination, f.decision, f.budget, proof, f.input)).ok).toBe(false);
  expect(f.budget.listEvents("task")).toEqual(before);
  expect((await f.dequeue()).ok).toBe(true);
  await f.store.markOperationCancelled("op", "m", 2, 100);
});

test.each(["notification", "matter", "clock"])("dequeue content mutation at %s restores the original ticket", async stage => {
  const f = await portableQueueFixture();
  const original = f.packet.sections.goal;
  const change = () => Object.assign(f.packet.sections, { goal: "substitution" });
  let armed = true;
  const budget = new TaskBudgetController({ ledger: f.ledger, now: () => {
    if (stage === "clock" && armed) { armed = false; change(); }
    return 100;
  } });
  let reserved = false;
  f.ledger.subscribe(e => {
    if (e.type !== "budget.reserved" || !armed) return;
    reserved = true;
    if (stage === "notification") { armed = false; change(); }
  });
  const read = f.lifecycle.readMatterState.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(id => {
    if (armed && reserved && stage === "matter") { armed = false; change(); }
    return read(id);
  });
  const saved = f.store.checkpoint();
  const before = budget.listEvents("task");
  const result = await f.store.reReserveOnDequeue(destination, f.decision, budget, f.proof, f.input);
  const delta = budget.listEvents("task").slice(before.length);
  expect(delta.map(e => e.type)).toEqual(stage === "clock" ? [] : ["budget.reserved", "budget.released", "budget.queue_enqueued"]);
  expect(result.ok).toBe(false);
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
  expect(await f.store.lookupOperation("op")).toMatchObject({ transportStatus: "queued", queueTicket: f.proof.queueTicket });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  Object.assign(f.packet.sections, { goal: original });
  const stale = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const next = await f.dequeue();
  if (!next.ok) throw new Error(next.reason);
  expect((await stale.reReserveOnDequeue(destination, f.decision, budget, f.proof, f.input)).ok).toBe(false);
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  expect(delivered.status).toBe("confirmed");
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test.each(["bind", "reject", "accepted"])("exception in ACK stage %s preserves the shared terminal", async stage => {
  const f = observedDispatch();
  const accept = f.lifecycle.markAccepted.bind(f.lifecycle);
  if (stage === "bind") vi.spyOn(f.lifecycle, "bindDeliveredHandoff").mockImplementation(() => {
    f.lifecycle.updateMatterState("m", 3, false);
    throw new Error("binding interrupted");
  });
  else vi.spyOn(f.lifecycle, "markAccepted").mockImplementation(async (...args) => {
    if (stage === "accepted") await accept(...args);
    else { await Promise.resolve(); f.lifecycle.updateMatterState("m", 3, false); }
    throw new Error("acceptance interrupted");
  });
  const receipt = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) =>
    ({ ...await f.send(p, gate), handoffAcceptance: credential }) });
  expect(receipt).toMatchObject(stage === "accepted" ? { status: "confirmed", twoPhaseHandoffStatus: "accepted" } :
    { status: "cancelled", twoPhaseHandoffStatus: "cancelled", lateDeliveredAfterCancel: true });
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe(stage === "accepted" ? "acked" : "cancelled");
  expect(f.budget.listEvents("task").at(-1)?.type).toBe(stage === "accepted" ? "budget.handoff_accepted" : "budget.operation_cancelled");
  expect(f.budget.settleBudget(usageFor(receipt)).settledAs).toBe("active");
});

test("losing ready executor cannot cancel the requeued winner", async () => {
  const f = await portableQueueFixture();
  const first = await f.dequeue();
  if (!first.ok) throw new Error(first.reason);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const loser = InMemoryDispatchOperationStore.recover(f.store.checkpoint(), { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const [queued] = await Promise.all([
    executeDispatchV2({ ...f.input, decision: first.decision, transportDeliver: async p =>
      ({ ...f.ack, dispatchId: p.dispatchId, transportStatus: "busy" }) }),
    executeDispatchV2({ ...f.input, decision: first.decision, budget, operationStore: loser }),
  ]);
  expect(queued.status).toBe("queued");
  await loser.markOperationCancelled("op", "m", 2, 120);
  const next = await f.store.reReserveOnDequeue(destination, f.decision, f.budget, {
    ...f.proof, previousDispatchId: queued.dispatchId, queueTicket: queued.queueTicket! }, f.input);
  if (!next.ok) throw new Error(next.reason);
  const delivered = await executeDispatchV2({ ...f.input, decision: next.decision });
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(await loser.lookupOperation("op")).toMatchObject({ dispatchId: next.dispatchId, transportStatus: "acked" });
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

test.each(["queued", "ready"])("cancellation by prior %s owner closes the rebound lifecycle", async stage => {
  const f = await portableQueueFixture();
  if (stage === "ready") expect((await f.dequeue()).ok).toBe(true);
  const other = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget: new TaskBudgetController({ ledger: f.ledger }), handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  await f.store.markOperationCancelled("op", "m", 2, 130);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(other.isOperationCancelled("op")).toBe(true);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
});

test("an execution claim during rollback cannot reissue a consumed ticket", async () => {
  const f = await portableQueueFixture();
  const budget = f.budget;
  let rollback!: (restore: () => false | (() => void)) => boolean;
  const owner = "successor";
  const hold = budget.reserveSuccessor("task", "op", 50, { ...f.proof, dispatchId: "new", executorId: owner },
    restore => { rollback = restore; return true; });
  if (!hold.allowed) throw new Error(hold.reason);
  expect(rollback(() => {
    expect(budget.claimReadyReservation("task", "op", hold.reservationId, "writer", owner)).toBe(true);
    return () => { throw new Error("claimed successor must not roll back"); };
  })).toBe(false);
  expect(rollback(() => () => {})).toBe(false);
  expect(budget.listEvents("task").at(-1)?.type).toBe("budget.execution_claimed");
  expect(budget.verifyReservationActive("task", "op", hold.reservationId)).toBe(true);
  budget.releaseControlledReservation({ taskId: "task", operationId: "op", reservationId: hold.reservationId,
    reason: "cancelled", executorId: "writer" });
  expect(rollback(() => () => {})).toBe(false);
  expect(budget.listEvents("task").filter(e => e.type === "budget.queue_enqueued")).toHaveLength(1);
});

test.each(["cancel", "drift", "append"])("duplicate reserve during dequeue preserves ownership: %s", async stage => {
  const f = await portableQueueFixture();
  const saved = f.store.checkpoint(), original = f.packet.sections.goal;
  const append = f.ledger.append.bind(f.ledger);
  if (stage === "append") vi.spyOn(f.ledger, "append").mockImplementation((type, data, at) => {
    if (type === "budget.queue_enqueued") throw new Error("second append interrupted");
    return append(type, data, at);
  });
  let once = true;
  f.ledger.subscribe(e => {
    if (e.type !== "budget.reserved" || !once) return;
    once = false;
    if (stage !== "append") void f.store.reserveAttempt(f.decision, f.budget, "duplicate");
    if (stage === "cancel") void f.store.markOperationCancelled("op", "m", 2, 130);
    else Object.assign(f.packet.sections, { goal: "changed" });
  });
  expect((await f.dequeue()).ok).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  if (stage === "cancel") {
    expect(f.store.isOperationCancelled("op")).toBe(true);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
    return;
  }
  Object.assign(f.packet.sections, { goal: original });
  const budget = new TaskBudgetController({ ledger: f.ledger });
  expect(budget.listEvents("task")).toEqual(f.budget.listEvents("task"));
  const restored = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  expect(await restored.lookupOperation("op")).toMatchObject({ transportStatus: "queued", queueTicket: f.proof.queueTicket });
  const ready = await restored.reReserveOnDequeue(destination, f.decision, budget, f.proof, f.input);
  expect(ready.ok).toBe(true);
  await restored.markOperationCancelled("op", "m", 2, 140);
  expect(budget.readonlyView("task").reservedTokens).toBe(0);
});

test.each(["bind", "accept", "read"])("ACK exception without revision change closes shared delivery: %s", async stage => {
  const f = observedDispatch();
  if (stage === "bind") vi.spyOn(f.lifecycle, "bindDeliveredHandoff").mockImplementation(() => { throw new Error("bind"); });
  else vi.spyOn(f.lifecycle, "markAccepted").mockImplementation(async () => {
    if (stage === "read") vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(() => { throw new Error("read"); });
    throw new Error("accept");
  });
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) =>
    ({ ...await f.send(p, gate), handoffAcceptance: credential }) });
  expect(result).toMatchObject({ status: "cancelled", lateDeliveredAfterCancel: true, twoPhaseHandoffStatus: "cancelled" });
  expect(f.budget.listEvents("task").at(-1)?.type).toBe("budget.operation_cancelled");
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test.each(["queue", "settled"])("controlled history forbids unrelated null receipts: %s", async stage => {
  const f = await portableQueueFixture(true);
  if (stage === "settled") {
    const ready = await f.dequeue();
    if (!ready.ok) throw new Error(ready.reason);
    const result = await executeDispatchV2({ ...f.input, decision: ready.decision });
    expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
  }
  const before = f.budget.listEvents("task");
  const other = new TaskBudgetController({ ledger: f.ledger });
  expect(other.settleBudget({ ...usageFor({ reservationId: null, dispatchAdmittedSeq: null }), receiptId: "another" }))
    .toMatchObject({ duplicate: false, settledAs: "rejected_unreserved_or_unadmitted_post_halt" });
  expect(f.budget.listEvents("task")).toEqual(before);
  if (stage === "queue") {
    expect((await f.dequeue()).ok).toBe(true);
    await f.store.markOperationCancelled("op", "m", 2, 140);
  }
});

test("one JSONL release durably restores the ticket before rebinding and permits one retry", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-reissue-"));
  try {
    const path = join(dir, "events.jsonl"), ledger = new Ledger(path);
    const budget = new TaskBudgetController({ ledger });
    budget.configureTask("task", 100);
    expect(budget.recordQueueEnqueue("task", "op", "d", "ticket")).toBe(true);
    const successor = { dispatchId: "next", previousDispatchId: "d", queueTicket: "ticket", executorId: "owner" };
    let rollback!: (restore: () => () => void) => boolean;
    expect(budget.reserveSuccessor("task", "op", 50, successor, restore => { rollback = restore; return true; }).allowed).toBe(true);
    const publish = vi.fn(() => {
      const last = JSON.parse(readFileSync(path, "utf8").trim().split("\n").at(-1)!);
      expect(last).toMatchObject({ type: "budget.released", reissue: { previousDispatchId: "d" } });
      expect(last.reissue.queueTicket).toBeUndefined();
    });
    expect(rollback(() => publish)).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    const reopened = new TaskBudgetController({ ledger: new Ledger(path) });
    expect(reopened.listEvents("task")).toEqual(budget.listEvents("task"));
    expect(reopened.readonlyView("task").reservedTokens).toBe(0);
    const next = reopened.reserveSuccessor("task", "op", 50, { ...successor, dispatchId: "retry" });
    if (!next.allowed) throw new Error(next.reason);
    expect(budget.reserveSuccessor("task", "op", 50, successor).allowed).toBe(false);
    expect(rollback(() => publish)).toBe(false);
    reopened.releaseControlledReservation({ taskId: "task", operationId: "op", reservationId: next.reservationId,
      reason: "cancelled", executorId: "owner" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["throw", "missing", "proof", "absent"])("ACK proof failure at commit cancels a delivered handoff: %s", async stage => {
  const f = observedDispatch();
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) => {
    const ack = await f.send(p, gate);
    if (stage === "proof") vi.spyOn(f.store, "deliveryProof").mockImplementationOnce(() => { throw new Error("proof"); });
    else if (stage === "absent") vi.spyOn(f.store, "deliveryProof").mockReturnValueOnce(null);
    else vi.spyOn(f.lifecycle, "readMatterState").mockReturnValueOnce({ matterRevision: 2, cancelled: false })
      .mockImplementationOnce(() => { if (stage === "throw") throw new Error("read"); return null; });
    return ack;
  } });
  expect(result).toMatchObject({ status: "cancelled", lateDeliveredAfterCancel: true, twoPhaseHandoffStatus: "cancelled" });
  expect(f.budget.listEvents("task").at(-1)?.type).toBe("budget.operation_cancelled");
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
});

test("matter read failure after initial reserve releases the unwritten hold", async () => {
  const f = observedDispatch(), transportDeliver = vi.fn(f.send);
  f.ledger.subscribe(e => {
    if (e.type === "budget.reserved") vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(() => { throw new Error("offline"); });
  });
  const result = await executeDispatchV2({ ...f.input, transportDeliver });
  expect(result.status).toBe("cancelled");
  expect(transportDeliver).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect((await executeDispatchV2(f.input)).status).toBe("cancelled");
});

test.each(["owns", "read", "missing"])("dequeue lifecycle unavailable after persistence: %s", async stage => {
  const f = await portableQueueFixture();
  const ready = await f.dequeue();
  if (!ready.ok) throw new Error(ready.reason);
  const persist = f.lifecycle.persistPending.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "persistPending").mockImplementationOnce(async packet => {
    await persist(packet);
    const offline = () => { throw new Error("offline"); };
    if (stage === "owns") vi.spyOn(f.lifecycle, "ownsPending").mockImplementation(offline);
    else vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(stage === "read" ? offline : () => null);
  });
  const transportDeliver = vi.fn(f.send);
  const result = await executeDispatchV2({ ...f.input, decision: ready.decision, transportDeliver });
  expect(result).toMatchObject({ status: "cancelled", twoPhaseHandoffStatus: "cancelled" });
  expect(transportDeliver).not.toHaveBeenCalled();
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

test.each(["reserve", "ack"])("offline ownership cleanup preserves terminal receipt at %s", async stage => {
  const f = observedDispatch();
  const offline = () => { throw new Error("offline"); };
  f.ledger.subscribe(e => {
    if (e.type !== (stage === "ack" ? "budget.send_finalized" : "budget.reserved")) return;
    vi.spyOn(f.lifecycle, "ownsPending").mockImplementation(offline);
    if (stage === "ack") vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(offline);
  });
  const result = await executeDispatchV2(f.input);
  expect(result.status).toBe("cancelled");
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  if (stage === "ack") {
    expect((await f.store.lookupOperation("op"))?.lateDeliveredAfterCancel).toBe(true);
    expect(f.budget.settleBudget(usageFor(result)).settledAs).toBe("active");
  }
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

test.each(["owns", "read"])("lifecycle unavailable while rejecting an unwritten send: %s", async stage => {
  const f = observedDispatch();
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async ({ operationId, dispatchId }) => {
    const offline = () => { throw new Error("offline"); };
    if (stage === "owns") vi.spyOn(f.lifecycle, "ownsPending").mockImplementation(offline);
    else vi.spyOn(f.lifecycle, "readMatterState").mockImplementation(offline);
    return { operationId, dispatchId, transportStatus: "target_unavailable" };
  } });
  expect(result.status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

test.each(["read", "owns-second", "reject-throw", "reject-false", "throw-after-reject"])("safe rejection cleanup: %s", async stage => {
  const f = observedDispatch();
  const result = await executeDispatchV2({ ...f.input, transportDeliver: async ({ operationId, dispatchId }) => {
    const offline = () => { throw new Error("offline"); };
    if (stage === "read") vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(offline);
    if (stage === "owns-second") vi.spyOn(f.lifecycle, "ownsPending").mockReturnValueOnce(true).mockImplementationOnce(offline);
    if (stage === "reject-false") vi.spyOn(f.lifecycle, "markRejected").mockResolvedValueOnce(false);
    if (stage === "reject-throw") vi.spyOn(f.lifecycle, "markRejected").mockImplementationOnce(offline);
    if (stage === "throw-after-reject") {
      const reject = f.lifecycle.markRejected.bind(f.lifecycle);
      vi.spyOn(f.lifecycle, "markRejected").mockImplementationOnce(async (...args) => { await reject(...args); return offline(); });
    }
    return { operationId, dispatchId, transportStatus: "target_unavailable" };
  } });
  const rejected = stage === "throw-after-reject";
  expect(result.status).toBe(rejected ? "target_unavailable" : "cancelled");
  expect(result.twoPhaseHandoffStatus).toBe(rejected ? "rejected" : "cancelled");
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe(result.twoPhaseHandoffStatus);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await executeDispatchV2(f.input)).status).toBe(result.status);
  expect(f.send).not.toHaveBeenCalled();
});

test.each(["initial", "enqueue", "busy", "queued", "refused"] as const)("binding fault closes the owned handoff: %s", async stage => {
  const f = observedDispatch();
  const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "bindOperation").mockImplementation((...args) => {
    const bound = bind(...args);
    if (stage === "initial" || args[5]) {
      if (stage === "refused") return false;
      throw new Error("binding response lost");
    }
    return bound;
  });
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const run = async () => stage === "enqueue" ?
    (await engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } })).receipt! :
    executeDispatchV2({ ...f.input, transportDeliver: async () => ({ ...f.ack, queueTicket: "ticket",
      transportStatus: stage === "queued" ? "queued" : "busy" }) });
  const result = await run();
  expect(result).toMatchObject({ status: "cancelled", handoffId: "h", twoPhaseHandoffStatus: "cancelled", queueTicket: null });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect((await run()).status).toBe("cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  const events = f.budget.listEvents("task");
  expect(events.filter(e => e.type === "budget.queue_enqueued")).toHaveLength(stage === "initial" ? 0 : 1);
  expect(events.filter(e => e.type === "budget.queue_revoked")).toHaveLength(stage === "initial" ? 0 : 1);
});

test("owned binding error cancels even when the matter advances", async () => {
  const f = observedDispatch();
  const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "bindOperation").mockImplementationOnce((...args) => {
    expect(bind(...args)).toBe(true);
    f.lifecycle.updateMatterState("m", 3, false);
    throw new Error("bind response lost");
  });
  expect(await executeDispatchV2(f.input)).toMatchObject({ status: "cancelled", handoffId: "h", twoPhaseHandoffStatus: "cancelled" });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect(f.budget.listEvents("task").at(-1)?.type).toBe("budget.operation_cancelled");
  expect(f.send).not.toHaveBeenCalled();
});

test.each(["before", "after", "throw-before", "throw-after"])("transfer failure closes original queue: %s", async stage => {
  const f = await portableQueueFixture();
  const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "bindOperation").mockImplementationOnce((...args) => {
    if (stage.endsWith("after")) expect(bind(...args)).toBe(true);
    if (stage.startsWith("throw")) throw new Error("transfer failed");
    return false;
  });
  expect((await f.dequeue()).ok).toBe(false);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
  expect((await f.dequeue()).ok).toBe(false);
});

for (const dequeue of [false, true]) {
  test.each(["persist", "owns"])("binding failure outranks simultaneous revision change, dequeue=" + dequeue + ": %s", async stage => {
    const queued = dequeue ? await portableQueueFixture() : null;
    const f = queued ?? observedDispatch();
    const ready = queued ? await queued.dequeue() : null;
    if (ready && !ready.ok) throw new Error(ready.reason);
    const fail = () => {
      f.lifecycle.updateMatterState("m", 3, false);
      throw new Error("lifecycle unavailable");
    };
    const persist = f.lifecycle.persistPending.bind(f.lifecycle);
    vi.spyOn(f.lifecycle, "persistPending").mockImplementationOnce(async packet => {
      await persist(packet);
      if (stage === "persist") fail();
      else vi.spyOn(f.lifecycle, "ownsPending").mockImplementationOnce(fail);
    });
    const input = { ...f.input, decision: ready?.decision ?? f.decision };
    expect(await executeDispatchV2(input)).toMatchObject({ status: "cancelled", twoPhaseHandoffStatus: "cancelled" });
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("cancelled");
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
    expect((await executeDispatchV2(input)).status).toBe("cancelled");
    expect(f.send).not.toHaveBeenCalled();
  });
}

test.each(["initial", "dequeued", "dequeued-auth"])("H03 revision during authorization remains pending: %s", async stage => {
  const queue = stage === "initial" ? null : await portableQueueFixture();
  const f = queue ?? observedDispatch();
  const ready = await queue?.dequeue();
  if (ready && !ready.ok) throw new Error(ready.reason);
  let checks = 0;
  const authorize = f.store.isAuthorizedAndActive.bind(f.store);
  vi.spyOn(f.store, "isAuthorizedAndActive").mockImplementation((...args) => {
    if (checks === 3 || stage === "dequeued-auth") f.lifecycle.updateMatterState("m", 3, false);
    return authorize(...args);
  });
  const result = await executeDispatchV2({ ...f.input, decision: ready?.decision ?? f.decision,
    transportDeliver: async (_, gate) => {
      expect(commitWrite(gate, () => { checks++; return true; })).toBe(false);
      return f.ack;
    } });
  expect(result).toMatchObject({ status: "target_unavailable", twoPhaseHandoffStatus: "pending" });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_finalized")).toBe(false);
});

test.each(["initial", "dequeued", "before-execute", "read-error"])("H03 ownership boundary: %s", async stage => {
  const queue = stage === "initial" ? null : await portableQueueFixture();
  const f = queue ?? observedDispatch();
  const ready = await queue?.dequeue();
  if (ready && !ready.ok) throw new Error(ready.reason);
  if (stage === "before-execute") f.lifecycle.updateMatterState("m", 3, false);
  let checks = 0, writes = 0, inspected = 0;
  const owns = f.lifecycle.ownsPending.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "ownsPending").mockImplementation((...args) => {
    const result = owns(...args);
    if (checks === 3 && ++inspected === 2) f.lifecycle.updateMatterState("m", 3, false);
    return result;
  });
  if (stage === "read-error") {
    const authorize = f.store.isAuthorizedAndActive.bind(f.store);
    vi.spyOn(f.store, "isAuthorizedAndActive").mockImplementationOnce((...args) => {
      vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(() => {
        f.lifecycle.updateMatterState("m", 3, false);
        throw new Error("live state unavailable");
      });
      return authorize(...args);
    });
  }
  const result = await executeDispatchV2({ ...f.input, decision: ready?.decision ?? f.decision,
    transportDeliver: async (_, gate) => {
      if (commitWrite(gate, () => { checks++; return true; })) writes++;
      return f.ack;
    } });
  expect(writes).toBe(0);
  if (stage === "initial" || stage === "dequeued") expect(inspected).toBeGreaterThanOrEqual(2);
  const pending = stage !== "read-error";
  expect(result).toMatchObject({ status: pending ? "target_unavailable" : "cancelled",
    twoPhaseHandoffStatus: pending ? "pending" : "cancelled" });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe(pending ? "pending" : "cancelled");
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect(f.budget.listEvents("task").some(e => e.type === "budget.send_finalized")).toBe(false);
});

test("H03 direct queue keeps a pending handoff after persistence advances the revision", async () => {
  const f = observedDispatch();
  const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
  const persist = f.lifecycle.persistPending.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "persistPending").mockImplementationOnce(async packet => {
    await persist(packet);
    f.lifecycle.updateMatterState("m", 3, false);
  });
  const dispatch = () => engine.dispatchStepDecisionV2({ ...f.input, decision: { ...f.decision, decisionKind: "enqueue" } });
  const first = await dispatch();
  expect(first).toMatchObject({ status:"target_unavailable", receipt:{
    status:"target_unavailable", handoffId:"h", twoPhaseHandoffStatus:"pending", queueTicket:null,
  } });
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect(await dispatch()).toEqual(first);
  expect(f.budget.listEvents("task").some(e => e.type === "budget.queue_enqueued")).toBe(false);
});

test.each(["revision", "cancel", "throw"])("acceptance rechecks matter after ownership: %s", async stage => {
  const f = observedDispatch();
  const commit = f.store.commitHandoffAcceptance.bind(f.store);
  const owns = f.lifecycle.ownsPending.bind(f.lifecycle);
  vi.spyOn(f.store, "commitHandoffAcceptance").mockImplementationOnce((...args) => {
    vi.spyOn(f.lifecycle, "ownsPending").mockImplementationOnce((...check) => {
      const result = owns(...check);
      if (stage === "throw") vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(() => { throw new Error("offline"); });
      else f.lifecycle.updateMatterState("m", 3, stage === "cancel");
      return result;
    });
    return commit(...args);
  });
  const receipt = await executeDispatchV2({ ...f.input, transportDeliver: async (p, gate) =>
    ({ ...await f.send(p, gate), handoffAcceptance: credential }) });
  expect(receipt.status).not.toBe("confirmed");
  expect(receipt.twoPhaseHandoffStatus).not.toBe("accepted");
  expect(f.budget.listEvents("task").some(e => e.type === "budget.handoff_accepted")).toBe(false);
});

test.each(["reserved", "owns", "cancel", "throw"])("dequeue post-reservation lifecycle: %s", async stage => {
  const f = await portableQueueFixture();
  const owns = f.lifecycle.ownsPending.bind(f.lifecycle);
  f.ledger.subscribe(event => {
    if (event.type !== "budget.reserved") return;
    if (stage === "owns") vi.spyOn(f.lifecycle, "ownsPending").mockImplementationOnce((...args) => {
      const result = owns(...args);
      f.lifecycle.updateMatterState("m", 3, false);
      return result;
    });
    else if (stage === "throw") vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(() => { throw new Error("offline"); });
    else f.lifecycle.updateMatterState("m", 3, stage === "cancel");
  });
  const stale = stage === "reserved" || stage === "owns";
  const result = await f.dequeue();
  expect(result.ok).toBe(false);
  if (stale) expect(result).toMatchObject({ reason:"target_unavailable" });
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.released").at(-1))
    .toMatchObject({ reason: stale ? "refused" : "cancelled" });
  expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe(stale ? "pending" : "cancelled");
  expect((await f.dequeue()).ok).toBe(false);
});

for (const direct of [true, false]) {
  test.each(["bind", "persist"])("H03 advances inside binding, direct=" + direct + ": %s", async stage => {
    const queue = direct ? null : await portableQueueFixture();
    const f = queue ?? observedDispatch();
    const ready = await queue?.dequeue();
    if (ready && !ready.ok) throw new Error(ready.reason);
    if (stage === "bind") {
      const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
      vi.spyOn(f.lifecycle, "bindOperation").mockImplementationOnce((...args) => {
        f.lifecycle.updateMatterState("m", 3, false);
        return bind(...args);
      });
    } else {
      const persist = f.lifecycle.persistPending.bind(f.lifecycle);
      vi.spyOn(f.lifecycle, "persistPending").mockImplementationOnce(packet => {
        f.lifecycle.updateMatterState("m", 3, false);
        return persist(packet);
      });
    }
    const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
    const run = () => engine.dispatchStepDecisionV2({ ...f.input,
      decision:ready?.decision ?? { ...f.decision, decisionKind:"enqueue" } });
    const first = await run();
    expect(first.status).toBe("target_unavailable");
    expect(await run()).toEqual(first);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
    expect(f.budget.listEvents("task").some(e => e.type === "budget.send_finalized")).toBe(false);
  });
}

for (const path of ["direct", "busy", "queued"] as const) {
  test.each(["revision", "cancel", "throw", "publish"])("queue publication checks " + path + ": %s", async stage => {
    const f = observedDispatch();
    const change = () => {
      if (stage === "throw") vi.spyOn(f.lifecycle, "readMatterState").mockImplementationOnce(() => { throw new Error("offline"); });
      else f.lifecycle.updateMatterState("m", 3, stage === "cancel");
    };
    if (stage === "publish") {
      const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
      vi.spyOn(f.lifecycle, "bindOperation").mockImplementation((...args) => {
        const ok = bind(...args);
        if (args[5]) change();
        return ok;
      });
    } else if (path === "direct") {
      const enqueue = f.store.enqueueAtomic.bind(f.store);
      vi.spyOn(f.store, "enqueueAtomic").mockImplementationOnce((...args) => { change(); return enqueue(...args); });
    }
    const engine = new DispatchDecisionEngine({ budget: f.budget, snapshots: f.snapshots });
    const run = () => engine.dispatchStepDecisionV2({ ...f.input,
      decision: path === "direct" ? { ...f.decision, decisionKind:"enqueue" } : f.decision,
      transportDeliver: async () => {
        if (stage !== "publish") change();
        return { ...f.ack, transportStatus: path === "queued" ? "queued" : "busy", queueTicket:"native" };
      } });
    const stale = stage === "revision" || stage === "publish";
    const first = await run();
    expect(first).toMatchObject({ status:stale ? "target_unavailable" : "cancelled",
      receipt:{ queueTicket:null, twoPhaseHandoffStatus:stale ? "pending" : "cancelled" } });
    expect(await run()).toEqual(first);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe(stale ? "pending" : "cancelled");
    const events = f.budget.listEvents("task");
    expect(events.filter(e => e.type === "budget.queue_enqueued")).toHaveLength(stage === "publish" ? 1 : 0);
    expect(events.filter(e => e.type === "budget.queue_revoked")).toHaveLength(stage === "publish" ? 1 : 0);
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  });
}

test.each([undefined, "cancelled", "stale_revision"] as const)("queue revocation survives JSONL replay: %s", async reason => {
  const dir = mkdtempSync(join(tmpdir(), "queue-revocation-"));
  try {
    const f = observedDispatch();
    const path = join(dir, "events.jsonl");
    const ledger = new Ledger(path);
    const budget = new TaskBudgetController({ ledger });
    budget.configureTask("task", 100);
    const queued = await executeDispatchV2({ ...f.input, budget,
      transportDeliver: async () => ({ ...f.ack, transportStatus: "busy" }) });
    const ticket = queued.queueTicket!;
    const checkpoint = f.store.checkpoint();
    expect(budget.revokeQueueTicket("task", "op", "d", ticket, reason)).toBe(true);
    const replay = new TaskBudgetController({ ledger: new Ledger(path) });
    expect(replay.listEvents("task")).toEqual(budget.listEvents("task"));
    expect(replay.reserveSuccessor("task", "op", 50, {
      dispatchId: "new", previousDispatchId: "d", queueTicket: ticket, executorId: "owner",
    }).allowed).toBe(false);
    const recovered = InMemoryDispatchOperationStore.recover(checkpoint, {
      budget: new TaskBudgetController({ ledger }), handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth,
    });
    const stale = reason === "stale_revision";
    expect((await recovered.lookupOperation("op"))?.transportStatus).toBe(stale ? "target_unavailable" : "cancelled");
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe(stale ? "pending" : "cancelled");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test.each(["revision", "cancel"])("acceptance clock changes matter: %s", async stage => {
  const f = setup("portable_packet");
  let armed = false;
  const budget = new TaskBudgetController({ now: () => {
    if (armed) f.lifecycle.updateMatterState("m", 3, stage === "cancel");
    return 100;
  } });
  await executeDispatchV2({ ...f.input, budget });
  armed = true;
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect(budget.listEvents("task").some(e => e.type === "budget.handoff_accepted")).toBe(false);
});

test("rejection inside delivery proof excludes acceptance", async () => {
  const f = observedDispatch();
  await executeDispatchV2(f.input);
  const proof = f.store.deliveryProof.bind(f.store);
  let rejected: Promise<boolean> | undefined;
  vi.spyOn(f.store, "deliveryProof").mockImplementation((...args) => {
    const result = proof(...args);
    if (vi.mocked(f.store.deliveryProof).mock.calls.length === 2)
      rejected = f.lifecycle.markRejected("h", 2, "declined", 100);
    return result;
  });
  const result = await f.lifecycle.markAccepted(credential, 2, false);
  expect(await rejected).toBe(true);
  expect(result.accepted).toBe(false);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("rejected");
  expect(f.budget.listEvents("task").some(e => e.type === "budget.handoff_accepted")).toBe(false);
});

test.each(["dispatch", "enqueue"])("first stale bind retains H03: %s", async kind => {
  const f = observedDispatch();
  const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
  vi.spyOn(f.lifecycle, "bindOperation").mockImplementationOnce((...args) => {
    f.lifecycle.updateMatterState("m", 3, false);
    return bind(...args);
  });
  const engine = new DispatchDecisionEngine({ budget:f.budget, snapshots:f.snapshots });
  const run = () => engine.dispatchStepDecisionV2({ ...f.input, decision:kind === "enqueue"
    ? { ...f.decision, decisionKind:"enqueue" } : f.decision });
  const first = await run();
  expect(first).toMatchObject({ status:"target_unavailable", receipt:{ handoffId:"h", twoPhaseHandoffStatus:"pending" } });
  expect(await run()).toEqual(first);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect(f.send).not.toHaveBeenCalled();
});

test.each(["stale_revision", "cancelled", "consumed"] as const)("ticket invalidated inside publication: %s", async reason => {
  const f = observedDispatch();
  const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
  let invalidated = false;
  vi.spyOn(f.lifecycle, "bindOperation").mockImplementation((...args) => {
    const ok = bind(...args);
    if (args[5]) invalidated = reason === "consumed"
      ? f.budget.reserveSuccessor("task", "op", 50, {
        previousDispatchId: "d", dispatchId: "winner", queueTicket: "native", executorId: "winner",
      }).allowed
      : f.budget.revokeQueueTicket("task", "op", "d", "native", reason);
    return ok;
  });
  const run = () => executeDispatchV2({ ...f.input, transportDeliver: async () =>
    ({ ...f.ack, transportStatus:"queued", queueTicket:"native" }) });
  const first = await run();
  expect(invalidated).toBe(true);
  expect(f.budget.readonlyView("task").reservedTokens).toBe(reason === "consumed" ? 50 : 0);
  expect(first).toMatchObject({ status:reason === "cancelled" ? "cancelled" : "target_unavailable", queueTicket:null });
  expect(await run()).toEqual(first);
});

test.each(["before", "after", "already recovered"])("delivered rejection fences acceptance across recovery: %s", async stage => {
  const f = observedDispatch();
  const delivered = await executeDispatchV2(f.input);
  const before = f.store.checkpoint();
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m", 2, false);
  await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
  const budget = new TaskBudgetController({ ledger:f.ledger });
  const recover = () => InMemoryDispatchOperationStore.recover(stage === "after" ? f.store.checkpoint() : before,
    { budget, handoffLifecycle:lifecycle });
  const early = stage === "already recovered" ? recover() : undefined;
  expect(await f.lifecycle.markRejected("h", 2, "declined", 100)).toBe(true);
  const operationStore = early ?? recover();
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  expect(await lifecycle.markCancelled("h", "late", 120)).toBe(false);
  expect(await lifecycle.markRejected("h", 2, "duplicate", 130)).toBe(false);
  for (const port of [lifecycle, f.lifecycle]) expect((await port.recoverPending("h"))?.status).toBe("rejected");
  for (const input of [f.input, { ...f.input, operationStore, budget }]) {
    expect(await executeDispatchV2(input)).toMatchObject({status:"confirmed", twoPhaseHandoffStatus:"rejected"});
  }
  expect(f.send).toHaveBeenCalledOnce();
  expect(budget.listEvents("task").filter(e => ["budget.handoff_rejected","budget.operation_cancelled",
    "budget.handoff_accepted"].includes(e.type)).map(e => e.type)).toEqual(["budget.handoff_rejected"]);
  expect(f.budget.settleBudget(usageFor(delivered)).settledAs).toBe("active");
});

for (const mode of ["enqueue", "busy", "queued"] as const) {
  test.each(["before", "after", "revoked", "cancelled"])("queue issuance throws " + mode + ": %s commit", async stage => {
    const f = observedDispatch();
    const record = f.budget.recordQueueEnqueue.bind(f.budget);
    vi.spyOn(f.budget,"recordQueueEnqueue").mockImplementationOnce((...args) => {
      if (stage !== "before") record(...args);
      if (stage === "revoked" || stage === "cancelled")
        f.budget.revokeQueueTicket(args[0],args[1],args[2],args[3],stage === "revoked" ? "stale_revision" : "cancelled");
      throw new Error("lost response");
    });
    const engine = new DispatchDecisionEngine({ budget:f.budget, snapshots:f.snapshots });
    const run = () => engine.dispatchStepDecisionV2({ ...f.input, decision:mode === "enqueue"
      ? { ...f.decision, decisionKind:"enqueue" } : f.decision,
      transportDeliver:async () => ({ ...f.ack, transportStatus:mode === "queued" ? "queued" : "busy", queueTicket:"native" }) });
    const first = await run();
    expect(await run()).toEqual(first);
    const status = stage === "after" ? "queued" : stage === "cancelled" ? "cancelled" : "target_unavailable";
    expect(first.status).toBe(status);
    expect((await f.store.lookupOperation("op"))?.transportStatus).toBe(status);
    expect(first.receipt).not.toBeNull();
    expect(Boolean(first.receipt?.queueTicket)).toBe(stage === "after");
    expect(f.budget.listEvents("task").filter(e => e.type === "budget.queue_enqueued")).toHaveLength(stage === "before" ? 0 : 1);
    expect(f.budget.readonlyView("task").reservedTokens).toBe(0);
  });
}

test("rejection between confirmed receipt and proof binding survives JSONL replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-rejected-"));
  try {
    const f = setup("portable_packet");
    const path = join(dir, "events.jsonl");
    const budget = new TaskBudgetController({ ledger:new Ledger(path) });
    const bind = f.lifecycle.bindDeliveredHandoff.bind(f.lifecycle);
    let rejection: Promise<boolean> | undefined;
    vi.spyOn(f.lifecycle,"bindDeliveredHandoff").mockImplementationOnce((id,proof) => {
      rejection = f.lifecycle.markRejected(id,2,"declined",100);
      return bind(id,proof);
    });
    const receipt = await executeDispatchV2({...f.input,budget});
    expect(await rejection).toBe(true);
    expect(receipt).toMatchObject({status:"confirmed",twoPhaseHandoffStatus:"rejected"});
    const replay = new TaskBudgetController({ ledger:new Ledger(path) });
    expect(replay.listEvents("task").at(-1)).toMatchObject({type:"budget.handoff_rejected",operationId:"op"});
    expect(parseBudgetEvent({...replay.listEvents("task").at(-1)!})?.type).toBe("budget.handoff_rejected");
    expect((await f.store.lookupOperation("op"))?.transportStatus).toBe("acked");
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

test("portable evidence hashes UTF-8 without a host encoder", async () => {
  const samples = ["ASCII", "é", "中文", "😀", "\ud800", "\udc00", "\ud800A", "\udc00\ud800", "\ud800\udfff", "尾"];
  const f = setup("portable_packet",false,samples.map((s,i) => "禁止删除文件"+i+s));
  const encoder = new TextEncoder();
  const items = f.evidence.evidenceResult.slice.items;
  expect(items.map(item => item.text).join("")).toContain("\ud800");
  for (const item of items)
    expect(item.sha256).toBe(createHash("sha256").update(encoder.encode(item.text)).digest("hex"));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis,"TextEncoder")!;
  try {
    Reflect.deleteProperty(globalThis,"TextEncoder");
    expect("TextEncoder" in globalThis).toBe(false);
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    expect(f.send).toHaveBeenCalledOnce();
  } finally { Object.defineProperty(globalThis,"TextEncoder",descriptor); }
});

test.each(["original","recovered","after-ack","no-owner","old-checkpoint","wrong-owner"])("finalized before ACK never rejects locally: %s", async stage => {
  const f = observedDispatch();
  let saved!: ReturnType<typeof f.store.checkpoint>;
  const lifecycle = new InMemoryHandoffLifecyclePort();
  lifecycle.updateMatterState("m",2,false);
  const reject = async () => {
    if (stage === "original") return f.lifecycle.markRejected("h",2,"declined",100);
    const state = saved.attempts[0][1];
    if (stage === "no-owner") Object.assign(state, {claimOwner:undefined});
    if (stage === "wrong-owner") Object.assign(state, {claimOwner:"other"});
    if (stage === "old-checkpoint") {
      Object.assign(state,{claimOwner:undefined,admitted:undefined,outstanding:false});
      Object.assign(state.receipt,{reservationId:null,dispatchAdmittedSeq:null});
    }
    await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
    InMemoryDispatchOperationStore.recover(saved,{budget:new TaskBudgetController({ledger:f.ledger}),handoffLifecycle:lifecycle});
    return lifecycle.markRejected("h",2,"declined",100);
  };
  let rejected;
  const receipt = await executeDispatchV2({...f.input,transportDeliver:async (payload,gate) => {
    const ack = await f.send(payload,gate);
    saved = f.store.checkpoint();
    if (stage !== "after-ack") rejected = await reject();
    return ack;
  }});
  if (stage === "after-ack") rejected = await reject();
  const valid = ["original","recovered","after-ack"].includes(stage);
  expect(rejected).toBe(valid);
  expect(f.budget.listEvents("task").filter(e => e.type === "budget.handoff_rejected")).toHaveLength(valid ? 1 : 0);
  if (valid && stage !== "after-ack") expect(receipt.twoPhaseHandoffStatus).toBe("rejected");
  expect((await f.lifecycle.markAccepted(credential,2,false)).accepted).toBe(!valid);
  if (stage !== "original") expect((await lifecycle.recoverPending("h"))?.status).toBe(valid ? "rejected" : "accepted");
  expect(f.budget.settleBudget(usageFor(receipt)).settledAs).toBe("active");
});

for (const mode of ["enqueue","busy","queued"] as const) {
  test.each(["stale","cancelled"])("lost revocation reply on " + mode + ": %s", async stage => {
    const f = observedDispatch();
    const bind = f.lifecycle.bindOperation.bind(f.lifecycle);
    vi.spyOn(f.lifecycle,"bindOperation").mockImplementation((...args) => {
      const result = bind(...args);
      if (args[5]) f.lifecycle.updateMatterState("m",3,stage === "cancelled");
      return result;
    });
    const revoke = f.budget.revokeQueueTicket.bind(f.budget);
    vi.spyOn(f.budget,"revokeQueueTicket").mockImplementation((...args) => {
      revoke(...args);
      throw new Error("lost revocation response");
    });
    const engine = new DispatchDecisionEngine({budget:f.budget,snapshots:f.snapshots});
    const run = () => engine.dispatchStepDecisionV2({...f.input,decision:mode === "enqueue"
      ? {...f.decision,decisionKind:"enqueue"} : f.decision,
      transportDeliver:async () => ({...f.ack,transportStatus:mode === "queued" ? "queued" : "busy",queueTicket:"native"})});
    const first = await run();
    const status = stage === "stale" ? "target_unavailable" : "cancelled";
    expect(first).toMatchObject({status,receipt:{queueTicket:null,queueOwner:"none"}});
    expect(await run()).toEqual(first);
    const ack = await f.store.lookupOperation("op");
    expect(ack?.transportStatus).toBe(status);
    expect(ack?.queueTicket).toBeFalsy();
    expect(f.budget.listEvents("task").filter(e => e.type === "budget.queue_revoked")).toHaveLength(1);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe(stage === "stale" ? "pending" : "cancelled");
  });
}

test.each(["missing-authority","replica","settled","no-credential"])("reconstructed observer cannot resolve pending: %s", async stage => {
  const f = observedDispatch();
  const observer = new InMemoryHandoffLifecyclePort();
  observer.updateMatterState("m",2,false);
  const restore = async () => {
    const saved = f.store.checkpoint();
    if (stage === "missing-authority") Reflect.deleteProperty(saved.attempts[0][1], "queueAuthorityId");
    if (stage === "no-credential") Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
    await observer.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
    const budget = stage === "settled" ? undefined : stage === "replica" ? snapshotBudget(f.ledger) : f.budget;
    InMemoryDispatchOperationStore.recover(saved,{budget,handoffLifecycle:observer});
    expect(await observer.markRejected("h",2,"decline",100)).toBe(false);
    expect(await observer.markCancelled("h","cancel",100)).toBe(false);
    expect(await observer.markCancelled("h","cancel",100,() => true)).toBe(false);
    expect((await observer.recoverPending("h"))?.status).toBe("pending");
  };
  let check: Promise<void> | undefined;
  const receipt = await executeDispatchV2({...f.input,transportDeliver:async (payload,gate) => {
    const ack = await f.send(payload,gate);
    if (stage !== "settled") check = restore();
    return ack;
  }});
  if (stage === "settled") {
    expect(f.budget.settleBudget(usageFor(receipt)).settledAs).toBe("active");
    await restore();
  } else await check;
  expect((await f.lifecycle.markAccepted(credential,2,false)).accepted).toBe(true);
  if (stage === "no-credential") expect((await observer.recoverPending("h"))?.status).toBe("accepted");
});

test.each(["mismatch","uncertain","cancelled","acked"] as const)("rejection before transport result remains consistent: %s", async stage => {
  const f = observedDispatch();
  const first = await executeDispatchV2({...f.input,transportDeliver:async (payload,gate) => {
    const ack = await f.send(payload,gate);
    await f.lifecycle.markRejected("h",2,"declined",100);
    return stage === "mismatch" ? {...ack,nativeSessionId:"wrong"} : {...ack,transportStatus:stage};
  }});
  expect(first).toMatchObject({status:stage === "acked" ? "confirmed" : stage === "cancelled" ? "cancelled" : "delivery_uncertain",
    twoPhaseHandoffStatus:"rejected",identityMismatchAlert:{mismatched:stage === "mismatch"}});
  for (const lifecycle of [f.lifecycle, new InMemoryHandoffLifecyclePort()]) {
    if (lifecycle !== f.lifecycle) {
      lifecycle.updateMatterState("m",2,false);
      await lifecycle.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
    }
    const operationStore = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
      {budget:f.budget,handoffLifecycle:lifecycle});
    expect(await executeDispatchV2({...f.input,operationStore})).toEqual(first);
    expect((await operationStore.lookupOperation("op"))?.transportStatus).toBe(stage === "mismatch" ? "uncertain" : stage);
    expect((await lifecycle.recoverPending("h"))?.status).toBe("rejected");
  }
  expect(await executeDispatchV2(f.input)).toEqual(first);
  expect(f.send).toHaveBeenCalledOnce();
});

for (const claim of ["missing","wrong"]) {
  test.each(["reject","cancel"])("pre-gate observer with "+claim+" claim cannot %s", async action => {
    const f = observedDispatch();
    const observer = new InMemoryHandoffLifecyclePort();
    observer.updateMatterState("m",2,false);
    let changed: boolean | undefined;
    const receipt = await executeDispatchV2({...f.input,transportDeliver:async (payload,gate) => {
      const saved = f.store.checkpoint();
      Object.assign(saved.attempts[0][1],{claimOwner:claim === "missing" ? undefined : "other"});
      await observer.persistPending((await f.lifecycle.recoverPending("h"))!.packet);
      InMemoryDispatchOperationStore.recover(saved,{budget:f.budget,handoffLifecycle:observer});
      changed = action === "reject" ? await observer.markRejected("h",2,"decline",1) :
        await observer.markCancelled("h","cancel",1,() => true);
      return f.send(payload,gate);
    }});
    expect(changed).toBe(false);
    expect(receipt.status).toBe("confirmed");
    expect((await f.lifecycle.markAccepted(credential,2,false)).accepted).toBe(true);
    expect((await observer.recoverPending("h"))?.status).toBe("accepted");
  });
}

test.each(["missing-budget","frozen-budget","missing-claim"])("observer checkpoints retain read-only handoff: %s", async mode => {
  const f = observedDispatch();
  const receipt = await executeDispatchV2(f.input);
  if (mode !== "missing-claim") expect(f.budget.settleBudget(usageFor(receipt)).settledAs).toBe("active");
  let saved = f.store.checkpoint();
  if (mode === "missing-claim") Reflect.deleteProperty(saved.attempts[0][1],"claimOwner");
  const packet = (await f.lifecycle.recoverPending("h"))!.packet;
  for (let i=0;i<3;i++) {
    const observer = new InMemoryHandoffLifecyclePort();
    observer.updateMatterState("m",2,false);
    await observer.persistPending(packet);
    const budget = i ? f.budget : mode === "missing-budget" ? undefined : mode === "frozen-budget" ? snapshotBudget(f.ledger) : f.budget;
    const reader = InMemoryDispatchOperationStore.recover(saved,{budget,handoffLifecycle:observer});
    expect(await observer.markRejected("h",2,"declined",100)).toBe(false);
    expect(await observer.markCancelled("h","cancel",100,() => true)).toBe(false);
    saved = JSON.parse(JSON.stringify(reader.checkpoint()));
    expect(saved.handoffs).toHaveLength(1);
    expect(saved.attempts[0][1].observer).toBe(true);
    if (i === 2) {
      expect((await f.lifecycle.markAccepted(credential,2,false)).accepted).toBe(true);
      expect((await observer.recoverPending("h"))?.status).toBe("accepted");
    }
  }
});

test.each(["operationId","dispatchId"])("mismatched %s ACK remains queryable under the original identity", async field => {
  const f = observedDispatch();
  const first = await executeDispatchV2({...f.input,transportDeliver:async (p,gate) => {
    const ack = await f.send(p,gate);
    await f.lifecycle.markRejected("h",2,"declined",100);
    return {...ack,[field]:"foreign",nativeSessionId:"foreign"};
  }});
  expect(first).toMatchObject({status:"delivery_uncertain",identityMismatchAlert:{mismatched:true},
    twoPhaseHandoffStatus:"rejected",nativeDelivered:null});
  const recovered = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),{budget:f.budget,handoffLifecycle:f.lifecycle});
  for (const operationStore of [f.store,recovered]) {
    expect(await operationStore.lookupOperation("op")).toEqual({operationId:"op",dispatchId:"d",transportStatus:"uncertain"});
    expect(await executeDispatchV2({...f.input,operationStore})).toEqual(first);
  }
  expect(f.send).toHaveBeenCalledOnce();
});

test("pre-gate reader cannot acquire a writer through public bindOperation", async () => {
  const f = observedDispatch();
  let bound: boolean | undefined, cancelled: boolean | undefined;
  const receipt = await executeDispatchV2({ ...f.input, transportDeliver: async (payload, gate) => {
    const saved = f.store.checkpoint();
    Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
    const lifecycle = await rebuildLifecycle(f);
    const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
    bound = lifecycle.bindOperation("h", "op", reader, "d");
    cancelled = await lifecycle.markCancelled("h", "cancel", 1, () => true);
    return f.send(payload, gate);
  } });
  expect({ bound, cancelled }).toEqual({ bound: false, cancelled: false });
  expect(receipt.status).toBe("confirmed");
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
});

test.each([true, false])("lost execution claim preserves observer across restarts, original wins=%s", async original => {
  const f = await portableQueueFixture();
  const ready = await f.dequeue();
  if (!ready.ok) throw new Error(ready.reason);
  const budget = new TaskBudgetController({ ledger: f.ledger });
  const copy = InMemoryDispatchOperationStore.recover(f.store.checkpoint(),
    { budget, handoffLifecycle: f.lifecycle, hostAuthProvider: () => auth });
  const inputs = [f.input, { ...f.input, budget, operationStore: copy }];
  if (!original) inputs.reverse();
  const [winner, loser] = await Promise.all(inputs.map(input => executeDispatchV2({ ...input, decision: ready.decision })));
  expect(winner.status).toBe("confirmed");
  expect(loser.status).not.toBe("confirmed");
  let reader = original ? copy : f.store;
  for (let i = 0; i < 3; i++) {
    const saved = JSON.parse(JSON.stringify(reader.checkpoint()));
    expect(saved.attempts[0][1].observer).toBe(true);
    expect(saved.handoffs).toHaveLength(1);
    const lifecycle = await rebuildLifecycle(f);
    reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
    expect(await lifecycle.markRejected("h", 2, "decline", 1)).toBe(false);
    expect(await lifecycle.markCancelled("h", "cancel", 1, () => true)).toBe(false);
  }
  expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  expect(f.send).toHaveBeenCalledOnce();
});

test.each(["accepted", "rejected", "cancelled"])("queued reader follows verified successor to %s", async terminal => {
  const f = await portableQueueFixture();
  const saved = f.store.checkpoint();
  const ready = await f.dequeue();
  if (!ready.ok) throw new Error(ready.reason);
  const lifecycle = await rebuildLifecycle(f);
  const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
  expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect((await executeDispatchV2({ ...f.input, decision: ready.decision })).status).toBe("confirmed");
  if (terminal === "accepted") expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  if (terminal === "rejected") expect(await f.lifecycle.markRejected("h", 2, "decline", 1)).toBe(true);
  if (terminal === "cancelled") await f.store.markOperationCancelled("op", "m", 2, 100);
  expect((await lifecycle.recoverPending("h"))?.status).toBe(terminal);
  expect((await reader.lookupOperation("op"))?.dispatchId).toBe(ready.dispatchId);
});

async function resolveOriginal(f: ReturnType<typeof observedDispatch>, terminal: string) {
  if (terminal === "accepted") expect((await f.lifecycle.markAccepted(credential, 2, false)).accepted).toBe(true);
  if (terminal === "rejected") expect(await f.lifecycle.markRejected("h", 2, "decline", 1)).toBe(true);
  if (terminal === "cancelled") await f.store.markOperationCancelled("op", "m", 2, 100);
  expect((await f.lifecycle.recoverPending("h"))?.status).toBe(terminal);
}

for (const terminal of ["accepted", "rejected", "cancelled"]) {
  test.each(["body", "target"])("recovery cannot project " + terminal + " onto a different %s", async change => {
    const f = observedDispatch();
    await executeDispatchV2(f.input);
    const packet = (await f.lifecycle.recoverPending("h"))!.packet;
    const rebuilt = buildPortableHandoffPacketV2({ ...f.packet, ...packet, ...(change === "body"
      ? { sections: { ...packet.sections, goal: "unrelated work" } }
      : { to: { ...packet.to, sessionId: "another" } }) });
    if (!rebuilt.ok) throw new Error(rebuilt.message);
    const checks = [];
    for (const owner of [false, true]) {
      const saved = f.store.checkpoint();
      if (!owner) Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
      const lifecycle = new InMemoryHandoffLifecyclePort();
      lifecycle.updateMatterState("m", 2, false);
      await lifecycle.persistPending(rebuilt.packet);
      InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
      checks.push(lifecycle);
    }
    await resolveOriginal(f, terminal);
    for (const lifecycle of checks) {
      expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
      expect(await lifecycle.markCancelled("h", "foreign", 1, () => true)).toBe(false);
    }
  });

  test.each([true, false])("reader before dequeue follows " + terminal + ", direct=%s", async direct => {
    const f = await portableQueueFixture(direct);
    let saved = f.store.checkpoint();
    const readers = [];
    for (let i = 0; i < 2; i++) {
      const lifecycle = await rebuildLifecycle(f);
      const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
      expect(await lifecycle.markRejected("h", 2, "no", 1)).toBe(false);
      saved = reader.checkpoint();
      readers.push({ lifecycle, reader });
    }
    const ready = await f.dequeue();
    if (!ready.ok) throw new Error(ready.reason);
    expect((await executeDispatchV2({ ...f.input, decision: ready.decision })).status).toBe("confirmed");
    await resolveOriginal(f, terminal);
    for (const { lifecycle, reader } of readers) {
      if (direct) expect(reader.deliveryResolution("op", "d")).toBe(terminal);
      expect((await lifecycle.recoverPending("h"))?.status).toBe(terminal);
      expect((await reader.lookupOperation("op"))?.dispatchId).toBe(ready.dispatchId);
      expect(reader.deliveryResolution("op", "d")).toBe(terminal);
      expect(reader.deliveryResolution("op", "unrelated")).toBeNull();
    }
  });

  test.each([true, false])("unrelated ledger cannot displace " + terminal + " observer, live first=%s", async liveFirst => {
    const f = observedDispatch();
    await executeDispatchV2(f.input);
    const saved = f.store.checkpoint();
    Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
    const lifecycle = await rebuildLifecycle(f);
    const budgets = [f.budget, snapshotBudget(f.ledger)];
    for (const budget of liveFirst ? budgets : budgets.reverse())
      InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: lifecycle });
    await resolveOriginal(f, terminal);
    expect((await lifecycle.recoverPending("h"))?.status).toBe(terminal);
  });
}

test("a different checkpoint packet cannot replace the committed delivery digest", async () => {
  const original = observedDispatch(), other = observedDispatch();
  Object.assign(other.packet.sections, { goal: "other content" });
  await executeDispatchV2(original.input);
  await executeDispatchV2(other.input);
  const saved = original.store.checkpoint();
  Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
  const lifecycle = await rebuildLifecycle(other);
  InMemoryDispatchOperationStore.recover({ ...saved, handoffs: other.store.checkpoint().handoffs },
    { budget: original.budget, handoffLifecycle: lifecycle });
  await resolveOriginal(original, "accepted");
  expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect(await lifecycle.markCancelled("h", "no", 1, () => true)).toBe(false);
});

for (const terminal of ["accepted", "rejected", "cancelled"]) {
  test.each(["body", "target"])("pre-ACK checkpoint rejects swapped %s for " + terminal, async change => {
    const f = observedDispatch(), other = observedDispatch(change === "target");
    if (change === "body") Object.assign(other.packet.sections, { goal: "different" });
    expect((await executeDispatchV2(other.input)).status).toBe("confirmed");
    const lifecycle = await rebuildLifecycle(other);
    const result = await executeDispatchV2({ ...f.input, transportDeliver: async (payload, gate) => {
      const ack = await f.send(payload, gate);
      const saved = f.store.checkpoint();
      Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
      InMemoryDispatchOperationStore.recover({ ...saved, handoffs: other.store.checkpoint().handoffs },
        { budget: f.budget, handoffLifecycle: lifecycle });
      return ack;
    } });
    expect(result.status).toBe("confirmed");
    await resolveOriginal(f, terminal);
    expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
    expect(await lifecycle.markRejected("h", 2, "local", 1)).toBe(false);
  });

  test.each(["before", "after"])("open_new observer checks native binding %s recovery for " + terminal, async stage => {
    const f = observedDispatch(true);
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const saved = f.store.checkpoint();
    Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
    const readers = [];
    for (const target of ["wrong", "destination", null]) {
      const lifecycle = await rebuildLifecycle(f);
      if (target && stage === "before") expect(lifecycle.bindOpenNewNativeSession("h", target)).toBe(true);
      InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
      if (target && stage === "after") lifecycle.bindOpenNewNativeSession("h", target);
      readers.push(lifecycle);
    }
    await resolveOriginal(f, terminal);
    const statuses = await Promise.all(readers.map(async l => (await l.recoverPending("h"))?.status));
    expect(statuses).toEqual(["pending", terminal, terminal]);
  });
}

test.each(["no-ack", "wrong-reservation", "wrong-admission"])("open_new binding requires verified delivery evidence: %s", async stage => {
  const f = observedDispatch(true);
  let saved!: ReturnType<typeof f.store.checkpoint>;
  await executeDispatchV2({ ...f.input, transportDeliver: async (payload, gate) => {
    const ack = await f.send(payload, gate);
    saved = f.store.checkpoint();
    return ack;
  } });
  if (stage !== "no-ack") saved = f.store.checkpoint();
  const state = saved.attempts[0][1];
  Object.assign(state, { claimOwner: undefined, observer: true });
  if (stage === "wrong-reservation") Object.assign(state.receipt, { reservationId: "unrelated" });
  if (stage === "wrong-admission") Object.assign(state.receipt, { dispatchAdmittedSeq: -1 });
  const lifecycle = await rebuildLifecycle(f);
  expect(lifecycle.bindOpenNewNativeSession("h", destination.sessionId)).toBe(true);
  InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
  await resolveOriginal(f, "accepted");
  expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
});

test.each(["proof", "proof-and-receipt", "ack", "missing-ack", "turn", "engine", "admission"])(
  "open_new owner cannot recover inconsistent delivery evidence: %s", async change => {
    const f = observedDispatch(true);
    expect((await executeDispatchV2(f.input)).status).toBe("confirmed");
    const saved = f.store.checkpoint(), state = saved.attempts[0][1];
    const wrongTarget = change.startsWith("proof");
    if (wrongTarget) Object.assign(state.deliveryEligible!.targetRef, { sessionId: "foreign" });
    if (change === "proof-and-receipt") Object.assign(state.receipt.nativeDelivered!, { sessionId: "foreign" });
    if (change === "ack") Object.assign(state.ack!, { nativeSessionId: "foreign" });
    if (change === "missing-ack") Reflect.deleteProperty(state, "ack");
    if (change === "turn") Object.assign(state.receipt.nativeDelivered!, { nativeTurnId: "other" });
    if (change === "engine") Object.assign(state.ack!, { nativeEngine: "cc" });
    if (change === "admission") Object.assign(state.receipt, { dispatchAdmittedSeq: -1 });
    const lifecycle = await rebuildLifecycle(f);
    const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
    const result = await lifecycle.markAccepted(wrongTarget ? { ...credential,
      acceptedBy: { ...destination, sessionId: "foreign" } } : credential, 2, false);
    expect(result.accepted).toBe(false);
    expect(reader.deliveryProof("op", "h")).toBeNull();
    expect(await lifecycle.markRejected("h", 2, "foreign", 1)).toBe(false);
    await reader.markOperationCancelled("op", "m", 2, 100);
    expect((await f.lifecycle.recoverPending("h"))?.status).toBe("pending");
    await resolveOriginal(f, "accepted");
    expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
  });

for (const terminal of ["accepted", "rejected", "cancelled"]) {
  test.each(["bound", "unbound", "after"])("open_new raw ACK fences forged observer " + terminal + " (%s)", async stage => {
    const f = observedDispatch(true);
    await executeDispatchV2(f.input);
    const saved = f.store.checkpoint(), state = saved.attempts[0][1];
    Reflect.deleteProperty(state, "claimOwner");
    Object.assign(state.deliveryEligible!.targetRef, { sessionId: "wrong" });
    Object.assign(state.receipt.nativeDelivered!, { sessionId: "wrong" });
    const lifecycle = await rebuildLifecycle(f);
    if (stage === "bound") lifecycle.bindOpenNewNativeSession("h", "wrong");
    const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
    if (stage === "after") lifecycle.bindOpenNewNativeSession("h", "wrong");
    await resolveOriginal(f, terminal);
    expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
    const next = await rebuildLifecycle(f);
    InMemoryDispatchOperationStore.recover(reader.checkpoint(), { budget: f.budget, handoffLifecycle: next });
    expect((await next.recoverPending("h"))?.status).toBe("pending");
  });
}

test("inconsistent open_new checkpoint cannot publish a forged positive lookup or duplicate", async () => {
  const f = observedDispatch(true);
  await executeDispatchV2(f.input);
  const saved = f.store.checkpoint(), state = saved.attempts[0][1];
  Object.assign(state.ack!, { nativeSessionId: "foreign" });
  const lifecycle = await rebuildLifecycle(f);
  const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("uncertain");
  const duplicate = await executeDispatchV2({ ...f.input, operationStore: reader });
  expect(duplicate).toMatchObject({ status: "delivery_uncertain", nativeDelivered: null,
    identityMismatchAlert: { mismatched: true }, twoPhaseHandoffStatus: "pending" });
  expect(f.send).toHaveBeenCalledOnce();
  await resolveOriginal(f, "accepted");
});

test("verified open_new ACK survives cancellation checkpoint without reviving the operation", async () => {
  const f = observedDispatch(true);
  await executeDispatchV2(f.input);
  await resolveOriginal(f, "cancelled");
  const saved = f.store.checkpoint();
  expect(saved.attempts[0][1].ack).toMatchObject({ transportStatus: "acked", nativeSessionId: "destination" });
  const lifecycle = await rebuildLifecycle(f);
  expect(lifecycle.bindOpenNewNativeSession("h", "destination")).toBe(true);
  const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("cancelled");
  expect((await lifecycle.recoverPending("h"))?.status).toBe("cancelled");
});

async function expectUncertainRecovery(f: ReturnType<typeof observedDispatch>,
  reader: InMemoryDispatchOperationStore, lifecycle: InMemoryHandoffLifecyclePort) {
  expect((await reader.lookupOperation("op"))?.transportStatus).toBe("uncertain");
  expect(await executeDispatchV2({ ...f.input, operationStore: reader }))
    .toMatchObject({ status: "delivery_uncertain", twoPhaseHandoffStatus: "pending", nativeDelivered: null });
  expect(reader.deliveryProof("op", "h")).toBeNull();
  expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
  expect(await lifecycle.markRejected("h", 2, "wrong", 1)).toBe(false);
  expect((await lifecycle.markAccepted(credential, 2, false)).accepted).toBe(false);
  await reader.markOperationCancelled("op", "m", 2, 100);
  expect(f.send).toHaveBeenCalledOnce();
}

for (const owner of [true, false]) {
  test.each(["proof", "ack", "link", "digest", "receipt", "generation", "reservation", "admission", "copy", "copy-ack", "copy-proof"])(
    "confirmed evidence required even on replica: %s owner=" + owner, async stage => {
      const f = observedDispatch(true);
      await executeDispatchV2(f.input);
      const saved = f.store.checkpoint(), state = saved.attempts[0][1];
      if (!owner) Reflect.deleteProperty(state, "claimOwner");
      if (stage.includes("proof")) Reflect.deleteProperty(state, "deliveryEligible");
      if (stage === "ack") Reflect.deleteProperty(state, "ack");
      if (stage === "copy-ack") Object.assign(state.ack!, { nativeSessionId: "wrong" });
      if (stage === "link") saved.handoffs.length = 0;
      if (stage === "digest") Reflect.deleteProperty(state, "packetDigest");
      if (stage === "receipt") Reflect.deleteProperty(state, "receipt");
      if (stage === "generation") Object.assign(state, { generation: 999 });
      if (stage === "reservation") Object.assign(state.receipt, { reservationId: "wrong" });
      if (stage === "admission") Object.assign(state.receipt, { dispatchAdmittedSeq: 999 });
      const budget = stage.startsWith("copy") ? snapshotBudget(f.ledger) : f.budget;
      const lifecycle = await rebuildLifecycle(f);
      const reader = InMemoryDispatchOperationStore.recover(saved, { budget, handoffLifecycle: lifecycle });
      await expectUncertainRecovery(f, reader, lifecycle);
      const next = await rebuildLifecycle(f);
      const restored = InMemoryDispatchOperationStore.recover(reader.checkpoint(), { budget: f.budget, handoffLifecycle: next });
      if (stage !== "copy") await expectUncertainRecovery(f, restored, next);
      await resolveOriginal(f, "accepted");
      expect((await next.recoverPending("h"))?.status).toBe(stage === "copy" ? "accepted" : "pending");
    });

  test.each(["before", "body", "after"])("lifecycle conflict persists: %s owner=" + owner, async stage => {
    const f = observedDispatch(true);
    await executeDispatchV2(f.input);
    const saved = f.store.checkpoint();
    if (!owner || stage === "after") Reflect.deleteProperty(saved.attempts[0][1], "claimOwner");
    const other = observedDispatch(true);
    Object.assign(other.packet.sections, { goal: "another task" });
    await executeDispatchV2(other.input);
    const lifecycle = await rebuildLifecycle(stage === "body" ? other : f);
    if (stage === "before") expect(lifecycle.bindOpenNewNativeSession("h", "wrong")).toBe(true);
    const reader = InMemoryDispatchOperationStore.recover(saved, { budget: f.budget, handoffLifecycle: lifecycle });
    if (stage === "after") expect(lifecycle.bindOpenNewNativeSession("h", "wrong")).toBe(true);
    const checkpoint = reader.checkpoint();
    await expectUncertainRecovery(f, reader, lifecycle);
    const next = await rebuildLifecycle(f);
    const restored = InMemoryDispatchOperationStore.recover(checkpoint, { budget: f.budget, handoffLifecycle: next });
    await expectUncertainRecovery(f, restored, next);
    await resolveOriginal(f, "accepted");
    expect((await lifecycle.recoverPending("h"))?.status).toBe("pending");
    expect((await next.recoverPending("h"))?.status).toBe("pending");
  });
}
