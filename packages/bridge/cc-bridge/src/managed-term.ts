import { isNetworkExecutionCurrent } from "./network-execution-fence.js";
import { createMirror, type SpawnPty, type Mirror } from "./pty-mirror.js";
import type { Hub, ShellConn } from "./hub.js";
import type { HubFrame, InFrame } from "./hub-protocol.js";
import { createSubmitSafeWriter } from "./submit-guard.js";

export type ManagedTermOptions = {
  hub: Hub;
  spawnPty: SpawnPty;
  termId: string;
  sessionId: string;
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  env?: Record<string, string>;
  /** The spawned process must still own the session's current runtime route.
   * A fresh input fence alone cannot authorize writes into an older PTY. */
  isCurrentTarget?: () => boolean;
  /** Called once on teardown (natural pty exit OR explicit kill) with the
   * pty's lifespan and output tail, so an instant-exit engine shows up in the
   * bridge log (its bytes otherwise only stream to the phone viewer). */
  onExit?: (info: ManagedTermExit) => void;
  /** If set, kill the pty after this many ms with NO phone input — the backstop
   * that reaps an eagerly-created session the user abandoned without sending
   * (covers app-kill / crash / mode-switch where the phone can't send a stop).
   * The first `in` frame cancels it. */
  idleReapMs?: number;
  /** Called once when the pty has printed NOTHING FIRST_FRAME_WARN_MS after
   * spawn. A silent pty is an engine wedged before its first paint (e.g. a new
   * blocking terminal query answerTerminalQueries doesn't cover yet) — say so
   * loudly instead of letting the 10-min idle reap bury it. Advisory only:
   * the pty is NOT killed here. (No output tail exists by construction: the
   * first byte of output cancels the watch.) */
  onStall?: (info: { aliveMs: number }) => void;
};

export type ManagedTermExit = {
  aliveMs: number;
  /** Last ~400 chars of raw pty output (ANSI included) — the engine's dying
   * words when it exits right after spawn. */
  tail: string;
};

export type ManagedTerm = {
  isCurrentTarget: () => boolean;
  /** A single Esc, refused if input or the captured native target changed.
   * Delivery alone is not evidence that the native turn was interrupted. */
  interrupt: (isCurrentTurn: () => boolean | Promise<boolean>, isCurrentRequest?: () => boolean) => Promise<boolean>;
  stop: () => void;
  refresh: () => void;
};

/** Wait after the pty's first output before flushing buffered input, to let
 * `claude`'s TUI finish entering raw mode (which flushes pending stdin). */
const READY_AFTER_FIRST_OUTPUT_MS = 800;
/** Hard cap from spawn so input never hangs if the pty emits no output. */
const READY_MAX_WAIT_MS = 3500;
/** A healthy engine paints its first frame within ~2s of spawn. Total silence
 * past this point means it wedged pre-paint (the old DA-query deadlock mode);
 * warn loudly so the failure is visible in the bridge log. */
const FIRST_FRAME_WARN_MS = 15_000;

export function startManagedTerm(opts: ManagedTermOptions): ManagedTerm {
  let sendUp: (frame: HubFrame) => void = () => {};
  let closeUp: () => void = () => {};
  let mirror: Mirror;
  const startedAt = Date.now();
  const isCurrentTarget = () => {
    try {
      return opts.isCurrentTarget?.() ?? true;
    } catch {
      return false;
    }
  };

  // Ready-gate. A freshly-spawned `claude` (new OR resume) takes ~1-2s to boot
  // its Ink TUI and enters raw mode on the way up, which flushes any stdin that
  // arrived before it was listening — so a first message injected right after
  // spawn is silently SWALLOWED (the phone spins forever on a reply that never
  // comes). Buffer phone input until the pty has rendered its first frame and
  // settled, then flush it in order. After that, pass through unchanged.
  let ptyReady = false;
  let inputVersion = 0;
  let pendingWrites = 0;
  let controlsClosed = false;
  let interruptInFlight = false;
  const inputQueue: InFrame[] = [];
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  // Phone input goes through the submit guard: a "text\r" chunk written as-is
  // trips claude's paste detection (the CR becomes a newline, nothing submits),
  // so the guard writes the text first and the CR as its own delayed keystroke.
  const writePhoneInput = createSubmitSafeWriter((d) => mirror.writeInput(d));
  const writePhoneFrame = (frame: InFrame) => {
    pendingWrites++;
    void writePhoneInput(
      frame.data,
      () => isCurrentTarget() && isNetworkExecutionCurrent(frame),
    ).then((ok) => {
      if (!frame.requestId || !frame.sessionId) return;
      sendUp({
        t: "input_ack",
        termId: opts.termId,
        requestId: frame.requestId,
        sessionId: frame.sessionId,
        ok,
        ...(ok ? {} : { error: "pty_write_failed" }),
      });
    }).finally(() => { pendingWrites--; });
  };
  const markReady = () => {
    if (ptyReady) return;
    ptyReady = true;
    if (readyTimer) {
      clearTimeout(readyTimer);
      readyTimer = undefined;
    }
    clearTimeout(capTimer);
    if (inputQueue.length > 0) {
      const pending = inputQueue.splice(0, inputQueue.length);
      for (const frame of pending) writePhoneFrame(frame);
    }
  };
  const capTimer = setTimeout(markReady, READY_MAX_WAIT_MS);

  // First-frame watchdog: an engine that prints NOTHING for 15s after spawn
  // is wedged pre-paint (spawn hang, process dead before its first byte). A
  // future blocking terminal query would NOT be caught here — its own escape
  // bytes are output and cancel this watch. Advisory log via onStall — never
  // kills (a slow first paint on a cold machine is not a crash).
  const onStall = opts.onStall;
  let stallTimer: ReturnType<typeof setTimeout> | undefined = onStall
    ? setTimeout(() => {
        stallTimer = undefined;
        onStall({ aliveMs: Date.now() - startedAt });
      }, FIRST_FRAME_WARN_MS)
    : undefined;
  const cancelStallWatch = () => {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = undefined;
    }
  };

  // Idle-reaper backstop: an eagerly-created session the user never sends into
  // (abandoned folder-pick, app-kill, crash) would otherwise leak a live pty.
  // The first real phone input cancels it.
  let idleReapTimer: ReturnType<typeof setTimeout> | undefined =
    opts.idleReapMs && opts.idleReapMs > 0
      ? setTimeout(() => {
          idleReapTimer = undefined;
          killTerm();
        }, opts.idleReapMs)
      : undefined;
  const cancelIdleReap = () => {
    if (idleReapTimer) {
      clearTimeout(idleReapTimer);
      idleReapTimer = undefined;
    }
  };

  // Single idempotent teardown. mirror.stop() pre-sets its internal `exited` flag
  // before killing the pty, so createMirror's own onExit would short-circuit and
  // never emit `bye` — a killed term would then leak in the hub/cloud session
  // list. Route BOTH natural pty exit and explicit kill through this.
  let finished = false;
  const finishTerm = () => {
    if (finished) return;
    finished = true;
    controlsClosed = true;
    if (readyTimer) clearTimeout(readyTimer);
    clearTimeout(capTimer);
    cancelIdleReap();
    cancelStallWatch();
    inputQueue.length = 0;
    sendUp({ t: "bye", termId: opts.termId });
    closeUp();
    // The mirror keeps the rolling output buffer (stop() never clears it), so
    // the dying words are still readable here on both exit paths.
    opts.onExit?.({
      aliveMs: Date.now() - startedAt,
      tail: mirror.replayBuffer().slice(-400),
    });
  };
  const killTerm = () => {
    mirror.stop();
    finishTerm();
  };

  const conn: ShellConn = {
    send: (frame) => {
      if (frame.t === "in" && frame.termId === opts.termId) {
        inputVersion++;
        cancelIdleReap(); // real input → session is in use, not abandoned
        if (ptyReady) writePhoneFrame(frame);
        else inputQueue.push(frame);
      } else if (frame.t === "resize" && frame.termId === opts.termId) {
        mirror.resize(frame.cols, frame.rows);
      } else if (frame.t === "refresh" && frame.termId === opts.termId) {
        mirror.refresh();
      } else if (frame.t === "kill" && frame.termId === opts.termId) {
        killTerm(); // → "bye" → hub removeTerm → cloud stays consistent
      }
    },
    onFrame: (cb) => {
      sendUp = cb;
      cb({
        t: "reg",
        termId: opts.termId,
        cwd: opts.cwd,
        title: opts.command.split("/").pop() || "claude",
        cols: opts.cols,
        rows: opts.rows,
        sessionId: opts.sessionId,
        ...(mirror.pid ? { pid: mirror.pid } : {}),
      });
    },
    onClose: (cb) => {
      closeUp = cb;
    },
  };

  mirror = createMirror({
    spawnPty: opts.spawnPty,
    command: opts.command,
    args: opts.args,
    cwd: opts.cwd,
    cols: opts.cols,
    rows: opts.rows,
    env: opts.env,
    onLocal: () => {},
    // Managed terms are phone-bound: no local terminal exists (`onLocal` above
    // is a no-op) and iOS renders the stream without answering terminal queries.
    // Unless the bridge answers, claude ≥2.1.259 holds ALL input (the ready-gate
    // flush included) hostage to an answer that can never come. Engine-agnostic:
    // codex phone PTYs share this path and get the same fixed replies.
    answerTerminalQueries: true,
    onOutput: (data) => {
      // First frame from the pty = the TUI has started painting. Give it a beat
      // to finish entering raw mode, then flush any buffered input.
      cancelStallWatch();
      if (!ptyReady && readyTimer === undefined) {
        readyTimer = setTimeout(markReady, READY_AFTER_FIRST_OUTPUT_MS);
      }
      sendUp({
        t: "out",
        termId: opts.termId,
        data: Buffer.from(data, "utf8").toString("base64"),
      });
    },
    onExit: finishTerm,
  });

  opts.hub.addShell(conn);

  return {
    isCurrentTarget,
    interrupt: async (isCurrentTurn, isCurrentRequest = () => true) => {
      if (interruptInFlight) return false;
      interruptInFlight = true;
      const version = inputVersion;
      const current = () => !controlsClosed && ptyReady && !inputQueue.length &&
        !pendingWrites && inputVersion === version && isCurrentTarget() && isCurrentRequest();
      try {
        if (!current()) return false;
        // A newer input arriving while the native observation is refreshed
        // invalidates this captured Stop. The final writer predicate also
        // checks request/connection ownership synchronously before the Esc.
        if (!await isCurrentTurn() || !current()) return false;
        return await writePhoneInput("\x1b", current);
      } catch { return false; }
      finally { interruptInFlight = false; }
    },
    // mirror.stop() pre-sets its own exited flag, so the pty's exit event will
    // NOT route through finishTerm — the watchdog (and ready/idle timers) would
    // otherwise survive shutdown and fire a spurious stall log for a healthy
    // teardown. Cancel it here; this is shutdown, not a "bye".
    stop: () => {
      controlsClosed = true;
      cancelStallWatch();
      mirror.stop();
    },
    refresh: () => mirror.refresh(),
  };
}
