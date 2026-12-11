import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { startCursorBridge, type CursorBridgeRuntimeHandle } from "../src/cursor/cursor-bridge-runtime.js";
import { normalizeCursorCapabilities } from "../src/cursor/acp-capabilities.js";
import type { CursorAcpClient } from "../src/cursor/acp-client.js";
import { generateDeviceKeyPair, openEnvelope, sealEnvelope, unwrapCEK } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence, type SessionKeyPersistence } from "../src/e2e/key-store.js";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { createBridgeObserver } from "../src/bridge-observation.js";
import { CONTROLLED_SECURITY_TEST_TIMEOUT_MS, controlledSecurity } from "./helpers/controlled-security.js";

vi.setConfig({ testTimeout: CONTROLLED_SECURITY_TEST_TIMEOUT_MS });

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanups.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  if (errors.length) throw new AggregateError(errors, "Cursor key-sync fixture cleanup failed");
});
const scope = "synthetic-cursor-keys";
function temporary() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-cursor-keys-"));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true })); return directory;
}
function journal() {
  const events = new EventEmitter(), values: Record<string, any>[] = [];
  return {
    values,
    record(value: Record<string, any>) { values.push(value); events.emit("value"); },
    async wait(predicate: (value: Record<string, any>) => boolean, signal: AbortSignal) {
      for (;;) {
        signal.throwIfAborted();
        const found = values.find(predicate); if (found) return found;
        await once(events, "value", { signal });
      }
    },
  };
}
function trustedStores() {
  const root = temporary(), profile = path.join(root, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
  const security = controlledSecurity(root);
  const stores = createSelfHostedE2EStores("ai.nexting.selfhost.0123456789abcdef01234567.cursor", profile,
    { platform: "darwin", securityCommand: security.command, securityCommandArgs: security.commandArgs });
  return { root, profile, security, ...stores };
}
function seed(p: SessionKeyPersistence, ids: string[], peer: { deviceId: string; publicKey: string }) {
  p.prepareSessions!(scope, "cursor", ids.map(sessionId => ({ sessionId, minRevision: 1 })));
  p.beginPeerSyncGeneration!(scope, "cursor", { revision: 1, peers: [peer] }, ids);
  p.recordPeerSyncWraps!(scope, "cursor", 1, ids.map(sessionId => ({ sessionId, keyRevision: 1, recipients: [peer] })));
  p.completePeerSyncSessions!(scope, "cursor", 1, ids); p.commitPeerSyncGeneration!(scope, "cursor", 1);
}

/** Actual Cursor runtime and HTTP/WebSocket, with a synthetic in-process ACP
 * peer and the real sealed catalog using only the controlled security binary. */
async function runtime(ids: string[], persistence: SessionKeyPersistence, peer: { deviceId: string; publicKey: string }, selfhost = true) {
  const home = temporary(); vi.spyOn(os, "homedir").mockReturnValue(home);
  if (selfhost) {
    const state = path.join(home, "isolated-state"); fs.mkdirSync(state, { mode: 0o700 });
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", state);
    vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", scope);
  }
  const messages = journal(), logs = journal(), uploads: Record<string, any>[] = [];
  const phases = journal(), observer = createBridgeObserver({ engine: "cursor", persist: false });
  const phase = observer.phase;
  vi.spyOn(observer, "phase").mockImplementation((...args) => {
    const handle = phase(...args);
    return { ...handle, fail(code) { handle.fail(code); phases.record({ type: args[0], status: "failed", code }); } };
  });
  const identity = generateDeviceKeyPair();
  const caps = normalizeCursorCapabilities({ agentInfo: { name: "Synthetic Cursor", version: "1" }, authMethods: [],
    agentCapabilities: { sessionCapabilities: { list: {}, resume: {} }, loadSession: true } });
  const native = { initialize: vi.fn(async () => caps),
    listSessions: vi.fn(async () => ({ sessions: ids.map(sessionId => ({ sessionId, cwd: home, title: sessionId })) })),
    onEvent: () => () => {}, stop: async () => {}, close: async () => {},
  } as unknown as CursorAcpClient;
  let live: WebSocket | undefined, bridge: CursorBridgeRuntimeHandle | undefined;
  let rejectUpload: { sessionId: string; keyRevision?: number } | undefined;
  let uploadHook: ((body: Record<string, any>) => Promise<void>) | undefined;
  let directory: { revision: number; peers: typeof peer[]; sessionKeyBatch?: boolean } = { revision: 1, peers: [peer] };
  const batchSizes: number[] = [];
  const connections = journal();
  const server = http.createServer(async (request, response) => {
    const json = (body: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (request.url === "/api/v1/e2e/policy") { json({ enabled: true, revision: 1, accountScope: scope }); return; }
    if (request.url === "/api/v1/cursor/device-keys") { response.writeHead(204).end(); return; }
    if (request.url?.startsWith("/api/v1/cursor/peer-keys")) { json(directory); return; }
    if (request.url === "/api/v1/cursor/session-keys/batch") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const { entries } = JSON.parse(Buffer.concat(chunks).toString());
      batchSizes.push(entries.length);
      if (entries.some((entry: { sessionId: string }) => entry.sessionId === rejectUpload?.sessionId)) {
        response.writeHead(503).end(); return;
      }
      uploads.push(...entries);
      response.writeHead(204).end(); return;
    }
    if (request.url === "/api/v1/cursor/session-keys") {
      const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()); uploads.push(body);
      await uploadHook?.(body);
      const rejected = body.sessionId === rejectUpload?.sessionId &&
        (rejectUpload.keyRevision === undefined || body.keyRevision === rejectUpload.keyRevision);
      response.writeHead(rejected ? 503 : 204).end(); return;
    }
    response.writeHead(404).end();
  });
  const websocket = new WebSocketServer({ server });
  websocket.on("connection", socket => { live = socket;
    socket.on("close", (code, reason) => {
      connections.record({ code, reason: reason.toString() });
      messages.record({ type: "fixture_socket_closed", code, reason: reason.toString() });
    });
    socket.on("message", raw => {
    const frame = JSON.parse(raw.toString()); messages.record(frame);
    if (frame.type === "heartbeat") socket.send(JSON.stringify({ type: "heartbeat_ack" }));
  }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  if (selfhost) vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", origin);
  const fetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    expect(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).origin).toBe(origin);
    return fetch(input, init);
  });
  cleanups.push(async () => {
    await bridge?.stop(); for (const socket of websocket.clients) socket.terminate();
    await new Promise<void>(resolve => websocket.close(() => resolve()));
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  });
  bridge = startCursorBridge({ url: origin.replace("http:", "ws:"), token: "synthetic", bridgeId: "synthetic-bridge", accountDeviceId: "synthetic-device",
    home, cursorRuntimeKind: "legacy_acp", cursorAcpClientFactory: () => native,
    cursorAcpSessionsRoot: path.join(home, "sessions"), cursorOperationStorePath: path.join(home, "operations.sqlite"),
    cursorDesktopLoginReader: async () => undefined,
    e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: persistence,
    observer, onLog: message => logs.record({ message }), snapshotIntervalMs: 60_000,
    cursorReconnectDelayMs: () => 1,
  });
  const signal = AbortSignal.timeout(CONTROLLED_SECURITY_TEST_TIMEOUT_MS);
  await messages.wait(frame => frame.type === "cursor_hello", signal);
  return { messages, logs, uploads, batchSizes, signal, phases,
    async receive(frame: Record<string, unknown>) {
      // WS ordering makes pong a transport barrier after the preceding frame
      // handler; it proves supersession happened before releasing held HTTP.
      const observed = once(live!, "pong", { signal });
      live!.send(JSON.stringify(frame)); live!.ping(); await observed;
    },
    enable: () => live!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1, accountScope: scope, ...(selfhost ? { selfhostRecovery: "cursor-local-v1" } : {}) })),
    reject: (sessionId?: string, keyRevision?: number) => { rejectUpload = sessionId === undefined ? undefined : { sessionId, keyRevision }; },
    onUpload: (hook: typeof uploadHook) => { uploadHook = hook; },
    directory: (next: typeof directory) => { directory = next; },
    closed: () => connections.wait(() => true, signal),
    hello: (count: number) => messages.wait(() => messages.values.filter(frame => frame.type === "cursor_hello").length >= count, signal),
    stop: () => bridge!.stop(),
    ready: (count = 1) => messages.wait(() => messages.values.filter(frame => frame.type === "e2e_policy_ack").length >= count, signal),
  };
}

it("selfhost warm catalog adds a canonical key using bounded trusted transactions, not one write per existing session", async () => {
  const f = trustedStores(), p = f.persistence;
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const old = Array.from({ length: 24 }, (_, index) => `existing-${index}`); seed(p, old, peer);
  const complete = vi.spyOn(p, "completePeerSyncSession"), completeBatch = vi.spyOn(p, "completePeerSyncSessions");
  const record = vi.spyOn(p, "recordPeerSyncWrap"), recordBatch = vi.spyOn(p, "recordPeerSyncWraps");
  const load = vi.spyOn(p, "loadSessions"), prepare = vi.spyOn(p, "prepareSessions");
  const fRuntime = await runtime([...old, "new-canonical"], p, peer);
  const before = f.security.invocations().length;
  fRuntime.enable(); await fRuntime.ready();
  const calls = f.security.invocations().slice(before);
  expect(fRuntime.uploads.map(row => row.sessionId)).toEqual(["new-canonical"]);
  expect(complete).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled();
  expect(load).toHaveBeenCalledTimes(1); expect(prepare).toHaveBeenCalledTimes(1);
  expect(completeBatch).toHaveBeenCalledTimes(1); expect(recordBatch).toHaveBeenCalledTimes(1);
  // Five catalog transactions have two trusted-root writes each; the first
  // encrypted snapshot also commits its independent sender-sequence anchor.
  expect(calls.filter(call => call.command[0] === "add-generic-password").length).toBeLessThanOrEqual(15);
  expect(calls.length).toBeLessThan(70);
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending).toBeNull();
});

it("synchronizes an authorized phone in bounded batches and does not acknowledge rejected keys", async () => {
  const p = memorySessionKeyPersistence();
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const ids = Array.from({ length: 35 }, (_, i) => "session-" + String(i).padStart(2, "0"));
  const f = await runtime(ids, p, peer);
  f.directory({ revision: 1, peers: [peer], sessionKeyBatch: true });
  f.reject(ids[34]);
  f.enable();
  await f.phases.wait(entry => entry.type === "key_sync" && entry.status === "failed", f.signal);
  expect(f.batchSizes).toEqual([32, 3]);
  expect(f.uploads.map(entry => entry.sessionId)).toEqual(ids.slice(0, 32));
  f.reject();
  await f.hello(2);
  f.enable();
  await f.ready();
  expect(f.batchSizes).toEqual([32, 3, 3]);
  expect(f.uploads.map(entry => entry.sessionId)).toEqual(ids);
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending).toBeNull();
});

it("official Cursor keeps its established per-session completion and wrap receipts", async () => {
  const p = memorySessionKeyPersistence(), peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const complete = vi.spyOn(p, "completePeerSyncSession"), completeBatch = vi.spyOn(p, "completePeerSyncSessions");
  const record = vi.spyOn(p, "recordPeerSyncWrap"), recordBatch = vi.spyOn(p, "recordPeerSyncWraps");
  const f = await runtime(["one", "two"], p, peer, false); f.enable(); await f.ready();
  expect(complete).toHaveBeenCalledTimes(2); expect(record).toHaveBeenCalledTimes(2);
  expect(completeBatch).not.toHaveBeenCalled(); expect(recordBatch).not.toHaveBeenCalled();
});

it.each(["http", "before-receipts", "after-receipts", "generation-commit"] as const)(
  "selfhost %s failure keeps readiness closed and retries only keys without durable receipts", async fault => {
    const { persistence: p } = trustedStores();
    const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
    const ids = ["durable", "pending-a", "pending-b"];
    p.prepareSessions!(scope, "cursor", ids.map(sessionId => ({ sessionId, minRevision: 1 })));
    p.beginPeerSyncGeneration!(scope, "cursor", { revision: 1, peers: [peer] }, ids);
    p.recordPeerSyncWraps!(scope, "cursor", 1, [{ sessionId: "durable", keyRevision: 1, recipients: [peer] }]);
    const realRecord = p.recordPeerSyncWraps!, realCommit = p.commitPeerSyncGeneration!;
    let failed = false;
    vi.spyOn(p, "recordPeerSyncWraps").mockImplementation((...args) => {
      if (!failed && fault === "before-receipts") { failed = true; throw new Error("synthetic receipt write failure"); }
      realRecord(...args);
      if (!failed && fault === "after-receipts") { failed = true; throw new Error("synthetic receipt confirmation lost"); }
    });
    vi.spyOn(p, "commitPeerSyncGeneration").mockImplementation((...args) => {
      if (!failed && fault === "generation-commit") { failed = true; throw new Error("synthetic commit failure"); }
      realCommit(...args);
    });
    const load = vi.spyOn(p, "loadSessions");
    const f = await runtime(ids, p, peer);
    if (fault === "http") f.reject("pending-b");
    f.enable(); await f.closed();
    expect(f.uploads.map(row => row.sessionId)).toEqual(["pending-a", "pending-b"]);
    expect(f.messages.values.some(frame => frame.type === "e2e_policy_ack" || frame.type === "cursor_snapshot")).toBe(false);
    const pending = p.loadPeerSyncMetadata!(scope, "cursor")!.pending!;
    const durable = fault === "after-receipts" || fault === "generation-commit";
    expect(pending.wrapReceipts).toHaveLength(durable ? 3 : fault === "http" ? 2 : 1);
    expect(Object.values(pending.sessions).every(session => session.complete)).toBe(fault === "generation-commit");
    if (fault !== "generation-commit") expect(Object.values(pending.sessions).every(session => !session.complete)).toBe(true);
    f.reject(); await f.hello(2); f.enable(); await f.ready();
    expect(load).toHaveBeenCalledTimes(2);
    expect(f.uploads.map(row => row.sessionId)).toEqual(durable ? ["pending-a", "pending-b"] :
      fault === "http" ? ["pending-a", "pending-b", "pending-b"] : ["pending-a", "pending-b", "pending-a", "pending-b"]);
    expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending).toBeNull();
  }, 15_000,
);

it("reserves rotations atomically in the current generation and reuses their durable keys on retry", () => {
  const { persistence: p } = trustedStores();
  const ids = ["history-a", "history-b"];
  const next = { deviceId: "next-phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  seed(p, ids, { deviceId: "old-phone", publicKey: generateDeviceKeyPair().publicKeyB64 });
  p.beginPeerSyncGeneration!(scope, "cursor", { revision: 2, peers: [next] }, ids);
  expect(() => p.ensurePeerSyncRotations!(scope, "cursor", 2, [ids[0], "not-in-this-generation"])).toThrow();
  expect(p.currentRevision(scope, "cursor", ids[0])).toBe(1);
  const reserved = p.ensurePeerSyncRotations!(scope, "cursor", 2, ids);
  expect(reserved.map(key => key.keyRevision)).toEqual([2, 2]);
  expect(p.ensurePeerSyncRotations!(scope, "cursor", 2, ids)).toEqual(reserved);
  expect(() => p.ensurePeerSyncRotations!(scope, "cursor", 1, ids)).toThrow();
});

it("selfhost rotation retries its assigned revision, retains decryptable history and never wraps for a revoked peer", async () => {
  const { persistence: p } = trustedStores();
  const removed = generateDeviceKeyPair(), remaining = generateDeviceKeyPair();
  const peer = { deviceId: "current-phone", publicKey: remaining.publicKeyB64 };
  seed(p, ["history"], { deviceId: "removed-phone", publicKey: removed.publicKeyB64 });
  const originalKey = p.load(scope, "cursor", "history", 1)!;
  const oldMessage = sealEnvelope("history survives rotation", originalKey, "history");
  const rotate = vi.spyOn(p, "ensurePeerSyncRotations");
  const f = await runtime(["history"], p, peer);
  f.directory({ revision: 2, peers: [peer] }); f.reject("history", 2);
  f.enable(); await f.closed();
  expect(rotate).toHaveBeenCalledTimes(1);
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending!.sessions.history!.assignedKeyRevision).toBe(2);
  expect(p.currentRevision(scope, "cursor", "history")).toBe(2);
  f.reject(); await f.hello(2); f.enable(); await f.ready();
  expect(rotate).toHaveBeenCalledTimes(1);
  expect(f.uploads.map(row => row.keyRevision)).toEqual([1, 2, 2]);
  expect(f.uploads.every(row => row.keys.length === 1 && row.keys[0].deviceId === peer.deviceId)).toBe(true);
  const oldUnwrapped = unwrapCEK(f.uploads[0]!.keys[0].wrappedCek, remaining.privateKeyB64, "history");
  const newUnwrapped = unwrapCEK(f.uploads[2]!.keys[0].wrappedCek, remaining.privateKeyB64, "history");
  expect(openEnvelope(oldMessage, oldUnwrapped, "history")).toBe("history survives rotation");
  expect(newUnwrapped.equals(originalKey)).toBe(false);
  expect(newUnwrapped).toEqual(p.load(scope, "cursor", "history", 2));
  expect(() => unwrapCEK(f.uploads[2]!.keys[0].wrappedCek, removed.privateKeyB64, "history")).toThrow();
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending).toBeNull();
});

it("selfhost committed attempts reread the trusted root instead of trusting a warm key cache", async () => {
  const store = trustedStores(), peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  seed(store.persistence, ["existing"], peer);
  const load = vi.spyOn(store.persistence, "loadSessions");
  const f = await runtime(["existing"], store.persistence, peer);
  f.enable(); await f.ready(); f.enable(); await f.ready(2);
  expect(load).toHaveBeenCalledTimes(2); expect(f.uploads).toEqual([]);
  fs.writeFileSync(store.security.modeFile, "denied");
  f.enable(); await f.closed();
  expect(f.messages.values.filter(frame => frame.type === "e2e_policy_ack")).toHaveLength(2);
  expect(f.uploads).toEqual([]);
});

it("selfhost cold sync checkpoints bounded receipts but waits for every key before readiness", async () => {
  const p = memorySessionKeyPersistence(), peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const ids = Array.from({ length: 18 }, (_, index) => `session-${String(index).padStart(2, "0")}`);
  const receipts = vi.spyOn(p, "recordPeerSyncWraps"), complete = vi.spyOn(p, "completePeerSyncSessions");
  const f = await runtime(ids, p, peer), reached = journal();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }); cleanups.push(release);
  f.onUpload(async body => { if (body.sessionId === ids.at(-1)) { reached.record({ held: true }); await held; } });
  f.enable(); await reached.wait(() => true, f.signal);
  expect(receipts.mock.calls.map(call => call[3].length)).toEqual([16]);
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending!.wrapReceipts).toHaveLength(16);
  expect(complete).not.toHaveBeenCalled();
  expect(f.messages.values.some(frame => frame.type === "e2e_policy_ack" || frame.type === "cursor_snapshot")).toBe(false);
  release(); await f.ready();
  expect(receipts.mock.calls.map(call => call[3].length)).toEqual([16, 2]);
  expect(complete.mock.calls.map(call => call[3])).toEqual([ids]);
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending).toBeNull();
});

it("selfhost shutdown while an upload is held cannot commit its late receipt or readiness", async () => {
  const p = memorySessionKeyPersistence(), peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const receipts = vi.spyOn(p, "recordPeerSyncWraps"), complete = vi.spyOn(p, "completePeerSyncSessions");
  const commit = vi.spyOn(p, "commitPeerSyncGeneration");
  const f = await runtime(["held"], p, peer), reached = journal();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }); cleanups.push(release);
  f.onUpload(async () => { reached.record({ held: true }); await held; });
  f.enable(); await reached.wait(() => true, f.signal);
  const stopping = f.stop(); release(); await stopping;
  await f.phases.wait(entry => entry.type === "key_sync" && entry.status === "failed", f.signal);
  expect(receipts).not.toHaveBeenCalled(); expect(complete).not.toHaveBeenCalled(); expect(commit).not.toHaveBeenCalled();
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending!.wrapReceipts).toEqual([]);
  expect(f.messages.values.some(frame => frame.type === "e2e_policy_ack" || frame.type === "cursor_snapshot")).toBe(false);
});

it("selfhost sparse revision floors wrap only durable revisions", async () => {
  const { persistence: p } = trustedStores();
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  p.prepareSessions!(scope, "cursor", [{ sessionId: "sparse", minRevision: 1_000_000 }]);
  const f = await runtime(["sparse"], p, peer); f.enable(); await f.ready();
  expect(f.uploads.map(row => row.keyRevision)).toEqual([1_000_000]);
  expect(p.loadPeerSyncMetadata!(scope, "cursor")!.pending).toBeNull();
});

it.each(["policy", "peer-change"] as const)("selfhost superseded %s sync leaves the same socket ready for the newest peer generation", async entry => {
  const p = memorySessionKeyPersistence();
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const oldAddition = { deviceId: "old-addition", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const newAddition = { deviceId: "new-addition", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const receipts = vi.spyOn(p, "recordPeerSyncWraps");
  const f = await runtime(["session"], p, peer), reached = journal();
  f.enable(); await f.ready();
  await f.messages.wait(frame => frame.type === "cursor_snapshot" && frame.e2ePeerRevision === 1, f.signal);
  receipts.mockClear();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; }); cleanups.push(release);
  f.onUpload(async body => { if (body.peerRevision === 2) { reached.record({ held: true }); await held; } });
  f.directory({ revision: 2, peers: [peer, oldAddition] });
  await f.receive(entry === "policy"
    ? { type: "e2e_policy", enabled: true, revision: 1, accountScope: scope, selfhostRecovery: "cursor-local-v1" }
    : { type: "e2e_peer_keys_changed", revision: 2 });
  await reached.wait(() => true, f.signal);
  f.directory({ revision: 3, peers: [peer, newAddition] });
  await f.receive({ type: "e2e_peer_keys_changed", revision: 3 });
  release();
  const outcome = await f.messages.wait(frame => frame.type === "fixture_socket_closed" ||
    (frame.type === "cursor_snapshot" && frame.e2ePeerRevision === 3), f.signal);
  expect(outcome.type).toBe("cursor_snapshot");
  expect(f.messages.values.filter(frame => frame.type === "cursor_hello")).toHaveLength(1);
  expect(f.messages.values.filter(frame => frame.type === "e2e_policy_ack")).toHaveLength(1);
  expect(f.messages.values.some(frame => frame.type === "fixture_socket_closed" ||
    (frame.type === "cursor_snapshot" && frame.e2ePeerRevision === 2))).toBe(false);
  expect(receipts.mock.calls.some(call => call[2] === 2)).toBe(false);
  const durable = p.loadPeerSyncMetadata!(scope, "cursor")!;
  expect(durable.highWaterRevision).toBe(3); expect(durable.pending).toBeNull();
  expect(durable.peers.map(item => item.deviceId).sort()).toEqual([newAddition.deviceId, peer.deviceId].sort());
});
