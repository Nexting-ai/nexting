// Local IPC protocol between a shell (one wrapped `claude` pty) and the hub
// daemon. Newline-delimited JSON over a unix socket. Pure encode/decode so the
// framing is unit-testable without any socket.

// shell → hub
export type RegFrame = {
  t: "reg";
  termId: string;
  cwd: string;
  title: string;
  cols: number;
  rows: number;
  /** The claude session id this pty is running (known because `term` resolves it
   * from --resume/--session-id, or injects a fresh --session-id). Lets the phone
   * map a session in the list to the live pty, so a send injects into THAT claude
   * (no separate `claude --resume` spawn). */
  sessionId?: string;
  /** Local IPC execution-fence support; never advertised to cloud. */
  networkFenceVersion?: 1;
  /** Pid of the pty's child process. Local-only: lets the bridge read the
   * session that child is CURRENTLY running (~/.claude/sessions/<pid>.json),
   * which moves on an in-TUI /resume or /clear. Never sent to the cloud. */
  pid?: number;
};
export type OutFrame = { t: "out"; termId: string; data: string }; // base64
export type ByeFrame = { t: "bye"; termId: string };
export type InputAckFrame = {
  t: "input_ack";
  termId: string;
  requestId: string;
  sessionId: string;
  ok: boolean;
  error?: string;
};
// hub → shell
export type InFrame = {
  t: "in";
  termId: string;
  data: string;
  requestId?: string;
  sessionId?: string;
  networkFence?: { version: 1; token: string };
};
export type ResizeFrame = {
  t: "resize";
  termId: string;
  cols: number;
  rows: number;
};
/** Ask the shell to force a full repaint of its TUI (phone just opened). */
export type RefreshFrame = { t: "refresh"; termId: string };
/** Ask the shell to kill its pty (phone abandoned an eagerly-created session
 * without sending, or an explicit stop) so nothing leaks. */
export type KillFrame = { t: "kill"; termId: string };
/** Tell the shell its terminal tab must show this manual session title: the
 * shell sets its OSC override (swallowing/rewriting the child's OSC 0/2) and
 * writes one title sequence immediately. */
export type TitleFrame = { t: "title"; termId: string; title: string };

/** Per-write validation; leases and check ids are scoped to one IPC socket. */
export type NetworkFenceCheckFrame = {
  t: "network_fence_check";
  termId: string;
  token: string;
  checkId: string;
};
export type NetworkFenceResultFrame = {
  t: "network_fence_result";
  termId: string;
  checkId: string;
  ok: boolean;
};
export type NetworkFenceReleaseFrame = {
  t: "network_fence_release";
  termId: string;
  token: string;
};

export type HubFrame =
  | NetworkFenceCheckFrame
  | NetworkFenceResultFrame
  | NetworkFenceReleaseFrame
  | RegFrame
  | OutFrame
  | ByeFrame
  | InputAckFrame
  | InFrame
  | ResizeFrame
  | RefreshFrame
  | KillFrame
  | TitleFrame;

/** One frame → a newline-terminated JSON line. */
export function encodeFrame(f: HubFrame): string {
  return JSON.stringify(f) + "\n";
}

/** Pull whole frames out of an accumulated buffer; return parsed frames plus the
 * leftover partial line (to prepend to the next chunk). Bad lines are skipped. */
export function decodeFrames(buffer: string): {
  frames: HubFrame[];
  rest: string;
} {
  const frames: HubFrame[] = [];
  let rest = buffer;
  let nl: number;
  while ((nl = rest.indexOf("\n")) !== -1) {
    const line = rest.slice(0, nl);
    rest = rest.slice(nl + 1);
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      frames.push(JSON.parse(trimmed) as HubFrame);
    } catch {
      /* skip malformed line */
    }
  }
  return { frames, rest };
}
