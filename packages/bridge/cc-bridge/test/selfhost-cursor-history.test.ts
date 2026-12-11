import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { WebSocketServer, WebSocket } from "ws";
import { CursorOperationStore } from "../src/cursor/cursor-operation-store.js";
import { startCursorBridge, type CursorBridgeRuntimeHandle } from "../src/cursor/cursor-bridge-runtime.js";
import { normalizeCursorCapabilities } from "../src/cursor/acp-capabilities.js";
import type { CursorAcpClient } from "../src/cursor/acp-client.js";
import type { CursorProtectedEvent } from "../src/cursor/acp-events.js";
import type { CursorDesktopRuntime } from "../src/cursor/cursor-desktop-runtime.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import { EnvelopeCodec } from "../src/e2e/codec.js";
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks(); });
function directory() { const root = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-cursor-history-")); cleanup.push(() => fs.rmSync(root, { recursive: true, force: true })); return root; }
async function until(check: () => boolean) { const end = Date.now() + 8000; while (!check()) { if (Date.now() > end) throw new Error("synthetic_cursor_timeout"); await new Promise(resolve => setTimeout(resolve, 10)); } }
const execution = { sessionId: "native-history", originSessionId: null, cwd: "/synthetic", capabilityRevision: "r1" };
function bind(store: CursorOperationStore) { store.prepare("intent", "draft", { content: "private user phrase" }); store.bind("intent", execution); store.transition("intent", "queued"); store.beginPromptDispatch("intent"); }
function complete(store: CursorOperationStore) {
  const frame = store.stampEvent({ type: "cursor_event", sessionId: execution.sessionId, kind: "delivery", payload: { intentId: "intent", state: "completed" } });
  store.enqueueEvent(frame, frame, { intentId: "intent", phase: "completed" });
}
function content(store: CursorOperationStore, body = "private native reply") {
  const frame = store.stampEvent({ type: "cursor_event", sessionId: execution.sessionId, kind: "content", payload: {
    v: 1, kind: "content", sessionId: execution.sessionId, intentId: "intent", block: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } },
  } });
  store.enqueueEvent({ ...frame, e2ePending: true }, frame); complete(store); return frame;
}
function stores() {
  const filename = path.join(directory(), "journal.sqlite");
  const open = (history = true, key = "synthetic-private-key") => { const store = new CursorOperationStore(filename, key, history); cleanup.push(() => store.close()); return store; };
  const mutate = (sql: string) => { const db = new DatabaseSync(filename); try { db.exec(sql); } finally { db.close(); } };
  return { filename, open, mutate };
}

test("native transcript remains encrypted and survives ACK and process reopening; controls never replay", () => {
  const f = stores(); const first = f.open(); bind(first); const frame = content(first);
  const control = first.stampEvent({ type: "cursor_event", sessionId: execution.sessionId, kind: "permission", payload: { kind: "permission", requestId: "old-control" } });
  first.enqueueEvent(control, control); for (const event of first.pendingEvents()) first.acknowledge(String(event.eventId), execution.sessionId);
  expect(first.pendingOutboxCount()).toBe(0); const expected = first.nativeHistory(execution.sessionId); first.close();
  const second = f.open(); expect(second.nativeHistory(execution.sessionId)).toEqual(expected);
  expect(expected).toHaveLength(1); expect(JSON.stringify(expected)).not.toContain("old-control");
  expect(fs.readFileSync(f.filename).includes(Buffer.from("private native reply"))).toBe(false);
  expect(() => second.nativeHistory("other-session")).toThrow("unavailable");
});

test("official default does not retain, and opting in later cannot invent coverage", () => {
  const f = stores(); const official = f.open(false); bind(official); content(official); official.close();
  const later = f.open(); later.bind("intent", execution);
  expect(() => later.nativeHistory(execution.sessionId)).toThrow("unavailable");
});

test.each(["DELETE FROM native_history", "UPDATE native_history SET body='corrupt'", "DELETE FROM native_history_coverage", "UPDATE native_history_coverage SET body='corrupt'", "DELETE FROM native_history_captures"])("missing/corrupt retained evidence fails closed: %s", sql => {
  const f = stores(); const first = f.open(); bind(first); content(first); first.close(); f.mutate(sql);
  const second = f.open(); expect(() => second.nativeHistory(execution.sessionId)).toThrow(/cursor_selfhost_history_(corrupt|unavailable)/);
});

test("oversized history is explicit and wrong identity never quarantines or resets selfhost journal", () => {
  const f = stores(); const first = f.open(); bind(first); content(first, "x".repeat(1024 * 1024));
  expect(() => first.nativeHistory(execution.sessionId)).toThrow("too_large"); first.close();
  expect(() => f.open(true, "wrong-key")).toThrow("cursor_selfhost_history_corrupt");
  expect(fs.readdirSync(path.dirname(f.filename)).some(name => name.includes("unreadable"))).toBe(false);
  expect(() => f.open().nativeHistory(execution.sessionId)).toThrow("too_large");
});

test("an injected native-content commit failure rolls back outbox and poisons history reads", () => {
  const f = stores(); const store = f.open(); bind(store);
  f.mutate("CREATE TRIGGER fail_native_history BEFORE INSERT ON native_history BEGIN SELECT RAISE(ABORT,'injected'); END");
  expect(() => content(store)).toThrow("injected"); expect(store.pendingOutboxCount()).toBe(0);
  expect(() => store.nativeHistory(execution.sessionId)).toThrow("unavailable");
  store.close(); expect(() => f.open().nativeHistory(execution.sessionId)).toThrow("incomplete");
});

test.each(["content_and_failure_marker", "stamp_event"])("pre-dispatch capture fence survives %s failure and restart; late completion cannot heal it", failure => {
  const f = stores(); const store = f.open(); bind(store);
  if (failure === "stamp_event") f.mutate("CREATE TRIGGER fail_stamp BEFORE INSERT ON streams BEGIN SELECT RAISE(ABORT,'injected_stamp'); END");
  else f.mutate("CREATE TRIGGER fail_content BEFORE INSERT ON native_history BEGIN SELECT RAISE(ABORT,'injected_content'); END; CREATE TRIGGER fail_marker BEFORE UPDATE ON native_history_coverage BEGIN SELECT RAISE(ABORT,'injected_marker'); END");
  expect(() => content(store)).toThrow(/injected/);
  f.mutate("DROP TRIGGER IF EXISTS fail_stamp; DROP TRIGGER IF EXISTS fail_content; DROP TRIGGER IF EXISTS fail_marker");
  expect(() => complete(store)).toThrow("incomplete");
  expect(store.get("intent")?.phase).not.toBe("completed"); store.close();
  const reopened = f.open(); expect(() => reopened.nativeHistory(execution.sessionId)).toThrow("incomplete");
  expect(() => complete(reopened)).toThrow("incomplete");
  expect(() => reopened.transition("intent", "completed")).toThrow("incomplete");
  expect(() => reopened.nativeHistory(execution.sessionId)).toThrow(/incomplete|unavailable/);
});

test.each(["count", "bytes"])("selfhost spool %s limit prevents prompt handoff and event admission", limit => {
  const f = stores(); const store = f.open(); bind(store);
  if (limit === "count") f.mutate("WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<4096) INSERT INTO outbox(event_id,body) SELECT 'capacity-'||x,'x' FROM n");
  else f.mutate("INSERT INTO outbox(event_id,body) VALUES('capacity',zeroblob(33554432))");
  expect(() => content(store)).toThrow("cursor_selfhost_spool_capacity");
  expect(store.get("intent")?.phase).not.toBe("completed");
  expect(() => store.nativeHistory(execution.sessionId)).toThrow(/unavailable|incomplete/);
});

/** Actual Cursor adapter + runtime and loopback WebSocket; only the ACP peer is
 * synthetic. Every identity, journal, cwd and disk write is under a temp root. */
async function runtimeFixture(history: boolean, legacy = false) {
  const root = directory(); const identity = generateDeviceKeyPair(); const journal = path.join(root, "journal.sqlite");
  const cap = normalizeCursorCapabilities({ agentInfo: { name: "Fake Cursor", version: "1" }, authMethods: [], agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } } });
  const frames: Record<string, unknown>[] = []; const eventTimes: number[] = []; const calls = { create: 0, prompt: 0, load: 0, resume: 0, configure: 0, respond: 0 };
  let bridge: CursorBridgeRuntimeHandle | undefined; let socket: WebSocket | undefined; let epoch = "";
  let ack = true; let nativeChunks = 2;
  let askControl = false; let restoreReplay = false; let releaseControl: (() => void) | undefined;
  let emitNative: ((event: CursorProtectedEvent) => void) | undefined;
  const client = (): CursorAcpClient => {
    const listeners = new Set<(event: CursorProtectedEvent) => void>();
    const emit = (event: CursorProtectedEvent) => { for (const listener of listeners) listener(event); };
    emitNative = emit;
    return {
      initialize: async () => cap, authenticate: async () => "authenticated", listSessions: async () => ({ sessions: legacy ? [{ sessionId: "old-native", cwd: root, title: "Old synthetic CLI" }] : [] }),
      newSession: async () => { calls.create++; return { sessionId: "native-created" }; },
      loadSession: async ({ sessionId }) => { calls.load++; if (restoreReplay) {
        emit({ v: 1, kind: "content", sessionId, block: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "old restored content must not duplicate" } } });
        emit({ v: 1, kind: "permission", sessionId, requestId: "stale-load-control", payload: { options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }] } });
      } }, resumeSession: async () => { calls.resume++; }, closeSession: async () => {},
      setConfigOption: async () => { calls.configure++; return cap; },
      prompt: async (sessionId, _blocks, intentId) => {
        calls.prompt++;
        emit({ v: 1, kind: "delivery", sessionId, intentId, state: "acceptedByACP" });
        if (askControl) {
          emit({ v: 1, kind: "permission", sessionId, intentId, requestId: "live-control", payload: { options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }] } } as CursorProtectedEvent);
          await new Promise<void>(resolve => { releaseControl = resolve; }); releaseControl = undefined;
        }
        for (let index = 0; index < nativeChunks; index++) emit({ v: 1, kind: "content", sessionId, intentId, block: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: index === 0 ? "synthetic native " : "reply" } } });
        emit({ v: 1, kind: "delivery", sessionId, intentId, state: "completed", stopReason: "end_turn" });
        return { stopReason: "end_turn" };
      },
      cancel: () => { releaseControl?.(); }, respond: () => { calls.respond++; releaseControl?.(); return true; },
      onEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, stop: async () => { listeners.clear(); releaseControl?.(); },
    };
  };
  const desktop = { refresh: async () => [], capabilitySnapshot: () => ({ configured: true, connected: true, supported: false, canList: true, canSend: true, canCreate: true, capabilityRevision: "desktop-r1" }), sidebarSnapshot: () => ({ authority: "unavailable" }) } as unknown as CursorDesktopRuntime;
  const server = http.createServer((request, response) => {
    if (request.url === "/api/v1/e2e/policy") { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ enabled: false, revision: 1, accountScope: "synthetic-account" })); return; }
    response.writeHead(404).end();
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", peer => { socket = peer; peer.on("message", data => {
    const frame = JSON.parse(data.toString()); frames.push(frame);
    if (frame.eventId) eventTimes.push(Date.now());
    if (frame.type === "cursor_hello") { epoch = frame.e2eBridgeEpoch; peer.send(JSON.stringify({ type: "e2e_policy", enabled: false, revision: 1, accountScope: "synthetic-account", selfhostRecovery: "cursor-local-v1" })); }
    if (frame.eventId && ack) peer.send(JSON.stringify({ type: "cursor_event_ack", eventId: frame.eventId, sessionId: frame.sessionId, sourceDeviceId: "synthetic-device", e2eBridgeEpoch: epoch, selfhostRecovery: "cursor-local-v1" }));
    if (frame.type === "heartbeat") peer.send(JSON.stringify({ type: "heartbeat_ack" }));
  }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  cleanup.push(async () => { await bridge?.stop(); for (const peer of ws.clients) peer.terminate(); await new Promise<void>(resolve => ws.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); });
  const start = async () => {
    const before = frames.filter(frame => frame.type === "cursor_snapshot").length;
    bridge = startCursorBridge({ url: `ws://127.0.0.1:${port}`, token: "synthetic", bridgeId: "synthetic-bridge", accountDeviceId: "synthetic-device", cursorRuntimeKind: legacy ? "legacy_acp" : "desktop", cursorAcpClientFactory: client,
      cursorDesktopRuntimeFactory: () => desktop, cursorOperationStorePath: journal, cursorRetainNativeHistory: history,
      cursorReconnectDelayMs: () => 1,
      e2eIdentityStore: { load: () => identity, save: () => {} }, e2eSessionKeyPersistence: memorySessionKeyPersistence(), home: root });
    await until(() => frames.filter(frame => frame.type === "cursor_snapshot").length > before);
  };
  const send = (frame: Record<string, unknown>) => socket!.send(JSON.stringify(frame));
  const read = (requestId: string) => send({ type: "cursor_load_history", sessionId: "native-created", sourceDeviceId: "synthetic-device", requestId, e2ePeerRevision: 0 });
  const reconnect = async () => { const before = frames.filter(frame => frame.type === "cursor_snapshot").length; socket!.close(); await until(() => frames.filter(frame => frame.type === "cursor_snapshot").length > before); };
  const spoolCount = () => { const db = new DatabaseSync(journal, { readOnly: true }); try { return Number(db.prepare("SELECT count(*) AS n FROM outbox").get()!.n); } finally { db.close(); } };
  return { root, journal, identity, cap, frames, calls, eventTimes, start, stop: () => bridge!.stop(), send, read, reconnect, spoolCount,
    setControl: (value: boolean) => { askControl = value; }, setRestoreReplay: (value: boolean) => { restoreReplay = value; },
    nativeIdle: () => { emitNative?.({ v: 1, kind: "activity", sessionId: "native-created", state: "idle" }); releaseControl?.(); },
    setAck: (value: boolean) => { ack = value; }, setChunks: (value: number) => { nativeChunks = value; }, epoch: () => epoch };
}

function create(f: Awaited<ReturnType<typeof runtimeFixture>>) {
  f.send({ type: "cursor_create_turn", provisionalSessionId: "cursor-new:synthetic", preferredMachineId: "synthetic-device", intentId: "create-synthetic", capabilityRevision: "desktop-r1", cwd: f.root, content: "synthetic user", e2ePeerRevision: 0 });
}

test.each([true, false])("history opt-in=%s cannot fabricate old CLI coverage; official fallback remains unchanged", async history => {
  const f = await runtimeFixture(history, true); await f.start(); const calls = { ...f.calls };
  f.send({ type: "cursor_load_history", sessionId: "old-native", sourceDeviceId: "synthetic-device", requestId: "old-read", e2ePeerRevision: 0 });
  await until(() => f.frames.some(frame => frame.kind === "history_refresh_result"));
  const result = f.frames.find(frame => frame.kind === "history_refresh_result")!.payload as Record<string, unknown>;
  if (history) {
    expect(result).toMatchObject({ requestId: "old-read", ok: false, error: "cursor_selfhost_history_unavailable" });
    expect(f.calls).toEqual(calls); expect(f.frames.some(frame => frame.kind === "history_reset")).toBe(false);
  } else { expect(result.ok).toBe(true); expect(f.calls.load).toBeGreaterThan(calls.load); }
});

test("selfhost runtime returns older journal pages after restart without invoking ACP load, resume or prompt", async () => {
  const f = await runtimeFixture(true); f.setChunks(205); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  f.read("page-latest"); await until(() => f.frames.some(frame => frame.kind === "history_reconcile"));
  const latest = f.frames.find(frame => frame.kind === "history_reconcile")!.payload as Record<string, unknown>;
  expect(latest.events).toHaveLength(200); expect(latest.before).toMatchObject({ kind: "native-v1" });
  const calls = { ...f.calls }; await f.stop(); await f.start(); f.frames.length = 0;
  f.send({ type: "cursor_load_history", sessionId: "native-created", e2ePeerRevision: 0, sourceDeviceId: "synthetic-device", requestId: "page-older", historyBefore: latest.before });
  await until(() => f.frames.some(frame => frame.kind === "history_page"));
  const older = f.frames.find(frame => frame.kind === "history_page")!.payload as Record<string, unknown>;
  expect(older.requestId).toBe("page-older"); expect(older.requestedBefore).toEqual(latest.before); expect(older.before).toBeNull();
  expect(older.events).toHaveLength(6); expect(f.calls).toEqual(calls);
  f.send({ type: "cursor_load_history", sessionId: "native-created", e2ePeerRevision: 0, sourceDeviceId: "synthetic-device", requestId: "page-invalid", historyBefore: { ...(latest.before as object), eventId: "foreign" } });
  await until(() => f.frames.some(frame => frame.kind === "request_error"));
  expect(f.frames.find(frame => frame.kind === "request_error")!.payload).toMatchObject({ requestId: "page-invalid", error: "cursor_selfhost_history_cursor_stale" });
  expect(f.calls).toEqual(calls);
}, 20000);

test("real adapter create/content → ACK → bridge restart/new reader returns the same atomic native transcript without ACP replay", async () => {
  const f = await runtimeFixture(true); await f.start();
  create(f);
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  f.read("read-first"); await until(() => f.frames.some(frame => frame.kind === "history_reconcile"));
  const first = f.frames.find(frame => frame.kind === "history_reconcile")!.payload as Record<string, unknown>;
  expect(first.requestIds).toEqual(["read-first"]); expect(first.source).toBe("bridge_native_events");
  expect((first.events as unknown[])).toHaveLength(3); expect(JSON.stringify(first.events)).toContain("synthetic native ");
  const calls = { ...f.calls }; await f.stop(); await f.start(); f.frames.length = 0;
  f.read("new-browser"); await until(() => f.frames.some(frame => frame.kind === "history_reconcile"));
  const second = f.frames.find(frame => frame.kind === "history_reconcile")!.payload as Record<string, unknown>;
  expect(second.events).toEqual(first.events); expect(second.requestIds).toEqual(["new-browser"]); expect(f.calls).toEqual(calls);
  expect(f.frames.some(frame => ["history_reset", "permission", "question", "plan"].includes(String(frame.kind)))).toBe(false);
  await f.stop(); const db = new DatabaseSync(f.journal); db.exec("DELETE FROM native_history"); db.close(); await f.start(); f.frames.length = 0;
  f.read("corrupt-read"); await until(() => f.frames.some(frame => frame.kind === "history_refresh_result"));
  const failure = f.frames.find(frame => frame.kind === "history_refresh_result")!.payload as Record<string, unknown>;
  expect(failure).toMatchObject({ requestId: "corrupt-read", ok: false, error: "cursor_selfhost_history_corrupt" });
  expect(f.frames.some(frame => frame.kind === "history_reconcile" || frame.kind === "history_reset")).toBe(false); expect(f.calls).toEqual(calls);
});

test("a read during a running turn is answered from the journal at once, not after the turn", async () => {
  // The phone reads the newest window when a conversation opens (and right
  // after creating one). Holding that read until the turn ended left it
  // unanswered past the phone's 20 s wait ("尚未收到历史记录") on long turns.
  const f = await runtimeFixture(true); f.setControl(true); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "permission"));
  const calls = { ...f.calls };
  f.read("read-running");
  await until(() => f.frames.some(frame => frame.kind === "history_refresh_result"));
  const page = f.frames.find(frame => frame.kind === "history_reconcile")?.payload as Record<string, unknown> | undefined;
  expect(page).toMatchObject({ requestIds: ["read-running"], source: "bridge_native_events" });
  expect(JSON.stringify(page!.events)).toContain("synthetic user");
  expect(f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed")).toBe(false);
  expect(f.calls).toEqual(calls);
  f.nativeIdle();
});

test("negotiated ACK rejects old epochs, reconnect fresh-encodes pending spool and reconstructs acknowledged canonical receipts", async () => {
  const encrypt = vi.spyOn(EnvelopeCodec.prototype, "encryptOutbound");
  const f = await runtimeFixture(true); f.setAck(false); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  const first = f.frames.find(frame => frame.kind === "content")!; const before = f.spoolCount();
  f.send({ type: "cursor_event_ack", eventId: first.eventId, sessionId: first.sessionId, sourceDeviceId: "synthetic-device", e2eBridgeEpoch: "old-epoch", selfhostRecovery: "cursor-local-v1" });
  await new Promise(resolve => setTimeout(resolve, 30)); expect(f.spoolCount()).toBe(before);
  const encodedBefore = encrypt.mock.calls.filter(([frame]) => (frame as Record<string, unknown>).eventId === first.eventId).length;
  f.setAck(true); await f.reconnect(); await until(() => f.spoolCount() === 0);
  expect(encrypt.mock.calls.filter(([frame]) => (frame as Record<string, unknown>).eventId === first.eventId).length).toBeGreaterThan(encodedBefore);
  f.frames.length = 0; await f.reconnect();
  await until(() => f.frames.some(frame => frame.kind === "create_turn_receipt"));
  expect((f.frames.find(frame => frame.kind === "create_turn_receipt")!.payload as Record<string, unknown>)).toMatchObject({ canonicalSessionId: "native-created", intentId: "create-synthetic", replayed: true });
  expect(f.calls.create).toBe(1); expect(f.calls.prompt).toBe(1); expect(f.calls.load + f.calls.resume).toBe(0);
});

test("selfhost spool drains at bounded pace with fast ACKs", async () => {
  const writes: number[] = [];
  const originalSend = WebSocket.prototype.send;
  vi.spyOn(WebSocket.prototype, "send").mockImplementation(function(this: WebSocket, ...args: Parameters<typeof originalSend>) {
    if (JSON.parse(String(args[0])).type === "cursor_event") writes.push(performance.now());
    return originalSend.apply(this, args);
  });
  // A delayed receive callback may coalesce valid writes. Measure actual
  // socket sends, and independently require the real receiver/ACKs to drain.
  // Also force the synchronous preparation to exceed one pacing interval.
  const originalRead = CursorOperationStore.prototype.pendingReplayRecords;
  let delayed = false;
  vi.spyOn(CursorOperationStore.prototype, "pendingReplayRecords").mockImplementation(function(this: CursorOperationStore) {
    const records = originalRead.call(this);
    if (records.length >= 8 && !delayed) { delayed = true; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250); }
    return records;
  });
  const f = await runtimeFixture(true); f.setChunks(80); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  await until(() => f.spoolCount() === 0);
  expect(f.eventTimes.length).toBeGreaterThan(80);
  expect(delayed).toBe(true); expect(writes).toHaveLength(f.eventTimes.length);
  for (const time of writes) expect(writes.filter(value => value >= time && value < time + 170).length).toBeLessThanOrEqual(8);
  expect(writes.at(-1)! - writes[0]!).toBeGreaterThan(1800);
});

test("ACKed live approval survives same-process reconnect with a fresh event, and response executes only once", async () => {
  const f = await runtimeFixture(true); f.setControl(true); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "permission")); await until(() => f.spoolCount() === 0);
  const first = f.frames.find(frame => frame.kind === "permission")!; f.frames.length = 0; await f.reconnect();
  await until(() => f.frames.some(frame => frame.kind === "permission"));
  const recovered = f.frames.find(frame => frame.kind === "permission")!;
  expect(recovered.eventId).not.toBe(first.eventId); expect((recovered.payload as Record<string, unknown>).requestId).toBe("live-control");
  expect(f.calls.prompt).toBe(1);
  f.send({ type: "cursor_control_response", sessionId: "native-created", sourceDeviceId: "synthetic-device", requestId: "live-control", responseId: "response-once", capabilityRevision: f.cap.revision, result: { optionId: "once" }, e2ePeerRevision: 0 });
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  expect(f.calls.respond).toBe(1); f.frames.length = 0; await f.reconnect(); await new Promise(resolve => setTimeout(resolve, 450));
  expect(f.frames.some(frame => frame.kind === "permission")).toBe(false);
});

test("runtime restart never revives stale controls; completed session continuation ignores native load replay", async () => {
  const f = await runtimeFixture(true); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  await f.stop(); f.setRestoreReplay(true); await f.start(); f.frames.length = 0;
  f.send({ type: "cursor_send", sessionId: "native-created", sourceDeviceId: "synthetic-device", intentId: "followup", requestId: "followup-read", capabilityRevision: f.cap.revision, content: "second synthetic user", e2ePeerRevision: 0 });
  await until(() => f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.intentId === "followup" && (frame.payload as Record<string, unknown>)?.state === "completed"));
  expect(f.calls.load).toBe(1); expect(f.calls.prompt).toBe(2); expect(f.frames.some(frame => frame.kind === "permission")).toBe(false);
  f.read("after-continuation"); await until(() => f.frames.some(frame => frame.kind === "history_reconcile"));
  expect(JSON.stringify(f.frames.find(frame => frame.kind === "history_reconcile")!.payload)).not.toContain("old restored");
});

test("native idle closes the approval projection without manufacturing a response", async () => {
  const f = await runtimeFixture(true); f.setControl(true); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "permission")); f.nativeIdle();
  await until(() => f.frames.some(frame => frame.kind === "control_resolved"));
  expect(f.frames.find(frame => frame.kind === "control_resolved")!.payload).toMatchObject({ promptId: "live-control", reason: "native_terminal" });
  expect(f.calls.respond).toBe(0);
});

test("runtime restart discards unacknowledged controls from the old ACP process", async () => {
  const f = await runtimeFixture(true); f.setControl(true); f.setAck(false); await f.start(); create(f);
  await until(() => f.frames.some(frame => frame.kind === "permission")); await f.stop();
  f.setAck(true); f.setControl(false); f.frames.length = 0; await f.start(); await new Promise(resolve => setTimeout(resolve, 500));
  expect(f.frames.some(frame => frame.kind === "permission")).toBe(false); expect(f.calls.prompt).toBe(1);
  expect(f.frames.some(frame => frame.kind === "delivery" && (frame.payload as Record<string, unknown>)?.state === "unknown")).toBe(true);
});

describe("durable receipt backlog", () => {
  let f: Awaited<ReturnType<typeof runtimeFixture>>;
  beforeEach(async () => {
    // Arrange the real durable history outside the recovery budget. Every
    // prepare/bind/transition still commits through the production store.
    f = await runtimeFixture(true); await f.start(); await f.stop();
    const store = new CursorOperationStore(f.journal, f.identity.privateKeyB64, true);
    try {
      for (let index = 0; index < 2100; index++) { const id = `old-${index}`; store.prepare(id, `draft-${index}`, {}); store.bind(id, { ...execution, sessionId: id, originSessionId: null, cwd: f.root }); store.transition(id, index % 2 ? "completed" : "unknown"); }
    } finally { store.close(); }
    // An independent connection must see all 2100 committed identities,
    // canonical bindings and terminal phases before the runtime reopens.
    const persisted = new DatabaseSync(f.journal, { readOnly: true });
    try {
      expect(persisted.prepare("SELECT intent_id,canonical_id,phase FROM operations ORDER BY rowid").all()).toEqual(
        Array.from({ length: 2100 }, (_, index) => ({ intent_id: `old-${index}`, canonical_id: `old-${index}`, phase: index % 2 ? "completed" : "unknown" })),
      );
    } finally { persisted.close(); }
    f.frames.length = 0;
  });

  test("thousands of durable operation receipts recover lazily without filling the bounded spool", async () => {
    await f.start(); await new Promise(resolve => setTimeout(resolve, 650));
    expect(f.frames.filter(frame => frame.kind === "create_turn_receipt").length).toBeGreaterThan(4);
    expect(f.spoolCount()).toBeLessThan(32); expect(f.calls.prompt).toBe(0);
  }, 5000);
});
