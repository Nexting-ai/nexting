import { RELAY_UNAVAILABLE, sessionOwnership } from "../session-ownership.js";
import WebSocket from "ws";
import { SessionKeyStore } from "../e2e/key-store.js";
import { createGrokE2EKeys } from "../engine/grok/e2e-keys.js";
import { SelfHostedGrokChannel } from "./grok-channel.js";
import { isSequenceType } from "./sequence-protocol.js";
import { isPushType } from "./push-protocol.js";
import { createAcpSessions } from "./acp-sessions.js";
import { installAntigravityCompanion } from "../acp/antigravity-companion.js";
import type { AcpEngine } from "./agent-engines.js";
import { selfHostedBridgeUrl, type SelfHostedConnection } from "./config.js";

export function startAcpBridge(connection: SelfHostedConnection, engine: AcpEngine, store: SessionKeyStore) {
  const url = selfHostedBridgeUrl(connection);
  // Files only: the App runs them after the person turns Nexting on there.
  if (engine === "antigravity") installAntigravityCompanion();
  const keys = createGrokE2EKeys({ url, token: connection.token, bridgeId: connection.bridgeId, keyStore: store, selfHostedEngine: engine });
  const channel = new SelfHostedGrokChannel(keys, store, connection.bridgeId, engine);
  let socket: WebSocket | undefined, stopped = false, ready = false, generation = 0, attempts = 0;
  let retry: NodeJS.Timeout | undefined, lastCatalog = "";
  let pending = Promise.resolve(), queued = 0;
  function write(ws: WebSocket, data: unknown) {
    if (ws !== socket || stopped || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > 4 * 1024 * 1024) { ws.terminate(); return; }
    ws.send(JSON.stringify(data));
  }
  function emit(frame: Record<string, unknown>) {
    if (ready && socket) write(socket, channel.encrypt({ ...frame, sourceDeviceId: connection.accountDeviceId }));
  }
  // A permission request that starts or ends changes its session's row.
  const sessions = createAcpSessions(engine, emit, () => {
    const ws = socket;
    if (ws && ready) void snapshot(ws, false, generation).catch(() => { if (ws === socket) ws.terminate(); });
  }, { ownership: sessionOwnership(engine, connection.accountScope, connection.accountDeviceId) });
  async function snapshot(ws: WebSocket, force: boolean, epoch: number) {
    const listed = await sessions.list();
    if (stopped || ws !== socket || epoch !== generation || !ready) return;
    // Rows name the request the phone should show, as Grok's do. The open
    // App can take a message for its own conversations; the rest need a record.
    const rows = listed.map(row => ({ ...row, ...sessions.pendingFor(row.sessionId),
      ...(row.store !== "app" && !sessions.owns(row.sessionId) ? { controlDisabledReason: RELAY_UNAVAILABLE } : {}) }));
    const stamp = JSON.stringify(rows);
    if (force || stamp !== lastCatalog) {
      emit({ type: "gb_snapshot", sessions: rows.map(row => ({ ...row, sourceDeviceId: connection.accountDeviceId })) });
      lastCatalog = stamp;
      // The rows carry only the request's identity; its details follow them.
      sessions.replayPermissions();
    }
  }
  async function synchronize(ws: WebSocket, msg: Record<string, unknown>, epoch: number) {
    if (epoch !== generation || ws !== socket) return;
    keys.handleCloudFrame(msg);
    await channel.synchronize();
    if (epoch !== generation || ws !== socket || stopped) return;
    ready = true;
    await snapshot(ws, true, epoch);
    if (epoch !== generation || ws !== socket) return;
    write(ws, { type: "e2e_policy_ack", revision: 1, enabled: true, snapshotSynchronized: true, e2ePeerRevision: keys.peerRevision?.() });
    attempts = 0;
  }
  function dial() {
    if (stopped) return;
    const ws = new WebSocket(url, { headers: { authorization: "Bearer " + connection.token }, handshakeTimeout: 10000,
      maxPayload: 2 * 1024 * 1024, perMessageDeflate: false });
    socket = ws; ready = false; lastCatalog = "";
    ws.on("open", () => write(ws, { type: "gb_hello", ...channel.hello(), sourceDeviceId: connection.accountDeviceId }));
    ws.on("error", () => {});
    ws.on("message", raw => {
      if (socket !== ws || stopped) return;
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "e2e_policy" || msg.type === "e2e_peer_keys_changed") {
          channel.observeControl(msg);
          channel.pause(); ready = false;
          const epoch = ++generation;
          if (++queued > 32) { queued--; ws.terminate(); return; }
          pending = pending.catch(() => {}).then(() => synchronize(ws, msg, epoch))
            .catch(() => { if (epoch === generation && ws === socket) ws.terminate(); }).finally(() => { queued--; });
        } else if (ready && isSequenceType(msg.type)) write(ws, channel.recoverSequence(msg));
        else if (ready && isPushType(msg.type)) channel.registerPush(msg, reply => write(ws, reply), () => {});
        else if (ready && msg.type === "selfhost_grok_request") {
          const command = channel.decrypt(msg);
          const epoch = generation;
          void sessions.dispatch(command).then(() => {
            if (command.type === "gb_session_new") return snapshot(ws, true, epoch);
          }).catch(() => { if (ws === socket) ws.terminate(); });
        }
      } catch { ws.close(1008, "invalid_frame"); }
    });
    ws.on("close", (code) => {
      if (socket !== ws) return;
      generation++; socket = undefined; ready = false; channel.pause();
      if (!stopped && ![4001, 4003, 4012, 4014].includes(code)) retry = setTimeout(dial, Math.min(30000, 1000 * 2 ** Math.min(5, attempts++)));
    });
  }
  const heartbeat = setInterval(() => {
    if (!socket) return;
    write(socket, { type: "heartbeat" });
    if (ready) { const ws = socket; void snapshot(ws, false, generation).catch(() => ws.terminate()); }
  }, 15000);
  dial();
  return { stop() { stopped = true; generation++; ready = false; clearTimeout(retry); clearInterval(heartbeat); channel.pause(); sessions.stop(); socket?.terminate(); } };
}
