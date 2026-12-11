// Codex desktop-IPC bus client. Speaks the length-prefixed JSON protocol of the
// desktop Codex app-server on `$CODEX_HOME/ipc/ipc.sock` (ChatGPT.app-embedded
// desktop, 2026-07+) with legacy fallback `$TMPDIR/codex-ipc/ipc-<uid>.sock`
// (standalone Codex.app; win32: `\\.\pipe\codex-ipc`). This module owns ONLY
// the wire protocol: socket path,
// 4-byte-LE-length framing, initialize handshake, request/response correlation,
// broadcast subscription, per-thread owner discovery, and the mandatory
// discovery/unhandled-request auto-replies. Higher-level ops live in
// codex-desktop-driver.ts; the drift-prone stream shape lives in
// codex-stream-map.ts. Codex-only — never import from any cc-* module.

import os from "node:os";
import path from "node:path";
import net from "node:net";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

// Max frame body the decoder will accept (256 MiB) — anything larger is treated
// as a desynced stream and the buffer is dropped rather than allocated.
const MAX_FRAME_BYTES = 268435456;

/** Candidate desktop IPC socket paths, newest convention first:
 *  1. `~/.codex/ipc/ipc.sock` — ChatGPT.app-embedded desktop (2026-07+).
 *  2. `$TMPDIR/codex-ipc/ipc-<uid>.sock` — legacy standalone Codex.app.
 * win32 keeps its single fixed named pipe. Deliberately does NOT honor the
 * `CODEX_HOME` env var: the bridge runs with an isolated codex home, but the
 * desktop app always creates its socket under the user's real `~/.codex`. */
export function desktopIpcSocketPathCandidates(
  o: {
    uid?: number;
    platform?: NodeJS.Platform;
    tmpdir?: string;
    codexHome?: string;
  } = {},
): string[] {
  const platform = o.platform ?? process.platform;
  if (platform === "win32") return ["\\\\.\\pipe\\codex-ipc"];
  const uid = o.uid ?? process.getuid?.() ?? 0;
  const codexHome = o.codexHome ?? path.join(os.homedir(), ".codex");
  return [
    path.join(codexHome, "ipc", "ipc.sock"),
    path.join(o.tmpdir ?? os.tmpdir(), "codex-ipc", `ipc-${uid}.sock`),
  ];
}

/** Resolve the per-user Codex IPC socket path: the first candidate whose
 * socket file exists, else the newest convention (so availability probes on a
 * closed desktop point at the path the current desktop would create). */
export function desktopIpcSocketPath(
  o: {
    uid?: number;
    platform?: NodeJS.Platform;
    tmpdir?: string;
    codexHome?: string;
    existsSync?: (p: string) => boolean;
  } = {},
): string {
  const candidates = desktopIpcSocketPathCandidates(o);
  const exists = o.existsSync ?? fs.existsSync;
  return candidates.find((p) => exists(p)) ?? candidates[0];
}

/** Encode a JSON value as a bus frame: 4-byte little-endian uint32 body length
 * followed by the UTF-8 JSON body. */
export function encodeFrame(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Streaming frame decoder. Accumulates raw socket chunks and invokes the
 * callback once per fully-received frame, tolerating both split frames (a frame
 * spread across chunks) and concatenated frames (many frames in one chunk). A
 * length of 0 or > MAX_FRAME_BYTES is treated as a desync: the buffer is
 * dropped so a corrupt length never wedges the stream or allocates wildly. */
export class FrameDecoder {
  private buf = Buffer.alloc(0);

  push(chunk: Buffer, onMessage: (m: unknown) => void): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len === 0 || len > MAX_FRAME_BYTES) {
        // Desynced / corrupt length — drop everything buffered and resync on the
        // next chunk rather than block forever or over-allocate.
        this.buf = Buffer.alloc(0);
        return;
      }
      if (this.buf.length < 4 + len) break; // frame not fully arrived yet
      const body = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      try {
        onMessage(JSON.parse(body.toString("utf8")));
      } catch {
        /* tolerant: a single unparseable frame must not kill the stream */
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/** A minimal duplex the client needs from a socket. `net.Socket` satisfies it;
 * tests inject an EventEmitter with a `write` spy. */
export type IpcDuplex = {
  write(data: Buffer): boolean;
  end?(): void;
  on(event: "data", cb: (chunk: Buffer) => void): unknown;
  on(event: "error", cb: (err: Error) => void): unknown;
  on(event: "close", cb: () => void): unknown;
  on(event: string, cb: (...args: any[]) => void): unknown;
};

export type DesktopIpcClientOptions = {
  /** Factory returning a connected duplex. Injected in tests; defaults to a
   * real unix-socket/named-pipe connection to `desktopIpcSocketPath()`. */
  connect?: () => IpcDuplex;
  /** Advertised client type in the initialize handshake. */
  clientType?: string;
  /** Per-request timeout (ms). */
  requestTimeoutMs?: number;
  /** Initialize handshake timeout. A hung socket must not pin desktop_unavailable. */
  handshakeTimeoutMs?: number;
};

export type DesktopIpcErrorCode =
  | "not-ready"
  | "socket-closed"
  | "request-timeout"
  | "no-client-found"
  | "request-rejected";

/** Structured IPC failure used by the Desktop driver to distinguish a request
 * that definitely never found an owner from one whose delivery is ambiguous. */
export class DesktopIpcRequestError extends Error {
  constructor(
    message: string,
    readonly code: DesktopIpcErrorCode,
    readonly conversationId?: string,
    readonly targetClientId?: string,
  ) {
    super(message);
    this.name = "DesktopIpcRequestError";
  }
}

export function isDesktopOwnerGoneError(error: unknown): boolean {
  return error instanceof DesktopIpcRequestError
    ? error.code === "no-client-found"
    : error instanceof Error && error.message.includes("no-client-found");
}

type PendingRequest = {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  epoch: number;
  conversationId?: string;
  targetClientId?: string;
};

/** The Codex IPC bus client (a "follower" alongside the desktop app-server
 * "owner"). Responsibilities: connect + handshake, correlate request/response
 * by `requestId`, surface broadcasts, keep the per-thread owner map fresh, and
 * satisfy the protocol's mandatory auto-replies so the bus never blocks on us. */
export class DesktopIpcClient {
  clientId: string | null = null;

  /** conversationId → ownerClientId (the desktop app-server that owns the
   * thread), learned from `thread-stream-state-changed` broadcasts. */
  readonly ownerByThread = new Map<string, string>();

  private readonly connectFactory: () => IpcDuplex;
  private readonly clientType: string;
  private readonly requestTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private decoder = new FrameDecoder();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly broadcastCbs: Array<
    (method: string, params: any, raw: any) => void
  > = [];
  private sock: IpcDuplex | null = null;
  private epoch = 0;
  private initRequestId: string | null = null;
  private initTimer: ReturnType<typeof setTimeout> | null = null;
  private initPending: {
    epoch: number;
    resolve: () => void;
    reject: (error: Error) => void;
  } | null = null;

  constructor(opts: DesktopIpcClientOptions = {}) {
    this.connectFactory =
      opts.connect ??
      (() => net.connect(desktopIpcSocketPath()) as unknown as IpcDuplex);
    this.clientType = opts.clientType ?? "nexting-bridge";
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 20_000;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 8_000;
  }

  /** Connect, wire the decoder, and send the initialize handshake. Resolves once
   * the initialize RESPONSE arrives and `clientId` is set. */
  start(): Promise<void> {
    if (this.sock) {
      const oldSock = this.sock;
      this.failConnection(
        this.epoch,
        oldSock,
        new DesktopIpcRequestError(
          "codex ipc connection replaced",
          "socket-closed",
        ),
      );
      oldSock.end?.();
    }

    const epoch = ++this.epoch;
    this.clientId = null;
    this.ownerByThread.clear();
    this.decoder = new FrameDecoder();

    let sock: IpcDuplex;
    try {
      sock = this.connectFactory();
    } catch (error) {
      const wrapped = new DesktopIpcRequestError(
        error instanceof Error ? error.message : "codex ipc connection failed",
        "socket-closed",
      );
      return Promise.reject(wrapped);
    }
    this.sock = sock;
    sock.on("data", (chunk: Buffer) => {
      if (epoch !== this.epoch || this.sock !== sock) return;
      this.decoder.push(chunk, (m) => this.onFrame(m, epoch));
    });
    sock.on("error", (error) => {
      this.failConnection(
        epoch,
        sock,
        new DesktopIpcRequestError(
          error.message || "codex ipc socket error",
          "socket-closed",
        ),
      );
    });
    sock.on("close", () => {
      this.failConnection(
        epoch,
        sock,
        new DesktopIpcRequestError("codex ipc socket closed", "socket-closed"),
      );
    });

    const ready = new Promise<void>((resolve, reject) => {
      this.initPending = { epoch, resolve, reject };
    });
    const requestId = randomUUID();
    this.initRequestId = requestId;
    this.clearInitTimer();
    this.initTimer = setTimeout(() => {
      if (this.epoch !== epoch || this.sock !== sock || this.clientId) return;
      this.failConnection(
        epoch,
        sock,
        new DesktopIpcRequestError(
          "codex ipc initialize timed out",
          "request-timeout",
        ),
      );
      sock.end?.();
    }, this.handshakeTimeoutMs);
    this.send({
      type: "request",
      requestId,
      method: "initialize",
      params: { clientType: this.clientType },
      version: 1,
    });
    return ready;
  }

  /** True once the handshake completed and we have a clientId. */
  isReady(): boolean {
    return this.clientId !== null;
  }

  /** Monotonic local generation for this client's socket lifecycle. */
  connectionEpoch(): number {
    return this.epoch;
  }

  /** The owner (desktop app-server) clientId for a thread, if known. */
  ownerOf(conversationId: string): string | undefined {
    return this.ownerByThread.get(conversationId);
  }

  noteOwner(conversationId: string, ownerId: string): void {
    this.ownerByThread.set(conversationId, ownerId);
  }

  /** Subscribe to raw broadcasts (`method`, `params`, and the whole frame). */
  onBroadcast(cb: (method: string, params: any, raw: any) => void): void {
    this.broadcastCbs.push(cb);
  }

  /** Issue a request and resolve with its `result` (or the whole response for
   * non-`result` shapes). Rejects on error responses and on timeout. */
  request(
    method: string,
    params: unknown,
    targetClientId?: string,
    version = 1,
  ): Promise<any> {
    const conversationId =
      params &&
      typeof params === "object" &&
      typeof (params as { conversationId?: unknown }).conversationId ===
        "string"
        ? (params as { conversationId: string }).conversationId
        : undefined;
    if (!this.sock || !this.clientId) {
      return Promise.reject(
        new DesktopIpcRequestError(
          `codex ipc is not ready for ${method}`,
          "not-ready",
          conversationId,
          targetClientId,
        ),
      );
    }

    const requestId = randomUUID();
    const epoch = this.epoch;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new DesktopIpcRequestError(
            `codex ipc request timed out: ${method}`,
            "request-timeout",
            conversationId,
            targetClientId,
          ),
        );
      }, this.requestTimeoutMs);
      this.pending.set(requestId, {
        method,
        resolve,
        reject,
        timer,
        epoch,
        conversationId,
        targetClientId,
      });
      const frame: Record<string, unknown> = {
        type: "request",
        requestId,
        method,
        params,
        version,
      };
      if (targetClientId) frame.targetClientId = targetClientId;
      if (this.clientId) frame.sourceClientId = this.clientId;
      try {
        this.send(frame);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(
          new DesktopIpcRequestError(
            error instanceof Error
              ? error.message
              : `codex ipc write failed: ${method}`,
            "socket-closed",
            conversationId,
            targetClientId,
          ),
        );
      }
    });
  }

  /** Broadcast follower presence to one or more Desktop owners. The Desktop
   * app-server only sends a state snapshot after a client declares that it is
   * following the conversation. */
  broadcast(
    method: string,
    params: unknown,
    targetClientIds?: string[],
    version = 1,
  ): void {
    if (!this.sock || !this.clientId) {
      throw new DesktopIpcRequestError(
        `codex ipc is not ready for ${method}`,
        "not-ready",
      );
    }
    this.send({
      type: "broadcast",
      method,
      params,
      sourceClientId: this.clientId,
      ...(targetClientIds ? { targetClientIds } : {}),
      version,
    });
  }

  private send(frame: unknown): void {
    this.sock?.write(encodeFrame(frame));
  }

  private onFrame(raw: unknown, epoch: number): void {
    if (epoch !== this.epoch) return;
    if (!raw || typeof raw !== "object") return;
    const m = raw as Record<string, any>;
    switch (m.type) {
      case "response":
        this.handleResponse(m);
        return;
      case "broadcast":
        this.handleBroadcast(m);
        return;
      case "client-discovery-request":
        // We are a passive follower — never claim to handle a peer's request.
        this.send({
          type: "client-discovery-response",
          requestId: m.requestId,
          response: { canHandle: false },
        });
        return;
      case "request":
        // An inbound request addressed to us that we have no handler for: the
        // protocol requires an explicit error response, else the sender blocks.
        this.send({
          type: "response",
          requestId: m.requestId,
          resultType: "error",
          error: "no-handler-for-request",
        });
        return;
      default:
        return;
    }
  }

  private handleResponse(m: Record<string, any>): void {
    // Desktop may echo method, or only requestId. Either form with a clientId
    // completes the handshake — requiring method left the follower hung and
    // every route fell through to desktop_unavailable.
    const clientId =
      m.result && typeof m.result.clientId === "string"
        ? m.result.clientId
        : null;
    const matchesInitialize =
      m.method === "initialize" ||
      (typeof m.requestId === "string" && m.requestId === this.initRequestId);
    if (clientId && matchesInitialize) {
      this.clientId = clientId;
      this.initRequestId = null;
      this.clearInitTimer();
      const init = this.initPending;
      this.initPending = null;
      if (init?.epoch === this.epoch) init.resolve();
    }
    const requestId = m.requestId as string | undefined;
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    if (!pending || pending.epoch !== this.epoch) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    if (m.resultType === "error" || m.error !== undefined) {
      const msg =
        typeof m.error === "string"
          ? m.error
          : typeof m.error?.message === "string"
            ? m.error.message
            : "codex ipc request error";
      const code = msg.includes("no-client-found")
        ? "no-client-found"
        : "request-rejected";
      if (
        code === "no-client-found" &&
        pending.conversationId &&
        pending.targetClientId &&
        this.ownerByThread.get(pending.conversationId) ===
          pending.targetClientId
      ) {
        this.ownerByThread.delete(pending.conversationId);
      }
      pending.reject(
        new DesktopIpcRequestError(
          msg,
          code,
          pending.conversationId,
          pending.targetClientId,
        ),
      );
      return;
    }
    // Owner discovery returns `{result:{}, handledByClientId}`. Do not discard
    // the top-level owner identity: it is the only safe target for the
    // following declaration that asks Desktop for a live state snapshot.
    if (
      pending.method === "thread-owner-discovery" &&
      typeof m.handledByClientId === "string"
    ) {
      if (pending.conversationId) {
        this.ownerByThread.set(pending.conversationId, m.handledByClientId);
      }
      pending.resolve({
        ...(m.result && typeof m.result === "object" ? m.result : {}),
        handledByClientId: m.handledByClientId,
      });
      return;
    }
    // Prefer `result`, else the whole response (some methods answer with
    // top-level fields like `resultType`/`handledByClientId`).
    pending.resolve(m.result !== undefined ? m.result : m);
  }

  private handleBroadcast(m: Record<string, any>): void {
    const method = m.method as string | undefined;
    const params = m.params ?? {};
    const conversationId = params.conversationId as string | undefined;
    const owner = (m.sourceClientId ?? params.sourceClientId) as
      string | undefined;
    // Owner = the desktop clientId that hosts a thread. Both broadcasts carry it
    // as the top-level sourceClientId; `thread-stream-following-changed` fires
    // first (on connect, for the already-open thread), so keying owner off it
    // too lets a turn submitted immediately after handshake find its owner.
    if (
      method === "thread-stream-state-changed" ||
      (method === "thread-stream-following-changed" &&
        params.following === true)
    ) {
      if (conversationId && owner)
        this.ownerByThread.set(conversationId, owner);
    } else if (
      method === "thread-stream-following-changed" &&
      params.following === false &&
      conversationId &&
      owner &&
      this.ownerByThread.get(conversationId) === owner
    ) {
      this.ownerByThread.delete(conversationId);
    }
    if (method) {
      for (const cb of this.broadcastCbs) cb(method, params, m);
    }
  }

  private failConnection(
    epoch: number,
    sock: IpcDuplex,
    error: DesktopIpcRequestError,
  ): void {
    if (epoch !== this.epoch || this.sock !== sock) return;

    this.sock = null;
    this.clientId = null;
    this.ownerByThread.clear();
    this.initRequestId = null;
    this.clearInitTimer();

    const init = this.initPending;
    if (init?.epoch === epoch) {
      this.initPending = null;
      init.reject(error);
    }

    for (const [requestId, pending] of this.pending) {
      if (pending.epoch !== epoch) continue;
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      pending.reject(
        new DesktopIpcRequestError(
          error.message,
          "socket-closed",
          pending.conversationId,
          pending.targetClientId,
        ),
      );
    }
  }

  private clearInitTimer(): void {
    if (this.initTimer) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
  }
}
