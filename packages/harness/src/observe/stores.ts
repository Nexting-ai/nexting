import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { listFiles, readText } from "./files.js";
import type { Observation, ObservationSource, ObserveOptions } from "./types.js";

type Engine = "opencode" | "hermes" | "openclaw" | "antigravity";
type Row = Record<string, unknown>;
type Batch = { rows: Row[]; truncated?: boolean };
type ReadStore = (db: DatabaseSync, limit: number) => Batch | undefined;

function page(rows: Row[], limit: number): Batch {
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

const root = (setting: string | undefined, fallback: string) =>
  setting && path.isAbsolute(setting) ? setting : fallback;
const ms = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

async function filesFor(engine: Engine, { home, env }: ObserveOptions) {
  switch (engine) {
    case "opencode":
      return listFiles(path.join(root(env.XDG_DATA_HOME, path.join(home, ".local", "share")), "opencode"), {
        depth: 0, match: name => /^opencode(?:-[a-zA-Z0-9._-]+)?\.db$/.test(name), limit: 8,
      });
    case "hermes":
      return listFiles(root(env.HERMES_HOME, path.join(home, ".hermes")), {
        depth: 0, match: name => name === "state.db", limit: 1,
      });
    case "openclaw":
      return listFiles(path.join(root(env.OPENCLAW_STATE_DIR, path.join(root(env.OPENCLAW_HOME, home), ".openclaw")), "agents"), {
        depth: 2, descend: (name, depth) => depth === 0 || name === "sessions",
        match: name => name === "sessions.json", limit: 32,
      });
    case "antigravity":
      return listFiles(path.join(home, ".gemini"), {
        depth: 1, descend: name => name === "antigravity" || name === "antigravity-cli",
        match: name => name === "conversation_summaries.db", limit: 3,
      });
  }
}

// Inspect physical tables only, never views. All SQL identifiers below are fixed
// literals from this file. Unknown columns, including transcript bodies, stay in SQLite.
function columns(db: DatabaseSync, table: string): Set<string> {
  if (!db.prepare("SELECT 1 FROM pragma_table_list WHERE schema='main' AND type='table' AND name=?").get(table)) return new Set();
  return new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(row => String(row.name)));
}

function projection(fields: Set<string>, optional: string[]) {
  return optional.map(key => fields.has(key) ? key : `NULL AS ${key}`).join(", ");
}

const openCode: ReadStore = (db, limit) => {
  // An upgrade can leave both generations in the same database.
  let batch: Batch | undefined;
  for (const table of ["session_v2", "session"]) {
    const fields = columns(db, table);
    if (!fields.has("id") || !fields.has("time_updated")) continue;
    batch ??= { rows: [] };
    const extra = projection(fields, ["directory", "time_busy", "time_idle", "time_suspended"]);
    const where = fields.has("time_archived") ? "WHERE time_archived IS NULL" : "";
    const result = page(db.prepare(`SELECT id, time_updated, ${extra} FROM ${table} ${where}
      ORDER BY time_updated DESC, id LIMIT ?`).all(limit + 1), limit);
    batch.rows.push(...result.rows);
    if (result.truncated) batch.truncated = true;
  }
  return batch;
};

const hermes: ReadStore = (db, limit) => {
  const fields = columns(db, "sessions");
  if (!fields.has("id") || !fields.has("started_at")) return;
  const messages = columns(db, "messages");
  const times = messages.has("timestamp") && messages.has("session_id");
  const terminal = times && messages.has("role") && messages.has("finish_reason");
  const last = "FROM messages WHERE session_id = s.id ORDER BY timestamp DESC LIMIT 1";
  return page(db.prepare(`SELECT id, started_at, ${projection(fields, ["ended_at", "model"])},
    ${times ? `(SELECT timestamp ${last})` : "NULL"} AS last_message,
    ${terminal ? `(SELECT role = 'assistant' AND finish_reason = 'stop' ${last})` : "NULL"} AS stopped
    FROM sessions AS s ORDER BY max(started_at, coalesce(last_message, 0), coalesce(ended_at, 0)) DESC, id LIMIT ?`).all(limit + 1), limit);
};

const antigravity: ReadStore = (db, limit) => {
  const fields = columns(db, "conversation_summaries");
  if (!fields.has("conversation_id") || !fields.has("last_modified_time")) return;
  const extra = projection(fields, ["status", "not_fully_idle", "killed", "workspace_uris"]);
  return page(db.prepare(`SELECT conversation_id AS id, last_modified_time, ${extra}
    FROM conversation_summaries ORDER BY last_modified_time DESC, conversation_id LIMIT ?`).all(limit + 1), limit);
};

async function readDb(file: string, read: ReadStore, limit: number): Promise<Batch | undefined> {
  const { DatabaseSync } = await import("node:sqlite");
  const before = lstatSync(file);
  if (!before.isFile()) throw new Error("not_regular");
  const wal = lstatSync(file + "-wal", { throwIfNoEntry: false });
  const shm = lstatSync(file + "-shm", { throwIfNoEntry: false });
  if ((wal && !wal.isFile()) || (shm && !shm.isFile())) throw new Error("bad_sidecar");
  // SQLite can create WAL sidecars even on a read-only connection. Avoid
  // creating files for a checkpointed store, but never ignore an active WAL.
  if (wal?.size && !shm) throw new Error("incomplete_wal");
  if (lstatSync(file + "-journal", { throwIfNoEntry: false })?.size) throw new Error("active_rollback");
  const target = wal?.size ? file : pathToFileURL(file).href + "?immutable=1";
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN");
    const rows = read(db, limit);
    if (!wal?.size) {
      // Immutable mode bypasses locking. A concurrent checkpoint or writer
      // invalidates this observation; never return potentially stale work.
      const after = lstatSync(file);
      if (after.ino !== before.ino || after.ctimeMs !== before.ctimeMs ||
          lstatSync(file + "-wal", { throwIfNoEntry: false })?.size ||
          lstatSync(file + "-journal", { throwIfNoEntry: false })?.size) throw new Error("store_changed");
    }
    return rows;
  } finally {
    db.close();
  }
}

async function openClaw(file: string): Promise<Row[]> {
  const contents: unknown = JSON.parse(await readText(file, 8 * 1024 * 1024));
  if (!contents || typeof contents !== "object" || Array.isArray(contents)) throw new Error("bad_index");
  // Never follow sessionFile or expose routing keys, contacts, system prompts or skill snapshots.
  return Object.values(contents).map(value => value && typeof value === "object" ? value as Row : {});
}

function workspace(uris: unknown): string | undefined {
  if (typeof uris !== "string") return;
  try {
    const list: unknown = JSON.parse(uris);
    if (Array.isArray(list) && typeof list[0] === "string" && list[0].startsWith("file:///")) return fileURLToPath(list[0]);
  } catch { /* optional metadata from an older schema */ }
}

function observation(engine: Engine, row: Row): Observation | undefined {
  const sessionId = engine === "openclaw" ? row.sessionId : row.id;
  if (typeof sessionId !== "string" || !/^[\w.:-]{1,200}$/.test(sessionId)) return;
  let state: Observation["state"] = "unknown";
  let lastActivityAt: number;
  let workspaceDir: string | undefined;
  switch (engine) {
    case "opencode": {
      const busy = ms(row.time_busy), idle = ms(row.time_idle);
      lastActivityAt = Math.max(ms(row.time_updated), busy, idle, ms(row.time_suspended));
      if (!ms(row.time_suspended)) {
        // A later title or metadata update cannot refresh stale busy evidence.
        if (busy > idle) { state = "working"; lastActivityAt = busy; }
        else if (idle) state = "idle";
      }
      if (typeof row.directory === "string" && path.isAbsolute(row.directory)) workspaceDir = row.directory;
      break;
    }
    case "hermes":
      // An open session without end time can have been idle for weeks.
      lastActivityAt = Math.round(1000 * Math.max(ms(row.started_at), ms(row.ended_at), ms(row.last_message)));
      if (ms(row.ended_at) && ms(row.ended_at) >= ms(row.last_message)) state = "closed";
      else if (row.stopped === 1) state = "idle";
      break;
    case "openclaw":
      lastActivityAt = Math.max(ms(row.startedAt), ms(row.updatedAt), ms(row.endedAt));
      if (row.status === "running" && row.endedAt == null) state = "working";
      else if (typeof row.status === "string" && ["done", "failed", "timeout", "killed"].includes(row.status)) state = "idle";
      break;
    case "antigravity":
      lastActivityAt = typeof row.last_modified_time === "string"
        ? Date.parse(row.last_modified_time.replace(" ", "T")) : ms(row.last_modified_time);
      if (row.killed === 1) state = "closed";
      else if (row.status === "CASCADE_RUN_STATUS_RUNNING") state = "working";
      else if (row.status === "CASCADE_RUN_STATUS_IDLE" && !row.not_fully_idle) state = "idle";
      workspaceDir = workspace(row.workspace_uris);
      break;
  }
  if (!Number.isSafeInteger(lastActivityAt) || lastActivityAt <= 0 || lastActivityAt > 8.64e15) return;
  return {
    sessionId, state, lastActivityAt, evidence: state === "unknown" ? "record" : "turn",
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(typeof row.model === "string" && /^[\w./:-]{1,150}$/.test(row.model) ? { model: row.model } : {}),
  };
}

export async function observeStores(engine: Engine, options: ObserveOptions): Promise<ObservationSource> {
  const listing = await filesFor(engine, options);
  const sessions = new Map<string, Observation>();
  // One extra row per table proves truncation even if exclusions exhaust the
  // page. Limit the extra work when a run of test sessions masks real work.
  const budget = options.limit + (options.exclude ? Math.max(32, options.limit * 3) : 0);
  let truncated = listing.truncated;
  let issue = listing.issue;
  let read = false;
  for (const { file } of listing.files) {
    try {
      const batch: Batch | undefined = engine === "openclaw" ? { rows: await openClaw(file) }
        : await readDb(file, { opencode: openCode, antigravity, hermes }[engine], budget);
      if (!batch) { issue ??= "unsupported"; continue; }
      if (batch.truncated) truncated = true;
      read = true;
      for (const row of batch.rows) {
        const item = observation(engine, row);
        if (!item) { issue = "partial"; continue; }
        // Antigravity CLI and desktop may mirror a conversation. Prefer a
        // definitive status over a placeholder when their timestamps match.
        const previous = sessions.get(item.sessionId);
        if (!previous || previous.lastActivityAt < item.lastActivityAt ||
          (previous.lastActivityAt === item.lastActivityAt && previous.state === "unknown")) {
          sessions.set(item.sessionId, item);
        }
      }
    } catch { issue = "unreadable"; }
  }
  const ordered = [...sessions.values()].filter(item => !options.exclude?.(item))
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.sessionId.localeCompare(b.sessionId));
  if (!listing.files.length && !listing.truncated) issue ??= "not_found";
  return {
    sessions: ordered.slice(0, options.limit),
    ...(issue ? { issue: read ? "partial" : issue } : {}),
    ...(truncated || ordered.length > options.limit ? { truncated: true } : {}),
  };
}
