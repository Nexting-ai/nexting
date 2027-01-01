import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { PUSH_IPC_CHANNEL, PushIpc, SelfHostedPushEndpoint, type PushIpcMessage } from "../src/selfhost/push-endpoint.js";
import { OFFICIAL_PUSH_BUNDLE_ID, type PushFrame, type PushScope } from "../src/selfhost/push-protocol.js";
import { PushSignalTap, classifyTurnEvent, sessionDisplayTitle } from "../src/selfhost/push-signals.js";
import type { SequenceReceiverScope } from "../src/selfhost/sequence-recovery.js";
import { createIdentity } from "../../../../apps/web/src/crypto.js";
import { BrowserPushRegistration, shouldRegisterPush } from "../../../../apps/web/src/push-registration.js";

const TOKEN = "ab".repeat(32);

test("only in-flight registrations retain one parent listener across engines", async () => {
  const parent = Object.assign(new EventEmitter(), { connected: true, send: (_: unknown) => true });
  const parentHandler = () => {};
  parent.on("message", parentHandler);
  const clients = Array.from({ length: 15 }, () => new PushIpc(parent));
  expect(parent.listeners("message")).toEqual([parentHandler]);
  const commands = clients.map((_, i) => ({ channel: PUSH_IPC_CHANNEL, type: "unregister", deviceId: "phone", requestId: "req-" + i, engine: "cc" } as const));
  const pending = clients.map((client, i) => client.request(commands[i]!));
  expect(parent.listenerCount("message")).toBe(2);
  expect(await clients[1]!.request(commands[0]!)).toBe("unavailable");
  parent.emit("message", { ...commands[0], type: "reply", state: "unexpected" });
  for (const cmd of [...commands].reverse()) parent.emit("message", { ...cmd, type: "reply", state: "self_hosted" });
  expect(await Promise.all(pending)).toEqual(clients.map(() => "self_hosted"));
  expect(parent.listeners("message")).toEqual([parentHandler]);
  expect(parent.listenerCount("disconnect")).toBe(0);
});

test("push parent disconnect, failed send, synchronous response and timeout leave no listener", async () => {
  const command = { channel: PUSH_IPC_CHANNEL, type: "unregister", deviceId: "phone", requestId: "req", engine: "cc" } as const;
  const parent = Object.assign(new EventEmitter(), { connected: true, send: (_: unknown) => true });
  const client = new PushIpc(parent, 50);
  const failed = client.request(command);
  parent.emit("disconnect");
  expect(await failed).toBe("unavailable");
  expect(parent.listenerCount("message")).toBe(0);
  parent.send = () => { throw new Error("closed"); };
  expect(await client.request(command)).toBe("unavailable");
  expect(parent.listenerCount("message")).toBe(0);
  parent.send = () => parent.emit("message", { ...command, type: "reply", state: "self_hosted" });
  expect(await client.request(command)).toBe("self_hosted");
  expect(parent.listenerCount("message")).toBe(0);
  parent.send = () => true;
  expect(await client.request(command)).toBe("unavailable");
  expect(parent.listenerCount("message")).toBe(0);
  expect(parent.listenerCount("disconnect")).toBe(0);
});

/** Stands in for the guardian: records what the bridge sends up, answers. */
class FakeParent extends EventEmitter {
  connected = true;
  readonly sent: PushIpcMessage[] = [];
  answer: "registered" | "unregistered" | "self_hosted" | null = "registered";
  send = (message: unknown): boolean => {
    const value = message as PushIpcMessage;
    this.sent.push(value);
    if ((value.type === "register" || value.type === "unregister") && this.answer) {
      setImmediate(() => this.emit("message", { channel: PUSH_IPC_CHANNEL, type: "reply", requestId: value.requestId, state: this.answer }));
    }
    return true;
  };
}

async function fixture(engine: PushScope["engine"] = "cc") {
  const bridge = generateDeviceKeyPair(), phone = await createIdentity();
  const scope: PushScope = { accountScope: "selfhost:test", engine, bridgeId: "bridge-1", sourceDeviceId: "bridge-1",
    senderDeviceId: "phone-1", bridgeEpoch: randomUUID(), peerRevision: 3, requestId: randomUUID() };
  let current: SequenceReceiverScope | null = { accountScope: scope.accountScope, engine, bridgeId: scope.bridgeId, sourceDeviceId: scope.sourceDeviceId,
    bridgeEpoch: scope.bridgeEpoch, peerRevision: scope.peerRevision, peers: [{ deviceId: "phone-1", publicKey: phone.publicKey }] };
  let now = 1000;
  const parent = new FakeParent();
  const endpoint = new SelfHostedPushEndpoint({ deviceIdentity: () => bridge }, () => current, engine, new PushIpc(parent, 200), () => now);
  const registration = (bundleId = OFFICIAL_PUSH_BUNDLE_ID, titleEnabled = true) =>
    ({ deviceId: "phone-1", token: TOKEN, apnsEnvironment: "sandbox" as const, bundleId, titleEnabled });
  const exchange = async (request: ConstructorParameters<typeof BrowserPushRegistration>[3], phoneScope = scope, identity = phone) => {
    const browser = new BrowserPushRegistration({ ...phoneScope, requestId: randomUUID() }, identity, bridge.publicKeyB64, request, () => now);
    const challenge = await endpoint.handle(await browser.begin());
    const submit = await browser.receive(challenge) as PushFrame;
    const result = await endpoint.handle(submit);
    return { browser, submit, state: await browser.receive(result) };
  };
  return { bridge, phone, scope, parent, endpoint, registration, exchange, setScope: (value: SequenceReceiverScope | null) => { current = value; }, advance: (ms: number) => { now += ms; } };
}

test("phone registers over the encrypted exchange; the computer receives exactly the sealed fields", async () => {
  const f = await fixture();
  const { submit, state } = await f.exchange({ op: "register", registration: f.registration(OFFICIAL_PUSH_BUNDLE_ID, false) });
  expect(state).toBe("registered");
  expect(submit.type).toBe("selfhost_push_register");
  // What the relay routes: sealed payload, no token, no bundle id.
  expect(submit.payload.startsWith("e2e:v1:")).toBe(true);
  expect(JSON.stringify(submit)).not.toContain(TOKEN);
  expect(JSON.stringify(submit)).not.toContain(OFFICIAL_PUSH_BUNDLE_ID);
  expect(f.parent.sent).toHaveLength(1);
  expect(f.parent.sent[0]).toMatchObject({ channel: PUSH_IPC_CHANNEL, type: "register", engine: "cc",
    registration: { deviceId: "phone-1", token: TOKEN, apnsEnvironment: "sandbox", bundleId: OFFICIAL_PUSH_BUNDLE_ID, titleEnabled: false } });

  const off = await f.exchange({ op: "unregister" });
  expect(off.submit.type).toBe("selfhost_push_unregister");
  expect(f.parent.sent[1]).toMatchObject({ type: "unregister", deviceId: "phone-1" });
});

test("a build with another bundle id is answered on the computer and its token goes nowhere", async () => {
  const f = await fixture();
  expect(shouldRegisterPush("dev.example.agentcontrol")).toBe(false);
  expect(shouldRegisterPush(OFFICIAL_PUSH_BUNDLE_ID)).toBe(true);
  const { state } = await f.exchange({ op: "register", registration: f.registration("dev.example.agentcontrol") });
  expect(state).toBe("unsupported_app");
  expect(f.parent.sent).toHaveLength(0);
});

test("without a launcher (no IPC) or with a self-hosted relay the phone learns why there is no lock-screen push", async () => {
  const f = await fixture();
  f.parent.connected = false;
  expect((await f.exchange({ op: "register", registration: f.registration() })).state).toBe("unavailable");
  f.parent.connected = true; f.parent.answer = "self_hosted";
  expect((await f.exchange({ op: "register", registration: f.registration() })).state).toBe("self_hosted");
  f.parent.answer = null; // launcher never answers
  expect((await f.exchange({ op: "register", registration: f.registration() })).state).toBe("unavailable");
});

test("the relay cannot register its own token in a phone's name, replay, or cross scopes", async () => {
  const f = await fixture();
  // An attacker with its own key but the phone's device id: the challenge is
  // wrapped to the phone's registered key, which the attacker cannot open.
  const attacker = await createIdentity();
  await expect(f.exchange({ op: "register", registration: f.registration() }, f.scope, attacker)).rejects.toThrow();
  expect(f.parent.sent).toHaveLength(0);

  const browser = new BrowserPushRegistration(f.scope, f.phone, f.bridge.publicKeyB64, { op: "register", registration: f.registration() });
  const begin = await browser.begin();
  for (const field of ["accountScope", "engine", "bridgeId", "sourceDeviceId", "bridgeEpoch"] as const) {
    await expect(f.endpoint.handle({ ...begin, [field]: field === "engine" ? "codex" : "wrong" })).rejects.toThrow();
  }
  await expect(f.endpoint.handle({ ...begin, peerRevision: 4 })).rejects.toThrow();
  await expect(f.endpoint.handle({ ...begin, senderDeviceId: "stranger" })).rejects.toThrow();
  await expect(f.endpoint.handle({ ...begin, extra: 1 })).rejects.toThrow();
  const submit = await browser.receive(await f.endpoint.handle(begin)) as PushFrame;
  await f.endpoint.handle(submit);
  await expect(f.endpoint.handle(submit)).rejects.toThrow(); // single use
  expect(f.parent.sent).toHaveLength(1);

  // A registration naming another device is refused even when sealed.
  expect(() => new BrowserPushRegistration(f.scope, f.phone, f.bridge.publicKeyB64,
    { op: "register", registration: { ...f.registration(), deviceId: "phone-2" } })).toThrow();
  // A revoked phone (gone from the directory) cannot start one.
  f.setScope(null);
  const late = new BrowserPushRegistration({ ...f.scope, requestId: randomUUID() }, f.phone, f.bridge.publicKeyB64, { op: "unregister" });
  await expect(f.endpoint.handle(await late.begin())).rejects.toThrow();
});

test("an exchange expires after 15 seconds", async () => {
  const f = await fixture();
  const browser = new BrowserPushRegistration(f.scope, f.phone, f.bridge.publicKeyB64, { op: "register", registration: f.registration() }, () => 1000);
  const submit = await browser.receive(await f.endpoint.handle(await browser.begin())) as PushFrame;
  f.advance(15_001);
  await expect(f.endpoint.handle(submit)).rejects.toThrow();
  expect(f.parent.sent).toHaveLength(0);
});

test("a revoked phone is reported to the launcher", async () => {
  const f = await fixture();
  f.endpoint.observeControl({ type: "e2e_peer_keys_changed", revision: 4 });
  f.endpoint.observeControl({ type: "e2e_peer_keys_changed", revision: 5, reason: "device_revoked", deviceId: "phone-1" });
  expect(f.parent.sent).toEqual([{ channel: PUSH_IPC_CHANNEL, type: "revoked", engine: "cc", deviceId: "phone-1" }]);
});

test("signals: each engine's completion and approval notify once; replays, questions and unfinished turns do not", () => {
  const signals: unknown[] = [];
  const tap = new PushSignalTap(signal => signals.push(signal));
  const cc = (payload: Record<string, unknown>) => ({ type: "cc_event", kind: "term_turn", sessionId: "s-cc", payload });
  // Startup replay of a turn finished before this bridge started: no signal.
  tap.observe(cc({ running: false, outcome: "completed", requestId: "native:u0", turnId: "u0" }));
  tap.observe({ type: "cc_snapshot", sessions: [{ sessionId: "s-cc", title: "  Fix   the login " }, { sessionId: "s-x", title: "e2e:v1:sealed" }] });
  tap.observe(cc({ running: true, turnId: "u1" }));
  tap.observe(cc({ running: false })); // PTY idle marker: no outcome
  tap.observe(cc({ running: false, outcome: "completed", turnId: "u1", eventId: "e1" }));
  tap.observe(cc({ running: false, outcome: "completed", turnId: "u1", eventId: "e1" })); // latched re-emit
  tap.observe(cc({ running: true, turnId: "u2" }));
  tap.observe(cc({ running: false, outcome: "failed", turnId: "u2" }));
  tap.observe(cc({ running: false, outcome: "cancelled", turnId: "u2" }));
  tap.observe({ type: "cc_control_request", sessionId: "s-cc", controlRequestId: "c1", toolName: "Bash", input: { command: "rm -rf" } });
  tap.observe({ type: "cc_control_request", sessionId: "s-cc", controlRequestId: "c1", toolName: "Bash" });
  tap.observe({ type: "cc_control_request", sessionId: "s-cc", controlRequestId: "q1", toolName: "AskUserQuestion" });
  tap.observe({ type: "cc_term_prompt", termId: "t", sessionId: "s-cc", promptId: "p1", kind: "permission" });
  tap.observe({ type: "cc_term_prompt", termId: "t", sessionId: "s-cc", promptId: "p2", kind: "select" });
  // Cursor: live completion once (activity and delivery for one intent), no history.
  tap.observe({ type: "cursor_event", kind: "activity", sessionId: "s-cu", payload: { state: "working", intentId: "i1" }, live: true });
  tap.observe({ type: "cursor_event", kind: "activity", sessionId: "s-cu", payload: { state: "completed", intentId: "i1" }, live: true });
  tap.observe({ type: "cursor_event", kind: "delivery", sessionId: "s-cu", payload: { state: "completed", intentId: "i1" }, live: true });
  tap.observe({ type: "cursor_event", kind: "activity", sessionId: "s-cu", payload: { state: "completed", intentId: "i0" }, live: false });
  tap.observe({ type: "cursor_event", kind: "permission", sessionId: "s-cu", payload: { requestId: "r1" }, live: true });
  tap.observe({ type: "cursor_event", kind: "question", sessionId: "s-cu", payload: { requestId: "r2" }, live: true });
  // Grok / ACP.
  tap.observe({ type: "gb_event", sessionId: "s-gb", kind: "activity_status", payload: { active: true, requestId: "g1" } });
  tap.observe({ type: "gb_event", sessionId: "s-gb", kind: "turn_completed", payload: { requestId: "g1", outcome: "end_turn" } });
  tap.observe({ type: "gb_event", sessionId: "s-gb", kind: "activity_status", payload: { active: true, requestId: "g2" } });
  tap.observe({ type: "gb_event", sessionId: "s-gb", kind: "turn_completed", payload: { requestId: "g2", outcome: "refusal" } });
  tap.observe({ type: "gb_event", sessionId: "s-gb", kind: "control_request", payload: { promptId: "pr1" } });
  tap.observe({ type: "gb_event", sessionId: "s-gb", kind: "control_request", payload: { promptId: "pr1" } }); // repeated with each catalog
  tap.observe({ type: "gb_event", sessionId: "__grok_control__", kind: "control_request", payload: { promptId: "pr9" } });
  // Claude Code completion watched live (stamped with its transcript row),
  // first seen without a running signal because observation began mid-turn.
  tap.observe({ type: "cc_event", kind: "term_turn", sessionId: "s-cc2", payload: { running: false, outcome: "completed", turnId: "v1", eventId: "row-9" } });
  expect(signals).toEqual([
    { kind: "done", sessionId: "s-cc", eventKey: "done:s-cc:u1", sessionTitle: "Fix the login" },
    { kind: "needs_approval", sessionId: "s-cc", eventKey: "control:s-cc:c1", sessionTitle: "Fix the login" },
    { kind: "needs_approval", sessionId: "s-cc", eventKey: "control:s-cc:p1", sessionTitle: "Fix the login" },
    { kind: "done", sessionId: "s-cu", eventKey: "done:s-cu:i1" },
    { kind: "needs_approval", sessionId: "s-cu", eventKey: "control:s-cu:r1" },
    { kind: "done", sessionId: "s-gb", eventKey: "done:s-gb:g1" },
    { kind: "needs_approval", sessionId: "s-gb", eventKey: "control:s-gb:pr1" },
    { kind: "done", sessionId: "s-cc2", eventKey: "done:s-cc2:v1" },
  ]);
  expect(classifyTurnEvent({ type: "cc_event", kind: "transcript_append", sessionId: "s", payload: { entries: [] } })).toBeNull();
  expect(sessionDisplayTitle({ displayName: "", title: "", summary: "First question" })).toBe("First question");
});

test("endpoint forwards signals with the engine and the catalog title", async () => {
  const f = await fixture("codex");
  f.endpoint.observe({ type: "cc_snapshot", sessions: [{ sessionId: "t1", title: "Refactor" }] });
  f.endpoint.observe({ type: "cc_event", kind: "term_turn", sessionId: "t1", payload: { running: true, turnId: "x" } });
  f.endpoint.observe({ type: "cc_event", kind: "term_turn", sessionId: "t1", payload: { running: false, outcome: "completed", turnId: "x" } });
  expect(f.parent.sent).toEqual([{ channel: PUSH_IPC_CHANNEL, type: "signal", engine: "codex", kind: "done", sessionId: "t1", sessionTitle: "Refactor" }]);
});
