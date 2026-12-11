// Which Claude session a Nexting-owned pty is running RIGHT NOW.
//
// The hub learns a pty's session at registration (`--session-id` / `--resume`)
// or from the first phone input. An in-TUI `/resume` or `/clear` moves the
// child to another session without telling the hub, so the registration alone
// can type a message for session S into conversation T. Claude's own record
// (~/.claude/sessions/<pid>.json, rewritten by the live CLI) is the authority.

import { spawnSync } from "node:child_process";
import type { HarnessSessionRecord } from "./harness-sessions.js";

/** Max hops from a Claude pid up to the pty child (a wrapper script or shell
 * function may sit between them). */
const MAX_ANCESTOR_HOPS = 6;

export type PtySessionLookup =
  /** The child's own record names this session. */
  | { state: "verified"; sessionId: string }
  /** No live record belongs to this pty (yet): the registration is all we know. */
  | { state: "unknown" }
  /** More than one live Claude under this pty: no single current session. */
  | { state: "ambiguous" };

/** Resolve the session the Claude process under `ptyPid` is running. A record
 * matches when its pid is the pty child or a descendant of it. */
export function currentSessionForPty(
  ptyPid: number | undefined,
  live: HarnessSessionRecord[],
  parentOf: (pid: number) => number | null,
): PtySessionLookup {
  if (!ptyPid) return { state: "unknown" };
  const direct = live.filter((rec) => rec.pid === ptyPid);
  const owned = direct.length > 0
    ? direct
    : live.filter((rec) => descendsFrom(rec.pid, ptyPid, parentOf));
  const sessions = new Set(owned.map((rec) => rec.sessionId));
  if (sessions.size === 0) return { state: "unknown" };
  if (sessions.size > 1) return { state: "ambiguous" };
  return { state: "verified", sessionId: [...sessions][0]! };
}

function descendsFrom(
  pid: number,
  ancestor: number,
  parentOf: (pid: number) => number | null,
): boolean {
  let current: number | null = pid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && current && current > 1; hop++) {
    current = parentOf(current);
    if (current === ancestor) return true;
  }
  return false;
}

/** One `ps` snapshot per reconcile; only consulted when no record's pid is
 * the pty child itself. Failure means "no ancestry known", never a guess. */
export function processParentLookup(): (pid: number) => number | null {
  let table: Map<number, number> | null = null;
  return (pid) => {
    if (!table) {
      table = new Map();
      try {
        const out = spawnSync("ps", ["-axo", "pid=,ppid="], {
          encoding: "utf8",
          timeout: 2_000,
        });
        for (const line of String(out.stdout ?? "").split("\n")) {
          const [a, b] = line.trim().split(/\s+/).map(Number);
          if (Number.isInteger(a) && Number.isInteger(b)) table.set(a!, b!);
        }
      } catch {
        // leave empty
      }
    }
    return table.get(pid) ?? null;
  };
}

export type PtyTermView = { termId: string; sessionId?: string; pid?: number };

/** Re-read every pty's current session; rebind the hub mapping where the
 * child moved. Returns each pty with the session it is effectively running:
 * verified → the record's id; unknown → the registration's id; ambiguous →
 * none (it must not receive input addressed by session). */
export function reconcilePtySessions(opts: {
  terms: PtyTermView[];
  live: HarnessSessionRecord[];
  parentOf: (pid: number) => number | null;
  rebind: (termId: string, sessionId: string) => void;
}): Array<{ termId: string; sessionId?: string; verified: boolean }> {
  return opts.terms.map((term) => {
    const found = currentSessionForPty(term.pid, opts.live, opts.parentOf);
    if (found.state === "verified") {
      // Also marks an unchanged mapping as verified in the hub.
      opts.rebind(term.termId, found.sessionId);
      return { termId: term.termId, sessionId: found.sessionId, verified: true };
    }
    if (found.state === "ambiguous") return { termId: term.termId, verified: false };
    return {
      termId: term.termId,
      ...(term.sessionId ? { sessionId: term.sessionId } : {}),
      verified: false,
    };
  });
}
