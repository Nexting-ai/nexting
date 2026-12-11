// Daemon-side map of sessionId → manual tab-title override. Sources of truth:
// rename acks (immediate) and the native jsonl scan behind every snapshot
// (restart/reconnect repair). Term routing stays with the owners of each term
// registry: the hub routes shim terms by their reg-frame sessionId
// (sendTitleForSession + pendingTitleFor on reg), and bridge.ts applies to
// the hub-less mirror term directly — both via the injected applyToSession.

export type TabTitleSync = {
  applyRename: (sessionId: string, title: string) => void;
  rebuildFromSessions: (
    sessions: Array<{
      sessionId: string;
      title?: string | null;
      nameSource?: string | null;
    }>,
  ) => void;
  overrideFor: (sessionId: string) => string | undefined;
};

const DEFAULT_CAP = 500;

export function createTabTitleSync(deps: {
  applyToSession: (sessionId: string, title: string) => void;
  cap?: number;
}): TabTitleSync {
  const cap = deps.cap ?? DEFAULT_CAP;
  const overrides = new Map<string, string>(); // insertion order = LRU order

  const setOverride = (sessionId: string, title: string) => {
    overrides.delete(sessionId);
    overrides.set(sessionId, title);
    while (overrides.size > cap) {
      const oldest = overrides.keys().next().value;
      if (oldest === undefined) break;
      overrides.delete(oldest);
    }
  };

  return {
    applyRename(sessionId, title) {
      setOverride(sessionId, title);
      deps.applyToSession(sessionId, title);
    },
    rebuildFromSessions(sessions) {
      for (const s of sessions) {
        if (s.nameSource !== "custom-title" || !s.title) continue;
        if (overrides.get(s.sessionId) === s.title) continue;
        setOverride(s.sessionId, s.title);
        deps.applyToSession(s.sessionId, s.title);
      }
    },
    overrideFor(sessionId) {
      return overrides.get(sessionId);
    },
  };
}
