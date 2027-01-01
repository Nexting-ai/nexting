// Pure orchestrator over a pty handle: fan pty output to the local terminal and
// the remote (cloud→phone) sender, inject input, and keep a rolling byte buffer
// so a newly-connecting phone can replay an approximation of the current screen.
// The pty is injected (spawnPty) so this is fully unit-testable without node-pty.

export type PtyLike = {
  pid?: number;
  onData: (cb: (data: string) => void) => void;
  onExit: (cb: () => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: () => void;
};

export type PtySpawnOpts = {
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
};

export type SpawnPty = (o: PtySpawnOpts) => PtyLike;

export type MirrorOptions = {
  spawnPty: SpawnPty;
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  /** → the user's real terminal */
  onLocal: (data: string) => void;
  /** → cloud → phone */
  onOutput: (data: string) => void;
  onExit?: (processExited: boolean) => void;
  env?: Record<string, string>;
  /** rolling buffer cap in chars (default 256KB) */
  maxBuffer?: number;
  /** Answer the engine's terminal queries (DA / XTVERSION / DECRQM / CPR) from
   * bridge side. Phone viewers are not terminals — nothing on the far end ever
   * answers (iOS has no VT emulator behind the term screen), and since claude
   * 2.1.259 input processing BLOCKS until the Primary-DA answer arrives, an
   * unanswered query deadlocks the session: the phone's first message is
   * swallowed and the TUI never leaves its startup gate. Enable for managed
   * (phone-bound) terms; the mirror answers exactly like a real terminal. */
  answerTerminalQueries?: boolean;
};

export type Mirror = {
  /** Child process pid, when the pty backend reports one. */
  pid?: number;
  writeInput: (data: string) => boolean;
  resize: (cols: number, rows: number) => void;
  replayBuffer: () => string;
  /** Force the TUI to repaint its FULL current screen (so a phone that just
   * opened gets a clean, current frame instead of a black/unreconstructable
   * byte-window replay). Done by nudging the pty size (down a row, then back),
   * which fires SIGWINCH → Ink/claude re-renders everything. Net size unchanged. */
  refresh: () => void;
  stop: () => void;
};

export function createMirror(o: MirrorOptions): Mirror {
  const cap = o.maxBuffer ?? 256 * 1024;
  let buf = "";
  let cols = o.cols;
  let rows = o.rows;
  let exited = false;
  const pty = o.spawnPty({
    command: o.command,
    args: o.args,
    cwd: o.cwd,
    cols: o.cols,
    rows: o.rows,
    env: o.env,
  });
  const finish = (processExited = false) => {
    if (exited) return;
    exited = true;
    o.onExit?.(processExited);
  };

  // [query, answer] pairs observed from claude's startup handshake. Order of
  // scanning is by earliest occurrence in the byte stream, not this list.
  const QUERY_ANSWERS: ReadonlyArray<readonly [string, string]> = [
    ["\x1b[?2026$p", "\x1b[?2026;4$y"], // DECRQM sync-output → permanently reset
    ["\x1b[>0q", "\x1bP>|nexting-pty\x1b\\"], // XTVERSION
    ["\x1b[c", "\x1b[?1;2c"], // Primary DA → VT100 with AVO (xterm's classic reply)
    ["\x1b[0c", "\x1b[?1;2c"],
    ["\x1b[6n", "\x1b[1;1R"], // cursor position report
  ];
  // Queries can split across onData chunks; keep an unmatched tail (longest
  // query is 9 chars) so a split prefix still completes on the next chunk.
  let queryTail = "";
  const answerQueries = (d: string) => {
    if (exited) return;
    queryTail += d;
    for (;;) {
      let hitStart = -1;
      let hitEnd = -1;
      let reply = "";
      for (const [query, answer] of QUERY_ANSWERS) {
        const at = queryTail.indexOf(query);
        if (at >= 0 && (hitStart < 0 || at < hitStart)) {
          hitStart = at;
          hitEnd = at + query.length;
          reply = answer;
        }
      }
      if (hitStart < 0) break;
      try {
        pty.write(reply);
      } catch {
        finish();
        return;
      }
      queryTail = queryTail.slice(hitEnd);
    }
    if (queryTail.length > 16) queryTail = queryTail.slice(-16);
  };
  const safeResize = (c: number, r: number) => {
    if (exited) return;
    try {
      pty.resize(c, r);
    } catch {
      finish();
    }
  };
  pty.onData((d) => {
    // Answer FIRST: the engine may be holding its whole input path until the
    // answer arrives (claude ≥2.1.259), so every ms of fan-out delay is stall.
    if (o.answerTerminalQueries === true) answerQueries(d);
    // The local terminal and the phone BOTH get the UNFILTERED byte stream. The
    // shim must be fully transparent: `claude` has to behave exactly like a native
    // run, so its mouse-tracking enable sequences (e.g. ?1003h) must reach the
    // user's terminal. We used to strip those from the local stream, but that made
    // terminals like Ghostty downgrade the scroll wheel to arrow keys (→ claude's
    // input-history navigation) instead of letting claude handle scroll itself.
    // Transparency wins: never alter what the terminal sees vs. a bare `claude`.
    o.onLocal(d);
    o.onOutput(d);
    buf += d;
    if (buf.length > cap) buf = buf.slice(buf.length - cap);
  });
  pty.onExit(() => finish(true));
  return {
    ...(typeof pty.pid === "number" && pty.pid > 0 ? { pid: pty.pid } : {}),
    writeInput: (d) => {
      if (exited) return false;
      try {
        pty.write(d);
        return true;
      } catch {
        finish();
        return false;
      }
    },
    resize: (c, r) => {
      cols = c;
      rows = r;
      safeResize(c, r);
    },
    replayBuffer: () => buf,
    refresh: () => {
      const shrunk = Math.max(1, rows - 1);
      safeResize(cols, shrunk);
      setTimeout(() => {
        safeResize(cols, rows);
      }, 60);
    },
    stop: () => {
      if (exited) return;
      exited = true;
      pty.kill();
    },
  };
}
