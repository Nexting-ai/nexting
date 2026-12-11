// PTY turn-activity probe. Covers the Esc-before-output abort case the jsonl
// can NEVER show: pressing Esc before any assistant output writes nothing to the
// session file, so the phone's shape-derived spinner spins until its watchdog.
//
// Mechanism: the engine's TUI prints a "running marker" (e.g. "esc to interrupt")
// in its status line while a turn is in flight. For every hub term bound to a
// sessionId we substring-match each raw pty output chunk (ANSI-stripped,
// case-insensitive, with a small tail carry so a marker split across chunks
// still matches). Marker seen → armed + latched running (emit term_turn
// running:true on the transition).
//
// Idle detection is OUTPUT QUIESCENCE, not marker recency. Empirical (claude
// 2.1.170 in a real pty): the TUI uses incremental diff repaints — the marker
// string is painted ONCE when the spinner line first renders; subsequent
// animation ticks repaint only the changed chars (verb/seconds/tokens). So a
// marker-recency timeout would false-idle every turn longer than the window.
// But while a turn is genuinely running the pty is never quiet (spinner seconds
// repaint at least every ~1s; observed max gap 0.94s over 30s), and after Esc
// (or a normal turn end) output goes COMPLETELY silent. Hence: ANY output chunk
// on the term refreshes lastOutputAt; the sweep latches idle and emits
// term_turn running:false only after QUIET_MS of total pty silence (>8x margin
// vs the ~1s running repaint cadence).
//
// Note: a turn that ends NORMALLY also goes silent, so running:false is emitted
// ~QUIET_MS after completion too — correct and harmless: the phone gates on its
// own shape-derived working state and only uses this as an abort/death signal.
//
// Liveness heartbeat: while latched running, the sweep RE-EMITS running:true
// every HEARTBEAT_MS. This is the only true "still alive" signal the phone can
// get during a long single-turn generation that writes nothing to jsonl (e.g.
// building one big report): the TUI's token counter / spinner are local repaints
// that never reach the phone, so without this the phone's no-progress watchdog
// (180s) false-kills a live session as "stopped". The heartbeat is a TRUE
// signal — a dead/finished turn goes pty-silent within QUIET_MS and latches idle
// FIRST, so a heartbeat only ever fires while output is genuinely churning.
//
// Arm-on-sighting by design: if the CLI ever changes its TUI strings the probe
// simply never arms — silent no-op, zero false positives. running:false is
// NEVER emitted unless a marker was seen at least once on this term.
//
// Frame contract (rides the same cc_event path as the transcript watcher; the
// cloud relays unknown cc_event kinds transparently):
//   { type:"cc_event", sessionId, kind:"term_turn", payload:{ running:boolean } }

const QUIET_MS = 8000; // total pty output silence → turn considered over
const SWEEP_MS = 2500; // idle-latch scan cadence
const HEARTBEAT_MS = 30000; // re-emit running:true this often while latched running

export type TurnProbe = {
  /** Bind/refresh a term↔session mapping (cc_term_hello; reg re-sends are
   * idempotent). `sessionId` may be omitted: the term registers as a
   * PLACEHOLDER (mirror terms bind at creation, name the session on the
   * first phone input) — marker/latch tracking works immediately so
   * `isRunning` is truthful, but no term_turn frame is emitted until the
   * session is named. */
  noteTermHello: (termId: string, sessionId?: string) => void;
  /** Feed one pty output chunk (cc_term_output base64 payload). */
  noteOutput: (termId: string, dataBase64: string) => void;
  /** Term closed (cc_term_bye) — drop its probe state. */
  noteTermBye: (termId: string) => void;
  /** A watch was (re)armed / a stream subscriber attached for this session:
   * re-emit the latched state so a phone reopening the chat learns it
   * immediately. Re-emits ONLY if armed (i.e. we have real knowledge). */
  reemitForSession: (sessionId: string) => void;
  /** True only when this term is LATCHED running (a running marker was seen
   * and the pty hasn't gone quiet yet). Unknown/unarmed → false. Used by the
   * delivery confirmer: input injected mid-turn is queued by the TUI and
   * lands in the jsonl only when the turn drains, so no fixed window can
   * verify it — the arm is skipped instead of false-stalling. */
  isRunning: (termId: string) => boolean;
  /** Raw latch: "idle" means a running marker was seen and the turn has since
   * gone quiet; null means this term never showed a running marker. */
  latchedState: (termId: string) => "running" | "idle" | null;
  stop: () => void;
};

type TermState = {
  sessionId: string;
  armed: boolean;
  /** Last time ANY pty output (marker or not) arrived for this term. */
  lastOutputAt: number;
  latched: "running" | "idle" | null;
  /** Trailing chars of the previous (stripped, lowercased) chunk, so a marker
   * split across two pty reads still matches. */
  tail: string;
  /** Last time a running:true frame was emitted (initial latch or heartbeat),
   * so the sweep can space heartbeats HEARTBEAT_MS apart. */
  lastRunningEmitAt: number;
};

/** Strip ANSI CSI/OSC escape sequences — TUI redraws interleave them with text. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "") // OSC
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI
    .replace(/\x1b[@-Z\\-_]/g, ""); // 2-char escapes
}

export function createTurnProbe(opts: {
  /** Engine TUI "running marker" substrings (from the engine adapter). */
  markers: string[];
  /** Emit one cc_event frame upward (same path the transcript watcher uses). */
  emit: (frame: Record<string, unknown>) => void;
  quietMs?: number;
  sweepMs?: number;
  heartbeatMs?: number;
  now?: () => number;
}): TurnProbe {
  const markers = opts.markers.map((m) => m.toLowerCase()).filter(Boolean);
  const maxMarkerLen = markers.reduce((a, m) => Math.max(a, m.length), 0);
  const quietMs = opts.quietMs ?? QUIET_MS;
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const now = opts.now ?? Date.now;
  const terms = new Map<string, TermState>();

  function emitTurn(sessionId: string, running: boolean) {
    if (!sessionId) return; // placeholder term — probe state only, no frames
    opts.emit({
      type: "cc_event",
      sessionId,
      kind: "term_turn",
      payload: { running },
    });
  }

  const sweep = setInterval(() => {
    const t = now();
    for (const st of terms.values()) {
      if (!st.armed || st.latched !== "running") continue;
      if (t - st.lastOutputAt > quietMs) {
        st.latched = "idle";
        emitTurn(st.sessionId, false);
      } else if (t - st.lastRunningEmitAt >= heartbeatMs) {
        // pty still churning (not yet quiet) → session is demonstrably alive.
        // Re-emit running:true so the phone's no-progress watchdog resets.
        st.lastRunningEmitAt = t;
        emitTurn(st.sessionId, true);
      }
    }
  }, opts.sweepMs ?? SWEEP_MS);
  sweep.unref?.();

  return {
    noteTermHello(termId, sessionId) {
      const existing = terms.get(termId);
      if (existing) {
        // Re-reg after a shell reconnect (or a placeholder term naming its
        // session on first phone input): keep probe state, update mapping.
        if (sessionId) existing.sessionId = sessionId;
        return;
      }
      terms.set(termId, {
        sessionId: sessionId ?? "", // placeholder until named
        armed: false,
        lastOutputAt: 0,
        latched: null,
        tail: "",
        lastRunningEmitAt: 0,
      });
    },

    noteOutput(termId, dataBase64) {
      if (markers.length === 0) return;
      const st = terms.get(termId);
      if (!st) return; // term never registered (no cc_term_hello seen)
      let text: string;
      try {
        text = Buffer.from(dataBase64, "base64").toString("utf8");
      } catch {
        return;
      }
      // ANY output (marker or not) counts as turn activity — the TUI's diff
      // repaints stop painting the marker after the first render, but never
      // stop ticking the spinner while a turn runs.
      st.lastOutputAt = now();
      const hay = st.tail + stripAnsi(text).toLowerCase();
      st.tail = hay.slice(-(maxMarkerLen - 1));
      if (!markers.some((m) => hay.includes(m))) return;
      st.armed = true;
      if (st.latched !== "running") {
        st.latched = "running";
        st.lastRunningEmitAt = now();
        emitTurn(st.sessionId, true);
      }
    },

    noteTermBye(termId) {
      terms.delete(termId);
    },

    reemitForSession(sessionId) {
      for (const st of terms.values()) {
        if (st.sessionId !== sessionId) continue;
        if (st.armed && st.latched !== null) {
          if (st.latched === "running") st.lastRunningEmitAt = now();
          emitTurn(st.sessionId, st.latched === "running");
        }
      }
    },

    isRunning(termId) {
      return terms.get(termId)?.latched === "running";
    },

    latchedState(termId) {
      return terms.get(termId)?.latched ?? null;
    },

    stop() {
      clearInterval(sweep);
      terms.clear();
    },
  };
}
