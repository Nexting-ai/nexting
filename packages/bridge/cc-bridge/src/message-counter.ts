// Exact, incremental user-visible message counts for session jsonl files.
//
// Why not the head/tail summary windows: a session's first user line alone can
// exceed the head window (system-reminder injections make single lines >16KB),
// and every real user message can hide in the unseen middle — the turn-based
// count then collapses to 1 for a multi-question session. jsonl files are
// append-only, so the EXACT count is cheap to maintain: stream-parse the whole
// file once (cold start, ~seconds across all sessions), then only the appended
// bytes on every later scan (a no-op when the size didn't change).

import fsp from "node:fs/promises";

export type CountState = { messages: number; inAssistantTurn: boolean };

/** Per-line reducer: inspect one complete jsonl line, mutate the running state. */
export type LineReducer = (line: string, state: CountState) => void;

type CacheEntry = {
  /** Bytes consumed so far — always points just past a '\n' (line boundary). */
  offset: number;
  state: CountState;
};

const CHUNK = 4 * 1024 * 1024;

export type MessageCounter = {
  /** Exact count for the file at its current byte size. Size unchanged since
   * the last call → pure cache hit, no I/O. Concurrent calls coalesce. */
  count(file: string, size: number): Promise<number>;
  /** Drop one file's cache (tests / file deleted). */
  forget(file: string): void;
};

export function createMessageCounter(reduce: LineReducer): MessageCounter {
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<number>>();

  async function countNow(file: string, size: number): Promise<number> {
    let e = cache.get(file);
    // Shrunk file = rewritten/truncated (should not happen for append-only
    // session logs, but never trust it) → full recount from zero.
    if (e && size < e.offset) e = undefined;
    if (!e) e = { offset: 0, state: { messages: 0, inAssistantTurn: false } };
    cache.set(file, e);
    if (size <= e.offset) return e.state.messages;

    const fh = await fsp.open(file, "r");
    try {
      let pos = e.offset;
      // Byte-level remainder between chunks (the bytes after the last '\n').
      // '\n' (0x0A) never occurs inside a UTF-8 multibyte sequence, so byte
      // splitting is encoding-safe and every complete line is whole UTF-8.
      let rem: Buffer = Buffer.alloc(0);
      const chunk = Buffer.alloc(CHUNK);
      while (pos < size) {
        const len = Math.min(CHUNK, size - pos);
        const { bytesRead } = await fh.read(chunk, 0, len, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        const data = rem.length
          ? Buffer.concat([rem, chunk.subarray(0, bytesRead)])
          : chunk.subarray(0, bytesRead);
        const lastNl = data.lastIndexOf(0x0a);
        if (lastNl === -1) {
          // No complete line in this window yet (one huge line) — carry on.
          rem = Buffer.from(data); // copy: `chunk` is reused next iteration
          continue;
        }
        for (const line of data.toString("utf8", 0, lastNl).split("\n")) {
          if (line.trim()) reduce(line, e.state);
        }
        rem = Buffer.from(data.subarray(lastNl + 1));
        e.offset = pos - rem.length;
      }
      // Anything after the final '\n' is a mid-write partial line — NOT counted
      // and NOT consumed; it completes (and gets counted) on a later scan.
    } finally {
      await fh.close();
    }
    return e.state.messages;
  }

  return {
    async count(file: string, size: number): Promise<number> {
      const running = inflight.get(file);
      // Coalesce: a concurrent caller gets the in-flight result (possibly for a
      // slightly older size — the next scan catches up).
      if (running) return running;
      const p = countNow(file, size).finally(() => inflight.delete(file));
      inflight.set(file, p);
      return p;
    },
    forget(file: string): void {
      cache.delete(file);
    },
  };
}
