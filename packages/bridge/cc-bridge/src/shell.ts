// A "shell" = one wrapped `claude` running in a pty, registered with the local
// hub daemon. It does NOT talk to the cloud directly — it streams its pty output
// to the hub over a local socket and receives input/resize back. The hub owns the
// single cloud connection and multiplexes all shells. Transport + pty are injected
// so the orchestration is unit-testable.
import { createMirror, type SpawnPty } from "./pty-mirror.js";
import { encodeFrame, decodeFrames } from "./hub-protocol.js";
import { createSubmitSafeWriter } from "./submit-guard.js";
import { createTabTitleFilter } from "./tab-title-filter.js";

/** A connection to the hub's local socket, abstracted for testing. */
export type HubTransport = {
  write: (line: string) => void;
  onData: (cb: (chunk: string) => void) => void;
  onClose: (cb: () => void) => void;
  end: () => void;
};

export type ShellDeps = {
  spawnPty: SpawnPty;
  connect: () => HubTransport;
  termId: string;
  command: string;
  args: string[];
  cwd: string;
  cols: number;
  rows: number;
  /** The claude session id running in this pty (reported to the hub→cloud so the
   * phone can inject into THIS session by id). */
  sessionId?: string;
  /** local terminal sink (process.stdout.write) */
  onLocal: (d: string) => void;
  /** Called once when the wrapped pty exits, so the caller can restore the local
   * TTY (e.g. setRawMode(false)) and quit. */
  onExit?: () => void;
};

export type Shell = {
  stop: () => void;
  /** Feed the LOCAL terminal's keyboard into the same pty (alongside hub input). */
  writeInput: (data: string) => void;
  resize: (cols: number, rows: number) => void;
};

const BACKOFF_START_MS = 500;
const BACKOFF_MAX_MS = 5000;

export function startShell(deps: ShellDeps): Shell {
  const title = deps.command.split("/").pop() || "claude";

  // The pty/`claude` outlives any hub link: a hub restart must NOT kill it. We
  // keep ONE mirror for the lifetime of the shell and re-attach a fresh hub
  // transport (with a fresh reg frame) whenever the link drops.
  let hub: HubTransport | undefined;
  let stopped = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let backoffMs = BACKOFF_START_MS;

  // Built at (re)connect time: the pty (and its pid) exists by then.
  const regFrame = () => encodeFrame({
    t: "reg",
    termId: deps.termId,
    cwd: deps.cwd,
    title,
    cols: deps.cols,
    rows: deps.rows,
    sessionId: deps.sessionId,
    networkFenceVersion: 1,
    ...(mirror?.pid ? { pid: mirror.pid } : {}),
  });

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
      connectHub();
    }, backoffMs);
  };

  const connectHub = () => {
    if (stopped) return;
    const link = deps.connect();
    hub = link;
    // Re-announce this terminal so the (restarted) hub re-learns it.
    link.write(regFrame());
    // Hub → shell: input / resize / refresh applied to the live pty.
    let buf = "";
    let checkSequence = 0;
    let linkClosed = false;
    const checks = new Map<string, (ok: boolean) => void>();
    const validateFence = (token: string): Promise<boolean> => {
      if (stopped || linkClosed || hub !== link || checks.size >= 256)
        return Promise.resolve(false);
      return new Promise((resolve) => {
        const checkId = String(++checkSequence);
        const timer = setTimeout(() => finish(false), 1000);
        const finish = (ok: boolean) => {
          clearTimeout(timer);
          checks.delete(checkId);
          resolve(ok && !stopped && !linkClosed && hub === link);
        };
        checks.set(checkId, finish);
        try {
          link.write(
            encodeFrame({
              t: "network_fence_check",
              termId: deps.termId,
              token,
              checkId,
            }),
          );
        } catch {
          finish(false);
        }
      });
    };
    link.onData((chunk) => {
      const res = decodeFrames(buf + chunk);
      buf = res.rest;
      for (const f of res.frames) {
        if (f.t === "in" && f.termId === deps.termId) {
          const mayWrite = f.networkFence
            ? () =>
                f.networkFence?.version === 1
                  ? validateFence(f.networkFence.token)
                  : false
            : undefined;
          void writeRemoteInput(f.data, mayWrite).then((ok) => {
            if (f.networkFence)
              link.write(
                encodeFrame({
                  t: "network_fence_release",
                  termId: deps.termId,
                  token: f.networkFence.token,
                }),
              );
            if (!f.requestId || !f.sessionId) return;
            link.write(
              encodeFrame({
                t: "input_ack",
                termId: deps.termId,
                requestId: f.requestId,
                sessionId: f.sessionId,
                ok,
                ...(ok
                  ? {}
                  : {
                      error: f.networkFence
                        ? "network_fence_rejected"
                        : "pty_write_failed",
                    }),
              }),
            );
          });
        } else if (f.t === "network_fence_result" && f.termId === deps.termId) {
          checks.get(f.checkId)?.(f.ok === true);
        } else if (f.t === "resize" && f.termId === deps.termId)
          mirror.resize(f.cols, f.rows);
        else if (f.t === "refresh" && f.termId === deps.termId)
          mirror.refresh();
        else if (f.t === "title" && f.termId === deps.termId) {
          const seq = tabTitle.apply(f.title);
          if (seq) deps.onLocal(seq);
        }
      }
    });
    link.onClose(() => {
      linkClosed = true;
      for (const finish of checks.values()) finish(false);
      if (hub === link) hub = undefined; // current link dropped
      if (!stopped) scheduleReconnect();
    });
    // A connect that survives means the hub is up; reset backoff.
    backoffMs = BACKOFF_START_MS;
  };

  // Manual session-title override for THIS tab: while set, the child's OSC 0/2
  // auto-titles are swallowed/rewritten so a phone rename sticks in Ghostty.
  const tabTitle = createTabTitleFilter();

  const mirror = createMirror({
    spawnPty: deps.spawnPty,
    command: deps.command,
    args: deps.args,
    cwd: deps.cwd,
    cols: deps.cols,
    rows: deps.rows,
    onLocal: (d) => deps.onLocal(tabTitle.push(d)),
    onOutput: (d) =>
      // Drop output while disconnected — never buffer/block the pty.
      hub?.write(
        encodeFrame({
          t: "out",
          termId: deps.termId,
          data: Buffer.from(d, "utf8").toString("base64"),
        }),
      ),
    onExit: () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      hub?.write(encodeFrame({ t: "bye", termId: deps.termId }));
      hub?.end();
      deps.onExit?.();
    },
  });

  // Hub-injected (phone) input only — local keystrokes go straight to the pty
  // via `writeInput` below. The guard splits "text\r" so claude's paste
  // detection can't swallow the submitting Enter (see submit-guard.ts).
  const writeRemoteInput = createSubmitSafeWriter((d) => mirror.writeInput(d));

  connectHub();

  return {
    writeInput: (d) => mirror.writeInput(d),
    resize: (c, r) => mirror.resize(c, r),
    stop: () => {
      stopped = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      hub?.write(encodeFrame({ t: "bye", termId: deps.termId }));
      mirror.stop();
      hub?.end();
    },
  };
}
