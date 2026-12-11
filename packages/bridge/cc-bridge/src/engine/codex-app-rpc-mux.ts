import { randomUUID } from "node:crypto";

export type RpcMessage = {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
  [key: string]: unknown;
};
type Send = (message: RpcMessage) => void;
// Official frames retain their original JSON text. Parsing is observation only;
// re-encoding would round large numbers and normalize otherwise valid payloads.
type WireSend = (message: RpcMessage, wire?: string) => void;
type Peer = {
  send: Send;
  scope: string | null;
  generation: number;
  initialized: boolean;
  closed: boolean;
  threads: Set<string>;
  requests: Set<string | number>;
  deferred: RpcMessage[];
  deferredBytes: number;
};
type Pending = {
  originalId: string | number;
  method: string;
  peer: Peer;
  generation: number;
  expectedThreadId: string | null;
};
const ALLOWED = new Set([
  "thread/start", "thread/resume", "thread/read", "turn/start", "turn/steer", "turn/interrupt",
]);
const ACCOUNT_MUTATIONS = new Set(["account/login/start", "account/logout"]);

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}
function threadId(value: unknown): string | null {
  const params = object(value);
  const id = params?.threadId ?? params?.conversationId ?? object(params?.thread)?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}
function reject(send: Send, id: string | number, message: string): void {
  send({ id, error: { code: -32000, message } });
}

/** Experimental transport core, not an externally callable Desktop API.
 * The enclosing launcher must prove the official App parent and supply a fresh,
 * owner-derived account scope. This module neither reads nor changes credentials.
 * App requests and responses remain on the App-owned physical connection.
 */
export class CodexAppRpcMux {
  private readonly prefix = `nexting:${randomUUID()}:`;
  private sequence = 0;
  private generation = 0;
  private initialization: unknown;
  private initializeId: RpcMessage["id"];
  private ready = false;
  private readonly pending = new Map<string, Pending>();
  private readonly peers = new Set<Peer>();
  private readonly bindings: Map<string, string>;
  accountScopeRefreshed(): void {
    for (const peer of this.peers) {
      const buffered = peer.deferred.splice(0);
      peer.deferredBytes = 0;
      if (this.valid(peer)) for (const message of buffered) peer.send(message);
    }
  }

  constructor(private readonly options: {
    toRuntime: WireSend;
    toApp: WireSend;
    /** Opaque identity from this exact runtime, never a disk auth guess. */
    accountScope: () => string | null;
    bindings?: Map<string, string>;
    persistBinding?: (threadId: string, scope: string) => void;
  }) { this.bindings = options.bindings ?? new Map(); }

  private invalidate(): void {
    this.generation++;
  }

  fromApp(message: RpcMessage, wire?: string): void {
    if (message.method && ACCOUNT_MUTATIONS.has(message.method)) this.invalidate();
    if (message.method === "initialize" && message.id !== undefined) {
      this.initializeId = message.id;
      this.ready = false;
    }
    // Only phone requests need a private ID. Never rewrite App traffic or keep
    // an unbounded copy of its outstanding requests in the optional bridge.
    this.options.toRuntime(message, wire);
  }

  private dispatch(message: RpcMessage, peer: Peer): void {
    const id = `${this.prefix}${++this.sequence}`;
    this.pending.set(id, {
      originalId: message.id!, method: message.method!, peer,
      generation: this.generation,
      expectedThreadId: threadId(message.params),
    });
    peer.requests.add(message.id!);
    this.options.toRuntime({ ...message, id });
  }

  private valid(peer: Peer): boolean {
    return !peer.closed && peer.initialized && peer.scope !== null &&
      peer.generation === this.generation && peer.scope === this.options.accountScope();
  }

  fromRuntime(message: RpcMessage, wire?: string): void {
    if (message.method === "account/login/completed") {
      this.invalidate();
    }
    const pending = typeof message.id === "string" && !message.method
      ? this.pending.get(message.id) : undefined;
    if (pending) {
      this.pending.delete(message.id as string);
      const { peer, originalId } = pending;
      peer.requests.delete(originalId);
      if (peer.closed) return;
      if (!this.valid(peer) || pending.generation !== this.generation) {
        peer.send({ id: originalId, error: { code: -32000, message: "official_dispatch_unconfirmed_account_changed", data: { safeToRetry: false } } });
        return;
      }
      if (!message.error && (pending.method === "thread/start" || pending.method === "thread/resume")) {
        const id = threadId(message.result);
        if (!id || (pending.method === "thread/resume" && id !== pending.expectedThreadId)) {
          reject(peer.send, originalId, "official_create_receipt_invalid");
          return;
        }
        try { this.options.persistBinding?.(id, peer.scope!); }
        catch { reject(peer.send, originalId, "official_account_binding_not_saved"); return; }
        this.bindings.set(id, peer.scope!);
        peer.threads.add(id);
      }
      peer.send({ ...message, id: originalId });
      return;
    }
    // A response to a disconnected phone must not leak into the App's request
    // map. Unknown responses using our private namespace are never forwarded.
    if (!message.method && typeof message.id === "string" && message.id.startsWith(this.prefix)) return;
    if (this.initializeId !== undefined && message.id === this.initializeId && !message.method) {
      this.initializeId = undefined;
      if (!message.error) {
        this.initialization = message.result;
        this.ready = true;
      }
    }
    this.options.toApp(message, wire);
    // Server-initiated requests (tools/approvals) remain owned by the App.
    // Phone control is intentionally not enabled by this experimental transport.
    if (message.id !== undefined || !message.method) return;
    const id = threadId(message.params);
    if (!id) return;
    for (const peer of this.peers) {
      if (!peer.threads.has(id)) continue;
      if (this.valid(peer)) peer.send(message);
      else if (!peer.closed && peer.generation === this.generation && this.options.accountScope() === null) {
        peer.deferredBytes += Buffer.byteLength(JSON.stringify(message));
        if (peer.deferred.length < 256 && peer.deferredBytes < 4 * 1024 * 1024) peer.deferred.push(message);
        else {
          peer.closed = true; peer.deferred = [];
          peer.send({ error: { code: -32000, message: "official_observation_gap" } });
        }
      }
    }
  }

  connect(sink: Send): { receive: Send; close: () => void } {
    const close = () => {
      peer.closed = true;
      peer.deferred = [];
      peer.deferredBytes = 0;
      peer.requests.clear();
      this.peers.delete(peer);
      for (const [id, pending] of this.pending) {
        if (pending.peer === peer) this.pending.delete(id);
      }
    };
    const send: Send = message => {
      try { sink(message); }
      catch { close(); } // A broken phone endpoint cannot take down the App pipe.
    };
    const peer: Peer = {
      send, scope: null, generation: this.generation, initialized: false,
      closed: false, threads: new Set(), requests: new Set(),
      deferred: [], deferredBytes: 0,
    };
    this.peers.add(peer);
    return {
      receive: message => {
        if (peer.closed) return;
        const { id, method } = message;
        if (id === undefined) return; // virtual initialized/noop have no physical effect
        if (!method) return; // never accept an unsolicited control response
        if (method === "initialize") {
          if (!this.ready || this.options.accountScope() === null) {
            reject(send, id, "official_app_not_ready");
            return;
          }
          if (peer.initialized) {
            reject(send, id, "official_already_initialized");
            return;
          }
          peer.scope = this.options.accountScope();
          peer.generation = this.generation;
          peer.initialized = true;
          send({ id, result: this.initialization });
          return;
        }
        if (!ALLOWED.has(method)) {
          reject(send, id, "official_method_not_allowed");
          return;
        }
        const params = object(message.params);
        if (params && ["config", "modelProvider", "history", "path", "forkSnapshot"].some(key => key in params)) {
          reject(send, id, "official_account_override_forbidden");
          return;
        }
        if (!this.valid(peer)) {
          reject(send, id, "official_account_changed");
          return;
        }
        if (peer.requests.has(id)) {
          reject(send, id, "official_duplicate_request");
          return;
        }
        if (peer.requests.size >= 32) {
          reject(send, id, "official_request_limit");
          return;
        }
        if (method !== "thread/start") {
          const target = threadId(message.params);
          if (!target || this.bindings.get(target) !== peer.scope ||
              (method !== "thread/resume" && !peer.threads.has(target))) {
            reject(send, id, "official_thread_account_unbound");
            return;
          }
        }
        this.dispatch(message, peer);
      },
      close,
    };
  }
}
