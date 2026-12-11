import {
  classifyTerminalWorkPhase,
  isTransientTerminalTitle,
  sanitizeTerminalTitle,
  sessionTitlesMatch,
  type TerminalWorkPhase,
} from "./session-display-title.js";

export type TerminalWindow = {
  id: string;
  title: string;
};

export type TitledSession = {
  sessionId: string;
  generatedTitle: string;
};

export type TabTitleState = {
  windows: Record<string, { sessionId?: string; title: string }>;
};

export type TabTitleObservation = {
  titles: Record<string, string>;
  working: Record<string, TerminalWorkPhase>;
  state: TabTitleState;
};

function titlesMatch(a: string, b: string): boolean {
  return sessionTitlesMatch(a, b);
}

export function observeTerminalTabTitles(input: {
  windows: TerminalWindow[];
  sessions: TitledSession[];
  previous?: TabTitleState;
}): TabTitleObservation {
  const titles: Record<string, string> = {};
  const working: Record<string, TerminalWorkPhase> = {};
  const state: TabTitleState = { windows: {} };
  const previous = input.previous?.windows ?? {};
  const matchedSessionIds = new Set<string>();
  const unmatchedWindows: TerminalWindow[] = [];

  for (const window of input.windows) {
    const title = sanitizeTerminalTitle(window.title);
    const prior = previous[window.id];
    state.windows[window.id] = { title, sessionId: prior?.sessionId };
    const phase = classifyTerminalWorkPhase(window.title);
    if (phase && prior?.sessionId) {
      working[prior.sessionId] = phase;
      matchedSessionIds.add(prior.sessionId);
      state.windows[window.id].sessionId = prior.sessionId;
      continue;
    }

    if (prior?.sessionId && title && !isTransientTerminalTitle(title)) {
      const session = input.sessions.find((row) => row.sessionId === prior.sessionId);
      if (session && !titlesMatch(title, session.generatedTitle)) {
        titles[prior.sessionId] = title;
        matchedSessionIds.add(prior.sessionId);
        state.windows[window.id].sessionId = prior.sessionId;
        continue;
      }
    }

    const generatedHit = input.sessions.find(
      (row) =>
        !matchedSessionIds.has(row.sessionId) &&
        titlesMatch(title, row.generatedTitle),
    );
    if (generatedHit) {
      matchedSessionIds.add(generatedHit.sessionId);
      state.windows[window.id].sessionId = generatedHit.sessionId;
      continue;
    }

    if (title && !isTransientTerminalTitle(title)) unmatchedWindows.push(window);
  }

  const unmatchedSessions = input.sessions.filter(
    (row) => !matchedSessionIds.has(row.sessionId),
  );
  if (unmatchedWindows.length === 1 && unmatchedSessions.length === 1) {
    const sessionId = unmatchedSessions[0].sessionId;
    const title = sanitizeTerminalTitle(unmatchedWindows[0].title);
    titles[sessionId] = title;
    state.windows[unmatchedWindows[0].id] = { title, sessionId };
  }

  const leftover = unmatchedSessions.filter((row) => !working[row.sessionId]);
  const workingWindows = input.windows.filter((window) => {
    const bound = state.windows[window.id]?.sessionId;
    return classifyTerminalWorkPhase(window.title) && !bound;
  });
  if (workingWindows.length === 1 && leftover.length === 1) {
    const sessionId = leftover[0].sessionId;
    const phase = classifyTerminalWorkPhase(workingWindows[0].title);
    if (phase) {
      working[sessionId] = phase;
      state.windows[workingWindows[0].id] = {
        title: sanitizeTerminalTitle(workingWindows[0].title),
        sessionId,
      };
    }
  }

  return { titles, working, state };
}
