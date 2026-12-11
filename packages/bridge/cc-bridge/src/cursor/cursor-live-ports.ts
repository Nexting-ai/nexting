import { bridgeStateDir } from "../bridge-profile.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  CursorDesktopHistoryCursor,
  CursorDesktopHistoryPage,
} from "./cursor-desktop-transcript.js";

export function cursorHistoryRefreshCanRun(input: {
  runtimeKind: string;
  status: string;
  /** The computer's own event journal answers this read (self-hosted). */
  journal?: boolean;
}): boolean {
  if (input.runtimeKind === "desktop" || input.journal === true) return true;
  return input.status === "idle";
}

export function cursorFollowShouldReset(hasCursor: boolean): boolean {
  return !hasCursor;
}

/** A later follow-poll failure must not look like "this paper has no history"
 * after a successful snapshot already reached the phone. */
export function cursorFollowPollErrorPage(
  hadSuccessfulPage: boolean,
): CursorDesktopHistoryPage | undefined {
  if (hadSuccessfulPage) return undefined;
  return {
    inode: "0:0",
    nextOffset: 0,
    reset: false,
    eof: true,
    events: [],
    historyError: true,
  };
}

export type CursorDesktopLiveTrigger = "follow" | "refresh";

export function cursorDesktopFollowStartCursor(input: {
  trigger: CursorDesktopLiveTrigger;
  stored?: CursorDesktopHistoryCursor;
  fileEnd?: CursorDesktopHistoryCursor;
  /** Refresh opens this paper's window, not byte 0 of the jsonl. */
  openWindow?: CursorDesktopHistoryCursor;
}): CursorDesktopHistoryCursor | undefined {
  if (input.trigger === "refresh") return input.openWindow;
  if (input.stored) return input.stored;
  return input.fileEnd;
}

export function cursorDesktopFileEndCursor(
  file: string,
): CursorDesktopHistoryCursor | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return undefined;
    return { inode: `${stat.dev}:${stat.ino}`, offset: stat.size };
  } catch {
    return undefined;
  }
}

export function cursorFollowCursorStorePath(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cursor-follow-cursors.json");
}

export function loadCursorFollowCursorStore(
  file: string,
): Map<string, CursorDesktopHistoryCursor> {
  const out = new Map<string, CursorDesktopHistoryCursor>();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;
    for (const [sessionId, value] of Object.entries(parsed)) {
      if (!sessionId || !value || typeof value !== "object") continue;
      const row = value as { inode?: unknown; offset?: unknown };
      if (typeof row.inode !== "string" || !Number.isSafeInteger(row.offset)) continue;
      if ((row.offset as number) < 0) continue;
      out.set(sessionId, { inode: row.inode, offset: row.offset as number });
    }
  } catch {
    /* missing or corrupt store is a first follow */
  }
  return out;
}

export function saveCursorFollowCursorStore(
  file: string,
  cursors: Map<string, CursorDesktopHistoryCursor>,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const record: Record<string, { inode: string | null; offset: number }> = {};
  for (const [sessionId, cursor] of cursors) {
    if (!sessionId || !cursor.inode) continue;
    record[sessionId] = { inode: cursor.inode, offset: cursor.offset };
  }
  fs.writeFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

export type CursorDesktopFollow = {
  ready?: Promise<void>;
  tick: () => Promise<void>;
  stop: () => void;
  cursor: () => CursorDesktopHistoryCursor;
};

export function followCursorDesktopTranscript(input: {
  readPage: (cursor: CursorDesktopHistoryCursor) => Promise<CursorDesktopHistoryPage>;
  onPage: (page: CursorDesktopHistoryPage) => void;
  watchPath?: string;
  intervalMs?: number;
  initialCursor?: CursorDesktopHistoryCursor;
  onError?: (error: unknown) => void;
}): CursorDesktopFollow {
  let cursor: CursorDesktopHistoryCursor = input.initialCursor ?? {
    inode: null,
    offset: 0,
  };
  let stopped = false;
  let ticking = false;

  const tick = async (): Promise<void> => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      for (let pageIndex = 0; pageIndex < 32; pageIndex += 1) {
        const page = await input.readPage(cursor);
        if (stopped) return;
        cursor = { inode: page.inode, offset: page.nextOffset };
        if (page.reset || page.events.length > 0) input.onPage(page);
        if (page.eof) break;
      }
    } finally {
      ticking = false;
    }
  };

  let watcher: fs.FSWatcher | null = null;
  if (input.watchPath) {
    try {
      watcher = fs.watch(input.watchPath, () => {
        void tick().catch(error => input.onError?.(error));
      });
    } catch {
      /* file may appear on the next poll */
    }
  }
  const timer = setInterval(() => {
    void tick().catch(error => input.onError?.(error));
  }, input.intervalMs ?? 400);
  timer.unref?.();

  return {
    tick,
    stop() {
      stopped = true;
      watcher?.close();
      clearInterval(timer);
    },
    cursor: () => ({ ...cursor }),
  };
}
