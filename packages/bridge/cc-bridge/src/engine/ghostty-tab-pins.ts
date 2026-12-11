import { execFile } from "node:child_process";
import { observeGhosttyTabs } from "../ghostty-ctl.js";
import { hostTerminalAutomationEnabled } from "../bridge-profile.js";
import { rememberManualTitle } from "./decorate-session-titles.js";
import {
  isTransientTerminalTitle,
  sanitizeTerminalTitle,
  sessionTitlesMatch,
} from "./session-display-title.js";
import type { TitledRow } from "./apply-tab-titles.js";

export type GhosttyPinnedTab = {
  tabId: string;
  pinName: string;
  oscName: string;
  terminalId: string;
};

export const GHOSTTY_TAB_LIST_JXA = `
const app = Application("Ghostty");
let out = "";
for (const w of (app.running() ? app.windows() : [])) {
  for (const tb of w.tabs()) {
    let osc = "";
    let termid = "";
    try {
      const ft = tb.focusedTerminal();
      osc = String(ft.name() || "");
      termid = String(ft.id() || "");
    } catch (e) {
      if (![-1708, -1728].includes(Number(e.errorNumber))) throw e;
    }
    out += String(tb.id()) + "\\t" + String(tb.name()) + "\\t" + osc + "\\t" + termid + "\\n";
  }
}
out;
`;

export function parseGhosttyTabTable(raw: string): GhosttyPinnedTab[] {
  return raw
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .map((line) => {
      const [tabId, pinName, oscName, terminalId] = line.split("\t");
      return {
        tabId: (tabId ?? "").trim(),
        pinName: pinName ?? "",
        oscName: oscName ?? "",
        terminalId: (terminalId ?? "").trim(),
      };
    })
    .filter((row) => row.tabId && (row.pinName.trim() || row.oscName.trim()));
}

export function userPinnedTabTitle(tab: GhosttyPinnedTab): string | null {
  const pin = sanitizeTerminalTitle(tab.pinName);
  if (!pin || isTransientTerminalTitle(pin)) return null;
  if (sessionTitlesMatch(pin, tab.oscName)) return null;
  return pin;
}

export function applyGhosttyTabPins<T extends TitledRow>(input: {
  sessions: T[];
  tabs: GhosttyPinnedTab[];
  liveIds: Iterable<string>;
}): { sessions: T[]; titles: Record<string, string> } {
  const live = new Set(
    [...input.liveIds].map((id) => id.trim()).filter(Boolean),
  );
  const titles: Record<string, string> = {};
  const boundTabs = new Set<string>();
  const boundSessions = new Set<string>();
  const candidates = input.sessions.filter((row) => live.has(row.sessionId));

  const bind = (session: T, tab: GhosttyPinnedTab) => {
    boundTabs.add(tab.tabId);
    boundSessions.add(session.sessionId);
    if (session.nameSource === "custom-title") return;
    const pin = userPinnedTabTitle(tab);
    if (!pin) return;
    if (sessionTitlesMatch(pin, session.title ?? "")) return;
    titles[session.sessionId] = pin;
  };

  for (const tab of input.tabs) {
    const session = candidates.find(
      (row) =>
        !boundSessions.has(row.sessionId) &&
        sessionTitlesMatch(tab.oscName, row.title ?? ""),
    );
    if (session) bind(session, tab);
  }

  const leftoverTabs = input.tabs.filter((tab) => !boundTabs.has(tab.tabId));
  const leftoverSessions = candidates.filter(
    (row) => !boundSessions.has(row.sessionId),
  );
  if (leftoverTabs.length === 1 && leftoverSessions.length === 1) {
    bind(leftoverSessions[0], leftoverTabs[0]);
  }

  if (Object.keys(titles).length === 0) {
    return { sessions: input.sessions, titles };
  }
  const sessions = input.sessions.map((row) => {
    const title = titles[row.sessionId];
    if (!title || title === row.title) return row;
    return { ...row, title };
  });
  return { sessions, titles };
}

export function persistGhosttyTabPins(
  titles: Record<string, string>,
  persist: (
    engine: "grok" | "claude",
    sessionId: string,
    title: string,
  ) => void = (engine, sessionId, title) =>
    rememberManualTitle(engine, sessionId, title),
): void {
  for (const [sessionId, title] of Object.entries(titles)) {
    const id = sessionId.trim();
    const name = title.trim();
    if (!id || !name) continue;
    persist("grok", id, name);
  }
}

/** `ps -axo comm=` lists `/Applications/Ghostty.app/Contents/MacOS/ghostty`. */
export function psListsGhostty(stdout: string): boolean {
  return /(?:^|\/)ghostty\s*$/im.test(stdout);
}

// `pgrep -x ghostty` misses the running Ghostty.app on current macOS (ps
// shows it, pgrep returns 1), which silently disabled every
// tab observation. `ps` is the same cost and sees it.
function isGhosttyRunningAsync(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "/bin/ps",
      ["-axo", "comm="],
      { encoding: "utf8", timeout: 1_500, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => resolve(!error && psListsGhostty(stdout)),
    );
  });
}

let observationInFlight: Promise<GhosttyPinnedTab[]> | null = null;
let observationRetryAt = 0;

/** Optional display observation. Failure never deletes the persisted title book. */
export function listGhosttyPinnedTabsAsync(
  read: (script: string) => Promise<string> = observeGhosttyTabs,
  isRunning: () => Promise<boolean> = isGhosttyRunningAsync,
  now: () => number = Date.now,
): Promise<GhosttyPinnedTab[]> {
  // Check before reusing a pending official observation, as well as after
  // each asynchronous boundary. A profile change cannot inherit its result.
  if (!hostTerminalAutomationEnabled()) return Promise.resolve([]);
  if (process.platform !== "darwin" && read === observeGhosttyTabs) return Promise.resolve([]);
  if (read === observeGhosttyTabs) {
    if (now() < observationRetryAt) return Promise.resolve([]);
    if (observationInFlight) return observationInFlight;
  }
  const operation = (async () => {
    try {
      if (!(await isRunning()) || !hostTerminalAutomationEnabled()) return [];
      const raw = await read(GHOSTTY_TAB_LIST_JXA);
      return hostTerminalAutomationEnabled() ? parseGhosttyTabTable(raw) : [];
    } catch {
      // Missing permission, old helper and timeout are NOT an empty successful
      // query. In particular do not try a second scripting language here.
      if (read === observeGhosttyTabs && hostTerminalAutomationEnabled()) observationRetryAt = now() + 60_000;
      return [];
    }
  })();
  if (read === observeGhosttyTabs) {
    observationInFlight = operation;
    void operation.finally(() => { observationInFlight = null; });
  }
  return operation;
}
