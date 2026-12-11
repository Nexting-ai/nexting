import { bridgeStateDir } from "./bridge-profile.js";
/**
 * Phone-created Codex threads live in the managed app-server's own state DB
 * (`~/.nexting/codex-home/state_5.sqlite`), not in `~/.codex/state_5.sqlite`.
 * The sidebar `thread/list` reads the real Desktop catalog, so a thread minted
 * from the phone is invisible there until Codex App rescans rollouts. Without
 * this ledger the thread appears only as a cwd-less "running" overlay row
 * (grouped under 无项目目录) and vanishes from the snapshot the moment its
 * first turn goes idle — Cloud then forgets which computer owns it and the next
 * phone send fails with `bridge_offline`.
 *
 * The ledger remembers `{ threadId → cwd, createdAt, title? }` for threads
 * whose `system_init` the bridge itself emitted, and the snapshot merges those
 * rows (real cwd, origin=bridge) until the official catalog carries them.
 * Threads minted before the ledger existed are backfilled once at bridge start
 * from the managed state DB (`thread_source='user'` only — probes and subagent
 * spawns never reach the picker).
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodeProjectDir } from "./discovery.js";
import { pickThreadTitle } from "./codex-thread-source.js";
import type { SessionInfo, TitleSource } from "./types.js";

export type ManagedThreadRecord = {
  cwd: string;
  createdAt: string;
  title?: string | null;
  nameSource?: TitleSource | null;
};
export type ManagedThreadLedger = Record<string, ManagedThreadRecord>;

/** Newest entries kept; the official catalog takes over long before this. */
export const MANAGED_THREAD_LEDGER_LIMIT = 200;
/** Newest managed-home threads consulted for phone-activity recency. */
export const MANAGED_RECENCY_LIMIT = 200;

export function managedThreadLedgerPath(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "codex-managed-threads.json");
}

export function readManagedThreadLedger(
  filePath = managedThreadLedgerPath(),
): ManagedThreadLedger {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return sanitizeLedger(raw);
  } catch {
    return {};
  }
}

export function writeManagedThreadLedger(
  ledger: ManagedThreadLedger,
  filePath = managedThreadLedgerPath(),
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(ledger, null, 2), { mode: 0o600 });
}

function sanitizeLedger(raw: unknown): ManagedThreadLedger {
  if (!raw || typeof raw !== "object") return {};
  const out: ManagedThreadLedger = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!id.trim() || !value || typeof value !== "object") continue;
    const rec = value as Record<string, unknown>;
    const cwd = typeof rec.cwd === "string" ? rec.cwd.trim() : "";
    const createdAt =
      typeof rec.createdAt === "string" ? rec.createdAt.trim() : "";
    if (!cwd || !createdAt) continue;
    const title = typeof rec.title === "string" ? rec.title : null;
    const nameSource =
      rec.nameSource === "app-title" || rec.nameSource === "preview"
        ? rec.nameSource
        : null;
    out[id] = {
      cwd,
      createdAt,
      ...(title ? { title, nameSource } : {}),
    };
  }
  return out;
}

/** Pull `{ session_id, cwd }` out of a bridge `cc_event/system_init` frame.
 * Returns null for anything else (other kinds, sessionId "new" placeholder
 * without a real id, missing cwd). */
/** Internal machinery cwds never belong in the picker: tmp scratch and
 * Agent Control canary workspaces (`~/.local/state/nexting/…`). */
export function isPickerVisibleManagedCwd(cwd: string): boolean {
  return !(
    cwd.startsWith("/tmp/") ||
    cwd.startsWith("/private/tmp/") ||
    cwd.includes("/.local/state/nexting/")
  );
}

export function managedThreadFromSystemInit(
  frame: unknown,
): { threadId: string; cwd: string } | null {
  if (!frame || typeof frame !== "object") return null;
  const f = frame as Record<string, unknown>;
  if (f.type !== "cc_event" || f.kind !== "system_init") return null;
  const payload = f.payload;
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const threadId =
    typeof p.session_id === "string" ? p.session_id.trim() : "";
  const cwd = typeof p.cwd === "string" ? p.cwd.trim() : "";
  if (!threadId || threadId === "new" || !cwd) return null;
  if (!isPickerVisibleManagedCwd(cwd)) return null;
  return { threadId, cwd };
}

/** Insert or refresh one record; drops the oldest beyond the cap. Returns the
 * new ledger (never mutates the input) or the same reference when nothing
 * changed, so callers can skip the disk write. */
export function rememberManagedThread(
  ledger: ManagedThreadLedger,
  threadId: string,
  cwd: string,
  nowIso = new Date().toISOString(),
  title: string | null = null,
  nameSource: TitleSource | null = null,
): ManagedThreadLedger {
  const existing = ledger[threadId];
  const mergedTitle = title ?? existing?.title ?? null;
  const mergedNameSource =
    title !== null ? nameSource : (existing?.nameSource ?? null);
  if (
    existing &&
    existing.cwd === cwd &&
    (existing.title ?? null) === mergedTitle
  ) {
    return ledger;
  }
  const next: ManagedThreadLedger = {
    ...ledger,
    [threadId]: {
      cwd,
      createdAt: existing?.createdAt ?? nowIso,
      ...(mergedTitle
        ? { title: mergedTitle, nameSource: mergedNameSource }
        : {}),
    },
  };
  const ids = Object.keys(next);
  if (ids.length <= MANAGED_THREAD_LEDGER_LIMIT) return next;
  ids
    .sort((a, b) => next[a].createdAt.localeCompare(next[b].createdAt))
    .slice(0, ids.length - MANAGED_THREAD_LEDGER_LIMIT)
    .forEach((id) => delete next[id]);
  return next;
}

/** Ids the official catalog already lists can leave the ledger. */
export function pruneListedManagedThreads(
  ledger: ManagedThreadLedger,
  listed: Iterable<string>,
): ManagedThreadLedger {
  const have = new Set([...listed].map((id) => id.toLowerCase()));
  let changed = false;
  const next: ManagedThreadLedger = {};
  for (const [id, rec] of Object.entries(ledger)) {
    if (have.has(id.toLowerCase())) {
      changed = true;
      continue;
    }
    next[id] = rec;
  }
  return changed ? next : ledger;
}

/** Idle sidebar row for a ledger thread the catalog does not carry yet. */
export function managedThreadSessionInfo(
  threadId: string,
  rec: ManagedThreadRecord,
  status: SessionInfo["status"] = "idle",
): SessionInfo {
  return {
    sessionId: threadId,
    projectPath: encodeProjectDir(rec.cwd),
    cwd: rec.cwd,
    status,
    source: "codex",
    title: rec.title ?? null,
    nameSource: rec.nameSource ?? null,
    summary: null,
    lastActiveAt: rec.createdAt,
    firstMessageAt: rec.createdAt,
    lastAgentMessageAt: null,
    recentMessages: [],
    totalMessages: 0,
    origin: "bridge",
    recencyAt: rec.createdAt,
  };
}

/** Insert missing ledger threads by recency without reordering official rows.
 * Rows already present (any case) are left to the catalog; the caller prunes
 * those from the ledger. */
export function mergeManagedThreads<T extends {
  sessionId: string;
  recencyAt?: string | null;
  lastActiveAt?: string | null;
  archived?: boolean;
}>(
  sessions: T[],
  ledger: ManagedThreadLedger,
  makeRow: (threadId: string, rec: ManagedThreadRecord) => T,
): T[] {
  const have = new Set(sessions.map((s) => s.sessionId.toLowerCase()));
  const extra = Object.entries(ledger)
    .filter(([id]) => !have.has(id.toLowerCase()))
    .sort(([, a], [, b]) => b.createdAt.localeCompare(a.createdAt))
    .map(([id, rec]) => makeRow(id, rec));
  if (extra.length === 0) return sessions;
  const result: T[] = [];
  const timestamp = (row: T): number => {
    const parsed = Date.parse(row.recencyAt ?? row.lastActiveAt ?? "");
    return Number.isFinite(parsed) ? parsed : -Infinity;
  };
  let next = 0;
  for (const session of sessions) {
    while (
      next < extra.length &&
      (session.archived === true || timestamp(extra[next]) > timestamp(session))
    ) {
      result.push(extra[next++]);
    }
    result.push(session);
  }
  return [...result, ...extra.slice(next)];
}

/** One managed state-DB row worth listing: phone-minted threads are
 * `thread_source='user'`; probes (PONG-canary) and subagent spawns carry
 * NULL / subagent markers and stay out, as do throwaway tmp cwds. */
const MANAGED_BACKFILL_SQL = `
  SELECT id, cwd, name, preview, created_at FROM threads
  WHERE thread_source = 'user'
    AND cwd NOT LIKE '/tmp/%'
    AND cwd NOT LIKE '/private/tmp%'
    AND cwd NOT LIKE '%/.local/state/nexting/%'
  ORDER BY created_at DESC
  LIMIT ${MANAGED_THREAD_LEDGER_LIMIT}
`;

export function parseManagedStateDbThreads(jsonText: string): {
  id: string;
  cwd: string;
  createdAt: string;
  title: string | null;
  nameSource: TitleSource | null;
}[] {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: ReturnType<typeof parseManagedStateDbThreads> = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const cwd = typeof r.cwd === "string" ? r.cwd.trim() : "";
    const createdSec =
      typeof r.created_at === "number" && Number.isFinite(r.created_at)
        ? r.created_at
        : NaN;
    if (!id || !cwd || !Number.isFinite(createdSec)) continue;
    const { title, nameSource } = pickThreadTitle(
      {
        name: typeof r.name === "string" ? r.name : null,
        preview: typeof r.preview === "string" ? r.preview : null,
      },
      undefined,
    );
    out.push({
      id,
      cwd,
      createdAt: new Date(createdSec * 1000).toISOString(),
      title,
      nameSource,
    });
  }
  return out;
}

/** Read phone-minted threads straight from the managed app-server's own
 * state DB (read-only, WAL-safe) so threads minted BEFORE the ledger existed
 * get listed too. Returns [] when the DB or sqlite3 is unavailable. */
export async function readManagedStateDbThreads(
  dbPath: string,
): Promise<ReturnType<typeof parseManagedStateDbThreads>> {
  const stdout = await queryManagedStateDb(dbPath, MANAGED_BACKFILL_SQL);
  return stdout === null ? [] : parseManagedStateDbThreads(stdout);
}

/** stdout, or the failure's stderr text (for busy/locked detection). */
type SqliteResult = { ok: true; stdout: string } | { ok: false; stderr: string };
type SqliteExec = (args: string[]) => Promise<SqliteResult>;

const execSqlite: SqliteExec = (args) =>
  new Promise((resolve) => {
    execFile(
      "/usr/bin/sqlite3",
      args,
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve(error ? { ok: false, stderr: String(stderr ?? error.message) } : { ok: true, stdout }),
    );
  });

/** `file:` URI for SQLite's `immutable=1` open. Each path segment is
 * percent-encoded so `?`, `#` or spaces in a home path stay part of the name. */
export function sqliteImmutableUri(dbPath: string): string {
  const encoded = dbPath.split("/").map(encodeURIComponent).join("/");
  return `file:${encoded}?immutable=1`;
}

const SQLITE_BUSY_RE = /database is locked|database is busy|SQLITE_BUSY/i;
const SQLITE_BUSY_RETRIES = 2;

/** Read-only JSON query against the managed app-server's own state DB. This
 * never touches `~/.codex` and never writes. A busy/locked database waits
 * (`.timeout`) and retries with backoff. Only when the WAL `-shm` file is
 * absent — no process holds the database, so its last close checkpointed the
 * WAL — and `-readonly` therefore cannot open it, the same file is read with
 * `immutable=1`; with a live `-shm` an immutable read could miss committed
 * WAL frames, so it is never used. Returns null when unreadable. */
export async function queryManagedStateDb(
  dbPath: string,
  sql: string,
  exec: SqliteExec = execSqlite,
  shmExists: (file: string) => boolean = (file) => fs.existsSync(file),
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<string | null> {
  for (let attempt = 0; ; attempt += 1) {
    const direct = await exec(["-readonly", "-json", "-cmd", ".timeout 2000", dbPath, sql]);
    if (direct.ok) return direct.stdout;
    if (SQLITE_BUSY_RE.test(direct.stderr)) {
      if (attempt >= SQLITE_BUSY_RETRIES) return null;
      await sleep(250 * (attempt + 1));
      continue;
    }
    if (shmExists(`${dbPath}-shm`)) return null;
    const immutable = await exec(["-readonly", "-json", sqliteImmutableUri(dbPath), sql]);
    return immutable.ok ? immutable.stdout : null;
  }
}

/** Most recent phone-driven activity recorded by the managed app-server, in
 * unix seconds keyed by lowercase thread id. Phone turns run in this isolated
 * home, so the Desktop catalog's own `recency_at` never sees them; the sidebar
 * merges this read-only signal so phone activity still counts as activity. */
const MANAGED_RECENCY_SQL = `
  SELECT id, cwd, recency_at AS recency FROM threads
  WHERE archived = 0 AND thread_source = 'user' AND recency_at > 0
  ORDER BY recency_at DESC
  LIMIT ${MANAGED_RECENCY_LIMIT}
`;
const MANAGED_RECENCY_FALLBACK_SQL = `
  SELECT id, cwd, updated_at AS recency FROM threads
  WHERE archived = 0 AND thread_source = 'user' AND updated_at > 0
  ORDER BY updated_at DESC
  LIMIT ${MANAGED_RECENCY_LIMIT}
`;

export type ManagedRecency = Map<string, { recencyAt: number; cwd: string }>;

export function parseManagedRecencyRows(jsonText: string): ManagedRecency {
  const out: ManagedRecency = new Map();
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch {
    return out;
  }
  if (!Array.isArray(raw)) return out;
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim().toLowerCase() : "";
    const recency = typeof r.recency === "number" ? r.recency : NaN;
    if (!id || !Number.isFinite(recency) || recency <= 0) continue;
    // Codex stores seconds; tolerate a future millisecond column.
    const recencyAt = recency > 100_000_000_000 ? Math.floor(recency / 1000) : recency;
    const cwd = typeof r.cwd === "string" ? r.cwd.trim() : "";
    const existing = out.get(id);
    if (!existing || existing.recencyAt < recencyAt) out.set(id, { recencyAt, cwd });
  }
  return out;
}

export async function readManagedRecency(
  dbPath: string,
  exec?: SqliteExec,
  shmExists?: (file: string) => boolean,
): Promise<ManagedRecency> {
  const primary = await queryManagedStateDb(dbPath, MANAGED_RECENCY_SQL, exec, shmExists);
  if (primary !== null) return parseManagedRecencyRows(primary);
  // Older Codex schemas predate recency_at; updated_at is the closest signal.
  const fallback = await queryManagedStateDb(dbPath, MANAGED_RECENCY_FALLBACK_SQL, exec, shmExists);
  return fallback === null ? new Map() : parseManagedRecencyRows(fallback);
}
