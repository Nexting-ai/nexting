import { createHash, timingSafeEqual } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  ManagedPtyError,
  validateBoardPeerRpcRequest,
  type BoardPeerRpcRequest,
  type BoardPeerRpcResponse,
  type BoardPeerTransport,
} from "@nexting/managed-pty";

export const DEFAULT_HTTP_PEER_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_HTTP_PEER_TIMEOUT_MS = 3000;
export const DEFAULT_HTTP_PEER_RPC_PATH = "/board/peer-rpc";

export type BoardPeerRpcHandler = (
  request: BoardPeerRpcRequest,
) => Promise<BoardPeerRpcResponse>;

export interface HttpBoardPeerTransportOptions {
  authToken: string;
  peerEndpoints?: Record<string, string> | ReadonlyMap<string, string>;
  handler?: BoardPeerRpcHandler;
  host?: string;
  port?: number;
  rpcPath?: string;
  maxBodyBytes?: number;
  defaultTimeoutMs?: number;
}

export interface HttpPeerServerInfo {
  host: string;
  port: number;
  url: string;
  rpcUrl: string;
}

function sha256Digest(text: string): Buffer {
  return createHash("sha256").update(text, "utf8").digest();
}

function bearerTokenMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== "string") return false;
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) return false;
  const candidate = authHeader.slice(prefix.length);
  if (!candidate) return false;
  return timingSafeEqual(sha256Digest(candidate), sha256Digest(expectedToken));
}

function normalizeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ManagedPtyError("invalid_peer_endpoint", `Invalid peer endpoint URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ManagedPtyError(
      "invalid_peer_endpoint",
      `Unsupported peer endpoint protocol: ${parsed.protocol}`,
    );
  }
  return trimmed;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  opts?: { closeConnection?: boolean },
): void {
  if (res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(payload.length),
    "cache-control": "no-store",
  };
  if (opts?.closeConnection) {
    headers.connection = "close";
  }
  res.writeHead(statusCode, headers);
  res.end(payload);
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeded ${maxBytes} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        fail(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    });

    req.on("error", (err) => fail(err));
    req.on("aborted", () => fail(new Error("Request aborted")));
  });
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isOptNonNegSafeInt(value: unknown): boolean {
  return value === undefined || isNonNegSafeInt(value);
}

function isOptString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

export function isValidRpcResponse(
  raw: unknown,
  expectedType: BoardPeerRpcRequest["type"],
): raw is BoardPeerRpcResponse {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  if (obj.type !== expectedType) return false;

  switch (expectedType) {
    case "request_vote":
      return (
        isNonNegSafeInt(obj.term) &&
        typeof obj.voteGranted === "boolean" &&
        typeof obj.voterNodeId === "string" &&
        obj.voterNodeId.length > 0 &&
        isOptString(obj.reason)
      );
    case "append_entries":
      return (
        isNonNegSafeInt(obj.term) &&
        typeof obj.success === "boolean" &&
        isNonNegSafeInt(obj.matchSeq) &&
        typeof obj.responderNodeId === "string" &&
        obj.responderNodeId.length > 0 &&
        isOptNonNegSafeInt(obj.conflictSeq) &&
        isOptNonNegSafeInt(obj.conflictTerm) &&
        isOptString(obj.reason)
      );
    case "transfer_leader":
      return (
        isNonNegSafeInt(obj.term) &&
        typeof obj.accepted === "boolean" &&
        isOptString(obj.newLeaderNodeId) &&
        isOptString(obj.leaderHandle) &&
        isOptString(obj.leaderMemberId) &&
        isOptString(obj.reason)
      );
    case "fetch_artifact":
      return (
        typeof obj.found === "boolean" &&
        typeof obj.payloadRef === "string" &&
        obj.payloadRef.length > 0 &&
        isOptString(obj.content) &&
        isOptString(obj.sha256) &&
        isOptNonNegSafeInt(obj.sizeBytes) &&
        isOptString(obj.reason)
      );
  }
}

/**
 * Zero-dependency Node `http` server + `fetch` client implementing `BoardPeerTransport`.
 * Enforces constant-time Bearer token auth (`crypto.timingSafeEqual`), 1 MiB body limit,
 * strict JSON & RPC schema validation, and bounded request timeouts.
 */
export class HttpBoardPeerTransport implements BoardPeerTransport {
  private readonly authToken: string;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly rpcPath: string;
  private readonly maxBodyBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly endpoints = new Map<string, string>();
  private handler?: BoardPeerRpcHandler;
  private server?: http.Server;
  private serverInfo?: HttpPeerServerInfo;

  constructor(options: HttpBoardPeerTransportOptions) {
    if (typeof options.authToken !== "string" || options.authToken.trim().length === 0) {
      throw new ManagedPtyError(
        "invalid_peer_auth",
        "HttpBoardPeerTransport requires a non-empty authToken",
      );
    }
    this.authToken = options.authToken;
    this.host = options.host ?? "127.0.0.1";
    const port = options.port ?? 0;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) {
      throw new ManagedPtyError(
        "invalid_peer_port",
        `Peer HTTP port must be an integer between 0 and 65535 (got ${String(options.port)})`,
      );
    }
    this.requestedPort = port;
    this.rpcPath = options.rpcPath ?? DEFAULT_HTTP_PEER_RPC_PATH;
    this.maxBodyBytes = Math.max(
      1024,
      Math.min(options.maxBodyBytes ?? DEFAULT_HTTP_PEER_MAX_BODY_BYTES, 16 * 1024 * 1024),
    );
    this.defaultTimeoutMs = Math.max(50, options.defaultTimeoutMs ?? DEFAULT_HTTP_PEER_TIMEOUT_MS);
    this.handler = options.handler;

    if (options.peerEndpoints) {
      const entries =
        options.peerEndpoints instanceof Map
          ? [...options.peerEndpoints.entries()]
          : Object.entries(options.peerEndpoints);
      for (const [peerId, url] of entries) {
        this.setPeerEndpoint(peerId, url);
      }
    }
  }

  get info(): HttpPeerServerInfo | undefined {
    return this.serverInfo;
  }

  setHandler(handler: BoardPeerRpcHandler): void {
    this.handler = handler;
  }

  setPeerEndpoint(peerNodeId: string, baseUrl: string): void {
    this.endpoints.set(peerNodeId, normalizeBaseUrl(baseUrl));
  }

  removePeerEndpoint(peerNodeId: string): void {
    this.endpoints.delete(peerNodeId);
  }

  async start(): Promise<HttpPeerServerInfo> {
    if (this.server && this.serverInfo) return this.serverInfo;

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr === "string") {
      await this.close();
      throw new ManagedPtyError("peer_transport_bind_failed", "Failed to determine bound HTTP port");
    }

    const displayHost = addr.address.includes(":") ? `[${addr.address}]` : addr.address;
    const url = `http://${displayHost}:${addr.port}`;
    this.serverInfo = {
      host: addr.address,
      port: addr.port,
      url,
      rpcUrl: `${url}${this.rpcPath}`,
    };
    return this.serverInfo;
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = undefined;
    this.serverInfo = undefined;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
      srv.closeAllConnections?.();
    });
  }

  async send(
    peerNodeId: string,
    request: BoardPeerRpcRequest,
    timeoutMs?: number,
  ): Promise<BoardPeerRpcResponse> {
    const baseUrl = this.endpoints.get(peerNodeId);
    if (!baseUrl) {
      throw new ManagedPtyError(
        "peer_unreachable",
        `No HTTP endpoint configured for peer ${peerNodeId}`,
      );
    }

    const targetUrl = baseUrl.endsWith(this.rpcPath) ? baseUrl : `${baseUrl}${this.rpcPath}`;
    const effectiveTimeout = Math.max(50, timeoutMs ?? this.defaultTimeoutMs);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    timer.unref?.();

    try {
      const response = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.authToken}`,
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });

      if (!response.ok) {
        let detail = response.statusText || `HTTP ${response.status}`;
        try {
          const errBody = (await response.json()) as { error?: string; message?: string };
          if (typeof errBody.message === "string" && errBody.message) {
            detail = errBody.message;
          } else if (typeof errBody.error === "string" && errBody.error) {
            detail = errBody.error;
          }
        } catch {
          // Ignore non-JSON error body
        }
        const code =
          response.status === 401
            ? "peer_rpc_unauthorized"
            : response.status === 413
              ? "peer_rpc_payload_too_large"
              : "peer_rpc_http_error";
        throw new ManagedPtyError(
          code,
          `Peer ${peerNodeId} returned HTTP ${response.status}: ${detail}`,
        );
      }

      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch {
        throw new ManagedPtyError(
          "invalid_peer_rpc_response",
          `Peer ${peerNodeId} returned malformed JSON`,
        );
      }

      if (!isValidRpcResponse(parsed, request.type)) {
        throw new ManagedPtyError(
          "invalid_peer_rpc_response",
          `Peer ${peerNodeId} returned invalid response for ${request.type}`,
        );
      }

      return parsed;
    } catch (err) {
      if (err instanceof ManagedPtyError) throw err;
      if (err instanceof Error && err.name === "AbortError") {
        throw new ManagedPtyError(
          "peer_rpc_timeout",
          `Peer ${peerNodeId} timed out after ${effectiveTimeout}ms`,
        );
      }
      throw new ManagedPtyError(
        "peer_unreachable",
        `Peer ${peerNodeId} HTTP error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Require Bearer auth on every route before inspecting body or path details
    if (!bearerTokenMatches(req.headers.authorization, this.authToken)) {
      sendJson(res, 401, { error: "unauthorized", message: "Invalid or missing bearer token" });
      return;
    }

    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath !== this.rpcPath) {
      sendJson(res, 404, { error: "not_found", message: `Unknown route: ${reqPath}` });
      return;
    }

    if (req.method !== "POST") {
      sendJson(res, 405, { error: "method_not_allowed", message: "Only POST is supported" });
      return;
    }

    if (!this.handler) {
      sendJson(res, 503, { error: "handler_unavailable", message: "Peer RPC handler not attached" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBoundedBody(req, this.maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        // Discard a bounded amount of unread request body (zero buffering) before sending
        // HTTP 413 + Connection: close so compliant clients streaming >1 MiB bodies read 413
        // cleanly without loopback TCP RST / EPIPE, while still terminating abusive streams.
        res.shouldKeepAlive = false;
        req.removeAllListeners("data");
        const maxDrainBytes = Math.min(this.maxBodyBytes * 4, 8 * 1024 * 1024);
        let exceedDrainCap = false;
        if (!req.complete && !req.destroyed) {
          await new Promise<void>((resolve) => {
            let done = false;
            let drained = 0;
            const finish = (capped: boolean) => {
              if (done) return;
              done = true;
              exceedDrainCap = capped;
              clearTimeout(timer);
              req.off("data", onData);
              req.off("end", onEnd);
              req.off("close", onEnd);
              req.off("error", onEnd);
              resolve();
            };
            const onEnd = () => finish(false);
            const onData = (chunk: Buffer | string) => {
              drained += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length;
              if (drained > maxDrainBytes) {
                req.pause();
                finish(true);
              }
            };
            const timer = setTimeout(() => {
              req.pause();
              finish(true);
            }, 150);
            timer.unref?.();
            req.on("data", onData);
            req.once("end", onEnd);
            req.once("close", onEnd);
            req.once("error", onEnd);
            req.resume();
          });
        }
        if (exceedDrainCap) {
          res.once("finish", () => {
            req.socket?.destroy();
          });
        }
        sendJson(
          res,
          413,
          { error: "payload_too_large", message: err.message },
          { closeConnection: true },
        );
        return;
      }
      sendJson(res, 400, {
        error: "invalid_request",
        message: err instanceof Error ? err.message : "Failed to read request body",
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, { error: "invalid_json", message: "Request body must be valid JSON" });
      return;
    }

    let rpcReq: BoardPeerRpcRequest;
    try {
      rpcReq = validateBoardPeerRpcRequest(parsedJson);
    } catch (err) {
      const code = err instanceof ManagedPtyError ? err.code : "invalid_peer_rpc";
      const message = err instanceof Error ? err.message : code;
      sendJson(res, 400, { error: code, message });
      return;
    }

    try {
      const rpcRes = await this.handler(rpcReq);
      sendJson(res, 200, rpcRes);
    } catch (err) {
      const code = err instanceof ManagedPtyError ? err.code : "peer_rpc_failed";
      const message = err instanceof Error ? err.message : code;
      sendJson(res, 500, { error: code, message });
    }
  }
}
