import type { AcpEngine } from "./agent-engines.js";
import { selfHostedComputerName } from "../bridge-profile.js";
import { randomUUID } from "node:crypto";
import { EnvelopeCodec } from "../e2e/codec.js";
import type { SessionKeyStore } from "../e2e/key-store.js";
import type { GrokE2EKeys } from "../engine/grok/e2e-keys.js";
import { SelfHostedSequenceRecovery } from "./sequence-recovery.js";
import { SEQUENCE_RECOVERY, type SequenceFrame } from "./sequence-protocol.js";
import { PUSH_REGISTRATION, type PushFrame } from "./push-protocol.js";
import { SelfHostedPushEndpoint } from "./push-endpoint.js";

export const SELF_HOSTED_GROK_SESSION = "__grok_control__";
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The official Grok protocol protects only selected content fields. The
 * self-hosted transport authenticates and encrypts every business frame,
 * including approvals, folder names, and creation options, using the existing
 * v2 codec and its persistent replay authority. */
export class SelfHostedGrokChannel {
  private readonly codec: EnvelopeCodec;
  private ready = false;
  private generation = 0;
  private newProcess = true;
  private readonly sequenceRecovery: SelfHostedSequenceRecovery;
  private readonly push: SelfHostedPushEndpoint;

  constructor(private readonly keys: GrokE2EKeys, private readonly store: SessionKeyStore, private readonly sender: string, engine: "grok" | AcpEngine = "grok") {
    this.codec = new EnvelopeCodec(store, () => true, sender);
    const scope = () => {
      if (!this.ready) return null;
      const directory = keys.sequenceRecoveryDirectory?.();
      return directory?.engine === engine ? { ...directory, engine: directory.engine, bridgeId: sender, sourceDeviceId: sender, bridgeEpoch: this.codec.bridgeEpoch() } : null;
    };
    this.sequenceRecovery = new SelfHostedSequenceRecovery(store, scope);
    this.push = new SelfHostedPushEndpoint(store, scope, engine);
  }

  hello(): Record<string, unknown> {
    return { computerName: selfHostedComputerName(), e2eBridgeEpoch: this.codec.bridgeEpoch(), e2eSenderDeviceId: this.sender,
      sequenceRecovery: SEQUENCE_RECOVERY, pushRegistration: PUSH_REGISTRATION,
      protectedTransport: "selfhost-grok-v2", controlSessionId: SELF_HOSTED_GROK_SESSION };
  }

  pause(): void { this.ready = false; this.generation += 1; }
  recoverSequence(frame: unknown): SequenceFrame { return this.sequenceRecovery.handle(frame); }
  /** Push registration from a phone; the reply goes back on the same socket. */
  registerPush(frame: unknown, send: (reply: PushFrame) => void, log: (line: string) => void): void { this.push.respond(frame, send, log); }
  /** Relay control frames (a revoked phone). */
  observeControl(frame: unknown): void { this.push.observeControl(frame); }

  readyForRevision(revision: unknown): boolean {
    return this.ready && revision === this.keys.peerRevision?.();
  }

  async synchronize(): Promise<void> {
    const generation = ++this.generation;
    this.ready = false;
    await this.keys.syncFromCloud();
    // A peer could have been revoked while this process was offline. Grok's
    // native directory cache is process-local, so every new process rotates
    // the outer control key before wrapping it to the current directory.
    if (this.newProcess) {
      this.store.rotate(SELF_HOSTED_GROK_SESSION);
      this.newProcess = false;
    }
    await this.keys.ensureSession(SELF_HOSTED_GROK_SESSION);
    if (generation !== this.generation) throw new Error("selfhost_grok_generation_changed");
    if (!this.keys.hasSession(SELF_HOSTED_GROK_SESSION) || this.keys.peerRevision?.() === undefined) {
      throw new Error("selfhost_grok_keys_unavailable");
    }
    this.ready = true;
  }

  encrypt(payload: unknown): unknown {
    // Every business event passes here: done/approval signals for the computer.
    this.push.observe(payload);
    if (!this.ready || !record(payload) || typeof payload.type !== "string" || !payload.type.startsWith("gb_")) {
      throw new Error("selfhost_grok_channel_not_ready");
    }
    return this.codec.encryptOutbound({ type: "selfhost_grok_event", sessionId: SELF_HOSTED_GROK_SESSION,
      requestId: typeof payload.requestId === "string" && payload.requestId ? payload.requestId : randomUUID(),
      e2ePeerRevision: this.keys.peerRevision!(), payload });
  }

  decrypt(frame: Record<string, unknown>): Record<string, unknown> {
    if (!this.ready || frame.type !== "selfhost_grok_request" || frame.sessionId !== SELF_HOSTED_GROK_SESSION ||
        frame.e2ePeerRevision !== this.keys.peerRevision!()) throw new Error("selfhost_grok_frame_rejected");
    const opened = this.codec.decryptInbound(frame);
    if (!record(opened) || !record(opened.payload) || typeof opened.payload.type !== "string" ||
        !opened.payload.type.startsWith("gb_") || ["gb_hello", "gb_heartbeat", "gb_heartbeat_ack"].includes(opened.payload.type)) {
      throw new Error("selfhost_grok_frame_rejected");
    }
    return typeof opened.e2eSenderDeviceId === "string" && opened.e2eSenderDeviceId
      ? { ...opened.payload, e2eSenderDeviceId: opened.e2eSenderDeviceId }
      : opened.payload;
  }
}
