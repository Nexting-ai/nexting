import { open, seal, unwrap, wrap, type Identity } from './crypto.js';
import { parseSequenceFrame, sequenceAAD, sequenceFrame, sequenceScopeKey, validSequenceFloor,
  SEQUENCE_RECOVERY_TIMEOUT_MS, type SequenceFrame, type SequenceScope } from '../../../packages/bridge/cc-bridge/src/selfhost/sequence-protocol.js';

/** One connection-bound exchange. A late crypto/storage result is never a
 * readiness signal. It only advances future allocations; there is no command
 * retry or saved business frame in this object. */
/** The connection or bridge generation moved on: this exchange is simply obsolete. */
export class SequenceStaleError extends Error { constructor() { super('Sequence synchronization changed or expired'); } }
/** The exchange outlived its lifetime (for example its replies waited behind a
 * slow link). Never accepted late; the caller starts a fresh exchange. */
export class SequenceExpiredError extends Error { constructor() { super('Sequence synchronization changed or expired'); } }
export class BrowserSequenceRecovery {
  private readonly secret = crypto.getRandomValues(new Uint8Array(32));
  private readonly expires: number;
  private stage: 'new' | 'challenge' | 'floor' | 'complete' | 'failed' = 'new';
  constructor(readonly scope: SequenceScope, private readonly identity: Identity, private readonly bridgePublicKey: string,
    private readonly current: () => boolean,
    private readonly advance: (minimum: number, current: () => boolean) => Promise<void>, private readonly now = Date.now) {
    sequenceScopeKey(scope); this.expires = this.now() + SEQUENCE_RECOVERY_TIMEOUT_MS;
  }
  private check(): void {
    if (this.stage === 'failed') throw new Error('Sequence synchronization changed or expired');
    if (!this.current()) throw new SequenceStaleError();
    if (this.now() >= this.expires) throw new SequenceExpiredError();
  }
  async begin(): Promise<SequenceFrame> {
    this.check();
    if (this.stage !== 'new') throw new Error('Sequence synchronization already started');
    this.stage = 'challenge';
    const payload = await wrap(this.secret, this.bridgePublicKey, sequenceAAD(this.scope, 'begin-wrap'));
    this.check();
    return sequenceFrame('selfhost_sequence_begin', this.scope, payload);
  }
  async receive(value: unknown): Promise<SequenceFrame | null> {
    try {
      this.check(); const frame = parseSequenceFrame(value);
      if (sequenceScopeKey(frame) !== sequenceScopeKey(this.scope)) throw new Error('Wrong sequence synchronization identity');
      if (frame.type === 'selfhost_sequence_challenge' && this.stage === 'challenge') {
        this.stage = 'floor';
        const wrapped = await open(frame.payload, this.secret, sequenceAAD(this.scope, 'challenge')); this.check();
        const peerSecret = await unwrap(wrapped, this.identity, sequenceAAD(this.scope, 'peer-wrap')); this.check();
        const payload = await seal('selfhost-sequence-confirm:v1', peerSecret, sequenceAAD(this.scope, 'confirm')); this.check();
        return sequenceFrame('selfhost_sequence_confirm', this.scope, payload);
      }
      if (frame.type !== 'selfhost_sequence_floor' || this.stage !== 'floor') throw new Error('Unexpected sequence synchronization response');
      const decoded: unknown = JSON.parse(await open(frame.payload, this.secret, sequenceAAD(this.scope, 'floor'))); this.check();
      if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) || Object.keys(decoded).length !== 1
        || !('minimumNextSequence' in decoded) || !validSequenceFloor(decoded.minimumNextSequence)) throw new Error('Invalid sequence floor');
      await this.advance(decoded.minimumNextSequence, () => this.current() && this.now() < this.expires);
      this.check(); this.stage = 'complete'; return null;
    } catch (error) { this.stage = 'failed'; throw error; }
  }
  get complete(): boolean { return this.stage === 'complete' && this.current(); }
}
