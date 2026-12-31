import { isNetworkExecutionCurrent } from "./network-execution-fence.js";
// Attach an already-running interactive Claude Code harness (any model /
// --settings) to the local hub so the phone can inject into THAT TUI.
// The official CLI records pid↔session in ~/.claude/sessions/<pid>.json
// even when the process bypassed ~/.nexting/bin/claude.

import { appendFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import type { Hub } from "./hub.js";
import type { HubFrame } from "./hub-protocol.js";
import {
  defaultHarnessSessionsDir,
  harnessesToAdopt,
  loadLiveHarnessSessions,
  type HarnessSessionRecord,
} from "./harness-sessions.js";
import { createSubmitSafeWriter } from "./submit-guard.js";

export function isOfficialHarnessTermId(termId: string | undefined): boolean {
  return typeof termId === "string" && termId.startsWith("harness-");
}

export function termInputToSessionSend(input: {
  termId: string;
  sessionId?: string;
  data: string;
  requestId?: string;
  cwd?: string;
  /** Not optional, so that a caller cannot forget it: a message that came
   * through the local channel asks before Codex acts. */
  localOrigin: string | undefined;
}): {
  type: "cc_send";
  sessionId: string;
  content: string;
  requestId?: string;
  cwd?: string;
  localOrigin?: string;
} | null {
  if (!isOfficialHarnessTermId(input.termId)) return null;
  const sessionId = input.sessionId?.trim() ?? "";
  if (!sessionId || sessionId === "new") return null;
  const content = input.data.replace(/\r+$/g, "");
  if (!content) return null;
  return {
    type: "cc_send",
    sessionId,
    content,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.localOrigin ? { localOrigin: input.localOrigin } : {}),
  };
}

export function ttyPathForPid(
  pid: number,
  readTty: (pid: number) => string = defaultReadTty,
): string | null {
  const raw = readTty(pid).trim();
  if (!raw || raw === "??" || raw === "-") return null;
  return raw.startsWith("/dev/") ? raw : `/dev/${raw}`;
}

function defaultReadTty(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "tty=", "-p", String(pid)], {
      encoding: "utf8",
    });
  } catch {
    return "";
  }
}

export function attachHarnessShell(
  hub: Hub,
  rec: HarnessSessionRecord,
  ttyPath: string,
  writeTty: (path: string, data: string) => void = appendFileSync,
  submitDelayMs?: number,
): { termId: string; stop: () => void } {
  const termId = `harness-${rec.pid}`;
  let sendUp: ((frame: HubFrame) => void) | undefined;
  let closeUp: (() => void) | undefined;
  const writer = createSubmitSafeWriter((data) => {
    writeTty(ttyPath, data);
  }, submitDelayMs);
  hub.addShell({
    send: (frame) => {
      if (frame.t === "in" && frame.termId === termId) {
        void writer(frame.data, () => isNetworkExecutionCurrent(frame))
          .then((ok) => {
            if (!frame.requestId || !frame.sessionId) return;
            sendUp?.({
              t: "input_ack",
              termId,
              requestId: frame.requestId,
              sessionId: frame.sessionId,
              ok,
              ...(ok ? {} : { error: "tty_write_failed" }),
            });
          })
          .catch(() => {
            if (!frame.requestId || !frame.sessionId) return;
            sendUp?.({
              t: "input_ack",
              termId,
              requestId: frame.requestId,
              sessionId: frame.sessionId,
              ok: false,
              error: "tty_write_failed",
            });
          });
      }
    },
    onFrame: (cb) => {
      sendUp = cb;
      cb({
        t: "reg",
        termId,
        cwd: rec.cwd || os.homedir(),
        title: "claude",
        cols: 80,
        rows: 24,
        sessionId: rec.sessionId,
      });
    },
    onClose: (cb) => {
      closeUp = cb;
    },
  });
  return {
    termId,
    stop: () => closeUp?.(),
  };
}

export function syncAdoptedHarnesses(opts: {
  hub: Hub;
  hostedSessionIds: Set<string>;
  adopted: Map<string, { termId: string; pid: number; stop: () => void }>;
  isPidAlive: (pid: number) => boolean;
  sessionsDir?: string;
  readTty?: (pid: number) => string;
}): void {
  const live = loadLiveHarnessSessions(
    opts.sessionsDir ?? defaultHarnessSessionsDir(),
    opts.isPidAlive,
  );
  for (const [sessionId, handle] of opts.adopted) {
    if (!opts.isPidAlive(handle.pid)) {
      handle.stop();
      opts.adopted.delete(sessionId);
    }
  }
  const hosted = new Set(opts.hostedSessionIds);
  for (const sessionId of opts.adopted.keys()) hosted.add(sessionId);
  for (const rec of harnessesToAdopt(live, hosted)) {
    const tty = ttyPathForPid(rec.pid, opts.readTty);
    if (!tty || !existsSync(tty)) continue;
    const attached = attachHarnessShell(opts.hub, rec, tty);
    opts.adopted.set(rec.sessionId, {
      termId: attached.termId,
      pid: rec.pid,
      stop: attached.stop,
    });
  }
}
