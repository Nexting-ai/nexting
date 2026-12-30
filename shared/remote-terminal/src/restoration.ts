import { addOffset, assertContext, LIMITS, ProtocolError, uint64, validateHeader, type Attachment, type AuthenticatedContext, type Decimal, type Frame, type FrameHeader } from './protocol.js';
type Begin = Extract<FrameHeader, { type: 'snapshotBegin' }>;
/** One attachment, one snapshot; output/control channels may overtake one another. */
export class SnapshotAssembler {
  private begin: Begin | undefined;
  private buffer: Uint8Array | undefined;
  private received = 0;
  private ended = false;
  constructor(private readonly context: AuthenticatedContext, private readonly attachment: Attachment) { this.context = Object.freeze({...context}); this.attachment = Object.freeze({...attachment}); }
  reset(): void { this.buffer?.fill(0); this.buffer = undefined; this.begin = undefined; this.received = 0; this.ended = false; }
  accept(frame: Frame): Uint8Array | undefined {
    try {
      const h = validateHeader(frame.header); assertContext(h,this.context);
      if (this.ended || frame.payload.length > LIMITS.output) throw new ProtocolError('snapshot_order');
      if (!('ptyId' in h) || !('attachEpoch' in h) || h.ptyId !== this.attachment.ptyId || h.attachEpoch !== this.attachment.attachEpoch) throw new ProtocolError('attachment_fenced');
      if (h.type === 'snapshotBegin') {
        if (this.begin || frame.payload.length || h.totalBytes < 1 || h.totalBytes > LIMITS.snapshot) throw new ProtocolError('snapshot_order');
        this.begin = { ...h }; this.buffer = new Uint8Array(h.totalBytes); return;
      }
      if (!this.begin || !this.buffer || !('snapshotId' in h) || h.snapshotId !== this.begin.snapshotId) throw new ProtocolError('snapshot_order');
      if (h.type === 'snapshotChunk') {
        if (h.chunkOffset !== this.received || !frame.payload.length || this.received + frame.payload.length > this.buffer.length) throw new ProtocolError('snapshot_offset');
        this.buffer.set(frame.payload,this.received); this.received += frame.payload.length; return;
      }
      if (h.type !== 'snapshotEnd' || frame.payload.length || this.received !== this.buffer.length) throw new ProtocolError('snapshot_incomplete');
      // Caller must verify sha256 before decode/restore. finishVerified provides that gate.
      this.ended = true; return this.buffer.slice();
    } catch (error) { this.reset(); throw error; }
  }
  async finishVerified(digest: (bytes: Uint8Array) => Promise<string>): Promise<{ bytes: Uint8Array; begin: Begin }> {
    if (!this.ended || !this.begin || !this.buffer || this.received !== this.buffer.length) throw new ProtocolError('snapshot_incomplete');
    const begin = this.begin, bytes = this.buffer.slice();
    try {
      if (await digest(bytes) !== begin.sha256) throw new ProtocolError('snapshot_hash');
      if (this.begin !== begin) throw new ProtocolError('attachment_fenced');
      this.reset(); return { bytes, begin };
    } catch (error) { if (this.begin === begin) this.reset(); throw error; }
  }
}
/** Close on policy/lock/transport change BEFORE I/O; a ready arriving early cannot open input. */
export class AttachmentBarrier {
  private live = true;
  private applied = false;
  private policyCurrent = false;
  private readyOffset: Decimal | undefined;
  private nextOffset: Decimal;
  private inputSeq = 0n;
  private resizeSeq = 0n;
  constructor(readonly context: AuthenticatedContext, readonly attachment: Attachment, readonly snapshotId: string, readonly cutOffset: Decimal) {
    this.context = Object.freeze({ ...context }); this.attachment = Object.freeze({ ...attachment }); this.nextOffset = uint64(cutOffset);
  }
  close(): void { this.live = false; this.applied = false; this.policyCurrent = false; this.readyOffset = undefined; }
  setPolicyCurrent(current: boolean): void { if (!current) this.close(); else if (this.live) this.policyCurrent = true; }
  assert(header: FrameHeader): void {
    if (!this.live) throw new ProtocolError('attachment_closed');
    try {
      validateHeader(header); assertContext(header,this.context);
      if (!('ptyId' in header) || !('attachEpoch' in header) || header.ptyId !== this.attachment.ptyId || header.attachEpoch !== this.attachment.attachEpoch) throw new ProtocolError('attachment_fenced');
    } catch (error) { this.close(); throw error; }
  }
  snapshotApplied(snapshotId: string, cutOffset: Decimal): void {
    if (!this.live || this.applied || snapshotId !== this.snapshotId || cutOffset !== this.cutOffset) { this.close(); throw new ProtocolError('snapshot_mismatch'); }
    this.applied = true;
  }
  /** Invoke only after the renderer write callback, never on network receipt. */
  outputApplied(header: Extract<FrameHeader,{type:'output'}>, bytes: number): Decimal {
    this.assert(header);
    if (!this.applied || header.offset !== this.nextOffset) { this.close(); throw new ProtocolError('output_gap'); }
    try {
      if (bytes < 1 || bytes > LIMITS.output) throw new ProtocolError('invalid_length');
      this.nextOffset = addOffset(this.nextOffset,bytes); return this.nextOffset;
    } catch (error) { this.close(); throw error; }
  }
  receiveReady(header: Extract<FrameHeader,{type:'outputAck'|'ready'}>): void {
    this.assert(header); if (header.type !== 'ready') { this.close(); throw new ProtocolError('invalid_ready'); }
    this.readyOffset = uint64(header.nextOffset);
  }
  get canInput(): boolean { return this.live && this.policyCurrent && this.applied && this.readyOffset !== undefined && BigInt(this.nextOffset) >= BigInt(this.readyOffset); }
  get acknowledgedOffset(): Decimal { return this.nextOffset; }
  nextInputSeq(): Decimal { if (!this.canInput) throw new ProtocolError('input_gate_closed'); return uint64((++this.inputSeq).toString()); }
  nextResizeSeq(): Decimal { if (!this.canInput) throw new ProtocolError('input_gate_closed'); return uint64((++this.resizeSeq).toString()); }
}
/** Host acceptance is serialized with writes. Duplicate ACK does not mean shell execution. */
export class InputSequence {
  private accepted = 0n;
  accept(seq: Decimal): 'new' | 'duplicate' {
    const n = BigInt(uint64(seq));
    if (n === 0n || n > this.accepted + 1n) throw new ProtocolError('seq_gap');
    if (n <= this.accepted) return 'duplicate';
    this.accepted = n; return 'new';
  }
}
