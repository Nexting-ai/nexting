import { bindNetworkExecutionFence } from "../../src/network-execution-fence.js";
import { createDesktopDriver } from "../../src/engine/codex-desktop-driver.js";

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createCodexDaemonSpawn } from "../../src/codex-daemon-transport.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAdmissionConsumer } from "../../src/bridge.js";
import { createHash, randomUUID } from "node:crypto";
import { EnvelopeCodec, e2eAADv2, e2eFrameProofAADv2, protectedFieldLocations } from "../../src/e2e/codec.js";
import { generateDeviceKeyPair, sealEnvelope } from "../../src/e2e/crypto.js";
import { SessionKeyStore, memorySessionKeyPersistence } from "../../src/e2e/key-store.js";
import { nativeWriteCorrelation } from "../../src/engine/adapter.js";
import type { CodexAccountFollower, SavedCodexQueueItem } from "../../src/engine/codex-account-follow.js";
import { createCodexAdapter } from "../../src/engine/codex-adapter.js";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { createAttachManager, type TrustedAdmissionState, type AttachManagerDeps } from "../../src/attach-manager.js";
import { createSessionRunner } from "../../src/session-runner.js";
import { createCodexEngineSelect, createCodexDesktopAdapter, createCodexDesktopChild } from "../../src/engine/codex-engine-select.js";

const __ciCliEnvKeys = [
  "NEXTING_CC_CLAUDE_BIN",
  "NEXTING_CODEX_BIN",
  "NEXTING_CODEX_QUERY_BIN",
  "NEXTING_CODEX_STANDALONE_BIN",
] as const;
let __ciStubDir: string | undefined;
const __ciPriorEnv = new Map<string, string | undefined>();
beforeAll(() => {
  __ciStubDir = mkdtempSync(join(tmpdir(), "cc-bridge-ci-cli-"));
  const inert = join(__ciStubDir, "inert-cli");
  writeFileSync(inert, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const key of __ciCliEnvKeys) {
    __ciPriorEnv.set(key, process.env[key]);
    if (!process.env[key]) process.env[key] = inert;
  }
});
afterAll(() => {
  for (const [key, prior] of __ciPriorEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  __ciPriorEnv.clear();
  if (__ciStubDir) rmSync(__ciStubDir, { recursive: true, force: true });
});

const message = { type: "cc_send" as const, sessionId: "native", requestId: "request", content: "hello",
  cwd: process.cwd(), operationId: "operation", dispatchId: "attempt", dispatchAdmittedSeq: 3,
  admissionPrecondition: { idleOnly: true, expectedMatterRevision: 2, expectedAuthorizationRevision: 1,
    expectedBudgetGeneration: 1, expectedReservationId: "held", approvalGrant: null } };
const controlledGate: TrustedAdmissionState["admitWrite"] = (check, _rollback, register) => {
  if (!check || !register) return false;
  register(check);
  return check();
};
function setup(changes: Partial<TrustedAdmissionState> = {}, trusted = true,
  consumeAdmission: AttachManagerDeps["consumeAdmission"] | null = () => true, native = false,
  onDispatchStarted?: AttachManagerDeps["onDispatchStarted"]) {
  const state: TrustedAdmissionState = { expectedAction: "resume_hot",
    expectedPromptSha256: createHash("sha256").update(message.content).digest("hex"), workspaceDir: process.cwd(), admitWrite: controlledGate, busy: false, waitingUser: false, cancelled: false,
    currentMatterRevision: 2, currentAuthorizationRevision: 1, currentAccountScope: null, currentBudgetGeneration: 1,
    activeReservationId: "held", requiresConfirmBeforeSideEffect: false, touchScope: [], readOnly: true,
    matterId: "matter", operationId: "operation", now: 50, dispatchAdmittedSeq: 3, dispatchId: "attempt",
    nativeComputerId: "computer", nativeSessionId: "native", ...changes };
  const receipts: Record<string, unknown>[] = [], errors: unknown[] = [];
  const stdout = new EventEmitter(), events = new EventEmitter();
  const write = vi.fn(), spawn = vi.fn(() => ({ stdin: { write }, stdout, on: events.on.bind(events), kill() {} }));
  const adapter = createCodexDesktopAdapter();
  let correlation: symbol | undefined;
  let emit: Parameters<NonNullable<typeof adapter.setEventSink>>[0];
  const readState = vi.fn(() => state);
  const healMuteManagedDaemon = vi.fn(async () => "stdio" as const);
  const manager = createAttachManager({ engine: "codex", ownership: { owns: id => id === state.nativeSessionId, created() {} }, spawn, onDispatchStarted, healMuteManagedDaemon, consumeAdmission: consumeAdmission ?? undefined, adapterFactory: () => native ? createCodexAdapter() : ({
    ...adapter, setEventSink(sink) { emit = sink; }, encodeUserTurn(text, _id, _immediate, token) { correlation = token; return text; },
  }), send(raw) {
    const frame = raw as { kind: string; payload: Record<string, unknown> };
    if (frame.kind === "result_error") errors.push(frame.payload);
    if (frame.kind === "send_receipt" || frame.kind === "create_turn_receipt") receipts.push(frame.payload);
  }, getTrustedAdmissionState: trusted ? readState : undefined });
  return { manager, state, readState, spawn, write, stdout, events, receipts, errors,
    running() { emit({ type: "event", kind: "term_turn", payload: { running: true } }); }, healMuteManagedDaemon,
    missDesktop() {
      emit({ type: "event", kind: "send_receipt", payload: { requestId: "request", ok: false, error: "desktop_thread_not_open" } });
    }, adopt() {
    emit({ type: "event", kind: "system_init", payload: { session_id: "canonical" } });
  }, ack(valid = true) {
    emit({ type: "event", kind: "send_receipt", payload: { requestId: "request", ok: true, turnId: "actual", [nativeWriteCorrelation]: valid ? correlation : Symbol() } });
  } };
}

test.each([
  [{ busy: true }, "busy"], [{ waitingUser: true }, "waiting_user"], [{ cancelled: true }, "cancelled"],
  [{ expectedLeaseToken: "other" }, "lease_conflict"], [{ currentMatterRevision: 3 }, "revoked"],
  [{ currentAuthorizationRevision: 2 }, "revoked"], [{ currentBudgetGeneration: 2 }, "revoked"],
  [{ activeReservationId: null }, "revoked"], [{ requiresConfirmBeforeSideEffect: true }, "revoked"],
  [{ dispatchAdmittedSeq: 9 }, "revoked"], [{ nativeSessionId: "wrong" }, "revoked"],
] as const)("atomic refusal %j", (changes, transportStatus) => {
  const f = setup(changes);
  f.manager.handle({ ...message });
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.receipts).toMatchObject([{ ok: false, operationId: "operation", dispatchId: "attempt", transportStatus }]);
});

test("an untrusted client cannot supply the live state or an automatic or expired grant", () => {
  const f = setup({}, false);
  f.manager.handle({ ...message, live: f.state });
  expect(f.receipts[0]?.transportStatus).toBe("revoked");
  for (const grantedBy of ["policy_auto", "user"]) {
    const g = setup({ requiresConfirmBeforeSideEffect: true });
    g.manager.handle({ ...message, admissionPrecondition: { ...message.admissionPrecondition,
      approvalGrant: { grantKind: "step_execution", matterId: "matter", matterRevision: 2, operationId: "operation",
        authorizationRevision: 1, accountScope: null, grantedBy, expiresAt: grantedBy === "user" ? 50 : null } } });
    expect(g.receipts[0]?.transportStatus).toBe("revoked");
    expect(g.spawn).not.toHaveBeenCalled();
  }
});

test("existing native queue owns the ticket without a new physical write", () => {
  const f = setup({ busy: true, queueTicket: "durable" });
  f.manager.handle({ ...message });
  expect(f.receipts[0]).toMatchObject({ transportStatus: "queued", queueTicket: "durable" });
  expect(f.spawn).not.toHaveBeenCalled();
});

test("revocation during asynchronous runner preparation prevents the stdin write", async () => {
  const f = setup();
  f.manager.handle({ ...message });
  Object.assign(f.state, { activeReservationId: null });
  await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("revoked"));
  expect(f.write).not.toHaveBeenCalledWith(message.content);
  f.manager.stopAll();
});

test("one physical write, concurrent idle-only rejection and native identity on acknowledgement", async () => {
  const f = setup();
  f.manager.handle({ ...message });
  f.manager.handle({ type: "cc_send", sessionId: "native", idleOnly: true, requestId: "second", content: "other" });
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith("hello"));
  f.ack();
  expect(f.receipts).toMatchObject([{ transportStatus: "busy" }, { operationId: "operation", dispatchId: "attempt",
    transportStatus: "acked", nativeAccountScopePresent: true, nativeAccountScope: null, nativeComputerId: "computer",
    nativeEngine: "codex", nativeSessionId: "native", nativeTurnId: "actual", queueTicket: null }]);
  expect(f.write).not.toHaveBeenCalledWith("other");
  f.manager.stopAll();
});

test.each(["none", "halt", "cancel", "advance", "revoke", "usage", "nested-cancel", "nested-advance", "nested-usage",
  "switch-send", "switch-create", "fence-send", "fence-create", "throw-send", "throw-create", "post-send", "post-create", "post-settle", "legacy-send", "legacy-create"])("dispatch engine gates native runner after %s", async change => {
  const halt = change !== "none";
  const nested = change.startsWith("nested-");
  const race = !nested && change.includes("-");
  let current = true, confirming = false, settlement = "";
  const { DispatchDecisionEngine, InMemoryHandoffOperationStore: InMemoryDispatchOperationStore, TaskBudgetController, SessionSnapshotStore, Ledger } =
    await import("../../src/scheduler/index.js");
  const f = setup();
  const ledger = new Ledger(null);
  const budget = new TaskBudgetController({ ledger });
  ledger.subscribe(event => {
    if (event.type !== "budget.send_confirmed") return;
    confirming = true;
    if (change.startsWith("fence-")) current = false;
    if (change === "halt") budget.haltExceeded("task");
    if (change.endsWith("cancel")) Object.assign(f.state, { cancelled: true });
    if (change.endsWith("advance")) Object.assign(f.state, { currentMatterRevision: 3 });
    if (change === "revoke") Object.assign(f.state, { currentAuthorizationRevision: 2 });
    if (change.endsWith("usage")) budget.recordReceipt({ taskId: "task", receiptId: "other", tokens: 95 });
  });
  budget.configureTask("task", 100);
  const snapshots = new SessionSnapshotStore();
  const engine = new DispatchDecisionEngine({ snapshots, budget });
  const create = !change.endsWith("-send") && change !== "post-settle";
  const target = { accountScope: null, computerId: "computer", sessionId: create ? null : "native", engine: "codex" as const };
  const sourceRef = { ...target, sessionId: "source" };
  snapshots.apply({ ...sourceRef, type: "turn_started", workspaceDir: process.cwd(), humanMessage: "review" });
  const snapshotDigest = snapshots.evidenceDigest(sourceRef)!;
  const input: Parameters<typeof engine.dispatchStepDecisionV2>[0] = {
    hostAuth: { accountScope: null, userId: "owner", projectKey: "project", authorizedComputerIds: ["computer"],
      authorizedEngines: ["codex"], currentAuthorizationRevision: 1, currentLearningRevocationVersion: 1,
      defaultComputerId: "computer", learningConsentMode: "off" },
    decision: { operationId: "operation", dispatchId: "attempt", userRequestId: "request", taskId: "task", decidedAt: 1,
      decisionKind: "dispatch_now", snapshotDigest, policyVersion: "policy", authorizationRevision: 1,
      requestedTarget: { ...target, pinLevel: "none", defaultComputerId: "computer", allowCrossComputer: false, allowEngineFallback: false },
      selectedTarget: { ...target, model: null, action: create ? "open_new" : "resume_hot" }, candidates: [], handoffMode: "delta_only", reason: "new session",
      costEstimate: { budget1xTokens: 10, billing8xTokens: null },
      stepContract: { matterId: "matter", matterRevision: 2, operationId: "operation", expectedAuthorizationRevision: 1,
        stepId: "step", planId: "plan", index: 0, participantId: "worker", act: "review", brief: "review", readOnly: true,
        touchScope: [], hardConstraints: [], forbiddenActions: [], requiresConfirmBeforeSideEffect: false, approvalGrant: null,
        size: "S", kind: "review", workspaceDir: process.cwd(), role: "reviewer", clarified: true, acceptanceCriteria: [],
        excludeEngines: [], inputs: [], requiresPledge: false, requiredForAcceptance: true } },
    handoff: { mode: "delta_only", evidence: { evidenceStatus: "not_applicable_open_new_no_prior_history" } },
    operationStore: new InMemoryDispatchOperationStore(() => {
      if (confirming && change.startsWith("switch-")) Object.assign(f.state, { currentAccountScope: "changed" });
      return input.hostAuth;
    }),
    transportDeliver: async (payload, admitWrite) => {
      const admission = budget.listEvents("task").find(e => e.type === "budget.send_admitted");
      if (admission?.type !== "budget.send_admitted") throw new Error("missing admission");
      const nestedGate = (check?: () => boolean) => {
        let allowed = false;
        const remove = ledger.subscribe(event => {
          if (event.type === "budget.reserved") allowed = admitWrite(check);
        });
        const other = budget.reserveBudget("task", "other", 1);
        remove();
        if (other.allowed) budget.releaseReservation("task", "other", other.reservationId, "refused");
        return allowed;
      };
      Object.assign(f.state, { expectedAction: payload.target.action, expectedPromptSha256: payload.expectedPromptSha256, admitWrite: nested ? nestedGate : admitWrite, activeReservationId: admission.reservationId, dispatchAdmittedSeq: admission.dispatchAdmittedSeq });
      if (race) {
        if (change.startsWith("legacy-")) Object.assign(f.state, { admitWrite: (...args: Parameters<typeof admitWrite>) => {
          const allowed = admitWrite(args[0], args[1]);
          Object.assign(f.state, { currentAccountScope: "changed" });
          return allowed;
        } });
        if (change.startsWith("post-")) Object.assign(f.state, { admitWrite: (...args: Parameters<typeof admitWrite>) => {
          const allowed = admitWrite(...args);
          if (change === "post-settle") f.readState.mockImplementationOnce(() => {
            settlement = budget.settleBudget({ taskId: "task", receiptId: "probe", stepId: "step", operationId: "operation",
              participantId: "worker", reservationId: admission.reservationId, dispatchAdmittedSeq: admission.dispatchAdmittedSeq,
              budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", tokens: 8,
              nativeSessionId: "native", nativeUsageRef: null, rawUsage: null, at: 100 }).settledAs;
            return { ...f.state, currentAccountScope: "changed" };
          });
          else Object.assign(f.state, { currentAccountScope: "changed" });
          return allowed;
        } });
        if (change.startsWith("throw-")) f.write.mockImplementation(line => {
          if (line === payload.decoratedPrompt) throw new Error("unwritable");
        });
        const frame = { ...message, ...payload, content: payload.decoratedPrompt };
        f.manager.handle(bindNetworkExecutionFence(create
          ? { ...frame, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" } : frame, () => current));
        await new Promise(resolve => setImmediate(resolve));
        return { operationId: "operation", dispatchId: "attempt", transportStatus: "uncertain" };
      }
      f.manager.handle({ ...message, ...payload, content: payload.decoratedPrompt,
        type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
      if (halt) await vi.waitFor(() => expect(f.receipts).toHaveLength(1));
      else {
        await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith(payload.decoratedPrompt));
        f.adopt();
        f.ack();
      }
      return f.receipts[0] as import("../../src/scheduler/index.js").RawBridgeDeliveryAck;
    },
  };
  try {
    if (!create) {
      const evidenceResult = snapshots.getEvidenceSlice(input.hostAuth, sourceRef, { accountScope: null }, snapshotDigest, 1);
      Object.assign(input, { handoff: { mode: "delta_only", evidence: {
        evidenceStatus: "from_source_snapshot", sourceRef, sourceConstraintsHeadCount: 0, sourceTotalConstraintsCount: 0,
        evidenceResult, snapshotPort: snapshots,
      } } });
    }
    if (halt) {
      const outcome = await engine.dispatchStepDecisionV2(input);
      if (!race) expect(outcome.status).not.toBe("dispatched");
      if (race) {
        const events = budget.listEvents("task");
        const confirmed = events.find(e => e.type === "budget.send_confirmed");
        if (change.startsWith("legacy-")) {
          expect(confirmed).toBeUndefined();
          expect(f.write.mock.calls.filter(([line]) => line.includes("id=attempt"))).toHaveLength(0);
          expect(f.receipts[0]?.transportStatus).toBe("revoked");
          expect(budget.readonlyView("task")).toMatchObject({ usedTokens: 0, reservedTokens: 0 });
          expect(events.at(-1)?.type).toBe("budget.released");
          return;
        }
        if (confirmed?.type !== "budget.send_confirmed") throw new Error("confirmation not reached");
        if (!change.startsWith("throw-")) expect(f.write.mock.calls.filter(([line]) => line.includes("id=attempt"))).toHaveLength(0);
        if (change.startsWith("switch-") || change.startsWith("post-")) expect(f.receipts[0]?.error).toBe("admission_changed");
        if (change === "post-settle") {
          expect(settlement).toBe("rejected_unreserved_or_unadmitted_post_halt");
          expect(budget.readonlyView("task").usedTokens).toBe(0);
          expect(events.some(e => e.type === "budget.send_finalized")).toBe(false);
        }
        expect(events.filter(e => e.type === "budget.released")).toHaveLength(1);
        expect(budget.readonlyView("task").reservedTokens).toBe(0);
        expect(budget.settleBudget({ taskId: "task", receiptId: "late", stepId: "step", operationId: "operation",
          participantId: "worker", reservationId: confirmed.reservationId, dispatchAdmittedSeq: confirmed.dispatchAdmittedSeq,
          budgetGeneration: 1, category: "execution", phaseTag: "dispatch", engine: "codex", tokens: 5,
          nativeSessionId: "native", nativeUsageRef: null, rawUsage: null, at: 100 }).settledAs)
          .toBe("rejected_unreserved_or_unadmitted_post_halt");
        return;
      }
      expect(f.receipts[0]?.transportStatus).toBe(change === "cancel" ? "cancelled" : "revoked");
      expect(f.write.mock.calls.filter(args => String(args[0]).includes("id=attempt"))).toHaveLength(0);
      expect(budget.readonlyView("task")).toMatchObject({ halted: change === "halt" || change === "usage", reservedTokens: 0 });
      return;
    }
    for (let i = 0; i < 2; i++)
      expect(await engine.dispatchStepDecisionV2(input)).toMatchObject({ status: "dispatched",
        receipt: { selectedTarget: { sessionId: null }, nativeDelivered: { sessionId: "canonical", nativeTurnId: "actual" } } });
    expect(f.write.mock.calls.filter(args => String(args[0]).includes("id=attempt"))).toHaveLength(1);
    expect(budget.readonlyView("task").reservedTokens).toBe(10);
  } finally { f.manager.stopAll(); }
});

const grant = { grantKind: "step_execution", grantId: "approval", matterId: "matter", matterRevision: 2,
  operationId: "operation", authorizationRevision: 1, accountScope: null, grantedBy: "user",
  grantedAt: 1, expiresAt: null, allowedScope: ["src"] } as const;
const approved = { ...message, admissionPrecondition: { ...message.admissionPrecondition, approvalGrant: grant } };

test.each([{ dispatchId: undefined }, { dispatchAdmittedSeq: undefined }, { readOnly: false }])(
  "incomplete authority blocks writes %j", changes => {
    const f = setup(changes);
    f.manager.handle({ ...message });
    expect(f.receipts[0]?.transportStatus).toBe("revoked");
    expect(f.spawn).not.toHaveBeenCalled();
  });

test("a matching revision cannot substitute for a live grant or its scope", () => {
  for (const changes of [{ activeGrant: undefined }, { activeGrant: { ...grant, grantId: "other" } },
    { readOnly: true, touchScope: ["private"] }]) {
    const f = setup({ activeGrant: grant, readOnly: false, touchScope: ["src"], ...changes });
    f.manager.handle({ ...approved });
    expect(f.receipts[0]?.transportStatus).toBe("revoked");
    expect(f.spawn).not.toHaveBeenCalled();
  }
});

test("the final write consumes the signed grant and admission once", async () => {
  const consumeAdmission = vi.fn(() => true);
  const f = setup({ readOnly: false, touchScope: ["src"], activeGrant: grant }, true, consumeAdmission);
  try {
    f.manager.handle({ ...approved });
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith("hello"));
    f.ack(false);
    expect(f.receipts).toHaveLength(0);
    f.ack();
    f.manager.handle({ ...approved, requestId: "again" });
    expect(f.receipts.at(-1)?.transportStatus).toBe("revoked");
    f.state.dispatchAdmittedSeq = 4;
    f.manager.handle({ ...approved, dispatchAdmittedSeq: 4, requestId: "new" });
    expect(f.receipts.at(-1)?.transportStatus).toBe("revoked");
    expect(consumeAdmission).toHaveBeenCalledOnce();
  } finally { f.manager.stopAll(); }
});

test("unready native adapter refuses immediate dispatch without buffering", () => {
  const adapter = createCodexAdapter();
  const sink = vi.fn();
  adapter.setEventSink!(sink);
  expect(adapter.encodeUserTurn("body", "request", true)).toBe("");
  expect(sink).toHaveBeenCalledWith(expect.objectContaining({ kind: "send_receipt",
    payload: expect.objectContaining({ ok: false, error: "session_busy" }) }));
});

function encryptedChannel() {
  const pair = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => pair, save() {} }, {
    engine: "cc", accountScope: "account", persistence: memorySessionKeyPersistence(),
  });
  const key = Buffer.alloc(32, 7);
  keys.setCek("native", key, 1);
  const codec = new EnvelopeCodec(keys, () => true, "bridge", "epoch");
  function seal(request: Record<string, unknown>) {
    const frame: Record<string, unknown> = { ...request, e2eKeyRevision: 1, e2ePeerRevision: 1, e2eAadVersion: 2,
      e2eFrameId: randomUUID(), e2eSenderDeviceId: "phone", e2eSequence: 1, e2eBridgeEpoch: "epoch" };
    for (const { path, encoding } of protectedFieldLocations(frame, "to-bridge")) {
      const v = frame[path[0]];
      frame[path[0]] = sealEnvelope(encoding === "json" ? JSON.stringify(v) : String(v), key, e2eAADv2(frame, path, "native"));
    }
    frame.e2eFrameProof = sealEnvelope("nexting-e2e-frame-proof:v2", key, e2eFrameProofAADv2(frame, "native"));
    return frame;
  }
  return { codec, seal };
}

test.each([true, false])("encrypted admission and native receipt round trip, create=%s", create => {
  const { codec, seal } = encryptedChannel();
  const { requestId, sessionId, ...rest } = approved;
  const request = create ? { ...rest, type: "cc_create_turn", provisionalSessionId: sessionId, intentId: requestId } : approved;
  const sealed = seal(request);
  expect(JSON.stringify(sealed)).not.toContain("expectedReservationId");
  expect(() => codec.decryptInbound({ ...sealed, dispatchId: "altered" })).toThrow();
  const decoded = codec.decryptInbound(sealed);
  expect(decoded).toMatchObject(request);
  const f = setup({ expectedAction: create ? "open_new" : "resume_hot", cancelled: true, activeGrant: grant });
  f.manager.handle(decoded as typeof request);
  expect(f.spawn).not.toHaveBeenCalled();
  expect(f.receipts[0]).toMatchObject({ transportStatus: "cancelled" });
  const frame = { type: "cc_event", kind: create ? "create_turn_receipt" : "send_receipt", sessionId, e2ePeerRevision: 1 };
  for (const payload of [f.receipts[0], { ...(create ? { intentId: requestId } : { requestId }), ok: true,
    operationId: "operation", dispatchId: "attempt", dispatchAdmittedSeq: 3, transportStatus: "acked",
    nativeAccountScopePresent: true, nativeAccountScope: "private", nativeComputerId: "machine", nativeEngine: "codex",
    nativeSessionId: sessionId, nativeTurnId: "turn", queueTicket: null, lateDeliveredAfterCancel: false,
    handoffAcceptance: { handoffId: "handoff", matterId: "matter", operationId: "operation", acknowledgedRevision: 2,
      acceptedAt: 55, acceptedBy: { accountScope: "private", computerId: "machine", engine: "codex", sessionId } } }]) {
    const wire = codec.encryptOutbound({ ...frame, payload });
    expect(JSON.stringify(wire)).not.toContain("private");
    expect(codec.decryptOutbound(wire)).toMatchObject({ payload });
  }
});

test("authenticated but malformed admission is rejected before dispatch", () => {
  const { codec, seal } = encryptedChannel();
  expect(() => codec.decryptInbound(seal({ ...approved, admissionPrecondition: {
    ...approved.admissionPrecondition, approvalGrant: { ...grant, extra: true },
  } }))).toThrow(/unclassified/);
});

test("encrypted create binds exactly one receipt to the adopted native session", async () => {
  const { codec, seal } = encryptedChannel();
  const { requestId, sessionId, ...rest } = message;
  const f = setup({ expectedAction: "open_new" });
  try {
    f.manager.handle(codec.decryptInbound(seal({ ...rest, type: "cc_create_turn",
      provisionalSessionId: sessionId, intentId: requestId, queueTicket: null })) as { type: string });
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith(message.content));
    f.adopt();
    f.ack();
    expect(f.receipts).toHaveLength(1);
    const wire = codec.encryptOutbound({ type: "cc_event", sessionId, e2ePeerRevision: 1,
      kind: "create_turn_receipt", payload: f.receipts[0] });
    expect(codec.decryptOutbound(wire)).toMatchObject({ payload: { intentId: requestId, transportStatus: "acked",
      nativeSessionId: "canonical", nativeTurnId: "actual", dispatchAdmittedSeq: 3 } });
  } finally { f.manager.stopAll(); }
});

test.each([false, true])("a missing durable consumer blocks native writes, create=%s", create => {
  const f = setup({ expectedAction: create ? "open_new" : "resume_hot" }, true, null);
  f.manager.handle(create ? { ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" } : { ...message });
  expect(f.receipts[0]).toMatchObject({ ok: false, transportStatus: "revoked", error: "missing_admission_consumer" });
  expect(f.spawn).not.toHaveBeenCalled();
});

test("independent managers atomically consume one durable attempt and grant", async () => {
  const dir = mkdtempSync(join(tmpdir(), "admission-"));
  const start = () => setup({ readOnly: false, touchScope: ["src"], activeGrant: grant }, true, createAdmissionConsumer(dir));
  const first = start(), second = start();
  try {
    for (const f of [first, second]) f.manager.handle({ ...approved });
    await vi.waitFor(() => expect([...first.receipts, ...second.receipts]).toMatchObject([{ transportStatus: "revoked" }]));
    expect([...first.write.mock.calls, ...second.write.mock.calls].filter(([text]) => text === "hello")).toHaveLength(1);
    const third = start();
    try {
      Object.assign(third.state, { dispatchAdmittedSeq: 4, dispatchId: "next", activeReservationId: "new" });
      third.manager.handle({ ...approved, dispatchAdmittedSeq: 4, dispatchId: "next",
        admissionPrecondition: { ...approved.admissionPrecondition, expectedReservationId: "new" } });
      await vi.waitFor(() => expect(third.receipts[0]?.transportStatus).toBe("revoked"));
      expect(third.write).not.toHaveBeenCalledWith("hello");
    } finally { third.manager.stopAll(); }
  } finally {
    first.manager.stopAll(); second.manager.stopAll(); rmSync(dir, { recursive: true, force: true });
  }
});

test("a cold native handshake leaves approval available for the next ready attempt", async () => {
  const sessionId = randomUUID();
  const consume = vi.fn(async () => true);
  const f = setup({ nativeSessionId: sessionId, readOnly: false, touchScope: ["src"], activeGrant: grant }, true, consume, true);
  const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).find(m => m.method === method);
  const reply = (method: string, result: object) => f.stdout.emit("data", JSON.stringify({ id: rpc(method).id, result }) + "\n");
  try {
    f.manager.handle({ ...approved, sessionId });
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("busy"));
    expect(rpc("turn/start")).toBeUndefined();
    expect(consume).not.toHaveBeenCalled();
    reply("initialize", { userAgent: "test" });
    reply("thread/resume", { thread: { id: sessionId, status: { type: "idle" }, turns: [] } });
    Object.assign(f.state, { dispatchId: "retry", dispatchAdmittedSeq: 4, activeReservationId: "fresh" });
    f.manager.handle({ ...approved, sessionId, dispatchId: "retry", dispatchAdmittedSeq: 4, requestId: "retry",
      admissionPrecondition: { ...approved.admissionPrecondition, expectedReservationId: "fresh" } });
    await vi.waitFor(() => expect(rpc("turn/start")).toBeDefined());
    expect(consume).toHaveBeenCalledOnce();
    f.stdout.emit("data", JSON.stringify({ id: 99999, result: { turn: { id: "stale" } } }) + "\n");
    f.stdout.emit("data", JSON.stringify({ method: "turn/started", params: { threadId: sessionId, turn: { id: "other" } } }) + "\n");
    expect(f.receipts).toHaveLength(1);
    reply("turn/start", { turn: { id: "matched" } });
    expect(f.receipts[1]).toMatchObject({ requestId: "retry", nativeTurnId: "matched", transportStatus: "acked" });
  } finally { f.manager.stopAll(); }
});

test("asynchronous durable rejection prevents physical dispatch", async () => {
  const f = setup({}, true, async () => false);
  try {
    f.manager.handle({ ...message });
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("revoked"));
    expect(f.write).not.toHaveBeenCalledWith("hello");
  } finally { f.manager.stopAll(); }
});

test("revocation while a shared admission transaction is pending wins before write", async () => {
  let release!: (result: boolean) => void;
  const transaction = new Promise<boolean>(resolve => { release = resolve; });
  const consume = vi.fn(() => transaction);
  const f = setup({}, true, consume);
  try {
    f.manager.handle({ ...message });
    await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
    Object.assign(f.state, { cancelled: true });
    release(true);
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("cancelled"));
    expect(f.write).not.toHaveBeenCalledWith("hello");
  } finally { f.manager.stopAll(); }
});

test("cold create waits for native thread adoption and writes exactly one turn", async () => {
  const consume = vi.fn(() => true), admitWrite = vi.fn(controlledGate);
  const f = setup({ expectedAction: "open_new", admitWrite }, true, consume, true);
  const sessionId = randomUUID();
  const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).filter(m => m.method === method);
  const reply = (method: string, result: object) => f.stdout.emit("data", JSON.stringify({ id: rpc(method)[0].id, result }) + "\n");
  try {
    f.manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.receipts).toHaveLength(0);
    expect(consume).not.toHaveBeenCalled();
    reply("initialize", { userAgent: "test" });
    expect(rpc("thread/start")[0].params.cwd).toBe(process.cwd());
    expect(rpc("turn/start")).toHaveLength(0);
    reply("thread/start", { thread: { id: sessionId, cwd: process.cwd(), status: { type: "idle" }, turns: [] } });
    await vi.waitFor(() => expect(rpc("turn/start")).toHaveLength(1));
    expect(consume).toHaveBeenCalledOnce();
    expect(admitWrite).toHaveBeenCalledOnce();
    reply("turn/start", { turn: { id: "turn" } });
    expect(f.receipts).toMatchObject([{ ok: true, intentId: "request", canonicalSessionId: sessionId,
      nativeSessionId: sessionId, nativeTurnId: "turn", transportStatus: "acked" }]);
  } finally { f.manager.stopAll(); }
});

test("an aborted create releases its provisional runner for a new attempt", async () => {
  const consume = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  const f = setup({ expectedAction: "open_new" }, true, consume);
  const create = { ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" };
  try {
    f.manager.handle(create);
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("revoked"));
    Object.assign(f.state, { dispatchId: "next", dispatchAdmittedSeq: 4 });
    f.manager.handle({ ...create, intentId: "next", dispatchId: "next", dispatchAdmittedSeq: 4 });
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith("hello"));
    expect(f.spawn).toHaveBeenCalledTimes(2);
  } finally { f.manager.stopAll(); }
});

test("a stale revision survives encrypted refusal readback", () => {
  const f = setup({ currentMatterRevision: 3 });
  f.manager.handle({ ...message });
  const { codec } = encryptedChannel();
  const wire = codec.encryptOutbound({ type: "cc_event", sessionId: "native", kind: "send_receipt",
    e2ePeerRevision: 1, payload: f.receipts[0] });
  expect(codec.decryptOutbound(wire)).toMatchObject({ payload: { transportStatus: "revoked", detail: "matter_revision_stale" } });
});

test.each([false, true])("a gate skipping live checks cannot write even when it returns %s", async result => {
  const admitWrite = vi.fn(() => result);
  const f = setup({ admitWrite });
  try {
    f.manager.handle({ ...message });
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("revoked"));
    expect(admitWrite).toHaveBeenCalledOnce();
    expect(f.write).not.toHaveBeenCalledWith("hello");
  } finally { f.manager.stopAll(); }
});

test.each([true, false])("encrypted account-change refusal at write, create=%s", async create => {
  const f = setup({ expectedAction: create ? "open_new" : "resume_hot", admitWrite: check => {
    Object.assign(f.state, { currentAccountScope: "other" });
    return check?.() ?? false;
  } });
  const { sessionId, requestId, ...rest } = message;
  try {
    f.manager.handle(create ? { ...rest, type: "cc_create_turn", provisionalSessionId: sessionId,
      intentId: requestId } : { ...message });
    await vi.waitFor(() => expect(f.receipts[0]?.error).toBe("admission_changed"));
    expect(f.write).not.toHaveBeenCalledWith(message.content);
    const { codec } = encryptedChannel();
    const wire = codec.encryptOutbound({ type: "cc_event", sessionId, e2ePeerRevision: 1,
      kind: create ? "create_turn_receipt" : "send_receipt", payload: f.receipts[0] });
    expect(codec.decryptOutbound(wire)).toMatchObject({ payload: { ok: false, error: "admission_changed",
      detail: "admission_changed", transportStatus: "revoked" } });
  } finally { f.manager.stopAll(); }
});

for (const create of [true, false]) {
  const request = () => create ? { ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" } : { ...message };
  test("reject a changed trusted digest at commit, create=" + create, async () => {
    const f = setup({ expectedAction: create ? "open_new" : "resume_hot", admitWrite: (check, rollback, register) => {
      const ok = controlledGate(check, rollback, register);
      Object.assign(f.state, { expectedPromptSha256: "0".repeat(64) });
      return ok;
    } });
    try {
      f.manager.handle(request());
      await vi.waitFor(() => expect(f.receipts[0]?.error).toBe("admission_changed"));
      expect(f.write).not.toHaveBeenCalledWith(message.content);
    } finally { f.manager.stopAll(); }
  });
  test("freeze trusted identity across preparation, create=" + create, async () => {
    const f = setup({ expectedAction: create ? "open_new" : "resume_hot", currentAccountScope: "first" });
    try {
      f.manager.handle(request());
      Object.assign(f.state, { currentAccountScope: "second" });
      await new Promise(resolve => setImmediate(resolve));
      expect(f.write).not.toHaveBeenCalledWith("hello");
      expect(f.receipts[0]?.error).toBe("admission_changed");
    } finally { f.manager.stopAll(); }
  });
  test("original frame expires during consumption, create=" + create, async () => {
    let current = true;
    const consume = vi.fn(async () => { current = false; return true; });
    const f = setup({ expectedAction: create ? "open_new" : "resume_hot" }, true, consume);
    try {
      f.manager.handle(bindNetworkExecutionFence(request(), () => current));
      await new Promise(resolve => setImmediate(resolve));
      expect(consume).toHaveBeenCalledOnce();
      expect(f.write).not.toHaveBeenCalledWith("hello");
    } finally { f.manager.stopAll(); }
  });
}

test.each(["ready", "follow", "allowed", "unsupported"])("Desktop checks authorization at IPC time, %s", async stage => {
  const sessionId = randomUUID();
  const request = vi.fn(async (..._args: unknown[]) => ({ resultType: "success" }));
  const f = setup({ nativeSessionId: sessionId });
  const ensureReady = vi.fn(async () => {
    await Promise.resolve();
    if (stage === "ready") Object.assign(f.state, { cancelled: true });
  });
  const driver = createDesktopDriver({ env: {}, run: vi.fn(), ensureReady, client: {
    isReady: () => true, connectionEpoch: () => 1, ownerOf: () => "owner", request,
    broadcast: () => { if (stage === "follow") Object.assign(f.state, { cancelled: true }); },
    onBroadcast: vi.fn(),
  } });
  const consumeAdmission = vi.fn(() => true);
  const manager = createAttachManager({ engine: "codex", canForward: id => id === sessionId, adapterFactory: () => createCodexDesktopAdapter(),
    spawn: () => createCodexDesktopChild({ cwd: process.cwd(),
      driver: stage === "unsupported" ? { ...driver, submitTurnGuarded: undefined } :
        stage === "follow" ? { ...driver, followThread: undefined } : driver }),
    consumeAdmission, getTrustedAdmissionState: () => f.state, send: raw => {
      const frame = raw as { kind: string; payload: Record<string, unknown> };
      if (frame.kind === "send_receipt") f.receipts.push(frame.payload);
    } });
  try {
    manager.handle({ ...message, sessionId });
    await new Promise(resolve => setImmediate(resolve));
    if (stage !== "unsupported") expect(ensureReady).toHaveBeenCalled();
    else {
      expect(consumeAdmission).not.toHaveBeenCalled();
      expect(f.receipts).toMatchObject([{ ok: false, operationId: "operation", dispatchId: "attempt" }]);
    }
    expect(request.mock.calls.filter(([method]) => method === "thread-follower-start-turn")).toHaveLength(stage === "allowed" ? 1 : 0);
  } finally { manager.stopAll(); f.manager.stopAll(); }
});

test.each(["stale", "notification", "thread", "token", "missing"])("controlled native pair ignores %s evidence", async kind => {
  const agents = [setup({ expectedAction: "open_new" }, true, () => true, true), setup({ expectedAction: "open_new" }, true, () => true, true)];
  const thread = randomUUID();
  try {
    await Promise.all(agents.map(async (f, i) => {
      f.manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" + i });
      const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).find(m => m.method === method);
      const emit = (frame: object) => f.stdout.emit("data", JSON.stringify(frame) + "\n");
      emit({ id: rpc("initialize").id, result: { userAgent: "test" } });
      emit({ id: rpc("thread/start").id, result: { thread: { id: thread, cwd: process.cwd(), status: { type: "idle" }, turns: [] } } });
      await vi.waitFor(() => expect(rpc("turn/start")).toBeDefined());
      const { id, params } = rpc("turn/start");
      expect(params.threadId).toBe(thread);
      expect(params.clientUserMessageId).toBe("request" + i);
      const turn = { id: "foreign", threadId: thread };
      if (kind === "notification" || kind === "missing")
        emit({ method: "turn/started", params: { threadId: thread, turn } });
      if (kind === "stale") emit({ id: 99999, result: { turn } });
      if (kind === "thread") emit({ id, result: { turn: { ...turn, threadId: "other" } } });
      if (kind === "token") emit({ id, result: { turn: { ...turn, clientUserMessageId: "request" + (1 - i) } } });
      if (kind === "missing") emit({ id, result: { turn: {} } });
      expect(f.receipts).toHaveLength(0);
      emit({ id, result: { turn: { id: "own" + i } } });
      expect(f.receipts).toMatchObject([{ nativeTurnId: "own" + i, intentId: "request" + i, transportStatus: "acked" }]);
    }));
  } finally { agents.forEach(f => f.manager.stopAll()); }
});

test.each(["missing", "outside", "no-root"])("controlled create refuses %s cwd before native handshake", async kind => {
  const f = setup({ expectedAction: "open_new", ...(kind === "no-root" ? { workspaceDir: undefined } : {}) }, true, () => true, true);
  try {
    f.manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request",
      cwd: kind === "missing" ? join(process.cwd(), randomUUID()) : kind === "outside" ? tmpdir() : process.cwd() });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.write).not.toHaveBeenCalled();
    expect(f.receipts[0]).toMatchObject({ ok: false, transportStatus: "revoked" });
  } finally { f.manager.stopAll(); }
});

test("workspace replacement during initialization cannot redirect thread creation", async () => {
  const workspaceDir = mkdtempSync(join(tmpdir(), "workspace-"));
  const cwd = join(workspaceDir, "project");
  mkdirSync(cwd);
  const f = setup({ expectedAction: "open_new", workspaceDir }, true, () => true, true);
  try {
    f.manager.handle({ ...message, cwd, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    await new Promise(resolve => setImmediate(resolve));
    const init = JSON.parse(f.write.mock.calls[0][0]);
    expect(init.method).toBe("initialize");
    rmSync(cwd, { recursive: true });
    symlinkSync(tmpdir(), cwd, "dir");
    f.stdout.emit("data", JSON.stringify({ id: init.id, result: { userAgent: "test" } }) + "\n");
    await new Promise(resolve => setImmediate(resolve));
    expect(f.write).toHaveBeenCalledTimes(1);
    expect(f.receipts[0]?.ok).toBe(false);
  } finally {
    f.manager.stopAll();
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test("daemon guarded writes never buffer or write after socket drift", async () => {
  const socket = Object.assign(new EventEmitter(), { readyState: 0, send: vi.fn() });
  vi.resetModules();
  vi.doMock("ws", () => ({ default: class {
    static OPEN = 1;
    constructor() { return socket; }
  } }));
  try {
    const { createCodexManagedSocketChild } = await import("../../src/codex-daemon-transport.js");
    const child = createCodexManagedSocketChild("unused");
    const send = child.stdin.writeGuarded!;
    const guard = vi.fn(() => true);
    expect(await send("pending", guard)).toBe(false);
    expect(guard).not.toHaveBeenCalled();
    socket.readyState = 1;
    socket.emit("open");
    expect(await send("revoked", () => false)).toBe(false);
    expect(await send("closing", () => { socket.readyState = 2; return true; })).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
    socket.readyState = 1;
    expect(await send("allowed", guard)).toBe(true);
    expect(socket.send.mock.calls).toEqual([["allowed"]]);
  } finally { vi.doUnmock("ws"); }
});

test.each([false, true])("a prior normal send cannot supply a controlled receipt, completed=%s", async completed => {
  const sessionId = randomUUID();
  const consume = vi.fn(() => true);
  const f = setup({ nativeSessionId: sessionId }, true, consume, true);
  const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).find(m => m.method === method);
  const reply = (method: string, result: object) => f.stdout.emit("data", JSON.stringify({ id: rpc(method).id, result }) + "\n");
  try {
    f.manager.handle({ type: "cc_send", sessionId, requestId: "request", cwd: process.cwd(), content: "normal" });
    await new Promise(resolve => setImmediate(resolve));
    reply("initialize", { userAgent: "test" });
    reply("thread/resume", { thread: { id: sessionId, status: { type: "idle" }, turns: [] } });
    await vi.waitFor(() => expect(rpc("turn/start")).toBeDefined());
    if (completed) reply("turn/start", { turn: { id: "prior" } });
    f.manager.handle({ ...message, sessionId });
    if (!completed) reply("turn/start", { turn: { id: "prior" } });
    expect(consume).not.toHaveBeenCalled();
    expect(f.receipts.filter(e => e.operationId === "operation")).toMatchObject([
      { ok: false, error: "request_in_flight", nativeTurnId: null },
    ]);
    expect(f.receipts.some(e => e.ok === true && !e.operationId)).toBe(true);
  } finally { f.manager.stopAll(); }
});

test.each(["outside", "missing", "different"])("native creation refuses %s returned cwd", async kind => {
  const consume = vi.fn(() => true);
  const f = setup({ expectedAction: "open_new" }, true, consume, true);
  const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).find(m => m.method === method);
  const reply = (method: string, result: object) => f.stdout.emit("data", JSON.stringify({ id: rpc(method).id, result }) + "\n");
  try {
    f.manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    await new Promise(resolve => setImmediate(resolve));
    reply("initialize", { userAgent: "test" });
    const cwd = kind === "outside" ? tmpdir() : kind === "different" ? join(process.cwd(), "src") : undefined;
    reply("thread/start", { thread: { id: randomUUID(), cwd, status: { type: "idle" }, turns: [] } });
    await new Promise(resolve => setImmediate(resolve));
    expect(rpc("turn/start")).toBeUndefined();
    expect(consume).not.toHaveBeenCalled();
    expect(f.receipts[0]?.ok).toBe(false);
    expect(f.receipts[0]?.canonicalSessionId).toBeUndefined();
  } finally { f.manager.stopAll(); }
});

test("a changing Claude registry never redirects controlled sends to interactive injection", async () => {
  const f = setup();
  const liveHarness = vi.fn<NonNullable<AttachManagerDeps["liveHarness"]>>(() => ({ pid: 42 })).mockReturnValueOnce(null);
  const injectLiveTui = vi.fn(async () => true);
  const manager = createAttachManager({ engine: "claude", spawn: f.spawn, allowRemoteAttach: false,
    send: vi.fn(), getTrustedAdmissionState: f.readState, consumeAdmission: () => true, liveHarness, injectLiveTui });
  try {
    manager.handle({ ...message });
    await new Promise(resolve => setImmediate(resolve));
    expect(injectLiveTui).not.toHaveBeenCalled();
    expect(liveHarness).toHaveBeenCalledOnce();
  } finally { manager.stopAll(); f.manager.stopAll(); }
});

test.each([false, true])("tampered prompt fails before native delivery, create=%s", create => {
  const consume = vi.fn(() => true);
  const f = setup({ expectedAction: create ? "open_new" : "resume_hot" }, true, consume);
  const frame = { ...message, content: "changed" };
  f.manager.handle(create ? { ...frame, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" } : frame);
  expect(f.spawn).not.toHaveBeenCalled();
  expect(consume).not.toHaveBeenCalled();
  expect(f.receipts).toMatchObject([{ ok: false, transportStatus: "revoked" }]);
});

test.each(["cancelled", "revoked"])("controlled create cannot heal after %s at initialization", async status => {
  const f = setup({ expectedAction: "open_new" }, true, () => true, true);
  try {
    f.manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    await new Promise(resolve => setImmediate(resolve));
    const init = JSON.parse(f.write.mock.calls[0][0]);
    Object.assign(f.state, status === "cancelled" ? { cancelled: true } : { currentAuthorizationRevision: 99 });
    f.stdout.emit("data", JSON.stringify({ id: init.id, result: { userAgent: "test" } }) + "\n");
    await new Promise(resolve => setImmediate(resolve));
    expect(f.healMuteManagedDaemon).not.toHaveBeenCalled();
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.receipts).toMatchObject([{ intentId: "request", transportStatus: status }]);
    expect(f.write.mock.calls.map(([line]) => JSON.parse(line).method)).toEqual(["initialize"]);
  } finally { f.manager.stopAll(); }
});

test("controlled send cannot fall back to an unguarded runner after revocation", async () => {
  const f = setup({}, true, () => false);
  try {
    f.manager.handle({ ...message });
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("revoked"));
    f.missDesktop();
    await new Promise(resolve => setImmediate(resolve));
    expect(f.readState).toHaveBeenCalled();
    expect(f.spawn).toHaveBeenCalledOnce();
    expect(f.write).not.toHaveBeenCalledWith(message.content);
    expect(f.receipts).toHaveLength(1);
  } finally { f.manager.stopAll(); }
});

test.each(["open_new", "resume_hot", "resume_cold"] as const)("admission rejects action substitution for %s", expectedAction => {
  const consume = vi.fn(() => true);
  const f = setup({ expectedAction }, true, consume);
  try {
    f.manager.handle(expectedAction === "open_new" ? { ...message } :
      { ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
    expect(f.receipts).toMatchObject([{ ok: false, transportStatus: "revoked", error: "invalid_admission" }]);
  } finally { f.manager.stopAll(); }
});

test.each(["queued", "safeToRetry"])("ordinary Codex synchronous %s receipt resolves the request before retry", async mode => {
  const adapter = createCodexDesktopAdapter();
  let emit!: Parameters<NonNullable<typeof adapter.setEventSink>>[0];
  const receipts: Record<string, unknown>[] = [];
  const encode = vi.fn((_text: unknown, requestId?: string) => {
    const payload = mode === "queued" ? { requestId, ok: true, queued: true } :
      { requestId, ok: false, error: "attachment_unavailable", safeToRetry: true };
    emit({ type: "event", kind: "send_receipt", payload });
    return "";
  });
  const manager = createAttachManager({ engine: "codex", ownership: { owns: id => id === "native", created() {} },
    spawn: () => ({ stdin: { write() {} }, stdout: new EventEmitter(), on() {}, kill() {} }),
    adapterFactory: () => ({ ...adapter, setEventSink(sink) { emit = sink; }, encodeUserTurn: encode }),
    send(raw) {
      const frame = raw as { kind: string; payload: Record<string, unknown> };
      if (frame.kind === "send_receipt") receipts.push(frame.payload);
    } });
  const request = { type: "cc_send", sessionId: "native", requestId: "ordinary", content: "hello", cwd: process.cwd() };
  try {
    manager.handle({ ...request });
    await vi.waitFor(() => expect(receipts).toHaveLength(1));
    manager.handle({ ...request });
    await vi.waitFor(() => expect(receipts).toHaveLength(2));
    expect(receipts[1]).toMatchObject(mode === "queued" ? { ok: true, duplicate: true } : { ok: false, safeToRetry: true });
    expect(encode).toHaveBeenCalledTimes(mode === "queued" ? 1 : 2);
  } finally { manager.stopAll(); }
});

test.each(["false", "throw", "plain", "create"])("unwritten controlled %s reports one failure and rolls back", async mode => {
  const rollback = vi.fn();
  const f = setup({ expectedAction: mode === "create" ? "open_new" : "resume_hot", admitWrite: (check, undo, commit) => {
    undo?.(rollback);
    return controlledGate(check, undo, commit);
  } });
  const child = f.spawn();
  if (mode === "plain") f.write.mockImplementation(line => { if (line === "hello") throw new Error("write failed"); });
  else Object.assign(child.stdin, { writeGuarded: async (_line: string, guard: () => boolean) => {
    if (guard() && mode === "throw") throw new Error("write failed");
    return false;
  } });
  f.spawn.mockReturnValue(child);
  try {
    f.manager.handle(mode === "create" ? { ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" } : { ...message });
    await new Promise(resolve => setImmediate(resolve));
    expect(rollback).toHaveBeenCalledOnce();
    expect(f.receipts).toMatchObject([{ ok: false, transportStatus: "target_unavailable", operationId: "operation", dispatchId: "attempt" }]);
    const { codec } = encryptedChannel();
    const wire = codec.encryptOutbound({ type: "cc_event", sessionId: "native", e2ePeerRevision: 1,
      kind: mode === "create" ? "create_turn_receipt" : "send_receipt", payload: f.receipts[0] });
    expect(codec.decryptOutbound(wire)).toMatchObject({ payload: { ok: false, error: "controlled_write_failed",
      operationId: "operation", dispatchId: "attempt", transportStatus: "target_unavailable" } });
  } finally { f.manager.stopAll(); }
});

for (const create of [false, true]) for (const end of ["exit", "stopAll"]) {
  test.each(["before", "consume", "written"])("controlled runner " + end + " settles once, create=" + create + ", stage=%s", async stage => {
    let resolve!: (value: boolean) => void;
    const pending = new Promise<boolean>(done => { resolve = done; });
    const consume = vi.fn(() => stage === "consume" ? pending : true);
    const f = setup({ expectedAction: create ? "open_new" : "resume_hot" }, true, consume);
    try {
      f.manager.handle(create ? { ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" } : { ...message });
      if (stage !== "before") await vi.waitFor(() => expect(consume).toHaveBeenCalledOnce());
      if (end === "exit") f.events.emit("exit", 1, null);
      else f.manager.stopAll();
      resolve(true);
      await new Promise(done => setImmediate(done));
      expect(f.write.mock.calls.filter(([line]) => line === "hello")).toHaveLength(stage === "written" ? 1 : 0);
      expect(f.receipts).toMatchObject([{ ok: false, operationId: "operation", dispatchId: "attempt",
        transportStatus: stage === "written" ? "uncertain" : "target_unavailable" }]);
      const { codec } = encryptedChannel();
      const wire = codec.encryptOutbound({ type: "cc_event", sessionId: "native", e2ePeerRevision: 1,
        kind: create ? "create_turn_receipt" : "send_receipt", payload: f.receipts[0] });
      expect(codec.decryptOutbound(wire)).toMatchObject({ payload: { ok: false, dispatchId: "attempt" } });
    } finally { resolve(true); f.manager.stopAll(); }
  });
}

test("a closing managed socket refuses admission before consuming it", async () => {
  const socket = Object.assign(new EventEmitter(), { readyState: 2, send: vi.fn(), terminate: vi.fn() });
  vi.resetModules();
  vi.doMock("ws", () => ({ default: class {
    static OPEN = 1;
    static CLOSING = 2;
    constructor() { return socket; }
  } }));
  const consumeAdmission = vi.fn(() => true);
  const f = setup();
  try {
    const { createCodexManagedSocketChild } = await import("../../src/codex-daemon-transport.js");
    const manager = createAttachManager({ engine: "codex", ownership: { owns: id => id === "native", created() {} }, spawn: () => createCodexManagedSocketChild("unused"),
      adapterFactory: () => ({ ...createCodexDesktopAdapter(), encodeUserTurn: text => text }),
      getTrustedAdmissionState: f.readState, consumeAdmission, send: raw => {
        const event = raw as { kind: string; payload: Record<string, unknown> };
        if (event.kind === "send_receipt") f.receipts.push(event.payload);
      } });
    try {
      manager.handle({ ...message });
      await new Promise(done => setImmediate(done));
      expect(socket.send).not.toHaveBeenCalled();
      expect(consumeAdmission).not.toHaveBeenCalled();
      expect(f.receipts).toMatchObject([{ ok: false, transportStatus: "target_unavailable" }]);
    } finally { manager.stopAll(); }
  } finally { vi.doUnmock("ws"); f.manager.stopAll(); }
});

test.each(["ENOENT", "EACCES", "ENOEXEC"])("controlled launch failure round-trips through encryption: %s", async code => {
  const f = setup();
  try {
    f.manager.handle({ ...message });
    f.events.emit("error", Object.assign(new Error("spawn"), { code }));
    await new Promise(done => setImmediate(done));
    expect(f.receipts).toHaveLength(1);
    const { codec } = encryptedChannel();
    const wire = codec.encryptOutbound({ type: "cc_event", sessionId: "native", kind: "send_receipt",
      e2ePeerRevision: 1, payload: f.receipts[0] });
    expect(codec.decryptOutbound(wire)).toMatchObject({ payload: { ok: false, operationId: "operation", dispatchId: "attempt" } });
    expect(f.write).not.toHaveBeenCalledWith("hello");
  } finally { f.manager.stopAll(); }
});

test.each([false, true])("lease invalidation settles controlled admission once, create=%s", async create => {
  let current = true, release!: () => void;
  const lease = new Promise<void>(done => { release = done; });
  const consume = vi.fn(() => true);
  const f = setup({ expectedAction: create ? "open_new" : "resume_hot" }, true, consume, false, () => lease);
  try {
    f.manager.handle(bindNetworkExecutionFence(create ? { ...message, type: "cc_create_turn",
      provisionalSessionId: "native", intentId: "request" } : { ...message }, () => current));
    current = false;
    release();
    await new Promise(done => setImmediate(done));
    expect(consume).not.toHaveBeenCalled();
    expect(f.receipts).toMatchObject([{ ok: false, error: "controlled_write_failed", operationId: "operation", dispatchId: "attempt" }]);
    f.manager.stopAll();
    expect(f.receipts).toHaveLength(1);
  } finally { release(); f.manager.stopAll(); }
});

test.each(["stopRemote", "stopAll", "exit", "foreignError", "watchdog"])("late native ACK after %s cannot produce a second receipt", async end => {
  const sessionId = randomUUID();
  const f = setup({ nativeSessionId: sessionId }, true, () => true, true);
  const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).find(m => m.method === method);
  const reply = (method: string, result: object) => f.stdout.emit("data", JSON.stringify({ id: rpc(method).id, result }) + "\n");
  try {
    f.manager.handle({ ...message, sessionId });
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("busy"));
    f.receipts.length = 0;
    reply("initialize", { userAgent: "test" });
    reply("thread/resume", { thread: { id: sessionId, status: { type: "idle" }, turns: [] } });
    if (end === "watchdog") vi.useFakeTimers();
    Object.assign(f.state, { dispatchId: "retry", dispatchAdmittedSeq: 4, activeReservationId: "fresh" });
    f.manager.handle({ ...message, sessionId, dispatchId: "retry", dispatchAdmittedSeq: 4, requestId: "retry",
      admissionPrecondition: { ...message.admissionPrecondition, expectedReservationId: "fresh" } });
    await vi.waitFor(() => expect(rpc("turn/start")).toBeDefined());
    if (end === "foreignError") {
      f.stdout.emit("data", JSON.stringify({ id: 999999, error: { message: "unrelated" } }) + "\n");
      expect(f.receipts).toHaveLength(0);
      reply("turn/start", { turn: { id: "matched" } });
      expect(f.receipts).toMatchObject([{ operationId: "operation", transportStatus: "acked" }]);
      return;
    }
    if (end === "exit") f.events.emit("exit", 1, null);
    else if (end === "stopAll") f.manager.stopAll();
    else f.manager.stopRemote();
    if (end === "watchdog") {
      await vi.advanceTimersByTimeAsync(16000);
      expect(f.errors).toHaveLength(0);
    }
    reply("turn/start", { turn: { id: "late" } });
    expect(f.receipts).toMatchObject([{ operationId: "operation", transportStatus: "uncertain", ok: false }]);
  } finally { f.manager.stopAll(); vi.useRealTimers(); }
});

test("synchronous create spawn failure immediately closes admission", () => {
  const f = setup({ expectedAction: "open_new" });
  f.spawn.mockImplementationOnce(() => { throw Object.assign(new Error("spawn"), { code: "EAGAIN" }); });
  try {
    f.manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    expect(f.receipts).toMatchObject([{ operationId: "operation", intentId: "request", transportStatus: "target_unavailable" }]);
    f.manager.stopRemote();
  } finally { f.manager.stopAll(); }
  expect(f.receipts).toHaveLength(1);
});

test("Claude controlled creation without native acknowledgement refuses before launch", () => {
  const f = setup({ expectedAction: "open_new" });
  const receipts: unknown[] = [];
  const consumeAdmission = vi.fn(() => true);
  const manager = createAttachManager({ engine: "claude", spawn: f.spawn, getTrustedAdmissionState: f.readState,
    consumeAdmission, send(raw) {
      const frame = raw as { kind: string; payload: unknown };
      if (frame.kind === "create_turn_receipt") receipts.push(frame.payload);
    } });
  try {
    manager.handle({ ...message, type: "cc_create_turn", provisionalSessionId: "native", intentId: "request" });
    expect(f.spawn).not.toHaveBeenCalled();
    expect(consumeAdmission).not.toHaveBeenCalled();
    expect(receipts).toMatchObject([{ operationId: "operation", intentId: "request", transportStatus: "target_unavailable",
      error: "controlled_write_failed" }]);
  } finally { manager.stopAll(); f.manager.stopAll(); }
});

test.each(["exit", "remote", "all", "pending"])("stopped session accepts another controlled request: %s", async end => {
  const f = setup();
  try {
    f.manager.handle({ ...message });
    await vi.waitFor(() => expect(f.write).toHaveBeenCalledWith("hello"));
    if (end !== "pending") {
      f.ack();
      f.running();
      expect(f.manager.runningIds()).toContain("native");
    }
    if (end === "exit") f.events.emit("exit", 0, null);
    else if (end === "remote") f.manager.stopRemote();
    else f.manager.stopAll();
    expect(f.manager.runningIds()).toHaveLength(0);
    Object.assign(f.state, { dispatchId: "new", dispatchAdmittedSeq: 4, activeReservationId: "next" });
    f.manager.handle({ ...message, requestId: "another", dispatchId: "new", dispatchAdmittedSeq: 4,
      admissionPrecondition: { ...message.admissionPrecondition, expectedReservationId: "next" } });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.spawn).toHaveBeenCalledTimes(2);
    expect(f.write.mock.calls.filter(([line]) => line === "hello")).toHaveLength(2);
  } finally { f.manager.stopAll(); }
});

test("controlled auto-attach handles synchronous spawn failure exactly once", () => {
  const f = setup();
  f.spawn.mockImplementationOnce(() => { throw Object.assign(new Error("spawn"), { code: "EAGAIN" }); });
  try {
    expect(() => f.manager.handle({ ...message })).not.toThrow();
    expect(f.receipts).toMatchObject([{ operationId: "operation", requestId: "request", error: "controlled_write_failed",
      transportStatus: "target_unavailable" }]);
  } finally { f.manager.stopAll(); }
  expect(f.receipts).toHaveLength(1);
});

test.each(["timeout", "handshake"])("disposed buffered send ignores late %s", async stage => {
  const sessionId = randomUUID();
  const f = setup({ nativeSessionId: sessionId }, true, () => true, true);
  const rpc = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).find(m => m.method === method);
  const reply = (method: string, result: object) => f.stdout.emit("data", JSON.stringify({ id: rpc(method).id, result }) + "\n");
  vi.useFakeTimers();
  try {
    f.manager.handle({ type: "cc_send", sessionId, requestId: "normal", cwd: process.cwd(), content: "normal" });
    await vi.advanceTimersByTimeAsync(1);
    reply("initialize", { userAgent: "test" });
    expect(rpc("thread/resume")).toBeDefined();
    f.manager.stopAll();
    if (stage === "handshake") reply("thread/resume", { thread: { id: sessionId, status: { type: "idle" }, turns: [] } });
    await vi.advanceTimersByTimeAsync(61000);
    expect(rpc("turn/start")).toBeUndefined();
    expect(f.receipts).toHaveLength(0);
    expect(f.errors).toHaveLength(0);
  } finally { f.manager.stopAll(); vi.useRealTimers(); }
});

test.each(["foreign-error", "completed", "failed", "other-turn"])("controlled turn lifecycle around ACK: %s", async stage => {
  const sessionId = randomUUID();
  const f = setup({ nativeSessionId: sessionId }, true, () => true, true);
  const calls = (method: string) => f.write.mock.calls.map(([raw]) => JSON.parse(raw)).filter(m => m.method === method);
  const emit = (frame: object) => f.stdout.emit("data", JSON.stringify(frame) + "\n");
  const reply = (method: string, result: object) => emit({ id: calls(method)[0].id, result });
  const send = (seq: number) => {
    const dispatchId = "dispatch" + seq, activeReservationId = "hold" + seq;
    Object.assign(f.state, { dispatchId, dispatchAdmittedSeq: seq, activeReservationId });
    f.manager.handle({ ...message, sessionId, requestId: "request" + seq, dispatchId, dispatchAdmittedSeq: seq,
      admissionPrecondition: { ...message.admissionPrecondition, expectedReservationId: activeReservationId } });
  };
  try {
    send(3);
    await vi.waitFor(() => expect(f.receipts[0]?.transportStatus).toBe("busy"));
    reply("initialize", { userAgent: "test" });
    reply("thread/resume", { thread: { id: sessionId, status: { type: "idle" }, turns: [] } });
    send(4);
    await vi.waitFor(() => expect(calls("turn/start")).toHaveLength(1));
    if (stage !== "foreign-error") {
      const turnId = stage === "other-turn" ? "other" : "own";
      const params = { threadId: sessionId, turnId, turn: { id: turnId } };
      emit({ method: "turn/started", params });
      emit({ method: stage === "failed" ? "turn/failed" : "turn/completed", params });
      expect(f.receipts).toHaveLength(1);
    }
    reply("turn/start", { turn: { id: "own" } });
    expect(f.receipts[1]).toMatchObject({ transportStatus: "acked", nativeTurnId: "own" });
    reply("turn/start", { turn: { id: "own" } }); // Duplicate ACK must not reopen a terminal turn.
    if (stage === "foreign-error") emit({ id: 999999, error: { message: "unrelated" } });
    send(5);
    await new Promise(resolve => setImmediate(resolve));
    const completed = stage === "completed" || stage === "failed";
    expect(calls("turn/start")).toHaveLength(completed ? 2 : 1);
    if (completed) expect(f.manager.runningIds()).toHaveLength(0);
    else expect(f.receipts[2]?.transportStatus).toBe("busy");
  } finally { f.manager.stopAll(); }
});

const rpcSession = randomUUID();
function rpcAdapter(probe?: () => Promise<"running" | "idle">, onSet?: (status:string) => void, accountFollower?: CodexAccountFollower) {
  const adapter = createCodexAdapter({ accountFollower, externalRuntimeProbe: probe, externalProbeIntervalMs: 10,
    asyncQuestionStore: { get: () => undefined, set(_, status) { onSet?.(status); }, reopen() {} } });
  const sink = vi.fn(), write = vi.fn((line: string) => JSON.parse(line));
  const io = { write };
  adapter.setEventSink!(sink);
  const rpc = (method: string) => write.mock.results.map(r => r.value).find(r => r.method === method);
  const receive = (frame: object) => adapter.translate(frame, io);
  adapter.start(io, rpcSession);
  receive({ id: rpc("initialize").id, result: { userAgent: "test" } });
  if (accountFollower) {
    receive({ id: rpc("account/login/start").id, result: { type: "chatgptAuthTokens" } });
    receive({ id: rpc("account/read").id, result: { account: { type: "chatgpt" } } });
  }
  const ready = () => receive({ id: rpc("thread/resume").id, result: { thread: { id: rpcSession, status: { type: "idle" }, turns: [] } } });
  return { adapter, sink, io, receive, rpc, ready };
}

test("foreign RPC error preserves buffered send during resume", () => {
  const f = rpcAdapter();
  try {
    expect(f.adapter.encodeUserTurn("buffer", "request")).toBe("");
    expect(f.receive({ id: 99999, error: { message: "other" } })).toEqual([]);
    f.ready();
    expect(f.rpc("turn/start")).toBeDefined();
    expect(f.sink.mock.calls.some(([e]) => e.kind === "send_receipt")).toBe(false);
  } finally { f.adapter.dispose!(); }
});

test.each(["timeout", "discard", "failure"])("retired turn RPC never acknowledges a retry: %s", async stage => {
  vi.useFakeTimers();
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("controlled", "old", true));
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turn: { id: "old-turn" } } });
    if (stage === "timeout") await vi.advanceTimersByTimeAsync(15001);
    if (stage === "discard") f.adapter.discardUnwrittenTurn!("old");
    if (stage === "failure") f.receive({ id, error: { message: "failed" } });
    const retry = JSON.parse(f.adapter.encodeUserTurn("normal", "next"));
    const receipts = () => f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "next");
    f.receive({ id, result: { turn: { id: "old-turn" } } });
    expect(receipts()).toHaveLength(0);
    f.receive({ id: retry.id, result: { turn: { id: "new-turn" } } });
    expect(receipts()[0]?.[0].payload).toMatchObject({ ok: true, turnId: "new-turn" });
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test.each(["resume", "watch", "restart"])("disposed probe cannot restart polling: %s", async stage => {
  vi.useFakeTimers();
  let resolve!: (value: "running") => void;
  const pending = new Promise<"running">(done => { resolve = done; });
  const probe = vi.fn<() => Promise<"running">>().mockReturnValueOnce(pending).mockReturnValue(new Promise(() => {}));
  if (stage === "watch") probe.mockReset().mockResolvedValueOnce("running").mockReturnValue(pending);
  const f = rpcAdapter(probe);
  try {
    if (stage === "watch") await vi.advanceTimersByTimeAsync(100);
    expect(probe).toHaveBeenCalledTimes(stage === "watch" ? 2 : 1);
    f.adapter.dispose!();
    if (stage === "restart") f.adapter.start(f.io, rpcSession);
    f.sink.mockClear();
    probe.mockClear();
    resolve("running");
    await vi.advanceTimersByTimeAsync(100);
    expect(f.sink).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test("dispose settles a pending goal without leaving a timer", async () => {
  vi.useFakeTimers();
  const f = rpcAdapter();
  try {
    f.ready();
    const goal = { threadId: rpcSession, objective: "test", status: "active", tokenBudget: null, tokensUsed: 0,
      timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
    f.receive({ id: f.rpc("thread/goal/get").id, result: { goal } });
    const command = f.adapter.goalCommand!("pause", { expectedUpdatedAt: 1 });
    if (!("pending" in command)) throw new Error("expected pending goal");
    f.adapter.dispose!();
    expect(vi.getTimerCount()).toBe(0);
    await expect(command.pending).resolves.toMatchObject({ status: "unconfirmed" });
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test.each([false, true])("dispose settles an async answer once, already timed out=%s", async timedOut => {
  vi.useFakeTimers();
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    const wire = f.adapter.encodeAnswer(control.controlRequestId, { answers: { question: { answers: ["yes"] } } }, "answer");
    expect(JSON.parse(wire).method).toBe("turn/steer");
    if (timedOut) await vi.advanceTimersByTimeAsync(15001);
    f.adapter.dispose!();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(15001);
    const receipts = f.sink.mock.calls.filter(([e]) => e.kind === "control_receipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.[0].payload).toMatchObject({ responseId: "answer", status: "unconfirmed" });
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

function openAsyncQuestion(f: ReturnType<typeof rpcAdapter>) {
  f.ready();
  const { id } = JSON.parse(f.adapter.encodeUserTurn("normal", "request"));
  f.receive({ id, result: { turn: { id: "turn" } } });
  const frames = f.receive({ method: "item/started", params: { threadId: rpcSession, turnId: "turn",
    item: { id: "question", type: "agentMessage", delivery: "async", text: "Ready?" } } });
  const control = frames.find(frame => frame.type === "control_request");
  if (!control) throw new Error("missing asynchronous question");
  return control;
}

test.each(["timeout", "write-failed"])("async start retirement ignores a late ACK: %s", async stage => {
  vi.useFakeTimers();
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turn: { id: "turn" } } });
    const answer = JSON.parse(f.adapter.encodeAnswer(control.controlRequestId,
      { answers: { question: { answers: ["yes"] } } }, "answer"));
    expect(answer.method).toBe("turn/start");
    if (stage === "timeout") await vi.advanceTimersByTimeAsync(15001);
    else f.adapter.controlResponseWriteFailed!(control.controlRequestId, "answer");
    const next = f.adapter.encodeUserTurn("retry", "next");
    expect(next).not.toBe("");
    f.receive({ id: answer.id, result: { turn: { id: "old" } } });
    const receipts = f.sink.mock.calls.filter(([e]) => e.kind === "control_receipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.[0].payload.status).toBe("unconfirmed");
    expect(f.adapter.steerLiveTurn!("wrong")).toBe("");
    f.receive({ id: JSON.parse(next).id, result: { turn: { id: "next" } } });
    expect(JSON.parse(f.adapter.steerLiveTurn!("right")).params.expectedTurnId).toBe("next");
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test.each(["aborted", "failed", "completed", "late-started"])("ordinary early terminal cannot be reopened: %s", async stage => {
  vi.useFakeTimers();
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("hello", "normal"));
    const params = { threadId: rpcSession, turnId: "ended", turn: { id: "ended" } };
    f.receive({ method: stage === "late-started" ? "turn/completed" : "turn/" + stage, params });
    if (stage === "late-started") f.receive({ method: "turn/started", params });
    f.receive({ id, result: { turn: { id: "ended" } } });
    expect(f.adapter.steerLiveTurn!("wrong")).toBe("");
    await vi.advanceTimersByTimeAsync(15001);
    const receipts = f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt");
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.[0].payload).toMatchObject({ requestId: "normal", ok: true, turnId: "ended" });
    expect(f.adapter.encodeUserTurn("next", "next")).not.toBe("");
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test.each(["receipt", "activity", "restart"])("probe reentry stops stale events after %s", async stage => {
  vi.useFakeTimers();
  const f = rpcAdapter(vi.fn().mockResolvedValueOnce("running").mockReturnValue(new Promise(() => {})));
  try {
    f.adapter.encodeUserTurn("one", "one");
    f.adapter.encodeUserTurn("two", "two");
    const events: string[] = [];
    let stopped = false;
    f.adapter.setEventSink!(frame => {
      if (frame.type !== "event") return;
      if (stopped) events.push(frame.kind);
      if (!stopped && frame.kind === (stage === "activity" ? "activity_status" : "send_receipt")) {
        stopped = true;
        f.adapter.dispose!();
        if (stage === "restart") f.adapter.start(f.io, rpcSession);
      }
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(stopped).toBe(true);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test.each(["error", "handshake"])("managed runner release without exit: %s", stage => {
  const events = new EventEmitter(), kill = vi.fn();
  const select = createCodexEngineSelect({ ownership: { owns: id => id === rpcSession }, isAvailable: () => false, canUseManagedAccount: () => true,
    fallbackSpawn: () => ({ stdin: { write() { if (stage === "handshake") throw new Error("handshake failed"); } },
      stdout: new EventEmitter(), on: events.on.bind(events), kill }), fallbackAdapter: () => createCodexAdapter() });
  const adapter = select.adapterFactory(undefined, undefined, undefined, rpcSession, rpcSession);
  const start = () => createSessionRunner({ sessionId: rpcSession, resumeSessionId: rpcSession, cwd: process.cwd(),
    adapter, spawn: select.spawn, onFrame() {} });
  if (stage === "handshake") expect(start).toThrow("handshake failed");
  else {
    const runner = start();
    expect(select.orchestrator.getLease(rpcSession)).toBeDefined();
    events.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" }));
    runner.stop();
  }
  expect(select.orchestrator.getLease(rpcSession)).toBeUndefined();
  expect(kill).toHaveBeenCalledTimes(1);
});

test.each([undefined, "other"])("ordinary shared thread ignores another turn before the matching ACK: %s", requestId => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("hello", "ordinary"));
    const params = { threadId: rpcSession, requestId, turn: { id: "other" } };
    f.receive({ method: "turn/started", params });
    f.receive({ method: "turn/completed", params });
    const receipts = () => f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt");
    expect(receipts()).toHaveLength(0);
    f.receive({ id, result: { turn: { id: "own" } } });
    expect(receipts()[0]?.[0].payload).toMatchObject({ requestId: "ordinary", turnId: "own" });
    expect(f.adapter.encodeUserTurn("next", "next", true)).toBe("");
    expect(JSON.parse(f.adapter.steerLiveTurn!("follow")).params.expectedTurnId).toBe("own");
  } finally { f.adapter.dispose!(); }
});

test.each([true, false])("terminal survives ACK and late started, controlled=%s", controlled => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("hello", "request", controlled));
    const params = { threadId: rpcSession, turn: { id: "ended" } };
    f.receive({ method: "turn/completed", params });
    f.receive({ id, result: { turn: params.turn } });
    f.receive({ method: "turn/started", params });
    expect(f.adapter.steerLiveTurn!("wrong")).toBe("");
    expect(f.adapter.encodeUserTurn("next", "next", true)).not.toBe("");
  } finally { f.adapter.dispose!(); }
});

test.each(["probe", "flush", "direct"])("queue isolation across restart during %s", async stage => {
  vi.useFakeTimers();
  const probe = vi.fn().mockResolvedValueOnce("running").mockResolvedValue("idle");
  const f = rpcAdapter(stage === "probe" ? probe : undefined);
  const next = randomUUID();
  const latest = (method: string) => f.io.write.mock.results.map(r => r.value).filter(r => r.method === method).at(-1);
  const stale: string[] = [];
  let restarted = false;
  try {
    f.adapter.setEventSink!(frame => {
      if (frame.type !== "event") return;
      if (restarted) stale.push(frame.kind);
      else if (frame.kind === "send_receipt" && frame.payload.queued) {
        restarted = true;
        if (stage !== "direct") f.adapter.dispose!();
        f.adapter.start(f.io, next);
      }
    });
    for (const text of ["one", "two", "three"]) f.adapter.encodeUserTurn(text, text);
    if (stage === "probe") await vi.advanceTimersByTimeAsync(1);
    else f.ready();
    expect(restarted).toBe(true);
    expect(stale).toEqual([]);
    f.adapter.setEventSink!(f.sink);
    const previousStarts = f.io.write.mock.results.filter(r => r.value.method === "turn/start").length;
    await vi.advanceTimersByTimeAsync(1);
    f.receive({ id: latest("initialize").id, result: { userAgent: "test" } });
    f.receive({ id: latest("thread/resume").id, result: { thread: { id: next, status: { type: "idle" }, turns: [] } } });
    expect(f.io.write.mock.results.filter(r => r.value.method === "turn/start")).toHaveLength(previousStarts);
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

function acknowledgedTurn(f: ReturnType<typeof rpcAdapter>) {
  f.ready();
  const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request", true));
  f.receive({ id, result: { turn: { id: "own" } } });
  f.adapter.encodeUserTurn("queued text A", "queued");
  return f.sink.mock.calls.find(([frame]) => frame.kind === "queue_status" && frame.payload.items.length)?.[0].payload.items[0].id;
}

test.each(["started", "missing", "completed", "failed", "aborted", "cancelled", "conflict"])(
  "ACK fences foreign lifecycle events: %s", stage => {
    const f = rpcAdapter();
    try {
      expect(acknowledgedTurn(f)).toBeTruthy();
      const method = stage === "missing" ? "turn/started" : stage === "conflict" ? "turn/completed" : "turn/" + stage;
      const identity = stage === "missing" ? {} : stage === "completed" ? { turnId: "other" } :
        stage === "conflict" ? { turn: { id: "own" }, turnId: "other" } : { turn: { id: "other" } };
      expect(f.receive({ method, params: { threadId: rpcSession, ...identity } })).toEqual([]);
      expect(f.rpc("turn/start")).toBeUndefined();
      expect(JSON.parse(f.adapter.steerLiveTurn!("follow")).params.expectedTurnId).toBe("own");
      const ended = f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "own" } });
      expect(ended).toContainEqual(expect.objectContaining({ kind: "term_turn",
        payload: expect.objectContaining({ turnId: "own", requestId: "request", running: false }) }));
      expect(f.rpc("turn/start")).toBeDefined();
    } finally { f.adapter.dispose!(); }
  });

test.each([true, false])("early items restore only the acknowledged question once, controlled=%s", controlled => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request", controlled));
    for (const turnId of ["other", "own"]) {
      f.receive({ method: "turn/started", params: { threadId: rpcSession, turnId } });
      const item = { id: "question-" + turnId, type: "agentMessage", delivery: "async", text: "Ready " + turnId };
      for (const method of ["item/started", "item/completed"]) {
        expect(f.receive({ method, params: { threadId: rpcSession, turnId, item } })).toEqual([]);
      }
    }
    const ack = { id, result: { turn: { id: "own" } } };
    const frames = f.receive(ack);
    const controls = frames.filter(frame => frame.type === "control_request");
    expect(controls).toHaveLength(1);
    expect(JSON.stringify(frames)).not.toContain("Ready other");
    expect(f.receive(ack)).toEqual([]);
    const wire = f.adapter.encodeAnswer(controls[0]!.controlRequestId, { answers: { "question-own": { answers: ["yes"] } } }, "answer");
    expect(JSON.parse(wire).params.expectedTurnId).toBe("own");
  } finally { f.adapter.dispose!(); }
});

test.each(["steer", "automatic dequeue"])("queued steer stops when queue_status restarts the adapter on another thread: %s", stage => {
  const f = rpcAdapter();
  try {
    const queued = acknowledgedTurn(f), next = randomUUID();
    let switched = false;
    f.adapter.setEventSink!(frame => {
      if (switched || frame.type !== "event" || frame.kind !== "queue_status") return;
      switched = true;
      f.adapter.dispose!();
      f.adapter.start(f.io, next);
      const latest = (method: string) => f.io.write.mock.results.map(r => r.value).filter(r => r.method === method).at(-1);
      f.receive({ id: latest("initialize").id, result: { userAgent: "test" } });
      f.receive({ id: latest("thread/resume").id, result: { thread: { id: next, status: { type: "idle" }, turns: [] } } });
      const { id } = JSON.parse(f.adapter.encodeUserTurn("new", "new"));
      f.receive({ id, result: { turn: { id: "new-turn" } } });
    });
    if (stage === "steer") expect(f.adapter.steerQueuedTurn!(queued)).toBe("");
    else expect(f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "own" } })).toEqual([]);
    expect(f.adapter.canWriteNow!("next")).toBe(false);
    expect(switched).toBe(true);
    expect(f.adapter.steerQueuedTurn!(queued)).toBe("");
    expect(JSON.parse(f.adapter.steerLiveTurn!("safe")).params.threadId).toBe(next);
  } finally { f.adapter.dispose!(); }
});

test.each([true, false])("ordered ACK replay keeps the completed answer and question, controlled=%s", controlled => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request", controlled));
    const params = { threadId: rpcSession, turnId: "own" };
    const item = { type: "agentMessage", id: "answer", delivery: "async", text: "Ready?" };
    for (const method of ["turn/started", "item/started", "item/completed", "turn/completed", "turn/started"])
      expect(f.receive({ method, params: { ...params, item } })).toEqual([]);
    const ack = { id, result: { turn: { id: "own" } } };
    const frames = f.receive(ack);
    const kinds = frames.map(frame => frame.type === "event" ? frame.kind : frame.type);
    for (const kind of ["control_request", "assistant", "transcript_append"])
      expect(kinds.filter(value => value === kind)).toHaveLength(1);
    expect(kinds.indexOf("assistant")).toBeLessThan(kinds.lastIndexOf("term_turn"));
    expect(f.receive(ack)).toEqual([]);
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test.each(["item/started", "item/agentMessage/delta"])("scoped notifications wait for ownership: %s", method => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
    const send = (turnId: string) => f.receive({ method, params: { threadId: rpcSession, turnId, itemId: turnId,
      delta: turnId, item: { id: turnId, type: "commandExecution", command: turnId } } });
    expect(send("foreign")).toEqual([]);
    expect(send("ours")).toEqual([]);
    const frames = f.receive({ id, result: { turn: { id: "ours" } } });
    expect(JSON.stringify(frames)).toContain("ours");
    expect(JSON.stringify(frames)).not.toContain("foreign");
    expect(send("foreign")).toEqual([]);
  } finally { f.adapter.dispose!(); }
});

test("automatic dequeue retires a lost start ACK without repeating the queued receipt", async () => {
  vi.useFakeTimers();
  const f = rpcAdapter();
  try {
    acknowledgedTurn(f);
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "own" } });
    const { id } = f.rpc("turn/start");
    for (const method of ["turn/started", "turn/completed"])
      f.receive({ method, params: { threadId: rpcSession, turnId: "queued" } });
    await vi.advanceTimersByTimeAsync(15001);
    expect(f.adapter.canWriteNow!("next")).toBe(true);
    expect(f.receive({ id, result: { turn: { id: "queued" } } })).toEqual([]);
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "queued")).toHaveLength(1);
    expect(JSON.parse(f.adapter.encodeUserTurn("next", "next")).method).toBe("turn/start");
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

test("async answer start isolates its turn before ACK", () => {
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "turn" } });
    const { id } = JSON.parse(f.adapter.encodeAnswer(control.controlRequestId,
      { answers: { question: { answers: ["yes"] } } }, "answer"));
    for (const turnId of ["foreign", "answer"]) {
      const params = { threadId: rpcSession, turnId, itemId: "a", delta: turnId };
      for (const method of ["turn/started", "item/agentMessage/delta"]) expect(f.receive({ method, params })).toEqual([]);
    }
    const ack = f.receive({ id, result: { turn: { id: "answer" } } });
    expect(ack).toContainEqual(expect.objectContaining({ kind: "control_receipt", payload: expect.objectContaining({ status: "accepted" }) }));
    expect(ack).toContainEqual(expect.objectContaining({ kind: "stream_text_delta", payload: expect.objectContaining({ text: "answer" }) }));
    expect(JSON.stringify(ack)).not.toContain("foreign");
    expect(JSON.parse(f.adapter.steerLiveTurn!("ok")).params.expectedTurnId).toBe("answer");
  } finally { f.adapter.dispose!(); }
});

test.each([true, false])("same-thread dequeue callback cannot overwrite fresh start, controlled=%s", controlled => {
  const f = rpcAdapter();
  try {
    acknowledgedTurn(f);
    let fresh: number | undefined;
    f.adapter.setEventSink!(frame => {
      f.sink(frame);
      if (frame.type === "event" && frame.kind === "queue_status" && fresh === undefined)
        fresh = JSON.parse(f.adapter.encodeUserTurn("fresh", "fresh", controlled)).id;
    });
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "own" } });
    expect(fresh).toBeDefined();
    expect(f.rpc("turn/start")).toBeUndefined();
    f.receive({ id: fresh, result: { turn: { id: "fresh-turn" } } });
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "fresh")
      .map(([e]) => e.payload.turnId)).toEqual(["fresh-turn"]);
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "fresh-turn" } });
    expect(f.rpc("turn/start").params.input[0].text).toBe("queued text A");
  } finally { f.adapter.dispose!(); }
});

test.each([true, false])("RPC error reentry cannot settle next generation, controlled=%s", controlled => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("old", "old", controlled));
    let fresh: number | undefined;
    f.adapter.setEventSink!(frame => {
      f.sink(frame);
      if (frame.type !== "event" || frame.kind !== "queue_status" || fresh !== undefined) return;
      fresh = -1;
      f.adapter.dispose!();
      const next = randomUUID();
      f.adapter.start(f.io, next);
      const latest = (method: string) => f.io.write.mock.results.map(r => r.value).filter(r => r.method === method).at(-1);
      f.receive({ id: latest("initialize").id, result: { userAgent: "test" } });
      f.receive({ id: latest("thread/resume").id, result: { thread: { id: next, status: { type:"idle" }, turns:[] } } });
      fresh = JSON.parse(f.adapter.encodeUserTurn("new", "new", controlled)).id;
    });
    expect(f.receive({ id, error: { message:"failed" } })).toEqual([]);
    expect(fresh).toBeDefined();
    f.receive({ id:fresh, result: { turn: { id: "new-turn" } } });
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "new")
      .map(([e]) => e.payload.turnId)).toEqual(["new-turn"]);
    expect(JSON.parse(f.adapter.steerLiveTurn!("ok")).params.expectedTurnId).toBe("new-turn");
  } finally { f.adapter.dispose!(); }
});

test.each(["retired ACK", "excluded notifications"])("idle adapter rejects %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("one", "one"));
    const params = { threadId:rpcSession, turnId:"foreign" };
    for (const method of ["turn/started", "turn/completed"]) f.receive({ method, params });
    f.receive({ id, result:{ turn:{ id:"own" } } });
    f.receive({ method:"turn/completed", params:{ ...params, turnId:"own" } });
    if (stage === "retired ACK") {
      const next = JSON.parse(f.adapter.encodeUserTurn("two", "two"));
      f.receive({ id:next.id, result:{ turn:{ id:"own" } } });
      expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "two")
        .map(([e]) => e.payload.ok)).toEqual([false]);
    } else {
      expect(f.receive({ method:"item/started", params:{ ...params, item:{ id:"x", type:"commandExecution", command:"x" } } })).toEqual([]);
      expect(f.receive({ method:"turn/started", params })).toEqual([]);
    }
    expect(f.adapter.steerLiveTurn!("wrong")).toBe("");
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test.each(["pressure", "duplicate"])("early lifecycle preserves messages under %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
    const params = { threadId: rpcSession, turnId: "own" };
    const started = { method:"turn/started", params };
    f.receive(started);
    f.receive({ method:"item/completed", params:{ ...params, item:{ id:"q", type:"agentMessage", delivery:"async", text:"Ready?" } } });
    const delta = (text:string) => f.receive({ method:"item/agentMessage/delta", params:{ ...params, itemId:"text", delta:text } });
    delta("A");
    if (stage === "duplicate") f.receive(started);
    else for (let i=0; i<255; i++) delta("X");
    delta("B");
    f.receive({ method:"turn/completed", params });
    const frames = f.receive({ id, result:{ turn:{ id:"own" } } });
    expect(f.rpc("thread/read")).toBeUndefined();
    const events = frames.filter(e => e.type === "event");
    expect(events.filter(e => e.kind === "term_turn").map(e => e.payload.running)).toEqual([true,false]);
    expect(events.filter(e => e.kind === "stream_text_delta").at(-1)?.payload.text).toBe("A" + "X".repeat(stage === "pressure" ? 255 : 0) + "B");
    expect(frames.filter(e => e.type === "control_request")).toHaveLength(1);
    for (const kind of ["assistant","transcript_append"]) expect(events.filter(e => e.kind === kind)).toHaveLength(1);
  } finally { f.adapter.dispose!(); }
});

test("idle turn without a trusted start cannot acquire steering", () => {
  const f = rpcAdapter();
  try {
    f.ready();
    expect(f.receive({ method:"turn/started", params:{ threadId:rpcSession, turnId:"unsolicited" } })).toEqual([]);
    expect(f.adapter.steerLiveTurn!("wrong")).toBe("");
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test.each(["matching", "foreign", "offline"])("overflow restores only the requested thread snapshot: %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
    const params = { threadId:rpcSession, turnId:"ours" };
    f.receive({ method:"turn/started", params });
    const items = Array.from({ length:260 }, (_, i) => ({ id:"a" + i, type:"agentMessage", text:"part" + i }));
    for (const item of items) f.receive({ method:"item/completed", params:{ ...params, item } });
    f.receive({ method:"turn/completed", params });
    if (stage === "offline") f.io.write.mockImplementationOnce(() => { throw new Error("offline"); });
    const ack = f.receive({ id, result:{ turn:{ id:"ours" } } });
    if (stage === "offline") {
      expect(ack.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
      expect(ack.some(e => e.type === "event" && e.kind === "assistant")).toBe(true);
      expect(ack.flatMap(e => e.type === "event" && e.kind === "term_turn" ? [e.payload.running] : [])).toEqual([false]);
      expect(f.adapter.canWriteNow!("next")).toBe(true);
      return;
    }
    const matching = stage === "matching";
    const read = f.rpc("thread/read");
    expect(read?.params).toEqual({ threadId:rpcSession, includeTurns:true });
    const reply = { id:read.id, result:{ thread:{ id:matching ? rpcSession : "other", turns:[
      { id:"foreign", status:"completed", items:[{ id:"bad", type:"agentMessage", text:"unrelated" }] },
      { id:"ours", status:"completed", items },
    ] } } };
    const frames = f.receive(reply);
    expect(JSON.stringify(frames)).not.toContain("unrelated");
    if (matching) expect(frames.filter(e => e.type === "event" && e.kind === "assistant")).toHaveLength(items.length);
    else expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
    expect(f.receive(reply)).toEqual([]);
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test.each(["error", "invalid", "empty", "null"])("resume retry in a failed receipt survives %s", stage => {
  const f = rpcAdapter();
  try {
    f.adapter.setEventSink!(frame => {
      f.sink(frame);
      if (frame.type === "event" && frame.kind === "send_receipt" && frame.payload.requestId === "old")
        f.adapter.encodeUserTurn("retry", "new");
    });
    f.adapter.encodeUserTurn("original", "old");
    const { id } = f.rpc("thread/resume");
    f.receive(stage === "error" ? { id, error:{ message:"resume failed" } } : { id, result:stage === "empty" ? {} : { thread:stage === "null" ? null : { id:"wrong" } } });
    const retry = f.io.write.mock.results.map(r => r.value).filter(v => v.method === "thread/resume").at(-1);
    expect(retry.id).not.toBe(id);
    f.receive({ id:retry.id, result:{ thread:{ id:rpcSession, status:{ type:"idle" }, turns:[] } } });
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("retry");
    f.receive({ id:f.rpc("turn/start").id, result:{ turn:{ id:"retried" } } });
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt").map(([e]) => [e.payload.requestId,e.payload.ok]))
      .toEqual([["old",false],["new",true]]);
  } finally { f.adapter.dispose!(); }
});

test.each(["ended", "excluded", "external"])("snapshot adoption reconciles a previously %s turn", turnId => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
    f.receive({ method:"turn/started", params:{ threadId:rpcSession, turnId:"excluded" } });
    f.receive({ id, result:{ turn:{ id:"ended" } } });
    f.receive({ method:"turn/completed", params:{ threadId:rpcSession, turnId:"ended" } });
    f.receive({ method:"thread/started", params:{ thread:{ id:rpcSession, turns:[{ id:turnId, status:"inProgress" }] } } });
    expect(f.adapter.canWriteNow!("next")).toBe(turnId === "ended");
    expect(f.adapter.steerLiveTurn!("forbidden")).toBe("");
    f.receive({ method:"turn/completed", params:{ threadId:rpcSession, turnId } });
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test.each(["new", "update", "partial", "overflow"])("snapshot merge preserves live item: %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
    const params = { threadId:rpcSession, turnId:"turn" };
    const message = (id:string, text:string) => ({ id, type:"agentMessage", text });
    const items = Array.from({length:260}, (_,i) => message("a"+i,"body"+i));
    const complete = (item:ReturnType<typeof message>) => f.receive({ method:"item/completed", params:{ ...params, item } });
    f.receive({ method:"turn/started", params });
    for (const item of items) complete(item);
    f.receive({ id, result:{turn:{id:"turn"}} });
    const read = f.rpc("thread/read");
    if (stage !== "partial") complete(message("final","COMPLETE"));
    if (stage === "overflow") for (let i=0; i<270; i++) complete(message("extra"+i,"extra"));
    if (stage !== "partial") f.receive({ method:"turn/completed", params });
    const snapshot = stage === "update" || stage === "partial"
      ? [...items, { ...message("final","PART"), status:"inProgress" }] : items;
    const frames = f.receive({ id:read.id, result:{thread:{id:rpcSession,turns:[
      {id:"turn",status:"inProgress",items:snapshot},
    ]}} });
    const texts = frames.flatMap(e => e.type === "event" && e.kind === "assistant" ? [e.payload.text] : []);
    expect(texts).not.toContain("PART");
    if (stage === "partial") {
      expect(complete(message("final","COMPLETE"))).toContainEqual(expect.objectContaining({ kind:"assistant" }));
    } else {
      expect(texts.filter(t => t === "COMPLETE")).toHaveLength(1);
      expect(f.adapter.canWriteNow!("next")).toBe(true);
    }
    if (stage === "overflow") expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test("ACK receipt reentry preserves earlier frames before completion", () => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
    const params = { threadId:rpcSession, turnId:"ours" };
    f.receive({ method:"turn/started", params });
    f.receive({ method:"item/completed", params:{ ...params, item:{id:"answer",type:"agentMessage",text:"Ready"} } });
    f.adapter.setEventSink!(frame => {
      if (frame.type === "event" && frame.kind === "send_receipt")
        f.receive({ method:"turn/completed", params });
    });
    const frames = f.receive({ id,result:{turn:{id:"ours"}} });
    expect(frames.flatMap(e => e.type === "event" && ["term_turn","assistant"].includes(e.kind) ? [e.kind] : []))
      .toEqual(["term_turn","assistant","term_turn"]);
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test("async ACK restart settles the old control exactly once", () => {
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    f.receive({ method:"turn/completed", params:{threadId:rpcSession,turnId:"turn"} });
    const { id } = JSON.parse(f.adapter.encodeAnswer(control.controlRequestId,
      { answers:{question:{answers:["yes"]}} }, "answer"));
    let switched = false;
    f.adapter.setEventSink!(frame => {
      f.sink(frame);
      if (!switched && frame.type === "event" && frame.kind === "queue_status") {
        switched = true;
        f.adapter.dispose!();
        f.adapter.start(f.io, randomUUID());
      }
    });
    const ack = { id, result:{ turn:{id:"answer"} } };
    expect(f.receive(ack)).toEqual([]);
    expect(switched).toBe(true);
    expect(f.receive(ack)).toEqual([]);
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "control_receipt").map(([e]) => e.payload.status))
      .toEqual(["unconfirmed"]);
  } finally { f.adapter.dispose!(); }
});

test("synchronous resume ACK during retry releases the handshake", () => {
  const f = rpcAdapter();
  try {
    f.adapter.setEventSink!(e => {
      if (e.type === "event" && e.kind === "send_receipt" && e.payload.requestId === "old")
        f.adapter.encodeUserTurn("retry", "new");
    });
    f.adapter.encodeUserTurn("original", "old");
    f.io.write.mockImplementationOnce(line => {
      const request = JSON.parse(line);
      f.receive({ id:request.id, result:{ thread:{ id:rpcSession, turns:[] } } });
      return request;
    });
    f.receive({ id:f.rpc("thread/resume").id, error:{ message:"failed" } });
    f.receive({ id:f.rpc("turn/start").id, result:{ turn:{ id:"retry" } } });
    f.receive({ method:"turn/completed", params:{threadId:rpcSession, turnId:"retry"} });
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test.each([true,false])("external snapshot reentry cannot overwrite later state: local=%s", local => {
  const f = rpcAdapter();
  try {
    f.ready();
    let fired = false;
    const statuses:string[] = [];
    f.adapter.setEventSink!(e => {
      if (e.type !== "event") return;
      if (e.kind === "status") statuses.push(String(e.payload.state));
      if (e.kind !== "activity_status" || fired) return;
      fired = true;
      f.receive({ method:"turn/completed", params:{ threadId:rpcSession, turnId:"external" } });
      if (local) {
        const {id} = JSON.parse(f.adapter.encodeUserTurn("new", "new"));
        f.receive({ id, result:{turn:{id:"local"}} });
      }
    });
    f.receive({ method:"thread/started", params:{ thread:{id:rpcSession,turns:[{id:"external",status:"inProgress"}]} } });
    expect(fired).toBe(true);
    if (local) expect(f.adapter.steerLiveTurn!("next")).toContain("local");
    else expect(statuses).not.toContain("running");
  } finally { f.adapter.dispose!(); }
});

test.each(["active","final","missing"])("overflow snapshot item identities: %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const {id} = JSON.parse(f.adapter.encodeUserTurn("first","request"));
    const params = {threadId:rpcSession,turnId:"turn"};
    f.receive({method:"turn/started",params});
    const items = Array.from({length:260}, (_,i) => ({id:"a"+i,type:"agentMessage",text:"body"+i}));
    for (const item of items) f.receive({method:"item/completed",params:{...params,item}});
    f.receive({id,result:{turn:{id:"turn"}}});
    if (stage === "final") {
      items.push({id:"late",type:"agentMessage",text:"PART FINAL"});
      f.receive({method:"item/agentMessage/delta",params:{...params,itemId:"late",delta:"PART"}});
    }
    if (stage === "missing") items.pop();
    const frames = f.receive({id:f.rpc("thread/read").id,result:{thread:{id:rpcSession,turns:[
      {id:"turn",status:stage === "final" ? "completed" : "inProgress",items},
    ]}}});
    const texts = frames.flatMap(e => e.type === "event" && e.kind === "assistant" ? [e.payload.text] : []);
    if (stage === "final") {
      expect(frames.some(e => e.type === "event" && e.kind === "stream_text_delta" &&
        e.payload.itemId === "late" && e.payload.streaming === true)).toBe(false);
      expect(frames.flatMap(e => e.type === "event" && e.kind === "term_turn" ? [e.payload.running] : [])).toEqual([false]);
    }
    if (stage === "missing") expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
    else expect(texts).toEqual(items.map(item => item.text));
  } finally { f.adapter.dispose!(); }
});

test.each(["userMessage","steeringUserMessage","persist"])("async receipt survives answered evidence and dispose: %s", stage => {
  let answered = false;
  const f = rpcAdapter(undefined, status => {
    if (status !== "answered") return;
    answered = true;
    if (stage === "persist") f.adapter.dispose!();
  });
  try {
    const control = openAsyncQuestion(f);
    const reply = JSON.parse(f.adapter.encodeAnswer(control.controlRequestId,
      { answers:{question:{answers:["yes"]}} }, "response"));
    if (stage !== "persist") {
      f.receive({method:"item/completed",params:{threadId:rpcSession,turnId:"turn",
        item:{id:"user",type:stage,status:"accepted",content:reply.params.input,input:reply.params.input}}});
      expect(answered).toBe(true);
      f.adapter.dispose!();
    }
    const ack = {id:reply.id,result:{turnId:"turn"}};
    const frames = f.receive(ack);
    expect(answered).toBe(true);
    expect(f.receive(ack)).toEqual([]);
    const receipts = [...frames,...f.sink.mock.calls.map(([e]) => e)].filter(e => e.kind === "control_receipt");
    expect(receipts.map(e => [e.payload.responseId,e.payload.status])).toEqual([["response","accepted"]]);
  } finally { f.adapter.dispose!(); }
});

test.each(["userMessage", "steeringUserMessage"])("answered evidence during ACK replay survives restart: %s", type => {
  let answered = false;
  const f = rpcAdapter(undefined, status => { if (status === "answered") answered = true; });
  try {
    const control = openAsyncQuestion(f);
    f.receive({ method:"turn/completed", params:{ threadId:rpcSession, turnId:"turn" } });
    const reply = JSON.parse(f.adapter.encodeAnswer(control.controlRequestId,
      { answers:{question:{answers:["yes"]}} }, "response"));
    const params = {threadId:rpcSession,turnId:"answer"};
    f.receive({method:"turn/started", params});
    f.receive({method:"item/completed",params:{...params,item:{
      id:"evidence", type, status:"accepted", content:reply.params.input, input:reply.params.input,
    }}});
    f.receive({method:"turn/completed",params});
    let restarted = false;
    f.adapter.setEventSink!(frame => {
      f.sink(frame);
      if (answered && !restarted && frame.type === "event" && frame.kind === "queue_status") {
        restarted = true;
        f.adapter.dispose!();
        f.adapter.start(f.io, randomUUID());
      }
    });
    const ack = {id:reply.id,result:{turn:{id:"answer"}}};
    expect(f.receive(ack)).toEqual([]);
    expect(restarted).toBe(true);
    expect(f.receive(ack)).toEqual([]);
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "control_receipt")
      .map(([e]) => [e.payload.responseId,e.payload.status])).toEqual([["response","accepted"]]);
  } finally { f.adapter.dispose!(); }
});

function creatingAdapter() {
  const adapter = createCodexAdapter();
  const sink = vi.fn(), validateCreateCwd = vi.fn(() => true);
  const io = {write:vi.fn((line:string) => JSON.parse(line)), validateCreateCwd};
  const latest = (method:string) => io.write.mock.results.map(r => r.value).filter(r => r?.method === method).at(-1);
  const receive = (frame:object) => adapter.translate(frame, io);
  const begin = (resume?:string) => {
    adapter.start(io,resume);
    receive({id:latest("initialize").id,result:{userAgent:"test"}});
  };
  adapter.setEventSink!(sink);
  adapter.command(undefined,{cwd:process.cwd()});
  begin();
  return {adapter, io, sink, validateCreateCwd, latest, receive, begin};
}

test("create validation restart cannot adopt the old thread", () => {
  const f = creatingAdapter();
  try {
    f.validateCreateCwd.mockImplementationOnce(() => {
      f.begin(rpcSession);
      f.receive({id:f.latest("thread/resume").id,result:{thread:{id:rpcSession,turns:[]}}});
      return true;
    });
    f.receive({id:f.latest("thread/start").id,result:{thread:{id:randomUUID(),cwd:process.cwd(),turns:[]}}});
    expect(JSON.parse(f.adapter.encodeUserTurn("new","new")).params.threadId).toBe(rpcSession);
  } finally { f.adapter.dispose!(); }
});

test.each(["empty","null","invalid-id","wrong-cwd"])("malformed creation settles buffered sends and waiter: %s", async stage => {
  const f = creatingAdapter();
  try {
    const waiter = f.adapter.waitForCreatedThread!();
    f.adapter.encodeUserTurn("old","old");
    const result = stage === "empty" ? {} : {thread:stage === "null" ? null : {
      id:stage === "invalid-id" ? "invalid" : randomUUID(), cwd:stage === "wrong-cwd" ? "/" : process.cwd(),
    }};
    const original = f.latest("thread/start").id;
    f.receive({id:original,result});
    expect(await Promise.race([waiter,Promise.resolve("pending")])).toBe(false);
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt").map(([e]) => [e.payload.requestId,e.payload.ok]))
      .toEqual([["old",false]]);
    f.adapter.encodeUserTurn("retry","retry");
    const retry = f.latest("thread/start").id;
    expect(retry).not.toBe(original);
    f.receive({id:retry,result:{thread:{id:rpcSession,cwd:process.cwd(),turns:[]}}});
    expect(f.latest("turn/start").params.input[0].text).toBe("retry");
  } finally { f.adapter.dispose!(); }
});

for (const idle of [true,false]) {
  test.each(["dispose","restart","changed"])("async sending callback invalidates RPC idle=" + idle + ": %s", stage => {
    const next = randomUUID();
    const f = rpcAdapter(undefined, status => {
      if (status !== "sending") return;
      if (stage === "changed") {
        if (idle) f.adapter.encodeUserTurn("other","other");
        else f.receive({method:"turn/completed",params:{threadId:rpcSession,turnId:"turn"}});
        return;
      }
      f.adapter.dispose!();
      if (stage === "restart") {
        const last = () => f.io.write.mock.results.at(-1)!.value.id;
        f.adapter.start(f.io,next);
        f.receive({id:last(),result:{userAgent:"test"}});
        f.receive({id:last(),result:{thread:{id:next,turns:[]}}});
      }
    });
    try {
      const control = openAsyncQuestion(f);
      if (idle) f.receive({method:"turn/completed",params:{threadId:rpcSession,turnId:"turn"}});
      const line = f.adapter.encodeAnswer(control.controlRequestId,{answers:{question:{answers:["yes"]}}},"original");
      expect(line).toBe("");
      f.adapter.dispose!();
      expect(f.sink.mock.calls.filter(([e]) => e.kind === "control_receipt").map(([e]) => [e.payload.responseId,e.payload.status]))
        .toEqual([["original","unconfirmed"]]);
    } finally { f.adapter.dispose!(); }
  });
}

test("resume completes initialization when the observed turn ends during activity", () => {
  const f = rpcAdapter();
  try {
    f.adapter.encodeUserTurn("buffered","old");
    f.adapter.setEventSink!(frame => {
      if (frame.type === "event" && frame.kind === "activity_status")
        f.receive({method:"turn/completed",params:{threadId:rpcSession,turnId:"external"}});
    });
    const frames = f.receive({id:f.rpc("thread/resume").id,result:{thread:{id:rpcSession,
      turns:[{id:"external",status:"inProgress"}]}}});
    expect(frames.filter(e => e.type === "event" && e.kind === "system_init")).toHaveLength(1);
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("buffered");
  } finally { f.adapter.dispose!(); }
});

test.each(["reentrant","live","evicted","missing"])("overflow replay retains final item identities: %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const {id} = JSON.parse(f.adapter.encodeUserTurn("first","first"));
    const params = {threadId:rpcSession,turnId:"ours"};
    const item = {id:"item",type:"agentMessage",text:"PART FINAL"};
    const evicted = stage === "evicted" || stage === "missing";
    f.receive({method:"item/completed",params:{...params,item}});
    if (evicted) {
      for (let i=0;i<64;i++) f.receive({method:"turn/started",params:{...params,turnId:"foreign"+i}});
      f.receive({method:"turn/started",params});
    } else {
      for (let i=0;i<260;i++) f.receive({method:"item/completed",params:{...params,item:{...item,id:"other"+i,text:"other"}}});
    }
    f.receive({id,result:{turn:{id:"ours"}}});
    const delta = () => f.receive({method:"item/agentMessage/delta",params:{...params,itemId:"item",delta:"PART"}});
    let injected = false;
    f.adapter.setEventSink!(e => {
      if (stage === "reentrant" && !injected && e.type === "event" && e.kind === "queue_status") {
        injected = true;
        delta();
      }
    });
    const frames = f.receive({id:f.rpc("thread/read").id,result:{thread:{id:rpcSession,turns:[
      {id:"ours",status:"inProgress",items:stage === "missing" ? [] : [item]},
    ]}}});
    if (stage === "missing") {
      expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
      return;
    }
    if (stage === "live") frames.push(...delta());
    if (stage === "reentrant") expect(injected).toBe(true);
    expect(frames.flatMap(e => e.type === "event" && e.kind === "stream_text_delta" && e.payload.itemId === "item"
      ? [[e.payload.text,e.payload.streaming]] : [])).toEqual([["PART FINAL",false]]);
  } finally { f.adapter.dispose!(); }
});

test.each(["invalid", "error"])("completed retry suppresses the old global handshake error: %s", stage => {
  const f = rpcAdapter();
  try {
    f.adapter.encodeUserTurn("old","old");
    f.adapter.setEventSink!(e => {
      f.sink(e);
      if (e.type !== "event" || e.kind !== "send_receipt" || e.payload.requestId !== "old") return;
      f.adapter.encodeUserTurn("retry","new");
      const retry = f.io.write.mock.results.at(-1)!.value;
      f.receive({id:retry.id,result:{thread:{id:rpcSession,turns:[]}}});
      f.receive({id:f.rpc("turn/start").id,result:{turn:{id:"new"}}});
    });
    const id = f.rpc("thread/resume").id;
    const frames = f.receive(stage === "invalid" ? {id,result:{}} : {id,error:{message:"failed"}});
    expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(false);
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt").map(([e]) => [e.payload.requestId,e.payload.ok]))
      .toEqual([["old",false],["new",true]]);
    expect(f.adapter.steerLiveTurn!("next")).toContain("new");
  } finally { f.adapter.dispose!(); }
});

test("synchronous create retry still closes every detached send", () => {
  const f = creatingAdapter();
  try {
    f.adapter.encodeUserTurn("first","first");
    f.adapter.encodeUserTurn("second","second");
    f.adapter.setEventSink!(e => {
      f.sink(e);
      if (e.type !== "event" || e.kind !== "send_receipt" || e.payload.requestId !== "first") return;
      f.adapter.encodeUserTurn("retry","retry");
      f.receive({id:f.latest("thread/start").id,result:{thread:{id:rpcSession,cwd:process.cwd(),turns:[]}}});
      f.receive({id:f.latest("turn/start").id,result:{turn:{id:"retry"}}});
    });
    const frames = f.receive({id:f.latest("thread/start").id,result:{}});
    expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(false);
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt").map(([e]) => [e.payload.requestId,e.payload.ok]))
      .toEqual([["first",false],["retry",true],["second",false]]);
  } finally { f.adapter.dispose!(); }
});

test.each(["restart","invalid","throw"])("explicit retry owns its handshake: %s", stage => {
  const f = creatingAdapter();
  try {
    f.receive({id:f.latest("thread/start").id,result:{}});
    f.validateCreateCwd.mockImplementationOnce(() => {
      if (stage === "throw") throw new Error("directory unavailable");
      if (stage === "invalid") return false;
      f.begin(rpcSession);
      f.receive({id:f.latest("thread/resume").id,result:{thread:{id:rpcSession,turns:[]}}});
      return true;
    });
    expect(f.adapter.encodeUserTurn("retry","retry")).toBe("");
    expect(f.latest("turn/start")).toBeUndefined();
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "retry")
      .map(([e]) => e.payload.ok)).toEqual([false]);
    if (stage === "restart") {
      expect(JSON.parse(f.adapter.encodeUserTurn("new","new")).params.threadId).toBe(rpcSession);
    } else {
      f.adapter.encodeUserTurn("new","new");
      f.receive({id:f.latest("thread/start").id,result:{thread:{id:rpcSession,cwd:process.cwd(),turns:[]}}});
      expect(f.latest("turn/start").params.input[0].text).toBe("new");
    }
  } finally { f.adapter.dispose!(); }
});

test.each([true,false])("async response identity is reserved before persistence: idle=%s", idle => {
  let reenter: (() => void) | undefined;
  const f = rpcAdapter(undefined, status => { if (status === "sending") reenter?.(); });
  try {
    const control = openAsyncQuestion(f);
    if (idle) f.receive({method:"turn/completed",params:{threadId:rpcSession,turnId:"turn"}});
    const answer = (key:string) => f.adapter.encodeAnswer(control.controlRequestId,
      {answers:{question:{answers:["yes"]}}},key);
    reenter = () => { expect(answer("same")).toBe(""); expect(answer("other")).toBe(""); };
    const rpc = JSON.parse(answer("same"));
    const frames = f.receive({id:rpc.id,result:idle ? {turn:{id:"answer"}} : {turnId:"turn"}});
    expect(answer("same")).toBe("");
    expect([...f.sink.mock.calls.map(([e]) => e), ...frames].filter(e => e.kind === "control_receipt")
      .map(e => [e.payload.responseId,e.payload.status])).toEqual([["other","unconfirmed"],["same","accepted"]]);
  } finally { f.adapter.dispose!(); }
});

test.each(["turn/completed","turn/cancelled","turn/failed","turn/aborted","missing","offline"])(
  "evicted turn keeps final facts: %s", stage => {
    const f = rpcAdapter();
    try {
      f.ready();
      const {id} = JSON.parse(f.adapter.encodeUserTurn("first","first"));
      const params = {threadId:rpcSession,turnId:"ours"};
      const item = {id:"answer",type:"agentMessage",text:"PART FINAL"};
      f.receive({method:"item/completed",params:{...params,item}});
      if (stage !== "missing") f.receive({method:stage === "offline" ? "turn/completed" : stage,params});
      for (let i=0;i<64;i++) f.receive({method:"turn/started",params:{...params,turnId:"foreign"+i}});
      f.receive({method:"turn/started",params});
      f.receive({id,result:{turn:{id:"ours"}}});
      const read = f.rpc("thread/read");
      const delta = () => f.receive({method:"item/agentMessage/delta",params:{...params,itemId:"answer",delta:"PART"}});
      delta();
      const frames = f.receive(stage === "offline" ? {id:read.id,error:{message:"offline"}} :
        {id:read.id,result:{thread:{id:rpcSession,turns:[
          {id:"ours",status:"inProgress",items:stage === "missing" ? [] : [item]},
        ]}}});
      frames.push(...delta());
      if (stage === "missing" || stage === "offline")
        expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
      else expect(frames.filter(e => e.type === "event" && e.kind === "assistant")).toHaveLength(1);
      expect(frames.some(e => e.type === "event" && e.kind === "stream_text_delta" && e.payload.streaming === true)).toBe(false);
      if (stage !== "missing") {
        expect(f.adapter.steerLiveTurn!("bad")).toBe("");
        expect(f.adapter.canWriteNow!("next")).toBe(true);
      } else expect(f.receive({method:"item/started",params:{...params,item}})).toEqual([]);
    } finally { f.adapter.dispose!(); }
  });

test("failed config cannot emit a global error over a completed retry", () => {
  const adapter = createCodexAdapter();
  const io = {write:vi.fn((line:string) => JSON.parse(line)),validateCreateCwd:vi.fn(() => true).mockReturnValueOnce(false)};
  const last = () => io.write.mock.results.at(-1)!.value;
  const receive = (event:object) => adapter.translate(event,io);
  const receipts:string[] = [];
  try {
    adapter.command(undefined,{cwd:process.cwd()});
    adapter.start(io);
    adapter.setEventSink!(e => {
      if (e.type !== "event" || e.kind !== "send_receipt") return;
      receipts.push(String(e.payload.requestId));
      if (e.payload.requestId !== "old") return;
      adapter.encodeUserTurn("new","new");
      receive({id:last().id,result:{thread:{id:rpcSession,cwd:process.cwd(),turns:[]}}});
      const start = io.write.mock.results.find(r => r.value.method === "turn/start")!.value;
      receive({id:start.id,result:{turn:{id:"new"}}});
    });
    adapter.encodeUserTurn("old","old");
    const frames = receive({id:last().id,result:{userAgent:"test"}});
    expect(receipts).toEqual(["old","new"]);
    expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(false);
    expect(adapter.steerLiveTurn!("next")).toContain("new");
  } finally { adapter.dispose!(); }
});

test.each(["receipt","cancel"])("nested startup owns its buffered turn after %s", stage => {
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    if (stage === "receipt") f.adapter.encodeAnswer(control.controlRequestId,{answers:{question:{answers:["yes"]}}},"reply");
    const outer = randomUUID(), inner = randomUUID();
    let restarted = false;
    f.adapter.setEventSink!(e => {
      if (restarted || !(stage === "receipt" ? e.type === "event" && e.kind === "control_receipt" : e.type === "control_cancel")) return;
      restarted = true;
      f.adapter.start(f.io,inner);
      f.adapter.encodeUserTurn("inner only","inner");
    });
    f.adapter.start(f.io,outer);
    expect(restarted).toBe(true);
    const latest = (method:string) => f.io.write.mock.results.map(r => r.value).filter(r => r.method === method).at(-1);
    f.receive({id:latest("initialize").id,result:{userAgent:"test"}});
    const resume = latest("thread/resume");
    f.receive({id:resume.id,result:{thread:{id:resume.params.threadId,turns:[]}}});
    expect(latest("turn/start").params).toMatchObject({threadId:inner,input:[{text:"inner only"}]});
  } finally { f.adapter.dispose!(); }
});

test.each(["throw","ack","restart"])("handshake write exception is scoped to its retry: %s", stage => {
  const f = creatingAdapter();
  try {
    f.receive({id:f.latest("thread/start").id,result:{}});
    f.io.write.mockImplementationOnce(line => {
      const rpc = JSON.parse(line);
      if (stage === "ack") f.receive({id:rpc.id,result:{thread:{id:rpcSession,cwd:process.cwd(),turns:[]}}});
      if (stage === "restart") f.begin(rpcSession);
      throw new Error("write failed");
    });
    expect(f.adapter.encodeUserTurn("retry","retry")).toBe("");
    if (stage === "ack") {
      f.receive({id:f.latest("turn/start").id,result:{turn:{id:"ok"}}});
    } else if (stage === "restart") {
      f.receive({id:f.latest("thread/resume").id,result:{thread:{id:rpcSession,turns:[]}}});
      expect(JSON.parse(f.adapter.encodeUserTurn("new","new")).params.threadId).toBe(rpcSession);
    } else {
      f.adapter.encodeUserTurn("new","new");
      f.receive({id:f.latest("thread/start").id,result:{thread:{id:rpcSession,cwd:process.cwd(),turns:[]}}});
      expect(f.latest("turn/start").params.input[0].text).toBe("new");
    }
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && e.payload.requestId === "retry")
      .map(([e]) => e.payload.ok)).toEqual([stage === "ack"]);
  } finally { f.adapter.dispose!(); }
});

test.each(["before","receipt","during"])("terminal during overflow prevents steer and running replay: %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const {id} = JSON.parse(f.adapter.encodeUserTurn("first","first"));
    const params = {threadId:rpcSession,turnId:"ours"};
    const item = {id:"answer",type:"agentMessage",text:"FINAL"};
    f.receive({method:"item/completed",params:{...params,item}});
    for (let i=0;i<64;i++) f.receive({method:"turn/started",params:{...params,turnId:"foreign"+i}});
    const end = () => f.receive({method:"turn/completed",params});
    if (stage === "before") end();
    if (stage === "receipt") f.adapter.setEventSink!(e => {
      if (e.type === "event" && e.kind === "send_receipt") end();
    });
    f.receive({id,result:{turn:{id:"ours"}}});
    if (stage === "during") end();
    expect(f.adapter.steerLiveTurn!("late")).toBe("");
    const frames = f.receive({id:f.rpc("thread/read").id,result:{thread:{id:rpcSession,turns:[
      {id:"ours",status:"inProgress",items:[item]},
    ]}}});
    expect(frames.flatMap(e => e.type === "event" && e.kind === "term_turn" ? [e.payload.running] : [])).toEqual([false]);
    expect(frames.filter(e => e.type === "event" && e.kind === "assistant")).toHaveLength(1);
    expect(f.adapter.canWriteNow!("next")).toBe(true);
  } finally { f.adapter.dispose!(); }
});

test("reentrant replay remembers dropped completion identities", () => {
  const f = rpcAdapter();
  try {
    f.ready();
    const {id} = JSON.parse(f.adapter.encodeUserTurn("first","first"));
    const params = {threadId:rpcSession,turnId:"ours"};
    let injected = false;
    f.adapter.setEventSink!(e => {
      if (injected || e.type !== "event" || e.kind !== "queue_status") return;
      injected = true;
      for (let i=0;i<257;i++) f.receive({method:"item/completed",params:{...params,item:{id:"item"+i,type:"agentMessage",text:"final"}}});
    });
    const frames = f.receive({id,result:{turn:{id:"ours"}}});
    expect(frames.some(e => e.type === "event" && e.kind === "result_error")).toBe(true);
    expect(f.receive({method:"item/agentMessage/delta",params:{...params,itemId:"item256",delta:"old"}})).toEqual([]);
  } finally { f.adapter.dispose!(); }
});

test.each([true,false])("anonymous async answer can retry only after native rejection: idle=%s", idle => {
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    if (idle) f.receive({method:"turn/completed",params:{threadId:rpcSession,turnId:"turn"}});
    const answer = (responseId?:string) => f.adapter.encodeAnswer(control.controlRequestId,
      {answers:{question:{answers:["yes"]}}},responseId);
    const reject = (rpc:string) => f.receive({id:JSON.parse(rpc).id,error:{message:"declined"}});
    reject(answer("fixed"));
    expect(answer("fixed")).toBe("");
    const first = answer();
    expect(answer()).toBe("");
    expect(reject(first)).toContainEqual(expect.objectContaining({kind:"control_receipt",payload:expect.objectContaining({status:"rejected"})}));
    const next = JSON.parse(answer());
    expect(f.receive({id:next.id,result:idle ? {turn:{id:"yes"}} : {turnId:"turn"}}))
      .toContainEqual(expect.objectContaining({kind:"control_receipt",payload:expect.objectContaining({status:"accepted"})}));
  } finally { f.adapter.dispose!(); }
});

test.each(["thread/resume","thread/read","config/read"])("failed handshake write permits a clean retry: %s", method => {
  const home = mkdtempSync(join(tmpdir(),"bridge-handshake-"));
  const adapter = createCodexAdapter(), sink = vi.fn();
  const writes: Array<{id:number;method:string}> = [];
  const io = {write(line:string) {
    const rpc = JSON.parse(line);
    writes.push(rpc);
    if (rpc.method === method && writes.filter(w => w.method === method).length === 1) throw new Error("write failed");
  }};
  try {
    if (method !== "thread/resume") vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR",home);
    adapter.setEventSink!(sink);
    adapter.command(undefined,{cwd:process.cwd()});
    adapter.start(io,method === "config/read" ? undefined : rpcSession);
    adapter.encodeUserTurn("first","first");
    adapter.translate({id:writes[0].id,result:{userAgent:"test"}},io);
    const failed = writes.at(-1)!;
    expect(failed.method).toBe(method);
    expect(sink.mock.calls.filter(([e]) => e.kind === "send_receipt" && !e.payload.ok)).toHaveLength(1);
    adapter.encodeUserTurn("next","next");
    expect(writes.at(-1)!.method).toBe(method);
    expect(writes.at(-1)!.id).not.toBe(failed.id);
    expect(adapter.translate({id:failed.id,error:{message:"late"}},io)).toEqual([]);
    expect(sink.mock.calls.filter(([e]) => e.kind === "send_receipt")).toHaveLength(1);
  } finally {
    adapter.dispose!();
    vi.unstubAllEnvs();
    rmSync(home,{recursive:true,force:true});
  }
});

test.each(["before-steer","queue-callback","idle-snapshot","replay-snapshot"])("overflow terminal retains queue and final projection: %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const {id} = JSON.parse(f.adapter.encodeUserTurn("first","first"));
    const params = {threadId:rpcSession,turnId:"ours"};
    const item = {id:"answer",type:"agentMessage",text:"FINAL"};
    f.receive({method:"item/completed",params:{...params,item}});
    for (let i=0;i<64;i++) f.receive({method:"turn/started",params:{...params,turnId:"foreign"+i}});
    f.receive({id,result:{turn:{id:"ours"}}});
    f.adapter.encodeUserTurn("queued","queued");
    const queued = f.sink.mock.calls.find(([e]) => e.kind === "queue_status" && e.payload.items.length)![0].payload.items[0].id;
    const end = () => f.receive({method:"turn/completed",params});
    const idle = () => f.receive({method:"thread/started",params:{thread:{id:rpcSession,turns:[]}}});
    if (stage !== "queue-callback") end();
    if (stage === "idle-snapshot") idle();
    let injected = false;
    f.adapter.setEventSink!(e => {
      if (injected || e.type !== "event" || e.kind !== "queue_status") return;
      injected = true;
      if (stage === "queue-callback") end();
      if (stage === "replay-snapshot") idle();
    });
    if (stage === "before-steer" || stage === "queue-callback") expect(f.adapter.steerQueuedTurn!(queued)).toBe("");
    expect(f.rpc("turn/start")).toBeUndefined();
    const frames = f.receive({id:f.rpc("thread/read").id,result:{thread:{id:rpcSession,turns:[
      {id:"ours",status:"inProgress",items:[item]},
    ]}}});
    expect(frames.filter(e => e.type === "event" && e.kind === "assistant")).toHaveLength(1);
    expect(frames.flatMap(e => e.type === "event" && e.kind === "term_turn" ? [e.payload.running] : [])).toEqual([false]);
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("queued");
    expect(f.io.write.mock.results.filter(r => r.value.method === "turn/start")).toHaveLength(1);
  } finally { f.adapter.dispose!(); }
});

test.each([true,false])("anonymous local rejection permits correction, idle=%s", idle => {
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    if (idle) f.receive({method:"turn/completed",params:{threadId:rpcSession,turnId:"turn"}});
    const answer = (valid:boolean,responseId?:string) => f.adapter.encodeAnswer(control.controlRequestId,
      valid ? {answers:{question:{answers:["yes"]}}} : {},responseId);
    expect(answer(false,"named")).toBe("");
    expect(answer(true,"named")).toBe("");
    expect(answer(false)).toBe("");
    expect(f.sink.mock.calls.filter(([e]) => e.kind === "control_receipt").map(([e]) => e.payload.status))
      .toEqual(["rejected","rejected"]);
    const rpc = JSON.parse(answer(true));
    expect(rpc.method).toBe(idle ? "turn/start" : "turn/steer");
    expect(answer(true)).toBe("");
  } finally { f.adapter.dispose!(); }
});

test.each(["dispose", "same", "other", "automatic", "storage", "storage-failure"])("durable queue survives reentrant steer %s", stage => {
  let switched = false;
  let switchThread: () => void;
  const queues = new Map<string, SavedCodexQueueItem[]>();
  const follower = {
    current: () => ({ epoch: "test", account: { epoch: "test", scope: "test", credential: "test" } }),
    subscribe: () => () => {}, bind: () => true,
    queue: (id: string) => (queues.get(id) ?? []).map(item => ({ ...item, blockedReason: "codex_account_changed" })),
    saveQueue(id: string, items: SavedCodexQueueItem[]) {
      if (stage === "storage-failure" && items.some(item => item.writePending)) return false;
      queues.set(id, structuredClone(items));
      if (stage === "storage" && items.some(item => item.writePending)) switchThread();
      return true;
    },
  } as unknown as CodexAccountFollower;
  const f = rpcAdapter(undefined, undefined, follower);
  try {
    const queued = acknowledgedTurn(f);
    const other = randomUUID();
    const saved = structuredClone(queues.get(rpcSession));
    expect(saved?.[0]?.id).toBe(queued);
    expect(saved).toHaveLength(1);
    switchThread = () => {
      if (switched) return;
      switched = true;
      f.adapter.dispose!();
      if (stage !== "dispose") f.adapter.start(f.io, stage === "same" ? rpcSession : other);
    };
    f.adapter.setEventSink!(frame => {
      if (!stage.startsWith("storage") && frame.type === "event" && frame.kind === "queue_status") switchThread();
    });
    if (stage === "automatic") f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "own" } });
    else expect(f.adapter.steerQueuedTurn!(queued)).toBe("");
    expect(switched).toBe(stage !== "storage-failure");
    expect(queues.get(rpcSession)).toEqual(saved);
    expect(queues.has(other)).toBe(false);
    expect(f.rpc("turn/steer")).toBeUndefined();
    const restart = rpcAdapter(undefined, undefined, follower);
    try {
      restart.ready();
      expect(restart.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)?.[0].payload.items)
        .toMatchObject([{ id: queued, text: "queued text A", paused: true }]);
    } finally { restart.adapter.dispose!(); }
  } finally { f.adapter.dispose!(); }
});

test.each(["notification", "read", "both", "replay"])("overflow respects external activity in %s", source => {
  const f = rpcAdapter();
  try {
    f.ready();
    const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "first"));
    const params = { threadId: rpcSession, turnId: "ours" };
    const item = { id: "answer", type: "agentMessage", text: "FINAL" };
    f.receive({ method: "item/completed", params: { ...params, item } });
    for (let i = 0; i < 64; i++) f.receive({ method: "turn/started", params: { ...params, turnId: "foreign" + i } });
    f.receive({ id, result: { turn: { id: "ours" } } });
    f.adapter.encodeUserTurn("queued", "queued");
    f.receive({ method: "turn/completed", params });
    const external = { id: "external", status: "inProgress", items: [] };
    const active = () => f.receive({ method: "thread/started", params: { thread: { id: rpcSession, turns: [external] } } });
    if (source === "notification" || source === "both") active();
    if (source === "replay") {
      let sent = false;
      f.adapter.setEventSink!(frame => {
        if (!sent && frame.type === "event" && frame.kind === "queue_status") { sent = true; active(); }
      });
    }
    const frames = f.receive({ id: f.rpc("thread/read").id, result: { thread: { id: rpcSession, turns: [
      { id: "ours", status: "completed", items: [item] }, ...(source === "read" || source === "both" ? [external] : []),
    ] } } });
    expect(frames.filter(e => e.type === "event" && e.kind === "assistant")).toHaveLength(1);
    expect(frames.filter(e => e.type === "event" && e.kind === "term_turn")).toHaveLength(1);
    expect(f.rpc("turn/start")).toBeUndefined();
    expect(f.adapter.canWriteNow!("another")).toBe(false);
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "external" } });
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("queued");
  } finally { f.adapter.dispose!(); }
});

test.each([true, false])("anonymous waiter releases after named rejection, idle=%s", idle => {
  const f = rpcAdapter();
  try {
    const control = openAsyncQuestion(f);
    if (idle) f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "turn" } });
    const answer = (id?: string) => f.adapter.encodeAnswer(control.controlRequestId,
      { answers: { question: { answers: ["yes"] } } }, id);
    const named = JSON.parse(answer("one"));
    expect(answer()).toBe("");
    expect(f.sink.mock.calls.at(-1)?.[0].payload.status).toBe("unconfirmed");
    f.receive({ id: named.id, error: { message: "rejected" } });
    expect(answer("one")).toBe("");
    expect(JSON.parse(answer()).method).toBe(idle ? "turn/start" : "turn/steer");
    expect(answer()).toBe("");
  } finally { f.adapter.dispose!(); }
});

test.each(["external", "overflow"])("queue status disables steering for %s", stage => {
  const f = rpcAdapter();
  try {
    f.ready();
    const params = { threadId: rpcSession, turnId: "live" };
    if (stage === "external") {
      f.receive({ method: "thread/started", params: { thread: { id: rpcSession, turns: [{ id: "live", status: "inProgress" }] } } });
    } else {
      const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "first"));
      for (let i = 0; i < 65; i++) f.receive({ method: "turn/started", params: { ...params, turnId: i ? "foreign" + i : "live" } });
      f.receive({ id, result: { turn: { id: "live" } } });
      expect(f.rpc("thread/read")).toBeDefined();
    }
    f.adapter.encodeUserTurn("queued", "queued");
    const status = () => f.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)?.[0].payload;
    if (stage === "overflow") {
      expect(status().canSteer).toBe(true);
      f.receive({ method: "turn/completed", params });
    }
    expect(status()).toMatchObject({ activeTurnId: "live", canSteer: false });
    expect(f.adapter.steerQueuedTurn!(status().items[0].id)).toBe("");
  } finally { f.adapter.dispose!(); }
});

function overflowWithQueue(early?: { method: string; evict: boolean; foreign?: boolean }) {
  const f = rpcAdapter();
  f.ready();
  const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "first"));
  const params = { threadId: rpcSession, turnId: "ours" };
  const item = { id: "answer", type: "agentMessage", text: "FINAL" };
  f.receive({ method: "item/completed", params: { ...params, item } });
  const terminal = () => early && f.receive({ method: early.method, params: {
    threadId: early.foreign ? "other-thread" : rpcSession, turn: { id: "other0" },
  } });
  if (early?.evict) terminal();
  for (let i = 0; i < (early?.evict ? 65 : 64); i++)
    f.receive({ method: "turn/started", params: { ...params, turnId: "other" + i } });
  if (!early?.evict) terminal();
  f.receive({ id, result: { turn: { id: "ours" } } });
  f.adapter.encodeUserTurn("first queued", "queued");
  const external = { id: "other0", status: "inProgress", items: [] };
  const active = () => f.receive({ method: "thread/started", params: { thread: { id: rpcSession, turns: [external] } } });
  const end = () => f.receive({ method: "turn/completed", params });
  const restore = () => f.receive({ id: f.rpc("thread/read").id, result: { thread: { id: rpcSession, turns: [
    { id: "ours", status: "completed", items: [item] }, external,
  ] } } });
  return { ...f, active, end, restore };
}

test.each([false, true])("replay reserves runtime through external adoption, immediate=%s", immediate => {
  const f = overflowWithQueue();
  try {
    f.end();
    f.active();
    let callback: { ready: boolean; line: string } | undefined;
    f.adapter.setEventSink!(frame => {
      f.sink(frame);
      if (frame.type !== "event" || frame.kind !== "queue_status" || callback) return;
      callback = { ready: f.adapter.canWriteNow!("new"), line: "" };
      callback.line = f.adapter.encodeUserTurn("new", "new", immediate);
    });
    f.restore();
    expect(callback).toEqual({ ready: false, line: "" });
    expect(f.rpc("turn/start")).toBeUndefined();
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "other0" } });
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("first queued");
  } finally { f.adapter.dispose!(); }
});

test.each(["completed", "failed", "aborted", "cancelled"])("deferred external item cannot hide turn/%s", terminal => {
  const f = overflowWithQueue();
  try {
    f.end();
    f.active();
    const params = { threadId: rpcSession, turnId: "other0" };
    f.receive({ method: "item/agentMessage/delta", params: { ...params, itemId: "other", delta: "foreign" } });
    f.receive({ method: "turn/" + terminal, params });
    const frames = f.restore();
    expect(JSON.stringify(frames)).not.toContain("foreign");
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("first queued");
  } finally { f.adapter.dispose!(); }
});

test.each(["notification", "read"])("old terminal precedes a single external running projection via %s", stage => {
  const f = overflowWithQueue();
  try {
    f.end();
    const ordered: string[] = [];
    const record = (frame: ReturnType<typeof f.receive>[number]) => {
      if (frame.type !== "event") return;
      if (frame.kind === "status") ordered.push(String(frame.payload.state));
      if (frame.kind === "assistant") ordered.push("body");
      if (frame.kind === "term_turn") ordered.push("terminal");
    };
    f.adapter.setEventSink!(record);
    if (stage === "notification") f.active().forEach(record);
    f.restore().forEach(record);
    expect(ordered).toEqual(["body", "idle", "terminal", "running"]);
  } finally { f.adapter.dispose!(); }
});

test("external snapshot refreshes steering once before the old terminal", () => {
  const f = overflowWithQueue();
  try {
    const updates: unknown[] = [];
    f.adapter.setEventSink!(frame => {
      if (frame.type !== "event" || frame.kind !== "queue_status") return;
      updates.push(frame.payload.canSteer);
      if (updates.length === 1) f.active();
    });
    f.active();
    f.active();
    expect(updates).toEqual([false]);
    expect(f.adapter.steerQueuedTurn!("q1")).toBe("");
  } finally { f.adapter.dispose!(); }
});

function durableQueue() {
  const queues = new Map<string, SavedCodexQueueItem[]>();
  const save = vi.fn((tid: string, items: SavedCodexQueueItem[]) => {
    queues.set(tid, structuredClone(items));
    return true;
  });
  const follower = {
    current: () => ({ epoch: "test", account: { epoch: "test", scope: "test", credential: "test" } }),
    subscribe: () => () => {}, bind: () => true,
    queue: (id: string) => (queues.get(id) ?? []).map(item => ({ ...item, blockedReason: "codex_account_changed" })),
    saveQueue: save,
  } as unknown as CodexAccountFollower;
  return { follower, save, items: () => queues.get(rpcSession) ?? [] };
}

test("queue storage restart merges the old item with a new same-thread enqueue", () => {
  const store = durableQueue();
  const f = rpcAdapter(undefined, undefined, store.follower);
  try {
    const queued = acknowledgedTurn(f);
    const write = store.save.getMockImplementation()!;
    store.save.mockImplementationOnce((tid, items) => {
      write(tid, items);
      f.adapter.dispose!();
      f.adapter.start(f.io, rpcSession);
      const latest = (method: string) => f.io.write.mock.results.map(r => r.value).filter(r => r.method === method).at(-1);
      f.receive({ id: latest("initialize").id, result: { userAgent: "test" } });
      f.receive({ id: latest("account/login/start").id, result: { type: "chatgptAuthTokens" } });
      f.receive({ id: latest("account/read").id, result: { account: { type: "chatgpt" } } });
      f.receive({ id: latest("thread/resume").id, result: { thread: { id: rpcSession, turns: [{ id: "external", status: "running" }] } } });
      return true;
    });
    expect(f.adapter.steerQueuedTurn!(queued)).toBe("");
    const status = () => f.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)?.[0].payload;
    expect(status().items).toMatchObject([{ id: queued, text: "queued text A", paused: true }]);
    f.adapter.encodeUserTurn("second queued", "second");
    expect(store.items().map(row => row.text)).toEqual(["queued text A", "second queued"]);
    expect(status().items.map((row: { text: string }) => row.text)).toEqual(["queued text A", "second queued"]);
    expect(new Set(store.items().map(row => row.id)).size).toBe(2);
  } finally { f.adapter.dispose!(); }
});

for (const mode of ["auto", "steer"]) {
  test.each(["sent", "unsent", "uncertain", "commit-failure"])("runner " + mode + " keeps durable queue through write: %s", async stage => {
    const store = durableQueue(), stdout = new EventEmitter(), sink = vi.fn();
    const adapter = createCodexAdapter({ accountFollower: store.follower });
    const receive = (frame: object) => stdout.emit("data", JSON.stringify(frame) + "\n");
    const calls: Array<{ id: number; method: string; params: { input?: Array<{ text: string }> } }> = [];
    let attempts = 0, durableAtWrite = false;
    const runner = createSessionRunner({ sessionId: rpcSession, resumeSessionId: rpcSession, cwd: process.cwd(),
      adapter, onFrame: sink, spawn: () => ({ stdout, on() {}, kill() {}, stdin: { write(line) {
        const rpc = JSON.parse(line);
        calls.push(rpc);
        if (rpc.params?.input?.[0]?.text !== "queued") return;
        attempts++;
        durableAtWrite = store.items()[0]?.text === "queued";
        if (stage === "unsent") throw new Error("not written");
        if (stage === "uncertain") throw Object.assign(new Error("uncertain"), { written: true });
        if (stage === "commit-failure") store.save.mockReturnValueOnce(false);
        return false; // Node backpressure still accepts the write.
      } } }) });
    const ack = (method: string, result: object) => receive({ id: calls.find(r => r.method === method)!.id, result });
    const status = () => sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)?.[0].payload;
    try {
      ack("initialize", { userAgent: "test" });
      ack("account/login/start", { type: "chatgptAuthTokens" });
      ack("account/read", { account: { type: "chatgpt" } });
      ack("thread/resume", { thread: { id: rpcSession, turns: [] } });
      await runner.send("first", "first");
      ack("turn/start", { turn: { id: "ours" } });
      await runner.send("queued", "queued");
      const queued = status().items[0].id;
      const end = () => receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "ours" } });
      if (mode === "auto") expect(end).not.toThrow();
      else expect(runner.steerQueuedTurn(queued)).toBe(stage === "sent" || stage === "commit-failure");
      expect(durableAtWrite).toBe(true);
      expect(attempts).toBe(1);
      if (stage === "sent") {
        expect(store.items()).toHaveLength(0);
        expect(status().items).toHaveLength(0);
      } else {
        expect(store.items()).toMatchObject([{ id: queued, text: "queued" }]);
        expect(status().items).toMatchObject([{ id: queued, text: "queued" }]);
        if (stage === "unsent") {
          if (mode === "auto") expect(adapter.canWriteNow!("retry")).toBe(true);
        } else {
          expect(status().items[0]).toMatchObject({ paused: true, canResume: false, writePending: true });
          if (mode === "steer") end();
          expect(runner.steerQueuedTurn(queued)).toBe(false);
          expect(attempts).toBe(1);
        }
      }
    } finally { runner.stop(); }
  });
}

test.each(["sent", "uncertain", "failed_unsent"] as const)("queued wire only settles its own %s result", outcome => {
  const store = durableQueue(), f = rpcAdapter(undefined, undefined, store.follower);
  try {
    const queued = acknowledgedTurn(f);
    const wire = f.adapter.steerQueuedTurn!(queued);
    expect(JSON.parse(wire).method).toBe("turn/steer");
    const status = () => f.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)?.[0].payload;
    expect(status().items).toMatchObject([{ id: queued, writePending: true, paused: true, canResume: false }]);
    f.adapter.queuedTurnWriteResult!("wrong wire", "sent");
    expect(store.items()).toMatchObject([{ id: queued, writePending: true }]);
    expect(f.adapter.steerQueuedTurn!(queued)).toBe("");
    f.adapter.queuedTurnWriteResult!(wire, outcome);
    f.adapter.queuedTurnWriteResult!(wire, "sent");
    if (outcome === "sent") expect(store.items()).toHaveLength(0);
    else if (outcome === "failed_unsent") expect(f.adapter.steerQueuedTurn!(queued)).not.toBe("");
    else {
      const restarted = rpcAdapter(undefined, undefined, store.follower);
      try {
        restarted.ready();
        expect(restarted.adapter.steerQueuedTurn!(queued)).toBe("");
        expect(restarted.rpc("turn/start")).toBeUndefined();
      } finally { restarted.adapter.dispose!(); }
    }
  } finally { f.adapter.dispose!(); }
});

test("synchronous native completion drains the next row after queue write settlement", () => {
  const f = rpcAdapter();
  try {
    acknowledgedTurn(f);
    f.adapter.encodeUserTurn("second queued", "second");
    const started: string[] = [];
    f.io.write.mockImplementation((line: string) => {
      const rpc = JSON.parse(line);
      if (rpc.method === "turn/start") {
        started.push(rpc.params.input[0].text);
        if (started.length === 1) {
          f.receive({ id: rpc.id, result: { turn: { id: "sync" } } });
          f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "sync" } });
        }
      }
      return rpc;
    });
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "own" } });
    expect(started).toEqual(["queued text A", "second queued"]);
  } finally { f.adapter.dispose!(); }
});

function stillRunning(external?: string) {
  const f = overflowWithQueue();
  const snapshot = (running: boolean, other?: string) => ({ id: rpcSession, turns: [
    { id: "ours", status: running ? "inProgress" : "completed", items: [] },
    ...(other ? [{ id: other, status: "inProgress", items: [] }] : []),
  ] });
  f.receive({ id: f.rpc("thread/read").id, result: { thread: snapshot(true, external) } });
  return { ...f, update: (next?: string) => f.receive({ method: "thread/started", params: { thread: snapshot(false, next) } }) };
}

test.each(["add", "replace", "clear"])("snapshot after overflow read can %s deferred external", stage => {
  const f = stillRunning(stage === "add" ? undefined : "previous");
  try {
    const next = stage === "clear" ? undefined : "latest";
    f.update(next);
    const status = () => f.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)?.[0].payload;
    expect(status().canSteer).toBe(!next);
    const frames = f.end();
    if (next) {
      expect(f.rpc("turn/start")).toBeUndefined();
      expect(frames).toContainEqual(expect.objectContaining({ kind: "queue_status",
        payload: expect.objectContaining({ activeTurnId: next, canSteer: false }) }));
      f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: next } });
    }
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("first queued");
  } finally { f.adapter.dispose!(); }
});

for (const terminal of ["completed", "failed", "cancelled", "aborted"]) {
  test.each([true, false])("external " + terminal + " before stale overflow snapshot, read=%s", read => {
    const f = overflowWithQueue();
    try {
      f.end();
      f.receive({ method: "turn/" + terminal, params: { threadId: rpcSession, turn: { id: "other0" } } });
      if (!read) f.active();
      const frames = f.restore();
      expect(frames).not.toContainEqual(expect.objectContaining({ kind: "status", payload: { state: "running" } }));
      expect(f.rpc("turn/start")?.params.input[0].text).toBe("first queued");
    } finally { f.adapter.dispose!(); }
  });

  test("running replay ends before external queue on " + terminal, () => {
    const f = stillRunning("other0");
    try {
      const ordered: string[] = [];
      const record = (frame: ReturnType<typeof f.receive>[number]) => {
        if (frame.type !== "event") return;
        if (frame.kind === "term_turn") ordered.push("end");
        if (frame.kind === "queue_status" && frame.payload.activeTurnId === "other0") ordered.push("external");
      };
      f.adapter.setEventSink!(record);
      f.receive({ method: "turn/" + terminal, params: { threadId: rpcSession, turnId: "ours" } }).forEach(record);
      expect(ordered).toEqual(["end", "external"]);
    } finally { f.adapter.dispose!(); }
  });
}

test("foreign terminal cannot override the trusted overflow snapshot", () => {
  const f = overflowWithQueue();
  try {
    f.end();
    f.receive({ method: "turn/completed", params: { threadId: "unrelated", turnId: "other0" } });
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "other0", turn: { id: "different" } } });
    expect(f.restore()).toContainEqual(expect.objectContaining({ kind: "queue_status",
      payload: expect.objectContaining({ activeTurnId: "other0" }) }));
    expect(f.rpc("turn/start")).toBeUndefined();
  } finally { f.adapter.dispose!(); }
});

test.each(["prepared", "uncertain", "commit-failed", "restarted"])("pending queue codec roundtrips %s", stage => {
  const store = durableQueue(), { codec } = encryptedChannel();
  const f = rpcAdapter(undefined, undefined, store.follower);
  let current = f;
  try {
    const queued = acknowledgedTurn(f);
    const wire = f.adapter.steerQueuedTurn!(queued);
    if (stage === "commit-failed") store.save.mockReturnValueOnce(false);
    if (stage !== "prepared") f.adapter.queuedTurnWriteResult!(wire, stage === "commit-failed" ? "sent" : "uncertain");
    if (stage === "restarted") {
      f.adapter.dispose!();
      current = rpcAdapter(undefined, undefined, store.follower);
      current.ready();
    }
    const payload = current.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)![0].payload;
    expect(payload.items).toMatchObject([{ writePending: true, paused: true, canResume: false }]);
    const frame = { type: "cc_event", kind: "queue_status", sessionId: "native", e2ePeerRevision: 1, payload };
    const encrypted = codec.encryptOutbound(frame);
    expect(JSON.stringify(encrypted)).not.toContain("queued text A");
    expect(codec.decryptOutbound(encrypted)).toMatchObject({ payload });
    for (const value of [null, 1, "true", {}])
      expect(() => codec.encryptOutbound({ ...frame, payload: { ...payload,
        items: [...payload.items, { ...payload.items[0], writePending: value }] } })).toThrow();
  } finally { current.adapter.dispose!(); }
});

for (const mode of ["auto", "steer"]) {
  test.each(["connecting", "closing", "closed", "throw", "open"])("managed queue " + mode + " write while %s", async state => {
    const store = durableQueue(), sink = vi.fn();
    const calls: Array<{ id: number; method: string; params: { input?: Array<{ text: string }> } }> = [];
    class Socket extends EventEmitter {
      static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
      readyState = Socket.OPEN;
      constructor() { super(); socket = this; }
      send(line: string) {
        const rpc = JSON.parse(line);
        if (state === "throw" && rpc.params?.input?.[0]?.text === "queued") throw new Error("send interrupted");
        calls.push(rpc);
      }
      close() {}
      terminate() {}
    }
    let socket!: Socket;
    vi.resetModules();
    vi.doMock("ws", () => ({ default: Socket }));
    const { createCodexManagedSocketChild } = await import("../../src/codex-daemon-transport.js");
    vi.doUnmock("ws");
    const adapter = createCodexAdapter({ accountFollower: store.follower });
    const runner = createSessionRunner({ sessionId: rpcSession, resumeSessionId: rpcSession, cwd: process.cwd(),
      adapter, onFrame: sink, spawn: () => createCodexManagedSocketChild("/mock") });
    const receive = (frame: object) => socket.emit("message", JSON.stringify(frame));
    const ack = (method: string, result: object) => receive({ id: calls.find(r => r.method === method)!.id, result });
    try {
      ack("initialize", { userAgent: "test" });
      ack("account/login/start", { type: "chatgptAuthTokens" });
      ack("account/read", { account: { type: "chatgpt" } });
      ack("thread/resume", { thread: { id: rpcSession, turns: [] } });
      await runner.send("first", "first");
      ack("turn/start", { turn: { id: "ours" } });
      await runner.send("queued", "queued");
      const queued = store.items()[0].id;
      socket.readyState = state === "closing" ? Socket.CLOSING : state === "closed" ? Socket.CLOSED :
        state === "connecting" ? Socket.CONNECTING : Socket.OPEN;
      if (mode === "auto") receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "ours" } });
      else expect(runner.steerQueuedTurn(queued)).toBe(state === "open");
      if (state === "open") expect(store.items()).toHaveLength(0);
      else {
        expect(store.items()).toMatchObject([{ id: queued, text: "queued" }]);
        expect(!!store.items()[0].writePending).toBe(state === "throw");
      }
      socket.readyState = Socket.OPEN;
      socket.emit("open");
      expect(calls.filter(r => r.params?.input?.[0]?.text === "queued")).toHaveLength(state === "open" ? 1 : 0);
    } finally { runner.stop(); }
  });
}

test.each([rpcSession, "elsewhere", undefined])("overflow terminal nested thread identity %s", threadId => {
  const f = overflowWithQueue();
  try {
    f.end();
    f.receive({ method: "turn/failed", params: { turn: { id: "other0", threadId } } });
    f.restore();
    expect(Boolean(f.rpc("turn/start"))).toBe(threadId === rpcSession);
  } finally { f.adapter.dispose!(); }
});

for (const mode of ["auto", "steer"]) {
  test.each(["destroyed", "ended", "unwritable", "backpressure"])("stdio fallback queue " + mode + " on %s stream", async stage => {
    const store = durableQueue(), stdout = new EventEmitter(), sink = vi.fn();
    const stdin = new PassThrough({ highWaterMark: 1 });
    const calls: Array<{ id: number; method: string; params: { input?: Array<{ text: string }> } }> = [];
    stdin.on("data", data => calls.push(JSON.parse(data.toString())));
    stdin.on("error", () => {});
    const spawn = createCodexDaemonSpawn({ codexPath: "/mock", exists: () => true, externalAuth: true,
      spawn: () => ({ stdin, stdout, on() {}, kill() {} }) });
    const adapter = createCodexAdapter({ accountFollower: store.follower });
    const runner = createSessionRunner({ sessionId: rpcSession, resumeSessionId: rpcSession, cwd: process.cwd(),
      adapter, onFrame: sink, spawn });
    const receive = (frame: object) => stdout.emit("data", JSON.stringify(frame) + "\n");
    const ack = (method: string, result: object) => receive({ id: calls.find(r => r.method === method)!.id, result });
    try {
      ack("initialize", { userAgent: "test" });
      ack("account/login/start", { type: "chatgptAuthTokens" });
      ack("account/read", { account: { type: "chatgpt" } });
      ack("thread/resume", { thread: { id: rpcSession, turns: [] } });
      await runner.send("first", "first");
      ack("turn/start", { turn: { id: "ours" } });
      await runner.send("queued", "queued");
      const queued = store.items()[0].id;
      if (stage === "destroyed") stdin.destroy();
      if (stage === "ended") stdin.end();
      if (stage === "unwritable") Object.defineProperty(stdin, "writable", { value: false });
      if (stage === "backpressure") stdin.cork();
      const write = vi.spyOn(stdin, "write");
      if (mode === "auto") receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "ours" } });
      else expect(runner.steerQueuedTurn(queued)).toBe(stage === "backpressure");
      if (stage === "backpressure") {
        expect(write.mock.results[0].value).toBe(false);
        stdin.uncork();
        expect(store.items()).toHaveLength(0);
      } else {
        expect(write).not.toHaveBeenCalled();
        expect(store.items()).toMatchObject([{ id: queued, text: "queued" }]);
        expect(store.items()[0].writePending).toBeUndefined();
        if (mode === "auto") expect(adapter.canWriteNow!("retry")).toBe(true);
      }
      expect(calls.filter(r => r.params?.input?.[0]?.text === "queued")).toHaveLength(stage === "backpressure" ? 1 : 0);
    } finally { runner.stop(); stdin.destroy(); }
  });
}

test.each(["error", "missing", "foreign", "timeout"])("failed overflow read tracks later snapshot: %s", stage => {
  vi.useFakeTimers();
  const f = overflowWithQueue();
  try {
    const id = f.rpc("thread/read").id;
    if (stage === "timeout") vi.advanceTimersByTime(15001);
    else f.receive(stage === "error" ? { id, error: { message: "read failed" } } :
      { id, result: stage === "missing" ? {} : { thread: { id: "foreign", turns: [] } } });
    f.active();
    const status = f.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)![0].payload;
    expect(status.canSteer).toBe(false);
    expect(f.adapter.steerQueuedTurn!(status.items[0].id)).toBe("");
    const frames = f.end();
    expect(f.rpc("turn/start")).toBeUndefined();
    expect(frames).toContainEqual(expect.objectContaining({ kind: "term_turn",
      payload: expect.objectContaining({ continued: true }) }));
    f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId: "other0" } });
    expect(f.rpc("turn/start")?.params.input[0].text).toBe("first queued");
  } finally { f.adapter.dispose!(); vi.useRealTimers(); }
});

for (const method of ["turn/completed", "turn/failed", "turn/cancelled", "turn/aborted"]) {
  test.each([true, false])("pre-ACK external " + method + " survives eviction=%s", evict => {
    const f = overflowWithQueue({ method, evict });
    try {
      f.end();
      const frames = f.restore();
      expect(f.rpc("turn/start")?.params.input[0].text).toBe("first queued");
      expect(frames).not.toContainEqual(expect.objectContaining({ kind: "queue_status",
        payload: expect.objectContaining({ activeTurnId: "other0" }) }));
    } finally { f.adapter.dispose!(); }
  });

  test.each(["sent", "unsent"])("adopted external " + method + " only continues on actual drain: %s", outcome => {
    const f = overflowWithQueue();
    try {
      f.end();
      f.restore();
      if (outcome === "unsent") f.io.write.mockImplementationOnce(() => { throw new Error("not sent"); });
      const frames = f.receive({ method, params: { threadId: rpcSession, turnId: "other0" } });
      expect(frames).toContainEqual(expect.objectContaining({ kind: "term_turn",
        payload: expect.objectContaining({ continued: outcome === "sent" }) }));
      const sent = f.io.write.mock.calls.map(([line]) => JSON.parse(line)).filter(r => r.method === "turn/start");
      expect(sent).toHaveLength(1);
      expect(sent[0].params.input[0].text).toBe("first queued");
    } finally { f.adapter.dispose!(); }
  });
}

test("pre-ACK foreign thread terminal never retires a same-id local turn", () => {
  const f = overflowWithQueue({ method: "turn/completed", evict: true, foreign: true });
  try {
    f.end();
    expect(f.restore()).toContainEqual(expect.objectContaining({ kind: "queue_status",
      payload: expect.objectContaining({ activeTurnId: "other0" }) }));
    expect(f.rpc("turn/start")).toBeUndefined();
  } finally { f.adapter.dispose!(); }
});

for (const method of ["turn/completed", "turn/failed", "turn/cancelled", "turn/aborted"]) {
  test.each([true, false])("owned " + method + " continuation follows writes, replay=%s", replay => {
    const f = rpcAdapter();
    try {
      f.ready();
      const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "request"));
      const ack = () => f.receive({ id, result: { turn: { id: "own" } } });
      if (!replay) ack();
      f.adapter.encodeUserTurn("queued", "queued");
      const frames = f.receive({ method, params: { threadId: rpcSession, turnId: "own" } });
      if (replay) frames.push(...ack());
      expect(f.rpc("turn/start")?.params.input[0].text).toBe("queued");
      expect(frames).toContainEqual(expect.objectContaining({ kind: "term_turn",
        payload: expect.objectContaining({ continued: true }) }));
    } finally { f.adapter.dispose!(); }
  });
}

test.each(["turn/completed", "turn/failed"])("auth expiry pauses the queue on %s", method => {
  const f = rpcAdapter();
  try {
    const queued = acknowledgedTurn(f);
    const frames = f.receive({ method, params: { threadId: rpcSession, turn: { id: "own", error: "token_revoked" } } });
    expect(f.rpc("turn/start")).toBeUndefined();
    expect(frames).toContainEqual(expect.objectContaining({ kind: "term_turn",
      payload: expect.objectContaining({ continued: false }) }));
    const status = f.sink.mock.calls.filter(([e]) => e.kind === "queue_status").at(-1)![0].payload;
    expect(status.items).toMatchObject([{ id: queued, paused: true, canResume: false }]);
  } finally { f.adapter.dispose!(); }
});

test.each(["destroy", "end", "admission", "async-admission", "confirm", "backpressure"])(
  "controlled direct stdio checks physical writability: %s", async stage => {
    const adapter = createCodexAdapter(), stdout = new EventEmitter();
    const stdin = new PassThrough({ highWaterMark: 1 });
    const calls: Array<{ method: string; id: number }> = [];
    stdin.on("data", data => calls.push(JSON.parse(data.toString())));
    stdin.on("error", () => {});
    const runner = createSessionRunner({ adapter, cwd: process.cwd(), sessionId: rpcSession, resumeSessionId: rpcSession,
      onFrame: vi.fn(), spawn: () => ({ stdin, stdout, on() {}, kill() {} }) });
    const ack = (method: string, result: object) => stdout.emit("data",
      JSON.stringify({ id: calls.find(r => r.method === method)!.id, result }) + "\n");
    try {
      ack("initialize", { userAgent: "test" });
      ack("thread/resume", { thread: { id: rpcSession, turns: [] } });
      if (stage === "destroy") stdin.destroy();
      if (stage === "end") stdin.end();
      if (stage === "backpressure") stdin.cork();
      const write = vi.spyOn(stdin, "write"), handoff = vi.fn(), undo = vi.fn();
      const admit = vi.fn(() => {
        if (stage === "admission") stdin.destroy();
        if (stage === "async-admission") return Promise.resolve(() => { stdin.destroy(); return true; });
        return true;
      });
      const confirm = vi.fn((ready: () => boolean, rollback: (undo: () => void) => void) => {
        rollback(undo);
        if (stage === "confirm") stdin.destroy();
        return ready();
      });
      const result = await runner.send("direct", "request", () => true, handoff, admit, confirm, Symbol());
      if (stage === "backpressure") {
        expect(result).toBe("dispatched");
        expect(write.mock.results[0].value).toBe(false);
        stdin.uncork();
        expect(calls.filter(r => r.method === "turn/start")).toHaveLength(1);
        expect(handoff).toHaveBeenCalledOnce();
      } else {
        expect(result).toBe("skipped");
        expect(handoff).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        if (stage === "destroy" || stage === "end") expect(admit).not.toHaveBeenCalled();
        if (stage !== "confirm") expect(confirm).not.toHaveBeenCalled();
        else expect(undo).toHaveBeenCalledOnce();
        expect(adapter.canWriteNow!("next")).toBe(true);
      }
    } finally { runner.stop(); stdin.destroy(); }
  });

for (const method of ["turn/completed", "turn/failed", "turn/cancelled", "turn/aborted"]) {
  test.each(["before", "owned", "external", "restoring"])(
    "nested thread conflict never ends " + method + " at %s", stage => {
      const external = stage === "external" || stage === "restoring";
      const restore = external ? overflowWithQueue() : undefined;
      const f = restore ?? rpcAdapter();
      try {
        const turnId = external ? "other0" : "own";
        let rpc: number | undefined;
        if (restore) {
          restore.end();
          restore.active();
          if (stage === "external") restore.restore();
        } else {
          f.ready();
          rpc = JSON.parse(f.adapter.encodeUserTurn("first", "first")).id;
          if (stage === "owned") f.receive({ id: rpc, result: { turn: { id: turnId } } });
          f.adapter.encodeUserTurn("queued", "queued");
        }
        const frames = f.receive({ method, params: { threadId: rpcSession, turnId,
          turn: { id: turnId, threadId: "foreign", error: "token_revoked" } } });
        if (stage === "before") frames.push(...f.receive({ id: rpc, result: { turn: { id: turnId } } }));
        if (stage === "restoring") restore!.restore();
        expect(frames.some(frame => frame.type === "event" && (frame.kind === "term_turn" || frame.kind === "auth_expired"))).toBe(false);
        expect(f.rpc("turn/start")).toBeUndefined();
        if (!external) expect(f.adapter.steerLiveTurn!("guide")).not.toBe("");
        f.receive({ method: "turn/completed", params: { threadId: rpcSession, turnId } });
        expect(f.rpc("turn/start")).toBeDefined();
      } finally { f.adapter.dispose!(); }
    });
}

for (const method of ["turn/completed", "turn/failed"]) {
  test.each(["lost", "snapshot", "snapshot-no-items", "both", "external", "external-after-read"])(
    "overflow preserves auth expiry for " + method + " from %s", stage => {
      const ext = stage.startsWith("external");
      const deferred = ext ? overflowWithQueue() : undefined;
      const f = deferred ?? rpcAdapter();
      const all: ReturnType<typeof f.receive> = [];
      const receive = (frame: object) => all.push(...f.receive(frame));
      try {
        if (deferred) {
          deferred.active();
          if (stage === "external-after-read") receive({ id: f.rpc("thread/read").id,
            result: { thread: { id: rpcSession, turns: [{ id: "ours", status: "running", items: [] }] } } });
          receive({ method, params: { threadId: rpcSession, turn: { id: "other0", error: { message: "token_revoked" } } } });
          all.push(...deferred.end());
          if (stage === "external") all.push(...deferred.restore());
        } else {
          f.ready();
          const { id } = JSON.parse(f.adapter.encodeUserTurn("first", "first"));
          const params = { threadId: rpcSession, turn: { id: "ours", status: "failed",
            ...(!stage.startsWith("snapshot") ? { error: { message: "x".repeat(4000) + " token_revoked" } } : {}) } };
          receive({ method, params });
          for (let i = 0; i < 65; i++) receive({ method: "turn/started", params: { threadId: rpcSession, turnId: "other" + i } });
          receive({ id, result: { turn: { id: "ours" } } });
          f.adapter.encodeUserTurn("queued", "queued");
          const read = f.rpc("thread/read").id;
          receive(stage === "lost" ? { id: read, error: { message: "offline" } } : { id: read, result: { thread: {
            id: rpcSession, turns: [{ id: "ours", status: "failed", error: { message: "token_revoked" },
              ...(stage === "snapshot-no-items" ? {} : { items: [] }) }],
          } } });
        }
        const frames = [...f.sink.mock.calls.map(([frame]) => frame), ...all];
        expect(frames.filter(frame => frame.kind === "auth_expired")).toHaveLength(1);
        expect(frames.find(frame => frame.kind === "term_turn" && !frame.payload.running)?.payload.continued).toBe(false);
        expect(f.rpc("turn/start")).toBeUndefined();
        expect(frames.filter(frame => frame.kind === "queue_status").at(-1)?.payload.items[0]).toMatchObject({ paused: true, canResume: false });
      } finally { f.adapter.dispose!(); }
    });
}
