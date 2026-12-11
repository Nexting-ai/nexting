import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { expect, test, vi } from "vitest";
import { startCursorBridge, type CursorBridgeRuntimeHandle } from "../src/cursor/cursor-bridge-runtime.js";
import { normalizeCursorCapabilities } from "../src/cursor/acp-capabilities.js";
import type { CursorAcpClient } from "../src/cursor/acp-client.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import { BrowserSequenceRecovery } from "../../../../apps/web/src/sequence-recovery.js";
import { createIdentity } from "../../../../apps/web/src/crypto.js";
import { SEQUENCE_RECOVERY } from "../src/selfhost/sequence-protocol.js";

test("actual Cursor runtime recovers sequences from its committed native peer directory without a model call", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sequence-cursor-runtime-"));
  const server = new WebSocketServer({ port: 0 });
  const port = (server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
  let socket: WebSocket | undefined, bridge: CursorBridgeRuntimeHandle | undefined;
  const events = new EventEmitter(), frames: Record<string, unknown>[] = [], logs: string[] = [];
  const deadline = AbortSignal.timeout(8_000);
  const wait = async (type: string) => {
    if (!frames.some(frame => frame.type === type)) {
      try { await once(events, type, { signal: deadline }); }
      catch (cause) { throw new Error(`waiting for ${type}; frames=${frames.map(frame => frame.type).join(",")}; logs=${logs.join(" | ")}`, { cause }); }
    }
    return frames.find(frame => frame.type === type)!;
  };
  const identity = generateDeviceKeyPair(), peer = await createIdentity(), persistence = memorySessionKeyPersistence();
  const forbidden = vi.fn(async (): Promise<never> => { throw new Error("synthetic fixture forbids model calls"); });
  const capability = normalizeCursorCapabilities({ agentInfo: { name: "cursor", version: "synthetic" }, authMethods: [], agentCapabilities: { loadSession: true } });
  const client: CursorAcpClient = { initialize: async () => capability, authenticate: async () => "authenticated", listSessions: async () => ({ sessions: [] }),
    newSession: forbidden, loadSession: forbidden, resumeSession: forbidden, closeSession: async () => {}, prompt: forbidden, cancel() {}, respond: () => false,
    onEvent: () => () => {}, stop: async () => {} };
  server.on("connection", peerSocket => {
    socket = peerSocket;
    peerSocket.on("message", raw => {
      const frame = JSON.parse(raw.toString()); frames.push(frame); events.emit(String(frame.type));
      if (frame.type === "cursor_hello") peerSocket.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1, accountScope: "selfhost:test", selfhostRecovery: "cursor-local-v1" }));
      if (frame.type === "heartbeat") peerSocket.send(JSON.stringify({ type: "heartbeat_ack" }));
    });
  });
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:test"); vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", origin);
  try {
    bridge = startCursorBridge({ url: origin.replace("http:", "ws:"), token: "synthetic", bridgeId: "bridge-cursor", accountDeviceId: "device-cursor",
      home: root, onLog: line => logs.push(line), cursorAcpSessionsRoot: path.join(root, "empty-sessions"), cursorOperationStorePath: path.join(root, "journal.sqlite"),
      cursorRuntimeKind: "legacy_acp", cursorAcpClientFactory: () => client,
      e2eEnabled: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: persistence,
      cursorFetch: async input => {
        const url = new URL(String(input)); expect(url.origin).toBe(origin);
        if (url.pathname.endsWith("/e2e/policy")) return Response.json({ enabled: true, revision: 1, accountScope: "selfhost:test" });
        if (url.pathname.endsWith("/peer-keys")) return Response.json({ revision: 2, peers: [{ deviceId: "web-peer", publicKey: peer.publicKey }] });
        if (url.pathname.endsWith("/device-keys") || url.pathname.endsWith("/session-keys")) return Response.json({ ok: true });
        throw new Error("unexpected synthetic HTTP");
      } });
    const hello = await wait("cursor_hello"); expect(hello.sequenceRecovery).toBe(SEQUENCE_RECOVERY);
    await wait("e2e_policy_ack");
    expect(persistence.loadPeerSyncMetadata!("selfhost:test", "cursor")?.pending).toBeNull();
    let floor = 0;
    const browser = new BrowserSequenceRecovery({ accountScope: "selfhost:test", engine: "cursor", bridgeId: "bridge-cursor", sourceDeviceId: "device-cursor",
      senderDeviceId: "web-peer", bridgeEpoch: String(hello.e2eBridgeEpoch), peerRevision: 2, requestId: "synthetic-sequence" }, peer, identity.publicKeyB64, () => true, async value => { floor = value; });
    socket!.send(JSON.stringify(await browser.begin()));
    socket!.send(JSON.stringify(await browser.receive(await wait("selfhost_sequence_challenge"))));
    await browser.receive(await wait("selfhost_sequence_floor"));
    expect(browser.complete).toBe(true); expect(floor).toBe(1); expect(forbidden).not.toHaveBeenCalled();
  } finally {
    await bridge?.stop(); for (const peerSocket of server.clients) peerSocket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve())); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true });
  }
}, 12_000);
