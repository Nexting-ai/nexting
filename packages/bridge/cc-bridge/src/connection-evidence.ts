/** Content-free, passive connection evidence. Never changes socket recovery. */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent as HttpsAgent } from "node:https";
import { Agent as HttpAgent } from "node:http";
import type { ClientRequest } from "node:http";
import type { TLSSocket } from "node:tls";
import type WebSocket from "ws";

export type EvidenceEngine = "cc" | "codex" | "cursor" | "grok" | "kimi";
export type ConnectionEvidence = {
  id: string;
  runId: string;
  attemptId: string;
  occurredAt: string;
  event:
    | "dial"
    | "open"
    | "error"
    | "close"
    | "cancel"
    | "stale"
    | "receiving"
    | "local_close";
  stage: "request" | "socket" | "dns" | "tcp" | "tls" | "upgrade" | "open";
  route: "direct" | "proxy" | "unknown";
  /** Kept for row compatibility; host names are never recorded. */
  endpoint: "other";
  elapsedMs: number;
  lastReceiveAgeMs?: number;
  loopDelayMs?: number;
  code?: string;
  status?: number;
  dropped?: number;
  dnsMs?: number;
  tcpMs?: number;
  tlsMs?: number;
  version?: string;
};
const safeCode = (error: unknown): string => {
  if (
    error instanceof Error &&
    error.message === "Opening handshake has timed out"
  )
    return "HANDSHAKE_TIMEOUT";
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  return [
    "ENOTFOUND",
    "EAI_AGAIN",
    "ETIMEDOUT",
    "ECONNRESET",
    "ECONNREFUSED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "ERR_TLS_CERT_ALTNAME_INVALID",
  ].includes(code)
    ? code
    : "UNKNOWN";
};
// Disk is not a trusted upload payload: accept only the same content-free shape we emit.
export function isStoredEvidenceEvent(
  value: unknown,
): value is ConnectionEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const e = value as Record<string, unknown>;
  const fields = [
    "id",
    "runId",
    "attemptId",
    "occurredAt",
    "event",
    "stage",
    "route",
    "endpoint",
    "elapsedMs",
    "lastReceiveAgeMs",
    "loopDelayMs",
    "code",
    "status",
    "dropped",
    "dnsMs",
    "tcpMs",
    "tlsMs",
    "version",
  ];
  if (Object.keys(e).some((key) => !fields.includes(key))) return false;
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    ![e.id, e.runId, e.attemptId].every(
      (v) => typeof v === "string" && uuid.test(v),
    )
  )
    return false;
  if (
    typeof e.occurredAt !== "string" ||
    e.occurredAt.length > 30 ||
    !Number.isFinite(Date.parse(e.occurredAt))
  )
    return false;
  if (
    ![
      "dial",
      "open",
      "error",
      "close",
      "cancel",
      "stale",
      "receiving",
      "local_close",
    ].includes(String(e.event))
  )
    return false;
  if (
    !["request", "socket", "dns", "tcp", "tls", "upgrade", "open"].includes(
      String(e.stage),
    )
  )
    return false;
  if (!["direct", "proxy", "unknown"].includes(String(e.route))) return false;
  if (e.endpoint !== "other") return false;
  if (typeof e.elapsedMs !== "number") return false;
  for (const key of [
    "elapsedMs",
    "lastReceiveAgeMs",
    "loopDelayMs",
    "dropped",
    "dnsMs",
    "tcpMs",
    "tlsMs",
  ]) {
    if (
      e[key] !== undefined &&
      (!Number.isSafeInteger(e[key]) ||
        Number(e[key]) < 0 ||
        Number(e[key]) > 31_536_000_000)
    )
      return false;
  }
  if (
    e.status !== undefined &&
    (!Number.isInteger(e.status) ||
      Number(e.status) < 100 ||
      Number(e.status) > 599)
  )
    return false;
  if (
    e.version !== undefined &&
    (typeof e.version !== "string" || !/^[0-9A-Za-z.+-]{1,64}$/.test(e.version))
  )
    return false;
  if (
    e.code !== undefined &&
    (typeof e.code !== "string" ||
      !(
        safeCode({ code: e.code }) === e.code ||
        [
          "HANDSHAKE_TIMEOUT",
          "NETWORK_DIAL_TIMEOUT",
          "NETWORK_SEND_FAILED",
          "NETWORK_HEARTBEAT_TIMEOUT",
          "NETWORK_ACK_TIMEOUT",
          "LOCAL_CLOSE_UNKNOWN",
        ].includes(e.code) ||
        /^(?:100[0-9]|10[1-4][0-9]|[34][0-9]{3})$/.test(e.code)
      ))
  )
    return false;
  return true;
}

export function observeConnection(
  emit: (event: ConnectionEvidence) => void,
  input: { runId: string; url: string; route: ConnectionEvidence["route"] },
) {
  const attemptId = randomUUID();
  const start = performance.now();
  let stage: ConnectionEvidence["stage"] = "request";
  let status: number | undefined;
  let opened = false,
    canceled = false;
  const phases: { dnsMs?: number; tcpMs?: number; tlsMs?: number } = {};
  let received = performance.now();
  let stale = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let previousTick = performance.now();
  const endpoint: ConnectionEvidence["endpoint"] = "other";
  const record = (
    event: ConnectionEvidence["event"],
    extra: Partial<ConnectionEvidence> = {},
  ) => {
    try {
      emit({
        id: randomUUID(),
        runId: input.runId,
        attemptId,
        occurredAt: new Date().toISOString(),
        event,
        stage,
        route: input.route,
        endpoint,
        elapsedMs: Math.round(performance.now() - start),
        ...(status ? { status } : {}),
        ...phases,
        ...extra,
      });
    } catch {
      /* evidence must never affect transport */
    }
  };
  record("dial");
  return {
    finishRequest(req: ClientRequest) {
      req.prependListener("response", (response) => {
        status = response.statusCode;
        stage = "upgrade";
      });
      req.on("socket", (socket: TLSSocket) => {
        stage = "socket";
        socket.once("lookup", (error) => {
          if (!error) {
            stage = "dns";
            phases.dnsMs = Math.round(performance.now() - start);
          }
        });
        socket.once("connect", () => {
          stage = "tcp";
          phases.tcpMs = Math.round(performance.now() - start);
        });
        socket.once("secureConnect", () => {
          stage = "tls";
          phases.tlsMs = Math.round(performance.now() - start);
        });
        // A proxy may hand us an already-connected TLS socket. No inference about its DNS/TCP timings.
        if (socket.encrypted && !socket.connecting && socket.authorized)
          stage = "tls";
      });
      req.end();
    },
    attach(socket: WebSocket) {
      socket.on("open", () => {
        opened = true;
        stage = "open";
        received = performance.now();
        record("open");
        previousTick = performance.now();
        timer = setInterval(() => {
          const now = performance.now(),
            age = Math.round(now - received);
          if (!stale && age >= 60_000) {
            stale = true;
            record("stale", {
              lastReceiveAgeMs: age,
              loopDelayMs: Math.max(0, Math.round(now - previousTick - 30_000)),
            });
          }
          previousTick = now;
        }, 30_000);
        timer.unref();
      });
      const receive = () => {
        if (stale) {
          record("receiving", {
            lastReceiveAgeMs: Math.round(performance.now() - received),
          });
          stale = false;
        }
        received = performance.now();
      };
      socket.on("message", receive);
      socket.on("ping", receive);
      socket.on("pong", receive);
      socket.on("error", (error) => {
        if (!canceled) record("error", { code: safeCode(error) });
      });
      socket.on("close", (code) => {
        clearInterval(timer);
        if (!canceled)
          record("close", {
            code: String(code),
            ...(opened
              ? { lastReceiveAgeMs: Math.round(performance.now() - received) }
              : {}),
          });
      });
    },
    localClose(reason: string) {
      const code = [
        "network_dial_timeout",
        "network_send_failed",
        "network_heartbeat_timeout",
        "network_ack_timeout",
      ].includes(reason)
        ? reason.toUpperCase()
        : "LOCAL_CLOSE_UNKNOWN";
      record("local_close", { code });
    },
    cancel() {
      if (canceled) return;
      canceled = true;
      clearInterval(timer);
      record("cancel");
    },
  };
}

const cancellationObservers = new WeakMap<WebSocket, () => void>();
const terminationObservers = new WeakMap<WebSocket, (reason: string) => void>();
export function noteConnectionTermination(
  socket: WebSocket,
  reason: string,
): void {
  terminationObservers.get(socket)?.(reason);
}
export function cancelConnectionEvidence(socket: WebSocket): void {
  cancellationObservers.get(socket)?.();
}

export function createConnectionEvidence(options: {
  engine: EvidenceEngine;
  token: string;
  deviceId?: string;
  url: string;
  /** Local, content-free socket diagnostics. */
  onEvent?: (event: ConnectionEvidence) => void;
  runId?: string;
}) {
  const runId = options.runId ?? randomUUID();
  let version = "unknown";
  try {
    const v = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    ).version;
    if (typeof v === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(v)) version = v;
  } catch {}
  const observers = new WeakMap<
    WebSocket,
    ReturnType<typeof observeConnection>
  >();
  return {
    options(url: string, config: WebSocket.ClientOptions) {
      if (!options.onEvent) return { config, attach: (_socket: WebSocket) => {} };
      const observer = observeConnection(
        (event) => {
          const row = { ...event, version };
          try { options.onEvent?.(row); } catch { /* observation cannot fail a dial */ }
        },
        {
          runId,
          url,
          route:
            config.agent && "proxy" in config.agent
              ? "proxy"
              : config.agent instanceof HttpsAgent ||
                  config.agent instanceof HttpAgent ||
                  (config.agent as unknown) === false
                ? "direct"
                : "unknown",
        },
      );
      const original = config.finishRequest;
      return {
        config: {
          ...config,
          finishRequest: original ?? observer.finishRequest,
        },
        attach(socket: WebSocket) {
          observers.set(socket, observer);
          cancellationObservers.set(socket, observer.cancel);
          terminationObservers.set(socket, observer.localClose);
          observer.attach(socket);
        },
      };
    },
    cancel(socket: WebSocket) {
      observers.get(socket)?.cancel();
    },
    stop() {},
  };
}
