import { randomBytes, randomUUID } from "node:crypto";
import { openEnvelope, sealEnvelope, unwrapCEK, wrapCEK } from "../e2e/crypto.js";
import type { SessionKeyStore } from "../e2e/key-store.js";
import { OFFICIAL_PUSH_BUNDLE_ID, PUSH_EXCHANGE_TIMEOUT_MS, PUSH_RESULT_STATES, parsePushFrame, parsePushRegistration, parsePushUnregistration, pushAAD,
  pushFrame, pushScopeKey, type PushFrame, type PushRegistration, type PushResultState, type PushScope } from "./push-protocol.js";
import { PushSignalTap, type PushSignal } from "./push-signals.js";
import type { SequenceReceiverScope } from "./sequence-recovery.js";

/**
 * Messages between a bridge process and the computer launcher, through the
 * guardian's IPC channel. They stay on this computer. The launcher decides
 * whether a push gateway is used at all (hosted relay + gateway URL); with a
 * self-hosted relay it answers "self_hosted" and never contacts a gateway.
 */
export const PUSH_IPC_CHANNEL = "nexting-push-v1";
export type PushIpcMessage =
  | { channel: typeof PUSH_IPC_CHANNEL; type: "register"; requestId: string; engine: string; registration: PushRegistration }
  | { channel: typeof PUSH_IPC_CHANNEL; type: "unregister"; requestId: string; engine: string; deviceId: string }
  | { channel: typeof PUSH_IPC_CHANNEL; type: "signal"; engine: string; kind: PushSignal["kind"]; sessionId: string; sessionTitle?: string }
  | { channel: typeof PUSH_IPC_CHANNEL; type: "revoked"; engine: string; deviceId: string }
  | { channel: typeof PUSH_IPC_CHANNEL; type: "reply"; requestId: string; state: PushResultState };

type Parent = {
  send?: (message: unknown) => boolean;
  connected?: boolean;
  on(event: "message" | "disconnect", listener: (message: unknown) => void): unknown;
  removeListener(event: "message" | "disconnect", listener: (message: unknown) => void): unknown;
};

// Engines may restart repeatedly under one launcher. Subscribe only while a
// reply is due, sharing one dispatcher across engines attached to that parent.
type Replies = Map<string, (state: PushResultState) => void>;
const active = new WeakMap<Parent, { waiting: Replies; release: () => void }>();
function waitForReply(parent: Parent, requestId: string, timeoutMs: number, send: () => void): Promise<PushResultState> {
  let replies = active.get(parent);
  if (replies?.waiting.has(requestId)) return Promise.resolve("unavailable");
  if (!replies) {
    const waiting: Replies = new Map();
    const onMessage = (message: unknown) => {
      const reply = message as Partial<PushIpcMessage>;
      if (reply?.channel !== PUSH_IPC_CHANNEL || reply.type !== "reply" || typeof reply.requestId !== "string") return;
      if (reply.state && PUSH_RESULT_STATES.includes(reply.state)) waiting.get(reply.requestId)?.(reply.state);
    };
    const onDisconnect = () => { for (const finish of waiting.values()) finish("unavailable"); };
    parent.on("message", onMessage);
    parent.on("disconnect", onDisconnect);
    const release = () => {
      parent.removeListener("message", onMessage);
      parent.removeListener("disconnect", onDisconnect);
      active.delete(parent);
    };
    replies = { waiting, release };
    active.set(parent, replies);
  }
  const { waiting: queue, release } = replies;
  return new Promise(resolve => {
    const finish = (state: PushResultState) => {
      if (queue.get(requestId) !== finish) return;
      clearTimeout(timer);
      queue.delete(requestId);
      if (!queue.size) release();
      resolve(state);
    };
    const timer = setTimeout(() => finish("unavailable"), timeoutMs);
    timer.unref?.();
    queue.set(requestId, finish);
    try { send(); } catch { finish("unavailable"); }
  });
}

/** Request/notify over the parent IPC channel. No parent: nothing leaves. */
export class PushIpc {
  constructor(private readonly parent: Parent | undefined = process as unknown as Parent, private readonly timeoutMs = 10_000) {}
  private connected(): boolean { return typeof this.parent?.send === "function" && this.parent.connected === true; }
  notify(message: Extract<PushIpcMessage, { type: "signal" | "revoked" }>): void {
    if (!this.connected()) return;
    try { this.parent!.send!(message); } catch { /* the launcher reconciles on its next start */ }
  }
  request(message: Extract<PushIpcMessage, { type: "register" | "unregister" }>): Promise<PushResultState> {
    if (!this.connected()) return Promise.resolve("unavailable");
    return waitForReply(this.parent!, message.requestId, this.timeoutMs, () => this.parent!.send!(message));
  }
}

type Pending = { scope: PushScope; peerKey: string; clientSecret: Buffer; peerSecret: Buffer; expires: number };
const SCOPE_FIELDS = ["accountScope", "engine", "bridgeId", "sourceDeviceId", "bridgeEpoch", "peerRevision"] as const;

/**
 * The bridge's end of push registration and its outgoing event tap. Uses the
 * same identity keys and peer directory as sequence recovery.
 */
export class SelfHostedPushEndpoint {
  private readonly pending = new Map<string, Pending>();
  private readonly tap: PushSignalTap;
  constructor(private readonly keys: Pick<SessionKeyStore, "deviceIdentity">, private readonly current: () => SequenceReceiverScope | null,
    private readonly engine: string, private readonly ipc: PushIpc = new PushIpc(), private readonly now = Date.now) {
    this.tap = new PushSignalTap(signal => this.ipc.notify({ channel: PUSH_IPC_CHANNEL, type: "signal", engine, kind: signal.kind,
      sessionId: signal.sessionId, ...(signal.sessionTitle ? { sessionTitle: signal.sessionTitle } : {}) }));
  }

  /** Every plaintext business frame on its way to the relay. */
  observe(frame: unknown): void { this.tap.observe(frame); }

  /** Relay control frames: a revoked phone loses its registration. */
  observeControl(frame: unknown): void {
    const value = frame as { type?: unknown; reason?: unknown; deviceId?: unknown } | null;
    if (value?.type === "e2e_peer_keys_changed" && value.reason === "device_revoked" && typeof value.deviceId === "string" && value.deviceId) {
      this.ipc.notify({ channel: PUSH_IPC_CHANNEL, type: "revoked", engine: this.engine, deviceId: value.deviceId });
    }
  }

  /** Answer one phone frame; resolves to the frame to send back, if any.
   * Throws on anything that does not authenticate. */
  async handle(value: unknown): Promise<PushFrame | null> {
    const frame = parsePushFrame(value), current = this.current();
    const fail = (): never => { throw new Error("selfhost_push_rejected"); };
    if (!current) return fail();
    for (const field of SCOPE_FIELDS) if (frame[field] !== current[field]) return fail();
    const matches = current.peers.filter(peer => peer.deviceId === frame.senderDeviceId);
    if (matches.length !== 1) return fail();
    const peer = matches[0]!;
    const key = pushScopeKey(frame), now = this.now();
    for (const [id, pending] of this.pending) if (pending.expires <= now) this.pending.delete(id);

    if (frame.type === "selfhost_push_begin") {
      if (this.pending.has(key) || !/^wrap:v1:[A-Za-z0-9+/]{139}=$/.test(frame.payload)) return fail();
      const clientSecret = unwrapCEK(frame.payload, this.keys.deviceIdentity().privateKeyB64, pushAAD(frame, "begin-wrap"));
      if (clientSecret.length !== 32) return fail();
      for (const [id, pending] of this.pending) if (pending.scope.senderDeviceId === frame.senderDeviceId) this.pending.delete(id);
      if (this.pending.size >= 32) return fail();
      const peerSecret = randomBytes(32);
      const wrapped = wrapCEK(peerSecret, peer.publicKey, pushAAD(frame, "peer-wrap"));
      this.pending.set(key, { scope: frame, peerKey: peer.publicKey, clientSecret, peerSecret, expires: now + PUSH_EXCHANGE_TIMEOUT_MS });
      return pushFrame("selfhost_push_challenge", frame, sealEnvelope(wrapped, clientSecret, pushAAD(frame, "challenge")));
    }
    if (frame.type !== "selfhost_push_register" && frame.type !== "selfhost_push_unregister") return fail();
    const pending = this.pending.get(key);
    this.pending.delete(key); // one attempt, including a failed one
    if (!pending || pending.expires <= now || pending.peerKey !== peer.publicKey) return fail();
    if (!/^e2e:v1:[A-Za-z0-9+/]+={0,2}$/.test(frame.payload)) return fail();
    const registering = frame.type === "selfhost_push_register";
    const body: unknown = JSON.parse(openEnvelope(frame.payload, pending.peerSecret, pushAAD(frame, registering ? "register" : "unregister")));
    const requestId = randomUUID();
    let state: PushResultState;
    if (registering) {
      const registration = parsePushRegistration(body, frame.senderDeviceId);
      // An app Nexting's gateway cannot deliver to: keep its token here.
      state = registration.bundleId !== OFFICIAL_PUSH_BUNDLE_ID ? "unsupported_app"
        : await this.ipc.request({ channel: PUSH_IPC_CHANNEL, type: "register", requestId, engine: this.engine, registration });
    } else {
      const { deviceId } = parsePushUnregistration(body, frame.senderDeviceId);
      state = await this.ipc.request({ channel: PUSH_IPC_CHANNEL, type: "unregister", requestId, engine: this.engine, deviceId });
    }
    return pushFrame("selfhost_push_result", frame, sealEnvelope(JSON.stringify({ state }), pending.clientSecret, pushAAD(frame, "result")));
  }

  /** Runtime glue: answer on the same socket, never throw into its loop. */
  respond(value: unknown, send: (frame: PushFrame) => void, log: (line: string) => void): void {
    void this.handle(value).then(response => { if (response) send(response); }, () => log("selfhost push registration rejected"));
  }
}
