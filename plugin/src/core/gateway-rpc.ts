import { WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { minimumGatewayProtocol } from "../product.js";
import { PLUGIN_VERSION } from "./plugin-version.js";
import type { Logger } from "./utils.js";
import type { ToolEvent } from "./ai-pipeline.js";
import {
  getOrCreateDeviceIdentity,
  signDevicePayload,
} from "./device-identity.js";

export class GatewayRpc {
  private ws: WebSocket | null = null;
  private ready = false;
  private retry?: ReturnType<typeof setTimeout>;
  private gatewayUrl: string;
  private gatewayToken: string;
  private log: Logger;
  private onReady?: () => void;

  // Chat RPC callbacks (chat.send → resolved via chat events)
  private rpcCallbacks = new Map<
    string,
    {
      resolve: (text: string) => void;
      reject: (err: Error) => void;
      runId: string;
      text: string;
      observed: Set<string>;
      onTool?: (event: ToolEvent) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  // Generic RPC callbacks (non-chat → resolved via res messages)
  private gwRpcCallbacks = new Map<
    string,
    {
      resolve: (data: any) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(opts: {
    gatewayUrl: string;
    gatewayToken: string;
    log: Logger;
    onReady?: () => void;
  }) {
    this.gatewayUrl = opts.gatewayUrl;
    this.gatewayToken = opts.gatewayToken;
    this.log = opts.log;
    this.onReady = opts.onReady;
  }

  get isReady(): boolean {
    return this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  connect(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    if (this.ws) this.cancelPending();

    const wsUrl = this.gatewayUrl.replace(/^http/, "ws");
    this.log.info("Connecting to Gateway WebSocket");

    const identity = getOrCreateDeviceIdentity();

    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    this.ready = false;
    let connectSent = false;
    const handshakeId = randomUUID();

    const clientId = "gateway-client";
    const clientMode = "backend";
    const role = "operator";
    const scopes = ["operator.admin", "operator.write", "operator.read"];

    const sendConnect = (nonce?: string) => {
      if (connectSent || this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
      connectSent = true;

      const signedAt = Date.now();
      const payloadStr = `v2|${identity.deviceId}|${clientId}|${clientMode}|${role}|${scopes.join(",")}|${signedAt}|${this.gatewayToken}|${nonce ?? ""}`;
      const signature = signDevicePayload(identity, payloadStr);

      ws.send(
        JSON.stringify({
          type: "req",
          id: handshakeId,
          method: "connect",
          params: {
            minProtocol: minimumGatewayProtocol,
            maxProtocol: 4,
            client: {
              id: clientId,
              version: PLUGIN_VERSION,
              platform: "node",
              mode: clientMode,
              instanceId: randomUUID(),
            },
            role,
            scopes,
            caps: [],
            device: {
              id: identity.deviceId,
              publicKey: identity.publicKeyB64,
              signature,
              signedAt,
              nonce: nonce ?? undefined,
            },
            auth: { token: this.gatewayToken },
            userAgent: `pinclaw-channel/${PLUGIN_VERSION}`,
            locale: "zh",
          },
        }),
      );
    };

    ws.on("open", () => {
      this.log.info("Gateway WebSocket connected, waiting for challenge...");
      setTimeout(() => sendConnect(), 800);
    });

    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
        if (!msg || typeof msg !== "object") return;
      } catch {
        return;
      }

      if (msg.type === "event" && msg.event === "connect.challenge") {
        const nonce = msg.payload?.nonce;
        this.log.info("Got connect challenge, sending auth...");
        sendConnect(nonce);
        return;
      }

      if (msg.type === "res" && !this.ready) {
        if (!connectSent || msg.id !== handshakeId) return;
        if (msg.ok === true) {
          this.ready = true;
          const authInfo = msg.payload?.auth;
          this.log.info("Gateway WebSocket authenticated — RPC ready");
          this.log.info(
            `Granted scopes: ${JSON.stringify(authInfo?.scopes ?? "none")}`,
          );
          this.log.info(`Role: ${authInfo?.role ?? "none"}`);
          const methods = msg.payload?.features?.methods ?? [];
          this.log.info(`Available methods: ${methods.join(", ")}`);
          if (authInfo?.deviceToken) {
            this.log.info("Received device token from Gateway (device paired)");
          }
          this.onReady?.();
        } else {
          this.log.error("Gateway authentication failed");
        }
        return;
      }

      // Handle res messages: gwRpcCallbacks first, then rpcCallbacks
      if (msg.type === "res" && msg.id) {
        const gwCb = this.gwRpcCallbacks.get(msg.id);
        if (gwCb) {
          clearTimeout(gwCb.timer);
          this.gwRpcCallbacks.delete(msg.id);
          if (msg.ok === false) {
            gwCb.reject(new Error(msg.error?.message ?? "RPC error"));
          } else {
            gwCb.resolve(msg.payload ?? msg.result ?? {});
          }
          return;
        }

        const cb = this.rpcCallbacks.get(msg.id);
        if (cb && msg.ok === false) {
          cb.reject(new Error(msg.error?.message ?? "RPC error"));
          clearTimeout(cb.timer);
          this.rpcCallbacks.delete(msg.id);
        } else if (cb) {
          // Gateways can acknowledge a run ID different from the idempotency key.
          const acknowledged = (msg.payload ?? msg.result)?.runId;
          if (typeof acknowledged === "string" && acknowledged) {
            cb.runId = acknowledged;
            const matches = [...this.rpcCallbacks].filter(([, pending]) => pending.runId === acknowledged);
            if (matches.length > 1) {
              for (const [key, pending] of matches) {
                this.rpcCallbacks.delete(key);
                clearTimeout(pending.timer);
                pending.reject(new Error("Ambiguous gateway run identifier"));
              }
            }
          }
        }
        return;
      }

      if (msg.type === "event" && msg.event === "chat") {
        this.handleChatEvent(msg.payload);
        return;
      }
    });

    ws.on("close", () => {
      if (this.ws !== ws) return; // Ignore shutdown and superseded connections.
      this.ready = false;
      this.ws = null;
      this.cancelPending();
      this.log.warn("Gateway WebSocket disconnected, reconnecting in 3s...");
      this.retry = setTimeout(() => this.connect(), 3000);
    });

    ws.on("error", (err) => {
      this.log.error("Gateway WebSocket error:", err.message);
    });
  }

  close(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.ready = false;
    this.cancelPending();
  }

  private cancelPending(): void {
    for (const pending of [...this.rpcCallbacks.values(), ...this.gwRpcCallbacks.values()]) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Gateway disconnected"));
    }
    this.rpcCallbacks.clear();
    this.gwRpcCallbacks.clear();
  }

  // ── Chat RPC ──

  chatSend(sessionKey: string, message: string, onTool?: (event: ToolEvent) => void): Promise<string> {
    return new Promise((resolve, reject) => {
      if (!this.isReady) return reject(new Error("Gateway not connected"));
      const reqId = randomUUID();
      const runId = randomUUID();
      const timer = setTimeout(() => {
        this.rpcCallbacks.delete(reqId);
        reject(new Error("RPC timeout (120s)"));
      }, 120_000);

      this.rpcCallbacks.set(reqId, {
        resolve,
        reject,
        runId,
        text: "",
        observed: new Set(),
        onTool,
        timer,
      });

      this.ws!.send(
        JSON.stringify({
          type: "req",
          id: reqId,
          method: "chat.send",
          params: {
            sessionKey,
            message,
            idempotencyKey: runId,
          },
        }),
      );

      this.log.info("RPC chat.send submitted");
    });
  }

  // ── Generic RPC ──

  rpc(method: string, params: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.isReady) {
        return reject(new Error("Gateway not connected"));
      }
      const reqId = randomUUID();
      const timer = setTimeout(() => {
        this.gwRpcCallbacks.delete(reqId);
        reject(new Error("Gateway RPC timeout (15s)"));
      }, 15_000);

      this.gwRpcCallbacks.set(reqId, { resolve, reject, timer });

      this.ws!.send(JSON.stringify({ type: "req", id: reqId, method, params }));
    });
  }

  // ── Internal ──

  private handleChatEvent(payload: any): void {
    // A gateway publishes other conversations on this connection as well.
    // Both supported protocols supply a runId. Never guess by arrival order.
    if (typeof payload?.runId !== "string" || !payload.runId) return;
    const match = [...this.rpcCallbacks].find(([, request]) => request.runId === payload.runId);
    if (!match) return;
    const [id, pending] = match;
    const { state, message, deltaText, replace } = payload;
    if (pending.onTool && Array.isArray(message?.content)) {
      for (const item of message.content) {
        const starting = item?.type === "tool_use";
        if (!starting && item?.type !== "tool_result") continue;
        const toolId = starting ? item.id : item.tool_use_id;
        if (typeof toolId !== "string" || !toolId) continue;
        const key = item.type + "/" + toolId;
        if (pending.observed.has(key)) continue;
        pending.observed.add(key);
        pending.onTool(starting
          ? { tool: item.name || "tool", status: "running", params: item.input }
          : { tool: toolId, status: item.is_error ? "error" : "completed",
              result: this.extractTextFromMessage(item)?.slice(0, 500) });
      }
    }
    if (state === "delta") {
      if (typeof deltaText === "string") {
        pending.text = replace ? deltaText : pending.text + deltaText;
      } else {
        // Earlier gateways send the complete accumulated text in message.
        pending.text = this.extractTextFromMessage(message) ?? pending.text;
      }
      return;
    }
    if (state !== "final" && state !== "error" && state !== "aborted") return;
    this.rpcCallbacks.delete(id);
    clearTimeout(pending.timer);
    const text = state === "final" ? this.extractTextFromMessage(message) ?? pending.text : pending.text;
    if (text) pending.resolve(text);
    else pending.reject(new Error(state === "final" ? "Empty agent response" : "Agent error/aborted"));
  }

  private extractTextFromMessage(message: any): string | null {
    if (!message) return null;
    if (typeof message.content === "string") return message.content;
    if (Array.isArray(message.content)) {
      return (
        message.content
          .filter((b: any) => b.type === "text" && b.text)
          .map((b: any) => b.text)
          .join("") || null
      );
    }
    return null;
  }

  // ── HTTP helpers for Gateway REST API ──

  /** Base HTTP URL of the gateway (e.g. http://127.0.0.1:18789) */
  get httpBaseUrl(): string {
    return this.gatewayUrl.replace(/^ws/, "http");
  }

  get token(): string {
    return this.gatewayToken;
  }

  /** HTTP GET to a gateway path, returns parsed JSON or null on failure */
  async httpGet(path: string): Promise<any | null> {
    try {
      const res = await fetch(`${this.httpBaseUrl}${path}`, {
        headers: { Authorization: `Bearer ${this.gatewayToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (err: any) {
      this.log.warn(`Gateway HTTP GET ${path} failed: ${err.message}`);
      return null;
    }
  }

  /** HTTP PUT to a gateway path with JSON body */
  async httpPut(
    path: string,
    body: Record<string, unknown>,
  ): Promise<any | null> {
    try {
      const res = await fetch(`${this.httpBaseUrl}${path}`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${this.gatewayToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (err: any) {
      this.log.warn(`Gateway HTTP PUT ${path} failed: ${err.message}`);
      return null;
    }
  }
}
