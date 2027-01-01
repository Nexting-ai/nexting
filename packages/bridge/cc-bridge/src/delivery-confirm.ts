// Honest delivery for phone-injected claude input.
//
// A send_receipt{ok:true} only proves the bytes reached the pty — NOT that
// claude accepted them as a user message. A permission menu, a dead engine,
// or a wrong screen state silently eats the keystrokes while the phone shows
// "delivered" (a `--session-id`-on-resume instant exit once lost
// messages exactly this way). This module anchors the receipt in claude's
// own record: the session jsonl must gain a user_text entry containing the
// injected text within the window, else we emit an honest
// `delivery_outcome{status:"stalled"}` so the phone can flip the bubble red
// instead of lying green. `status:"landed"` is emitted too, so the phone can
// distinguish "confirmed" from "no news".
//
// Frame contract (same cc_event path as the transcript watcher; the cloud
// buffers + fans out unknown kinds transparently):
//   { type:"cc_event", sessionId, kind:"delivery_outcome",
//     payload:{ requestId, status:"landed"|"stalled" } }

import fsp from "node:fs/promises";
import { projectUserAttachments } from "./cc-user-attachments.js";
import {
  consumeChunk,
  freshTailState,
  type TailState,
} from "./transcript-watcher.js";
import { isEnvelope } from "./e2e/crypto.js";

const DEFAULT_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_MS = 1_000;
/** Match on this much of the (whitespace-stripped) injected text. A prefix is
 * enough — the jsonl user entry starts with the same text. */
const NEEDLE_LEN = 80;
/** The arm→jsonl-append race: the entry can land BEFORE our first stat, so
 * the baseline scan starts this far back instead of at EOF. Line-aligned. */
const BASELINE_TAIL = 64 * 1024;
/** Cap on concurrent pending confirmations (oldest dropped silently). One
 * send at a time per session is the norm; this is a leak backstop only. */
const MAX_PENDING = 20;
/** One poll never reads more than this. The needle is ≤80 chars landing as a
 * single user entry; a runaway append (shared/rotating jsonl) must not force
 * a multi-MB alloc + parse in one tick — the remainder is read next poll. */
const MAX_READ = 256 * 1024;
/** Backoff cap for the file-not-found retry (findFile = readdir + one stat
 * per project dir, so polling a missing jsonl every pollMs is a syscall
 * storm on heavy machines). Only hits brand-new sessions. */
const NOTFOUND_MAX_DELAY_MS = 8_000;
/** Freshness gate for the needle match: the baseline scan reaches back 64KB,
 * where a PREVIOUS identical message ("继续" sent twice, first copy still in
 * the window) or a short needle ("ok" ⊂ "looks") would forge an instant
 * `landed` for a send that was actually eaten. Only user entries timestamped
 * at/after the arm (minus jitter skew) count. A genuine arm-race entry is
 * written within ~1s of the arm; a repeat send inside the skew window is the
 * accepted residual hole. */
const TIMESTAMP_SKEW_MS = 3_000;

export type DeliveryConfirm = {
  /** Begin watching for `data` to land in `sessionId`'s jsonl. No-op when the
   * input can't be verified: slash commands (local commands don't land as
   * user entries), E2E envelopes (ciphertext never matches plaintext jsonl),
   * or a term mid-turn (the TUI queues input; it lands when the turn drains,
   * which no fixed window can cover). */
  arm: (opts: {
    termId: string;
    sessionId: string;
    requestId: string;
    data: string;
  }) => void;
  /** Term closed — cancel its pending confirmations WITHOUT emitting (the
   * term bye already tells the phone the channel is gone). */
  noteTermBye: (termId: string) => void;
  stop: () => void;
};

/** Whitespace-insensitive compare: the TUI/jsonl may reflow but never changes
 * the words. */
function squash(s: string): string {
  return s.replace(/\s+/g, "");
}

/** A read starting at `start` mid-file must skip the torn partial line:
 * advance to just past the next newline. start=0 stays 0 (whole file).
 * Pathological case: a single jsonl line longer than BASELINE_TAIL (huge tool
 * output) has no newline in the window — we then start mid-line and rely on
 * the parser dropping the torn line; a needle living only in that dropped
 * head would false-stall. Accepted: the deadline bounds the damage to one
 * honest "stalled" instead of a silent lie. */
async function lineAlignedStart(file: string, start: number): Promise<number> {
  if (start === 0) return 0;
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(BASELINE_TAIL);
    const { bytesRead } = await fh.read(buf, 0, buf.length, start);
    const nl = buf.indexOf(0x0a);
    return nl >= 0 && nl < bytesRead ? start + nl + 1 : start + bytesRead;
  } finally {
    await fh.close();
  }
}

export function createDeliveryConfirm(deps: {
  isRunning: (termId: string) => boolean;
  findFile: (sessionId: string) => Promise<string | null>;
  emit: (frame: Record<string, unknown>) => void;
  timeoutMs?: number;
  pollMs?: number;
}): DeliveryConfirm {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;

  type Pending = {
    termId: string;
    sessionId: string;
    requestId: string;
    needle: string;
    file: string | null;
    tail: TailState;
    offset: number;
    /** Consecutive findFile misses — drives the not-found backoff. */
    misses: number;
    /** arm() wall time — freshness gate for the needle match (see hit()). */
    armedAt: number;
    deadline: number;
    timer: ReturnType<typeof setTimeout>;
  };
  const pending = new Map<string, Pending>(); // key: requestId

  function settle(p: Pending, status: "landed" | "stalled"): void {
    clearTimeout(p.timer);
    pending.delete(p.requestId);
    deps.emit({
      type: "cc_event",
      sessionId: p.sessionId,
      kind: "delivery_outcome",
      payload: { requestId: p.requestId, status },
    });
  }

  /** Did this batch of freshly-parsed entries deliver the needle? Only
   * entries written AT/AFTER the arm count (see TIMESTAMP_SKEW_MS): anything
   * older is history the baseline window happened to reach, not proof THIS
   * send landed. Entries without a timestamp can't be proven fresh → no
   * match (claude always writes one). */
  function hit(
    p: Pending,
    entries: { kind: string; text?: string; timestamp?: string | null }[],
  ): boolean {
    return entries.some(
      (e) =>
        e.kind === "user_text" &&
        typeof e.timestamp === "string" &&
        Date.parse(e.timestamp) >= p.armedAt - TIMESTAMP_SKEW_MS &&
        squash(e.text ?? "").includes(p.needle),
    );
  }

  async function poll(p: Pending): Promise<void> {
    if (!pending.has(p.requestId)) return; // settled/bye/stopped mid-await
    let delay = pollMs;
    try {
      if (!p.file) {
        p.file = await deps.findFile(p.sessionId);
        if (!p.file) {
          // Brand-new session whose jsonl doesn't exist yet — back off
          // (1×→2×→4×…, capped) instead of re-scanning the projects dir
          // every pollMs.
          delay = Math.min(pollMs * 2 ** p.misses, NOTFOUND_MAX_DELAY_MS);
          p.misses += 1;
        } else {
          // A newly created transcript can append large startup attachments
          // after its first prompt before we discover it. Read that file from
          // the beginning; a tail-only baseline can skip the entire prompt.
          // Existing transcripts retain the bounded tail scan and every match
          // still has to pass the timestamp freshness gate below.
          const st = await fsp.stat(p.file);
          const createdDuringSend = st.birthtimeMs > 0
            && st.birthtimeMs >= p.armedAt - TIMESTAMP_SKEW_MS;
          p.offset = await lineAlignedStart(
            p.file,
            createdDuringSend ? 0 : Math.max(0, st.size - BASELINE_TAIL),
          );
        }
      }
      if (p.file) {
        const st = await fsp.stat(p.file).catch(() => null);
        if (st) {
          if (st.size < p.offset) {
            // Truncated/rotated: restart from the recent tail.
            p.tail = freshTailState();
            p.offset = await lineAlignedStart(
              p.file,
              Math.max(0, st.size - BASELINE_TAIL),
            );
          }
          if (st.size > p.offset) {
            const len = Math.min(st.size - p.offset, MAX_READ);
            const fh = await fsp.open(p.file, "r");
            try {
              const buf = Buffer.alloc(len);
              // A positional read may legally return short — advance only by
              // what we actually consumed, never past unread bytes.
              const { bytesRead } = await fh.read(buf, 0, len, p.offset);
              const { entries } = consumeChunk(
                p.tail,
                buf.subarray(0, bytesRead),
              );
              p.offset += bytesRead;
              // A bye/stop can land mid-await: never emit for a dead term.
              if (!pending.has(p.requestId)) return;
              if (hit(p, entries)) return settle(p, "landed");
            } finally {
              await fh.close();
            }
          }
        }
      }
    } catch {
      /* transient read failure — the deadline still bounds us */
    }
    if (!pending.has(p.requestId)) return;
    if (Date.now() >= p.deadline) return settle(p, "stalled");
    p.timer = setTimeout(() => void poll(p), delay);
    p.timer.unref?.();
  }

  return {
    arm({ termId, sessionId, requestId, data }) {
      if (pending.has(requestId)) return; // retry dup — first arm wins
      if (deps.isRunning(termId)) return;
      const text = data.replace(/[\r\n]+$/, "");
      if (!text || text.startsWith("/") || isEnvelope(text)) return;
      // Compare the same projection that the transcript parser exposes.
      const needle = squash(projectUserAttachments(text)?.text ?? text).slice(0, NEEDLE_LEN);
      if (!needle) return;
      if (pending.size >= MAX_PENDING) {
        const oldest = pending.keys().next().value;
        if (oldest) {
          const p = pending.get(oldest)!;
          clearTimeout(p.timer);
          pending.delete(oldest);
        }
      }
      const p: Pending = {
        termId,
        sessionId,
        requestId,
        needle,
        file: null,
        tail: freshTailState(),
        offset: 0,
        misses: 0,
        armedAt: Date.now(),
        deadline: Date.now() + timeoutMs,
        timer: setTimeout(() => void poll(p), 0),
      };
      p.timer.unref?.(); // a pending confirmation must never hold the process open
      pending.set(requestId, p);
    },
    noteTermBye(termId) {
      for (const [id, p] of pending) {
        if (p.termId === termId) {
          clearTimeout(p.timer);
          pending.delete(id);
        }
      }
    },
    stop() {
      for (const p of pending.values()) clearTimeout(p.timer);
      pending.clear();
    },
  };
}
