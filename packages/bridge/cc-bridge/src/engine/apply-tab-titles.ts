import { resolveSessionDisplayTitle } from "./session-display-title.js";
import type { TerminalWorkPhase } from "./session-display-title.js";
import {
  observeTerminalTabTitles,
  type TabTitleState,
  type TerminalWindow,
} from "./terminal-tab-titles.js";

export type TitledRow = {
  sessionId: string;
  title: string | null;
  nameSource?: string | null;
};

export function applyObservedTabTitles<T extends TitledRow>(input: {
  sessions: T[];
  windows: TerminalWindow[];
  persisted: Record<string, string>;
  previous?: TabTitleState;
}): {
  sessions: T[];
  persisted: Record<string, string>;
  working: Record<string, TerminalWorkPhase>;
  state: TabTitleState;
} {
  const observed = observeTerminalTabTitles({
    windows: input.windows,
    sessions: input.sessions
      .filter((row) => row.nameSource !== "custom-title")
      .map((row) => ({
        sessionId: row.sessionId,
        generatedTitle: row.title ?? "",
      })),
    previous: input.previous,
  });
  const persisted = { ...input.persisted };
  for (const [sessionId, title] of Object.entries(observed.titles)) {
    persisted[sessionId] = title;
  }
  const sessions = input.sessions.map((row) => {
    const manual =
      row.nameSource === "custom-title" ? row.title : persisted[row.sessionId];
    const resolved = resolveSessionDisplayTitle({
      manualTitle: manual,
      tabTitle: observed.titles[row.sessionId],
      generatedTitle: row.title,
      fallback: row.sessionId,
    });
    if (resolved.title === row.title) return row;
    return {
      ...row,
      title: resolved.title,
      ...(row.nameSource !== undefined
        ? { nameSource: row.nameSource === "custom-title" ? "custom-title" : row.nameSource }
        : {}),
    };
  });
  return {
    sessions,
    persisted,
    working: observed.working,
    state: observed.state,
  };
}
