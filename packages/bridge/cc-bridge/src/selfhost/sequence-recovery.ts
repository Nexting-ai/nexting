import { randomBytes } from "node:crypto";
import { openEnvelope, sealEnvelope, unwrapCEK, wrapCEK } from "../e2e/crypto.js";
import type { SessionKeyStore } from "../e2e/key-store.js";
import { parseSequenceFrame, sequenceAAD, sequenceFrame, sequenceScopeKey, validSequenceFloor,
  SEQUENCE_RECOVERY_TIMEOUT_MS, type SequenceFrame, type SequenceScope } from "./sequence-protocol.js";

export type SequenceReceiverScope = Omit<SequenceScope, "senderDeviceId" | "requestId"> & {
  peers: readonly { deviceId: string; publicKey: string }[];
};
type Pending = { scope: SequenceScope; peerKey: string; clientSecret: Buffer; peerSecret: Buffer; expires: number };
/** Mutual possession of the current registered identities, using the existing
 * X25519 CEK wrapper and AES-GCM envelope. Only confirm may read the trusted
 * floor. None of these messages can claim a sequence or execute a command. */
export class SelfHostedSequenceRecovery {
  private readonly pending = new Map<string, Pending>();
  constructor(private readonly keys: Pick<SessionKeyStore, "deviceIdentity" | "sequenceRecoveryFloor">,
    private readonly current: () => SequenceReceiverScope | null, private readonly now = Date.now) {}

  handle(value: unknown): SequenceFrame {
    const frame = parseSequenceFrame(value), current = this.current();
    const fail = (): never => { throw new Error("selfhost_sequence_recovery_rejected"); };
    if (!current || (frame.type !== "selfhost_sequence_begin" && frame.type !== "selfhost_sequence_confirm")) return fail();
    for (const field of ["accountScope", "engine", "bridgeId", "sourceDeviceId", "bridgeEpoch", "peerRevision"] as const)
      if (frame[field] !== current[field]) return fail();
    const matches = current.peers.filter(peer => peer.deviceId === frame.senderDeviceId);
    if (matches.length !== 1) return fail();
    const peer = matches[0]!;
    const key = sequenceScopeKey(frame), now = this.now();
    for (const [id, pending] of this.pending) if (pending.expires <= now) this.pending.delete(id);
    if (frame.type === "selfhost_sequence_begin") {
      if (this.pending.has(key) || !/^wrap:v1:[A-Za-z0-9+/]{139}=$/.test(frame.payload)) return fail();
      const clientSecret = unwrapCEK(frame.payload, this.keys.deviceIdentity().privateKeyB64, sequenceAAD(frame, "begin-wrap"));
      if (clientSecret.length !== 32) return fail();
      // One in-flight exchange per registered sender: a fresh connection can
      // replace its own challenge but cannot occupy every global slot.
      for (const [id, pending] of this.pending) if (pending.scope.senderDeviceId === frame.senderDeviceId) this.pending.delete(id);
      if (this.pending.size >= 32) return fail();
      const peerSecret = randomBytes(32);
      const wrapped = wrapCEK(peerSecret, peer.publicKey, sequenceAAD(frame, "peer-wrap"));
      const response = sequenceFrame("selfhost_sequence_challenge", frame, sealEnvelope(wrapped, clientSecret, sequenceAAD(frame, "challenge")));
      this.pending.set(key, { scope: frame, peerKey: peer.publicKey, clientSecret, peerSecret, expires: now + SEQUENCE_RECOVERY_TIMEOUT_MS });
      return response;
    }
    const pending = this.pending.get(key);
    this.pending.delete(key); // one attempt, including invalid authentication
    if (!pending || pending.expires <= now || pending.peerKey !== peer.publicKey) return fail();
    if (!/^e2e:v1:[A-Za-z0-9+/]+={0,2}$/.test(frame.payload)
      || Buffer.from(frame.payload.slice(7), "base64").toString("base64") !== frame.payload.slice(7)) return fail();
    if (openEnvelope(frame.payload, pending.peerSecret, sequenceAAD(frame, "confirm")) !== "selfhost-sequence-confirm:v1") return fail();
    const minimumNextSequence = this.keys.sequenceRecoveryFloor(frame.senderDeviceId);
    if (!validSequenceFloor(minimumNextSequence)) return fail();
    const after = this.current();
    if (!after || (["accountScope", "engine", "bridgeId", "sourceDeviceId", "bridgeEpoch", "peerRevision"] as const).some(field => after[field] !== frame[field])
      || after.peers.filter(item => item.deviceId === frame.senderDeviceId && item.publicKey === pending.peerKey).length !== 1) return fail();
    return sequenceFrame("selfhost_sequence_floor", frame,
      sealEnvelope(JSON.stringify({ minimumNextSequence }), pending.clientSecret, sequenceAAD(frame, "floor")));
  }
}
