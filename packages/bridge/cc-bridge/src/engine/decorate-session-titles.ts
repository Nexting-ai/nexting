import { applyObservedTabTitles, type TitledRow } from "./apply-tab-titles.js";
import type { TerminalWorkPhase } from "./session-display-title.js";
import {
  readSessionTitleBook,
  writeSessionTitleBook,
  type SessionTitleBook,
} from "./session-title-store.js";
import type { TabTitleState, TerminalWindow } from "./terminal-tab-titles.js";

type Engine = keyof SessionTitleBook;

const tabState: Partial<Record<Engine, TabTitleState>> = {};

export function decorateEngineTitles<T extends TitledRow>(
  engine: Engine,
  sessions: T[],
  deps: {
    windows?: TerminalWindow[];
    readBook?: () => SessionTitleBook;
    writeBook?: (book: SessionTitleBook) => void;
  } = {},
): { sessions: T[]; working: Record<string, TerminalWorkPhase> } {
  const book = (deps.readBook ?? readSessionTitleBook)();
  const applied = applyObservedTabTitles({
    sessions,
    // Snapshot refreshes run in unattended workers. Terminal observation must
    // be supplied explicitly so this path never asks macOS for UI automation.
    windows: deps.windows ?? [],
    persisted: book[engine],
    previous: tabState[engine],
  });
  tabState[engine] = applied.state;
  if (JSON.stringify(applied.persisted) !== JSON.stringify(book[engine])) {
    (deps.writeBook ?? writeSessionTitleBook)({
      ...book,
      [engine]: applied.persisted,
    });
  }
  return { sessions: applied.sessions, working: applied.working };
}

export function rememberManualTitle(
  engine: Engine,
  sessionId: string,
  title: string,
  deps: {
    readBook?: () => SessionTitleBook;
    writeBook?: (book: SessionTitleBook) => void;
  } = {},
): void {
  const book = (deps.readBook ?? readSessionTitleBook)();
  (deps.writeBook ?? writeSessionTitleBook)({
    ...book,
    [engine]: { ...book[engine], [sessionId]: title },
  });
}
