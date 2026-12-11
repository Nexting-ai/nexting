import type { Frame } from './crypto.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type Stream = { epoch: string; sequence: number; retired: Set<string> };
export class CursorReplayLimitError extends Error {}

/** Page-owned state: a reconnect may create a new client while keeping the
 * conversation visible. Call only after AEAD, sender, connection and peer
 * checks. Transport encryption sequences change when a native event is replayed.
 * Never evict a stream whose old contents may still be visible in this page. */
export class CursorReplayWindow {
  private streams = new Map<string, Stream>();
  constructor(private readonly maxStreams = 4096, private readonly maxRetiredEpochs = 8) {}
  clear(): void { this.streams.clear(); }
  accept(scope: readonly string[], frame: Frame): boolean {
    if (frame.type !== 'cursor_event') return true;
    const { eventId, cursorStreamEpoch: epoch, cursorStreamSequence: sequence } = frame;
    // Older, non-journal producers have no native identity. A partial identity
    // is malformed, never a way to bypass an existing replay boundary.
    if (eventId === undefined && epoch === undefined && sequence === undefined) return true;
    if (typeof eventId !== 'string' || !UUID.test(eventId) || typeof epoch !== 'string' || !UUID.test(epoch) ||
        !Number.isSafeInteger(sequence) || Number(sequence) <= 0 || typeof frame.sessionId !== 'string' ||
        !frame.sessionId || frame.sessionId.length > 1024) throw new Error('Invalid Cursor event identity');
    const key = JSON.stringify([...scope, frame.sessionId]);
    const current = this.streams.get(key);
    if (!current) {
      if (this.streams.size >= this.maxStreams) this.full();
      this.streams.set(key, { epoch, sequence: Number(sequence), retired: new Set() });
      return true;
    }
    if (current.epoch !== epoch) {
      if (current.retired.has(epoch)) return false;
      if (current.retired.size >= this.maxRetiredEpochs) this.full();
      current.retired.add(current.epoch); current.epoch = epoch; current.sequence = Number(sequence);
      return true;
    }
    if (Number(sequence) <= current.sequence) return false;
    current.sequence = Number(sequence);
    return true;
  }
  private full(): never {
    throw new CursorReplayLimitError('Cursor replay protection reached this page’s limit. Close and reopen this page to read fresh history before continuing.');
  }
}
