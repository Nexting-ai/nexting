// A hand-renamed Ghostty tab ("Change Tab Title") becomes the Claude Code
// session's custom-title — the same native record a phone rename appends — so
// the Mac tab, CC /resume and the phone all show the user-selected title.
//
// Binding is by identity first: the live Claude pid's tty is probed once to
// the Ghostty surface it runs in (Claude Code ≥2.1.32x titles every tab plain
// `✳ Claude Code`, so title text no longer identifies a tab). Older builds
// that still write `<spinner> <session title>` also bind conservatively by
// title when exactly one running session matches exactly one tab. Writes are edge-triggered
// per session (the tab name must change since the last bound observation), so a
// later phone rename is never overwritten by a stale tab name, and after the
// write the session title equals the tab name → no further writes.

import { ttyPathForPid } from "../adopt-harness.js";
import { observeGhosttyTabs } from "../ghostty-ctl.js";
import { loadLiveHarnessSessions } from "../harness-sessions.js";
import {
  GHOSTTY_CWD_JXA,
  isOtherAgentTabName,
  parseGhosttyTerminalTable,
  probeGhosttySurfaceForTtyAsync,
} from "../host-terminal-inject.js";
import {
  listGhosttyPinnedTabsAsync,
  userPinnedTabTitle,
  type GhosttyPinnedTab,
} from "./ghostty-tab-pins.js";
import { sanitizeTerminalTitle } from "./session-display-title.js";

export type ClaudeTabRenameRow = {
  sessionId: string;
  title: string | null;
  nameSource?: string | null;
  status?: string;
};

export type ClaudeTabRename = { sessionId: string; title: string };

const CLAUDE_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `ghosttyTabName()` — a tab Nexting opened, not a user rename. */
const BRIDGE_TAB_NAME = /^nexting-cc-[0-9a-f]{7}$/i;
const LAST_SEEN_CAP = 500;
const RETRY_SENTINEL = "\u0000retry";

export function isBridgeGeneratedTabName(name: string): boolean {
  return BRIDGE_TAB_NAME.test(name.trim());
}

/** Strict OSC ↔ title match. Unlike the Grok matcher, a bare prefix is not
 * enough: a fresh CC tab's OSC is `✳ Claude Code`, a prefix of many titles.
 * Only Ghostty's own `…` / `...` truncation may shorten the OSC. */
export function claudeOscMatchesTitle(osc: string, title: string | null): boolean {
  const left = sanitizeTerminalTitle(osc);
  const right = (title ?? "").trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const stem = left.replace(/(?:…|\.\.\.)$/u, "").trimEnd();
  return stem !== left && stem.length >= 4 && right.startsWith(stem);
}

/** Pure decision step. `lastSeen` (sessionId → tab name at the last bound
 * observation) is updated in place. */
export function planClaudeTabRenames(input: {
  sessions: ClaudeTabRenameRow[];
  tabs: GhosttyPinnedTab[];
  lastSeen: Map<string, string>;
  /** Ghostty terminal id → Claude session id, proven by tty identity. */
  surfaces?: ReadonlyMap<string, string>;
}): ClaudeTabRename[] {
  const running = input.sessions.filter(
    (row) =>
      row.status === "running" &&
      CLAUDE_SESSION_ID.test(row.sessionId) &&
      Boolean(row.title?.trim()),
  );
  if (running.length === 0) return [];

  const tabsBySession = new Map<string, GhosttyPinnedTab[]>();
  const sessionById = new Map(running.map((row) => [row.sessionId, row]));
  for (const tab of input.tabs) {
    if (isOtherAgentTabName(tab.oscName) || isOtherAgentTabName(tab.pinName)) {
      continue;
    }
    const proven = tab.terminalId ? input.surfaces?.get(tab.terminalId) : undefined;
    const matches = proven
      ? running.filter((row) => row.sessionId === proven)
      : running.filter((row) => claudeOscMatchesTitle(tab.oscName, row.title));
    if (matches.length !== 1) continue;
    const id = matches[0].sessionId;
    tabsBySession.set(id, [...(tabsBySession.get(id) ?? []), tab]);
  }

  const renames: ClaudeTabRename[] = [];
  for (const [sessionId, tabs] of tabsBySession) {
    if (tabs.length !== 1) continue;
    const session = sessionById.get(sessionId)!;
    const tab = tabs[0];
    const tabName = sanitizeTerminalTitle(tab.pinName);
    const previous = input.lastSeen.get(sessionId);
    input.lastSeen.delete(sessionId);
    input.lastSeen.set(sessionId, tabName);

    const pin = userPinnedTabTitle(tab);
    if (!pin || isBridgeGeneratedTabName(pin)) continue;
    if (pin === session.title?.trim()) continue;
    // First sight (bridge start): an existing custom-title may be a newer
    // phone rename — only fill a session that has no manual name yet.
    const changed =
      previous === undefined
        ? session.nameSource !== "custom-title"
        : previous !== tabName;
    if (changed) renames.push({ sessionId, title: pin });
  }
  while (input.lastSeen.size > LAST_SEEN_CAP) {
    const oldest = input.lastSeen.keys().next().value;
    if (oldest === undefined) break;
    input.lastSeen.delete(oldest);
  }
  return renames;
}

export type ClaudeTabRenameWatch = {
  /** Latest local snapshot rows (plaintext titles); no I/O. */
  observe: (sessions: ClaudeTabRenameRow[]) => void;
  /** One observation pass; single-flight. Exposed for tests. */
  sample: () => Promise<void>;
  stop: () => void;
};

export const CLAUDE_TAB_RENAME_MS = 10_000;

/** A tab the user named by hand that no identity binding covers yet. */
export function needsSurfaceBinding(
  tab: GhosttyPinnedTab,
  surfaces: ReadonlyMap<string, string>,
): boolean {
  if (!tab.terminalId || surfaces.has(tab.terminalId)) return false;
  if (isOtherAgentTabName(tab.oscName) || isOtherAgentTabName(tab.pinName)) {
    return false;
  }
  const pin = userPinnedTabTitle(tab);
  return Boolean(pin && !isBridgeGeneratedTabName(pin));
}

/** Probes per pass: each one writes an invisible OSC 7 to one tty and spends
 * Ghostty observation reads, so a burst of new sessions is spread out. */
const PROBES_PER_PASS = 2;
/** A session outside Ghostty (Terminal.app, IDE) misses every probe. */
const PROBE_MISS_RETRY_MS = 5 * 60_000;

export function createClaudeTabRenameWatch(deps: {
  rename: (rename: ClaudeTabRename) => Promise<void>;
  /** Live session → its Ghostty terminal id (pid → tty → OSC 7 probe). */
  surfaceForSession?: (sessionId: string) => Promise<string | null>;
  listTabs?: () => Promise<GhosttyPinnedTab[]>;
  log?: (line: string) => void;
  intervalMs?: number;
  now?: () => number;
  /** Tests drive sample() directly. */
  autoStart?: boolean;
}): ClaudeTabRenameWatch {
  const listTabs = deps.listTabs ?? (() => listGhosttyPinnedTabsAsync());
  const lastSeen = new Map<string, string>();
  /** terminal id → session id; dropped when the session stops running. */
  const surfaces = new Map<string, string>();
  /** Session → when its last probe missed. A hit is kept in `surfaces`. */
  const missedAt = new Map<string, number>();
  const now = deps.now ?? Date.now;
  let sessions: ClaudeTabRenameRow[] = [];
  let busy = false;
  let stopped = false;

  const bindRenamedTabs = async (tabs: GhosttyPinnedTab[]) => {
    const resolve = deps.surfaceForSession;
    if (!resolve) return;
    const live = new Set(
      sessions
        .filter((row) => row.status === "running" && CLAUDE_SESSION_ID.test(row.sessionId))
        .map((row) => row.sessionId),
    );
    for (const [surface, sessionId] of surfaces) {
      if (!live.has(sessionId)) surfaces.delete(surface);
    }
    for (const sessionId of missedAt.keys()) {
      if (!live.has(sessionId)) missedAt.delete(sessionId);
    }
    const bound = new Set(surfaces.values());
    let probes = 0;
    for (const sessionId of live) {
      if (!tabs.some((tab) => needsSurfaceBinding(tab, surfaces))) return;
      if (bound.has(sessionId)) continue;
      const missed = missedAt.get(sessionId);
      if (missed !== undefined && now() - missed < PROBE_MISS_RETRY_MS) continue;
      if (probes++ >= PROBES_PER_PASS) return;
      const surface = await resolve(sessionId).catch(() => null);
      if (stopped) return;
      if (!surface) {
        missedAt.set(sessionId, now());
      } else {
        missedAt.delete(sessionId);
        for (const [known, owner] of surfaces) {
          if (owner === sessionId) surfaces.delete(known);
        }
        surfaces.set(surface, sessionId);
      }
    }
  };

  const sample = async () => {
    if (busy || stopped) return;
    // No running CC session → no terminal contact at all.
    if (!sessions.some((row) => row.status === "running")) return;
    busy = true;
    try {
      const tabs = await listTabs();
      if (stopped || tabs.length === 0) return;
      await bindRenamedTabs(tabs);
      if (stopped) return;
      const renames = planClaudeTabRenames({ sessions, tabs, lastSeen, surfaces });
      for (const rename of renames) {
        try {
          await deps.rename(rename);
          deps.log?.(`ghostty tab rename → custom-title ${rename.sessionId.slice(0, 8)}`);
        } catch (error) {
          // A sentinel no tab name equals → the next bound pass retries.
          lastSeen.set(rename.sessionId, RETRY_SENTINEL);
          deps.log?.(
            `ghostty tab rename failed ${rename.sessionId.slice(0, 8)}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } catch {
      /* observation is cosmetic; keep current titles */
    } finally {
      busy = false;
    }
  };

  const timer =
    deps.autoStart === false
      ? null
      : setInterval(() => void sample(), deps.intervalMs ?? CLAUDE_TAB_RENAME_MS);
  timer?.unref?.();

  return {
    observe(next) {
      sessions = next;
    },
    sample,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}

/** Live default for `surfaceForSession`: Claude's own pid registry gives the
 * pid, `ps` its tty, and a one-off OSC 7 probe names the Ghostty surface. */
export function createClaudeSurfaceResolver(deps: {
  sessionsDir: string;
  isPidAlive: (pid: number) => boolean;
}): (sessionId: string) => Promise<string | null> {
  return async (sessionId) => {
    if (process.platform !== "darwin") return null;
    const record = loadLiveHarnessSessions(deps.sessionsDir, deps.isPidAlive).find(
      (row) => row.sessionId === sessionId,
    );
    if (!record) return null;
    const tty = ttyPathForPid(record.pid);
    if (!tty) return null;
    return probeGhosttySurfaceForTtyAsync({
      tty,
      fallbackCwd: record.cwd,
      list: async () => parseGhosttyTerminalTable(await observeGhosttyTabs(GHOSTTY_CWD_JXA)),
    });
  };
}
