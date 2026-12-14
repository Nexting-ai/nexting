import { lstatSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { listFiles, readHead, readText } from "./files.js";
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

// A completed or partial assistant message identifies a model used by that
// session. Never turn this local observation into an account or a quota request.
function openCodeModels(db: DatabaseSync, rows: Row[], modern: boolean) {
  const fields = columns(db, modern ? "session_message" : "message");
  const required = modern ? ["session_id", "data", "type", "seq"] : ["session_id", "data", "time_created"];
  if (!required.every(key => fields.has(key))) return;
  const stmt = db.prepare(modern ? `
    SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.model.providerID') END AS provider,
           CASE WHEN json_valid(data) THEN json_extract(data, '$.model.id') END AS model
      FROM session_message WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC LIMIT 1` : `
    SELECT CASE WHEN json_valid(data) THEN json_extract(data, '$.providerID') END AS provider,
           CASE WHEN json_valid(data) THEN json_extract(data, '$.modelID') END AS model
      FROM message WHERE session_id = ? AND CASE WHEN json_valid(data) THEN json_extract(data, '$.role') = 'assistant' ELSE 1 END
      ORDER BY time_created DESC LIMIT 1`);
  for (const row of rows) {
    if (typeof row.id !== "string") continue;
    const item = stmt.get(row.id);
    if (typeof item?.provider !== "string" || typeof item.model !== "string") continue;
    // Preserve namespaced model ids but discard paths, URLs, and credential-like values.
    const segments = [item.provider, ...item.model.split("/")];
    if (item.provider.length + item.model.length < 150 && segments.every(part =>
      /^[a-zA-Z0-9][\w.-]*(?::[\w.-]+)?$/.test(part) && !/^(?:sk-|gh[pousr]_|eyJ[\w-]+\.)/.test(part))) {
      row.model = segments.join("/");
    }
  }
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
    openCodeModels(db, result.rows, table === "session_v2");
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
  const roles = times && messages.has("role");
  const terminal = roles && messages.has("finish_reason");
  const last = "FROM messages WHERE session_id = s.id ORDER BY timestamp DESC LIMIT 1";
  return page(db.prepare(`SELECT id, started_at, ${projection(fields, ["ended_at", "model", "message_count"])},
    ${times ? `(SELECT timestamp ${last})` : "NULL"} AS last_message,
    ${roles ? `(SELECT role = 'user' ${last})` : "NULL"} AS user_last,
    ${terminal ? `(SELECT role = 'assistant' AND finish_reason = 'stop' ${last})` : "NULL"} AS stopped
    FROM sessions AS s ORDER BY max(started_at, coalesce(last_message, 0), coalesce(ended_at, 0)) DESC, id LIMIT ?`).all(limit + 1), limit);
};

// Hermes records a definitive provider rejection after exhausting fallbacks,
// then persists the failed user message. Inspect only bounded header metadata.
// A later turn, a retryable error or a different session must stay unknown.
async function hermesFailures(root: string, rows: Row[]) {
  const pending = new Map(rows.filter(row => row.user_last === 1 && row.message_count === 1 &&
    typeof row.id === "string" && !ms(row.ended_at)).map(row => [row.id, row]));
  if (!pending.size) return;
  const dump = /^request_dump_([\w.-]{1,200})_\d{8}_\d{6}_\d{6}\.json$/;
  const { files } = await listFiles(path.join(root, "sessions"), {
    depth: 0, limit: 128, match: name => pending.has(dump.exec(name)?.[1]),
  });
  for (const { file, modifiedAt } of files) {
    const id = dump.exec(path.basename(file))?.[1];
    const row = pending.get(id);
    if (!row) continue;
    pending.delete(id);
    const head = await readHead(file, 512).catch(() => "");
    const header = /^\s*\{\s*"timestamp"\s*:\s*"([\dT:Z.+-]+)"\s*,\s*"session_id"\s*:\s*"([\w.-]+)"\s*,\s*"reason"\s*:\s*"non_retryable_client_error"\s*,\s*"request"\s*:/.exec(head);
    if (!header || header[2] !== id) continue;
    const failedAt = Date.parse(header[1]);
    // Native timestamps are local wall time. File and message timestamps are
    // epoch-based and guard against timezone changes or stale copies.
    if (Number.isFinite(failedAt) && failedAt >= ms(row.started_at) * 1000 &&
        Math.abs(modifiedAt - failedAt) <= 1000 && Math.abs(ms(row.last_message) * 1000 - failedAt) <= 1000) {
      row.stopped = 1;
    }
  }
}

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
      if (engine === "hermes") await hermesFailures(path.dirname(file), batch.rows);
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
