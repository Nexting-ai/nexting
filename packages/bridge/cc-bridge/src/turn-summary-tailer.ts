// Turn-end push-summary tailer — the missing "closing sentence" feed for
// sessions the phone is NOT watching.
//
// WHY (2026-07): APNs message pushes are content-driven — the cloud's
// turn-coalescer only fires a push if a transcript_append delivered assistant
// text during the turn. But transcript followers exist ONLY while the phone
// watches a session (watch-manager.ts), so for a terminal-run turn with the
// app backgrounded the turn-end signal (term_turn running:false) reached the
// coalescer with an EMPTY payload and no push ever fired. This module closes
// that gap without keeping every session followed: on the pty probe's
// running:true it records the session jsonl's byte size; on running:false it
// reads ONLY that turn's increment, parses it, and emits the trailing
// assistant text as a transcript_append marked `payload.pushOnly:true`.
//
// pushOnly contract (honored by the control service):
//   - fed to the push coalescer for the APNs preview (the closing sentence)
//   - NEVER buffered into the phone's event stream — its startIndex/total are
//     meaningless placeholders (0) and would corrupt the phone's per-frame
//     transcript cursor if relayed.
// Riding kind:"transcript_append" is deliberate: the E2E codec seals
// entry.text for exactly that kind (e2e/codec.ts), so the preview is
// encrypted for free on E2E sessions.
//
// Ordering: bridge.ts awaits turnEnd() BEFORE forwarding the running:false
// frame, so the cloud coalescer always flushes with the closing text in hand.
//
// Idempotence: turnStart is a no-op while a turn is already open — the probe
// re-emits running:true as a 30s liveness heartbeat and on re-watch
// (reemitForSession), and neither must reset the recorded offset. turnEnd
// with no open turn (idle re-emits) is a no-op too.

import * as fsp from "node:fs/promises";
import type { TranscriptEntry } from "./types.js";

/** Only the trailing window can matter for a ~140-char push preview. */
const MAX_READ_BYTES = 512 * 1024;
/** Keep the last few assistant texts; the cloud picks the latest non-empty. */
const MAX_ENTRIES = 3;
/** Head-cap per entry text — final summaries are short; sealing megabytes of
 * prose into the E2E envelope would bloat the frame for nothing. */
const MAX_TEXT_CHARS = 4000;

export type TurnSummaryTailer = {
  /** term_turn running:true — snapshot the jsonl offset (idempotent per turn). */
  turnStart: (sessionId: string) => void;
  /** term_turn running:false — read the turn's increment and emit the pushOnly
   * summary. Resolves after the emit so the caller can order the running:false
   * frame behind it. */
  turnEnd: (sessionId: string) => Promise<void>;
  stop: () => void;
};

type OpenTurn = {
  file: string | null;
  offset: number;
  /** turnStart's async file/size resolution; turnEnd awaits it. */
  ready: Promise<void>;
};

export function createTurnSummaryTailer(opts: {
  findFile: (sessionId: string) => Promise<string | null>;
  parse: (lines: string[]) => TranscriptEntry[];
  /** Emit one cc_event frame upward (same path as the transcript watcher, so
   * the outbound E2E codec seals entry.text). */
  emit: (frame: Record<string, unknown>) => void;
  /** Bridge-side follower check: a followed session already streams real
   * appends to the cloud — emitting a summary too would be redundant. */
  isFollowed: (sessionId: string) => boolean;
  log?: (line: string) => void;
}): TurnSummaryTailer {
  const log = opts.log ?? (() => {});
  const open = new Map<string, OpenTurn>();

  return {
    turnStart(sessionId) {
      if (open.has(sessionId)) return; // heartbeat / re-emit — keep the original offset
      const turn: OpenTurn = {
        file: null,
        offset: 0,
        ready: Promise.resolve(),
      };
      open.set(sessionId, turn);
      turn.ready = (async () => {
        try {
          const file = await opts.findFile(sessionId);
          if (!file) return; // brand-new session: jsonl may not exist yet — turnEnd re-resolves
          turn.offset = (await fsp.stat(file)).size;
          turn.file = file;
        } catch {
          turn.file = null;
        }
      })();
    },

    async turnEnd(sessionId) {
      const turn = open.get(sessionId);
      open.delete(sessionId);
      if (!turn) return; // idle re-emit / unknown turn
      if (opts.isFollowed(sessionId)) return; // live follower already feeds the cloud
      try {
        await turn.ready;
        let file = turn.file;
        let offset = turn.offset;
        if (!file) {
          // File didn't exist at turn start (first turn of a new session):
          // the whole file IS the turn.
          file = await opts.findFile(sessionId);
          offset = 0;
        }
        if (!file) return;
        const size = (await fsp.stat(file)).size;
        if (size <= offset) return; // Esc-abort before any output — nothing to say
        const from = Math.max(offset, size - MAX_READ_BYTES);
        const fh = await fsp.open(file, "r");
        let text: string;
        try {
          const buf = Buffer.alloc(size - from);
          await fh.read(buf, 0, buf.length, from);
          text = buf.toString("utf8");
        } finally {
          await fh.close();
        }
        // If the cap moved us past the true offset we may sit mid-line — drop
        // the partial first line. (A torn LAST line just fails to parse.)
        if (from > offset) text = text.slice(text.indexOf("\n") + 1);
        const lines = text.split("\n").filter((l) => l.trim().length > 0);
        const entries = opts
          .parse(lines)
          .filter(
            (e) =>
              e.kind === "assistant_text" &&
              typeof e.text === "string" &&
              e.text.trim().length > 0,
          );
        if (entries.length === 0) return;
        const tail = entries.slice(-MAX_ENTRIES).map((e) => ({
          ...e,
          text: (e.text as string).slice(0, MAX_TEXT_CHARS),
        }));
        opts.emit({
          type: "cc_event",
          sessionId,
          kind: "transcript_append",
          payload: { startIndex: 0, entries: tail, total: 0, pushOnly: true },
        });
        log(
          `push-summary emitted: ${sessionId.slice(0, 8)} (${tail.length} entries, +${size - offset}B)`,
        );
      } catch (err) {
        log(
          `push-summary failed: ${sessionId.slice(0, 8)} ${(err as Error).message}`,
        );
      }
    },

    stop() {
      open.clear();
    },
  };
}
