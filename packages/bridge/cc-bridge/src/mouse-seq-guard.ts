// Reassemble SGR mouse escape sequences (\x1b[<btn;col;rowM|m — claude enables
// ?1003h/?1006h mouse tracking) that arrive SPLIT across stdin `data` events, so
// the wrapped pty receives each sequence in one atomic write. Under system lag a
// split sequence can exceed claude's ESC disambiguation window: the prefix gets
// consumed and the tail ("64;14M") lands in the composer as typed text.
//
// Transparency constraints (the shim must behave byte-identically to bare
// `claude` — see pty-mirror.ts):
// - Only a tail that is unambiguously a mouse-sequence prefix (\x1b[< + digits/;)
//   is ever held. A lone ESC (the Esc key) or \x1b[ (arrow keys, CSI) passes
//   through immediately — those must never be delayed.
// - A held tail is flushed as-is after flushMs (default 50ms) so bytes are never
//   dropped, only briefly coalesced; worst case degrades to today's behavior.
// - Holds are capped (MAX_HOLD) so a pathological digit run can't buffer forever.

const PARTIAL_TAIL = /\x1b\[<[0-9;]*$/;
const MAX_HOLD = 40; // full SGR mouse seq is ~12 chars; 40 is a generous ceiling
const DEFAULT_FLUSH_MS = 50;

export type MouseSeqGuard = {
  push: (data: string) => void;
  /** Write out any held partial immediately (call on shutdown). */
  flush: () => void;
};

export function createMouseSeqGuard(
  write: (data: string) => void,
  opts?: { flushMs?: number },
): MouseSeqGuard {
  const flushMs = opts?.flushMs ?? DEFAULT_FLUSH_MS;
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearFlushTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flush = () => {
    clearFlushTimer();
    if (pending) {
      const p = pending;
      pending = "";
      write(p);
    }
  };

  return {
    push: (data) => {
      // Empty input (e.g. StringDecoder buffering an incomplete UTF-8 byte) adds
      // nothing — return without disturbing a held partial or its flush timer.
      if (!data) return;
      clearFlushTimer();
      const combined = pending + data;
      pending = "";
      const m = combined.match(PARTIAL_TAIL);
      if (m && m[0].length <= MAX_HOLD) {
        pending = m[0];
        const head = combined.slice(0, combined.length - m[0].length);
        if (head) write(head);
        timer = setTimeout(flush, flushMs);
        return;
      }
      write(combined);
    },
    flush,
  };
}
