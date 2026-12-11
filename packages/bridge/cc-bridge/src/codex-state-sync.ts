// Codex sidebar recency nudge — NEUTRALIZED (Option A: isolated CODEX_HOME).
//
// This module used to shell out to `sqlite3 ~/.codex/state_5.sqlite "UPDATE …"`
// to bump a thread's recency so phone-driven sessions floated up the desktop
// Codex sidebar. That was the single most dangerous path in the bridge: a
// concurrent writer on the DESKTOP app's live SQLite database can lock or
// corrupt it. Under the isolated-home design the bridge runs its own Codex
// daemon with CODEX_HOME=~/.nexting/codex-home and its OWN state_5.sqlite, so it
// must NEVER write ~/.codex/state_5.sqlite. The writer is therefore removed and
// `touch()`/the internal `run()` are no-ops.
//
// `buildCodexRecencyTouchSql` is retained (pure, no side effects) so existing
// unit tests still compile and to document the query shape we intentionally no
// longer execute. `createCodexRecencyToucher` is retained as an inert factory so
// any remaining caller keeps type-checking without ever touching sqlite3.

export type CodexRecencyToucher = {
  touch: (threadId: string, atMs?: number) => void;
  stop: () => void;
};

export type CodexRecencyToucherOpts = {
  homedir?: string;
  // Kept for signature compatibility with older call sites/tests; never invoked.
  execFile?: unknown;
  exists?: (p: string) => boolean;
  log?: (line: string) => void;
  retryDelaysMs?: number[];
};

const UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function buildCodexRecencyTouchSql(
  threadId: string,
  atMs: number,
): string | null {
  if (!UUID_RE.test(threadId)) return null;
  if (!Number.isFinite(atMs) || atMs <= 0) return null;
  const id = threadId.toLowerCase();
  const ms = Math.floor(atMs);
  const sec = Math.floor(ms / 1000);
  return [
    "PRAGMA busy_timeout=750;",
    "UPDATE threads",
    "SET",
    "  thread_source = CASE",
    "    WHEN thread_source IS NULL OR thread_source = '' THEN 'user'",
    "    ELSE thread_source",
    "  END,",
    `  recency_at = CASE WHEN recency_at < ${sec} THEN ${sec} ELSE recency_at END,`,
    `  recency_at_ms = CASE WHEN recency_at_ms < ${ms} THEN ${ms} ELSE recency_at_ms END`,
    `WHERE id = '${id}' AND archived = 0;`,
  ].join("\n");
}

/** Inert toucher. Never spawns sqlite3, never touches any state DB. */
export function createCodexRecencyToucher(
  _opts: CodexRecencyToucherOpts = {},
): CodexRecencyToucher {
  return {
    touch() {
      /* no-op: bridge must never write the desktop's ~/.codex/state_5.sqlite */
    },
    stop() {
      /* no-op */
    },
  };
}
