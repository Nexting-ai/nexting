import WebSocket from "ws";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { watchNetworkRecovery } from "./network-recovery-watch.js";

// ── Public types ──

export type IncomingText = {
  sessionKey: string;
  content: string;
  msgId?: string;
};

export type TextReply =
  { kind: "reply"; content: string; final?: boolean } | { kind: "skip" };

export type RpcAnswer =
  | { kind: "payload"; payload: Record<string, unknown> }
  | { kind: "error"; error: string };

export type RelayLogger = {
  info: (message: string) => void;
  warn: (message: string) => void;
  error: (message: string) => void;
};

export type HermesRelayClientOptions = {
  relayUrl: string;
  relayToken: string;
  version: string;
  endpointPort: number;
  heartbeatIntervalMs?: number;
  heartbeatAckTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  handshakeTimeoutMs?: number;
  watchNetwork?: (wake: () => void) => () => void;
  getReady: () => boolean;
  onText: (message: IncomingText) => Promise<TextReply>;
  onRpc: (method: string, params: unknown) => Promise<RpcAnswer>;
  log?: RelayLogger;
};

// ── Fencing receiver (ported from plugin/src/relay-client.ts; do not import) ──

export type RelayFrameData = string | Buffer | ArrayBuffer | Buffer[];

function frameToText(data: RelayFrameData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

/**
 * heartbeat_ack arrives unwrapped even after fencing is negotiated (the cloud
 * route replies directly on the socket), so it is matched before fencing.
 * Buffer[] fragments must be concatenated — toString() on an array yields
 * comma-joined garbage.
 */
export function isHeartbeatAckFrame(data: RelayFrameData): boolean {
  const raw = frameToText(data);
  if (raw.length >= 256 || !raw.includes("heartbeat_ack")) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) && parsed.type === "heartbeat_ack";
  } catch {
    return false;
  }
}

type FencingReceiveResult =
  | { kind: "forward"; data: string; isBinary: boolean }
  | { kind: "reply"; data: string }
  | { kind: "ignored" };

const FENCING_PROTOCOL_VERSION = 1;
const MAX_FENCING_GENERATION = 2_147_483_647;
const MAX_FENCING_CONTROL_BYTES = 2_048;
const MAX_FENCED_ACTION_BYTES = 16 * 1024 * 1024;
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deriveFencingKey(relayToken: string): Buffer {
  return createHmac("sha256", relayToken)
    .update("nexting-tunnel-fencing-key:v1")
    .digest();
}

function createProof(
  key: Buffer,
  kind: "handshake" | "ack" | "action",
  material: string,
): string {
  return createHmac("sha256", key)
    .update(`nexting-tunnel-${kind}:v1:${material}`)
    .digest("base64url");
}

function proofMatches(actual: string, expected: string): boolean {
  if (!PROOF_PATTERN.test(actual) || actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function isBoundedGeneration(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    Number(value) >= 1 &&
    Number(value) <= MAX_FENCING_GENERATION
  );
}

type FencingHandshake = {
  generation: number;
};

function parseHandshake(value: unknown, key: Buffer): FencingHandshake | null {
  if (
    !isRecord(value) ||
    value.type !== "tunnel_fence" ||
    value.protocolVersion !== FENCING_PROTOCOL_VERSION ||
    !isBoundedGeneration(value.generation) ||
    typeof value.proof !== "string" ||
    !proofMatches(
      value.proof,
      createProof(key, "handshake", String(value.generation)),
    )
  ) {
    return null;
  }
  return { generation: value.generation };
}

type FencedAction = {
  generation: number;
  encoding: "utf8" | "base64";
  payload: string;
};

function parseFencedAction(value: unknown, key: Buffer): FencedAction | null {
  if (
    !isRecord(value) ||
    value.type !== "tunnel_action" ||
    value.protocolVersion !== FENCING_PROTOCOL_VERSION ||
    !isBoundedGeneration(value.generation) ||
    (value.encoding !== "utf8" && value.encoding !== "base64") ||
    typeof value.payload !== "string" ||
    typeof value.proof !== "string"
  ) {
    return null;
  }
  const payloadBytes =
    value.encoding === "utf8"
      ? Buffer.from(value.payload, "utf8")
      : Buffer.from(value.payload, "base64");
  if (payloadBytes.byteLength > MAX_FENCED_ACTION_BYTES) return null;
  const digest = createHash("sha256").update(payloadBytes).digest("hex");
  if (
    !proofMatches(
      value.proof,
      createProof(
        key,
        "action",
        `${value.generation}:${value.encoding}:${digest}`,
      ),
    )
  ) {
    return null;
  }
  return {
    generation: value.generation,
    encoding: value.encoding,
    payload: value.payload,
  };
}

/**
 * Receive-side fence for the authenticated cloud relay transport.
 * Only handshake frames carrying a relay-token-derived proof may advance the
 * generation; actions from stale generations are dropped.
 */
class TunnelFencingReceiver {
  private readonly key: Buffer;
  private highestGeneration = 0;
  private connectionGeneration: number | null = null;
  private negotiated = false;

  constructor(relayToken: string) {
    this.key = deriveFencingKey(relayToken);
  }

  beginConnection(): void {
    this.connectionGeneration = null;
  }

  receive(data: RelayFrameData, isBinary: boolean): FencingReceiveResult {
    if (isBinary) {
      // The hermes bridge only speaks JSON text; binary frames carry nothing
      // we can act on. Pre-negotiation they are forwarded raw by the plugin
      // for its local WS — here they are simply ignored.
      return { kind: "ignored" };
    }

    const raw =
      typeof data === "string" ? data : this.toBuffer(data).toString();
    if (Buffer.byteLength(raw, "utf8") > MAX_FENCED_ACTION_BYTES + 2_048) {
      return { kind: "ignored" };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return this.negotiated
        ? { kind: "ignored" }
        : { kind: "forward", data: raw, isBinary: false };
    }

    if (isRecord(parsed) && parsed.type === "tunnel_fence") {
      if (Buffer.byteLength(raw, "utf8") > MAX_FENCING_CONTROL_BYTES) {
        return { kind: "ignored" };
      }
      const handshake = parseHandshake(parsed, this.key);
      if (!handshake) return { kind: "ignored" };
      const canAccept =
        handshake.generation > this.highestGeneration ||
        handshake.generation === this.connectionGeneration;
      if (!canAccept) return { kind: "ignored" };
      this.highestGeneration = Math.max(
        this.highestGeneration,
        handshake.generation,
      );
      this.connectionGeneration = handshake.generation;
      this.negotiated = true;
      return {
        kind: "reply",
        data: JSON.stringify({
          type: "tunnel_fence_ack",
          protocolVersion: FENCING_PROTOCOL_VERSION,
          generation: handshake.generation,
          proof: createProof(this.key, "ack", String(handshake.generation)),
        }),
      };
    }

    if (isRecord(parsed) && parsed.type === "tunnel_action") {
      const action = parseFencedAction(parsed, this.key);
      if (
        !action ||
        this.connectionGeneration === null ||
        action.generation !== this.connectionGeneration ||
        action.generation !== this.highestGeneration
      ) {
        return { kind: "ignored" };
      }
      if (action.encoding !== "utf8") return { kind: "ignored" };
      return { kind: "forward", data: action.payload, isBinary: false };
    }

    return this.negotiated
      ? { kind: "ignored" }
      : { kind: "forward", data: raw, isBinary: false };
  }

  private toBuffer(data: RelayFrameData): Buffer {
    if (typeof data === "string") return Buffer.from(data);
    if (Buffer.isBuffer(data)) return data;
    if (Array.isArray(data)) return Buffer.concat(data);
    return Buffer.from(data);
  }
}

// ── Relay client ──

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_ACK_TIMEOUT_MS = 10_000;
const DEFAULT_RECONNECT_BASE_MS = 3_000;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_SESSION_KEY = "main";
const MAX_SESSION_KEY_LENGTH = 128;
const MAX_TEXT_CONTENT_BYTES = 64 * 1024;
// Socket-level bound: app-level fencing accepts up to 16 MiB + control
// overhead, so cap the ws layer just above it instead of the 100 MiB default.
const WS_MAX_PAYLOAD_BYTES = 17 * 1024 * 1024;
// Bounded FIFO of answers keyed by msgId, mirroring the store's dedup bound.
const MAX_CACHED_REPLIES = 128;

type CachedReply = {
  sessionKey: string;
  content: string;
  sent: boolean;
};

const consoleLogger: RelayLogger = {
  info: (message) => console.log(`[hermes-bridge] ${message}`),
  warn: (message) => console.warn(`[hermes-bridge] ${message}`),
  error: (message) => console.error(`[hermes-bridge] ${message}`),
};

export class HermesRelayClient {
  private readonly options: HermesRelayClientOptions;
  private readonly log: RelayLogger;
  private readonly fencing: TunnelFencingReceiver;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatAckTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;

  private ws: WebSocket | null = null;
  private started = false;
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatAckTimer: ReturnType<typeof setTimeout> | null = null;
  private stopNetworkWatch: (() => void) | undefined;
  private readonly replyCache = new Map<string, CachedReply>();

  constructor(options: HermesRelayClientOptions) {
    this.options = options;
    this.log = options.log ?? consoleLogger;
    this.fencing = new TunnelFencingReceiver(options.relayToken);
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatAckTimeoutMs =
      options.heartbeatAckTimeoutMs ?? DEFAULT_HEARTBEAT_ACK_TIMEOUT_MS;
    this.reconnectBaseMs =
      options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs =
      options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;
  }

  start(): void {
    if (this.started) {
      this.log.warn("start() called while already started — ignoring");
      return;
    }
    this.started = true;
    this.stopped = false;
    this.connect();
    this.stopNetworkWatch = (this.options.watchNetwork ?? watchNetworkRecovery)(() => {
      if (this.stopped) return;
      if (this.ws?.readyState === WebSocket.OPEN) this.sendHeartbeat();
      if (!this.reconnectTimer) return;
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.connect();
    });
    this.heartbeatTimer = setInterval(
      () => this.sendHeartbeat(),
      this.heartbeatIntervalMs,
    );
  }

  /** Stop reconnecting, close the socket, and resolve once it is closed. */
  stop(): Promise<void> {
    this.started = false;
    this.stopped = true;
    this.stopNetworkWatch?.();
    this.stopNetworkWatch = undefined;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearHeartbeatAckTimer();
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => {
      ws.once("close", () => resolve());
      ws.removeAllListeners("message");
      ws.removeAllListeners("pong");
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "Bridge stopping");
      } else {
        ws.terminate();
      }
    });
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Emit the current runtime status to the cloud (no-op when offline). */
  sendStatus(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const frame = {
      type: "bridge_status",
      schemaVersion: 1,
      mode: "hermes",
      version: this.options.version,
      ready: this.options.getReady(),
      checkedAt: new Date().toISOString(),
      endpointPort: this.options.endpointPort,
    };
    this.ws.send(JSON.stringify(frame));
  }

  private connect(): void {
    if (this.stopped) return;
    if (this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING) return;
    this.clearHeartbeatAckTimer();
    this.fencing.beginConnection();
    const url =
      `${this.options.relayUrl}/relay/connect` +
      `?channel=plugin&fencingVersion=1`;

    const ws = new WebSocket(url, {
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      handshakeTimeout: this.options.handshakeTimeoutMs ?? 15_000,
      headers: { Authorization: `Bearer ${this.options.relayToken}` },
    });
    this.ws = ws;

    ws.on("open", () => {
      if (this.stopped || this.ws !== ws) return;
      this.reconnectAttempts = 0;
      this.log.info("connected to cloud relay");
      this.sendStatus();
    });

    ws.on("message", (data, isBinary) => {
      this.handleFrame(ws, data, isBinary);
    });

    ws.on("pong", () => {
      // Secondary liveness only: proves the TCP/WS path works through proxies,
      // but does NOT clear the heartbeat ack timer — a wedged cloud app that
      // stops answering heartbeat_ack must still trigger a reconnect.
    });

    ws.on("close", (code) => {
      if (this.stopped || this.ws !== ws) return;
      this.ws = null;
      this.clearHeartbeatAckTimer();
      if (!this.stopped) {
        this.log.warn(`relay connection closed (${code}), reconnecting`);
        this.scheduleReconnect();
      }
    });

    ws.on("error", (error) => {
      this.log.warn(`relay socket error: ${error.message}`);
      // The close event follows and drives the reconnect.
    });
  }

  private handleFrame(
    ws: WebSocket,
    data: RelayFrameData,
    isBinary: boolean,
  ): void {
    if (this.stopped || this.ws !== ws) return;
    // heartbeat_ack arrives unwrapped even after fencing is negotiated
    // (the cloud route replies directly on the socket), so handle it first.
    if (!isBinary && isHeartbeatAckFrame(data)) {
      this.clearHeartbeatAckTimer();
      return;
    }

    const received = this.fencing.receive(data, isBinary);
    if (received.kind === "ignored") return;
    if (received.kind === "reply") {
      if (ws.readyState === WebSocket.OPEN) ws.send(received.data);
      return;
    }
    if (received.isBinary) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(received.data);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;

    if (parsed.type === "gateway_rpc") {
      void this.handleRpc(ws, parsed);
      return;
    }
    if (parsed.type === "text") {
      void this.handleText(ws, parsed);
    }
  }

  private async handleRpc(
    ws: WebSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    if (typeof frame.id !== "string" || typeof frame.method !== "string") {
      return;
    }
    const id = frame.id;
    let answer: RpcAnswer;
    try {
      answer = await this.options.onRpc(frame.method, frame.params);
    } catch {
      answer = { kind: "error", error: "internal error" };
    }
    if (ws.readyState !== WebSocket.OPEN || this.ws !== ws) return;
    const result =
      answer.kind === "payload"
        ? { type: "gateway_rpc_result", id, payload: answer.payload }
        : { type: "gateway_rpc_result", id, error: answer.error };
    ws.send(JSON.stringify(result));
  }

  private async handleText(
    ws: WebSocket,
    frame: Record<string, unknown>,
  ): Promise<void> {
    if (typeof frame.content !== "string" || frame.content.length === 0) {
      return;
    }
    if (Buffer.byteLength(frame.content, "utf8") > MAX_TEXT_CONTENT_BYTES) {
      return;
    }
    const sessionKey =
      typeof frame.sessionKey === "string" &&
      frame.sessionKey.length > 0 &&
      frame.sessionKey.length <= MAX_SESSION_KEY_LENGTH
        ? frame.sessionKey
        : DEFAULT_SESSION_KEY;
    const msgId =
      typeof frame.msgId === "string" && frame.msgId.length > 0
        ? frame.msgId
        : undefined;

    if (msgId) {
      const cached = this.replyCache.get(msgId);
      if (cached) {
        // The cloud redelivered a msgId we already answered. Resend the
        // cached answer if it never reached a live socket (the connection
        // dropped mid-call); if it was already sent, ignore the duplicate.
        if (
          !cached.sent &&
          ws.readyState === WebSocket.OPEN &&
          this.ws === ws
        ) {
          this.sendAgentMessage(ws, cached.sessionKey, cached.content);
          cached.sent = true;
        }
        return;
      }
    }

    let reply: TextReply;
    try {
      reply = await this.options.onText({
        sessionKey,
        content: frame.content,
        ...(msgId ? { msgId } : {}),
      });
    } catch {
      reply = { kind: "skip" };
    }
    if (reply.kind !== "reply") return;
    // Only final replies answer the msgId; transient error notices
    // (final: false) are delivered best-effort and never cached, so a
    // redelivery retries the handler.
    const cacheable = msgId !== undefined && reply.final !== false;
    if (cacheable) {
      this.cacheReply(msgId, {
        sessionKey,
        content: reply.content,
        sent: false,
      });
    }
    if (ws.readyState !== WebSocket.OPEN || this.ws !== ws) return;
    this.sendAgentMessage(ws, sessionKey, reply.content);
    if (cacheable && msgId) {
      const entry = this.replyCache.get(msgId);
      if (entry) entry.sent = true;
    }
  }

  private sendAgentMessage(
    ws: WebSocket,
    sessionKey: string,
    content: string,
  ): void {
    ws.send(
      JSON.stringify({
        type: "agent_message",
        sessionKey,
        content,
      }),
    );
  }

  private cacheReply(msgId: string, entry: CachedReply): void {
    if (this.replyCache.has(msgId)) this.replyCache.delete(msgId);
    this.replyCache.set(msgId, entry);
    while (this.replyCache.size > MAX_CACHED_REPLIES) {
      const oldest = this.replyCache.keys().next();
      if (oldest.done) break;
      this.replyCache.delete(oldest.value);
    }
  }

  private sendHeartbeat(): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "heartbeat" }));
    ws.ping();
    // Refresh runtime status on every heartbeat so the cloud snapshot stays
    // fresh — the cloud expires readiness ~90s after the last received
    // bridge_status, and a steady-state bridge has no ready transitions.
    // Mirrors the OpenClaw plugin's ping path.
    this.sendStatus();
    // Arm the ack deadline only when we are not already waiting on one —
    // re-arming every beat would push the deadline out forever.
    if (this.heartbeatAckTimer) return;
    this.heartbeatAckTimer = setTimeout(() => {
      this.log.warn("heartbeat ack timeout — connection appears dead");
      if (this.ws === ws) ws.terminate();
    }, this.heartbeatAckTimeoutMs);
  }

  private clearHeartbeatAckTimer(): void {
    if (this.heartbeatAckTimer) {
      clearTimeout(this.heartbeatAckTimer);
      this.heartbeatAckTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempts),
      this.reconnectMaxMs,
    );
    const jitter = delay * (0.75 + Math.random() * 0.5);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, jitter);
  }
}
