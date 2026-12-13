import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test } from "vitest";
import { observeStores } from "../src/observe/stores.js";
import { ACTIVE_EVIDENCE_MS, observeSessions } from "../src/observe/index.js";
import type { ObserveOptions } from "../src/observe/types.js";

let options: ObserveOptions;
beforeEach(() => {
  options = { home: fs.mkdtempSync(path.join(os.tmpdir(), "store test #")), env: {}, now: 1_800_000_000_000, limit: 20 };
});
afterEach(() => { fs.rmSync(options.home, { recursive: true, force: true }); });

function target(relative: string) {
  const file = path.join(options.home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

function database(relative: string, sql: string) {
  const file = target(relative);
  const db = new DatabaseSync(file);
  try { db.exec(sql); }
  finally { db.close(); }
  return file;
}

const openSchema = `CREATE TABLE session_v2(id, directory, time_busy, time_idle, time_updated, time_archived, time_suspended, title)`;
const agySchema = `CREATE TABLE conversation_summaries(conversation_id, last_modified_time, status, not_fully_idle, killed, workspace_uris, preview)`;

test.each(["hermes", "opencode", "openclaw", "antigravity"] as const)("a missing %s store is not an empty or idle roster", async engine => {
  expect(await observeStores(engine, options)).toEqual({ sessions: [], issue: "not_found" });
  expect(fs.readdirSync(options.home)).toEqual([]);
});

test("OpenCode merges generations, reads committed live WAL rows, and excludes archived sessions", async () => {
  const xdg = path.join(options.home, "xdg");
  options.env.XDG_DATA_HOME = xdg;
  const db = new DatabaseSync(target("xdg/opencode/opencode.db"));
  try {
    db.exec(`PRAGMA journal_mode=WAL; ${openSchema};
      CREATE TABLE session(id, time_updated);
      INSERT INTO session VALUES('legacy', 200);
      INSERT INTO session_v2 VALUES('archived', NULL, 50, NULL, 700, 701, NULL, 'private'),
        ('working', NULL, 500, 305, 520, NULL, NULL, 'private'),
        ('suspended', NULL, 410, NULL, 420, NULL, 421, 'private'),
        ('done', NULL, 200, 301, 300, NULL, NULL, 'private');
      BEGIN; INSERT INTO session VALUES('uncommitted', 900);`);
    const result = await observeStores("opencode", options);
    expect(result.sessions.map(r => [r.sessionId, r.state, r.lastActivityAt])).toEqual([
      ["working", "working", 500], ["suspended", "unknown", 421],
      ["done", "idle", 301], ["legacy", "unknown", 200],
    ]);
    expect(JSON.stringify(result)).not.toContain("private");
    db.exec("ROLLBACK");
  } finally { db.close(); }
});

test("updating an OpenCode title cannot revive a stale busy signal", async () => {
  const busyAt = options.now - ACTIVE_EVIDENCE_MS - 1;
  database(".local/share/opencode/opencode.db", `${openSchema};
    INSERT INTO session_v2 VALUES('old',NULL,${busyAt},NULL,${options.now},NULL,NULL,'edited title');`);
  const report = await observeSessions({ ...options, engine: "opencode" });
  expect(report.engines[0].sessions).toMatchObject([
    { sessionId: "old", state: "unknown", stale: true, lastActivityAt: busyAt },
  ]);
});

test("reading a checkpointed WAL store leaves even its sidecars untouched", async () => {
  const file = database(".local/share/opencode/opencode.db", `PRAGMA journal_mode=WAL;
    CREATE TABLE session(id, time_updated); INSERT INTO session VALUES ('a', 234);`);
  const before = fs.readFileSync(file);
  expect((await observeStores("opencode", options)).sessions).toHaveLength(1);
  expect(fs.readFileSync(file)).toEqual(before);
  expect(fs.readdirSync(path.dirname(file))).toEqual(["opencode.db"]);
});

test("a corrupt preview does not mask healthy OpenCode records", async () => {
  const file = database(".local/share/opencode/opencode.db", "CREATE TABLE session(id,time_updated); INSERT INTO session VALUES ('a',1),('b',2);");
  fs.writeFileSync(path.join(path.dirname(file), "opencode-preview.db"), "not a database");
  const result = await observeStores("opencode", { ...options, limit: 1 });
  expect(result).toMatchObject({ sessions: [{ sessionId: "b" }], truncated: true, issue: "partial" });
});

test("Hermes uses seconds and last message time; an absent end time alone does not establish work", async () => {
  options.env.HERMES_HOME = path.join(options.home, "custom");
  database("custom/state.db", `CREATE TABLE sessions(id, started_at, ended_at, title);
    CREATE TABLE messages(session_id, timestamp, role, finish_reason, content);
    INSERT INTO sessions VALUES ('quiet', 2, NULL, 'private'), ('ended', 4, 10, 'private'), ('waiting', 1, NULL, 'private');
    INSERT INTO messages VALUES ('quiet', 12.125, 'assistant', 'stop', 'private'),
      ('waiting', 11, 'assistant', 'stop', 'private'), ('waiting', 14, 'user', NULL, 'private');`);
  const result = await observeStores("hermes", options);
  expect(result.sessions.map(r => [r.sessionId, r.state, r.lastActivityAt])).toEqual([
    ["waiting", "unknown", 14000], ["quiet", "idle", 12125], ["ended", "closed", 10000],
  ]);
  expect(JSON.stringify(result)).not.toContain("private");
});

test("database views and unknown schemas cannot masquerade as native sessions", async () => {
  database(".hermes/state.db", "CREATE VIEW sessions AS SELECT 1 AS started_at, 'fake' AS id");
  expect(await observeStores("hermes", options)).toEqual({ sessions: [], issue: "unsupported" });
});

test("Antigravity combines CLI and desktop summaries by id and date, without counting placeholder updates twice", async () => {
  database(".gemini/antigravity-cli/conversation_summaries.db", `${agySchema};
    INSERT INTO conversation_summaries VALUES
      ('one','2026-06-01 02:00:00.122456+00:00','',0,0,NULL,'private'),
      ('two','2026-06-01 01:00:00+00:00','CASCADE_RUN_STATUS_IDLE',1,0,NULL,'private');`);
  database(".gemini/antigravity/conversation_summaries.db", `${agySchema};
    INSERT INTO conversation_summaries VALUES
      ('one','2026-06-01 02:00:00.122456+00:00','CASCADE_RUN_STATUS_RUNNING',1,0,'["https://example.com/private"]','private'),
      ('three','2026-06-01 03:00:00+00:00','CASCADE_RUN_STATUS_RUNNING',1,1,NULL,'private'),
      ('four','2026-06-01 04:00:00+00:00','CASCADE_RUN_STATUS_IDLE',0,0,NULL,'private');`);
  const result = await observeStores("antigravity", options);
  expect(result.sessions.map(r => [r.sessionId, r.state])).toEqual([
    ["four", "idle"], ["three", "closed"], ["one", "working"], ["two", "unknown"],
  ]);
  expect(result.sessions[2]?.lastActivityAt).toBe(Date.parse("2026-06-01T02:00:00.122Z"));
  expect(JSON.stringify(result)).not.toContain("private");
});

test("OpenClaw reads multiple agents, keeps only the latest status per session, and never echoes route or content", async () => {
  options.env.OPENCLAW_STATE_DIR = path.join(options.home, "custom");
  fs.writeFileSync(target("custom/agents/a/sessions/sessions.json"), JSON.stringify({
    private: { sessionId: "a", startedAt: 800, updatedAt: 810, status: "running", sessionFile: "/private" },
    old: { sessionId: "b", startedAt: 700, status: "running" },
  }));
  fs.writeFileSync(target("custom/agents/b/sessions/sessions.json"), JSON.stringify({
    old: { sessionId: "b", endedAt: 720, status: "done", systemPromptReport: "private" },
    ambiguous: { sessionId: "c", endedAt: 500, status: "running" },
  }));
  const result = await observeStores("openclaw", options);
  expect(result.sessions.map(r => [r.sessionId, r.state])).toEqual([
    ["a", "working"], ["b", "idle"], ["c", "unknown"],
  ]);
  expect(JSON.stringify(result)).not.toContain("private");
  expect(result.issue).toBeUndefined();
});

test("a malformed OpenClaw index and corrupt rows yield partial coverage without fabricated states", async () => {
  fs.writeFileSync(target(".openclaw/agents/a/sessions/sessions.json"), "{");
  fs.writeFileSync(target(".openclaw/agents/b/sessions/sessions.json"), JSON.stringify({
    usable: { sessionId: "x", updatedAt: 1 }, invalid: { sessionId: "no time" }, junk: null,
  }));
  expect(await observeStores("openclaw", options)).toMatchObject({
    sessions: [{ sessionId: "x", state: "unknown", evidence: "record" }], issue: "partial",
  });
});

test("a missing WAL index never causes a stale read or creation of a replacement", async () => {
  const file = database(".hermes/state.db", "CREATE TABLE sessions(id, started_at); INSERT INTO sessions VALUES ('old', 1);");
  fs.writeFileSync(file + "-wal", "unavailable");
  expect(await observeStores("hermes", options)).toEqual({ issue: "unreadable", sessions: [] });
  expect(fs.existsSync(file + "-shm")).toBe(false);
});

test("an active rollback journal prevents dirty reads of a changing store", async () => {
  const file = database(".hermes/state.db", "CREATE TABLE sessions(id, started_at); INSERT INTO sessions VALUES ('old', 1);");
  const writer = new DatabaseSync(file);
  try {
    writer.exec("PRAGMA journal_mode=DELETE; BEGIN; UPDATE sessions SET started_at=2;");
    expect(await observeStores("hermes", options)).toEqual({ issue: "unreadable", sessions: [] });
    writer.exec("ROLLBACK");
    expect((await observeStores("hermes", options)).sessions).toMatchObject([{ sessionId: "old", lastActivityAt: 1000 }]);
  } finally { writer.close(); }
});

test("test sessions are excluded before the per-engine limit; an exhausted scan remains marked truncated", async () => {
  const file = database(".local/share/opencode/opencode.db", `
    CREATE TABLE session(id, time_updated);
    INSERT INTO session VALUES ('real',1);
    WITH RECURSIVE n(x) AS (SELECT 2 UNION ALL SELECT x+1 FROM n WHERE x < 14)
      INSERT INTO session SELECT 'test-' || x, x FROM n;`);
  const filtered = { ...options, limit: 1, exclude: (item: { sessionId: string }) => item.sessionId.startsWith("test-") };
  const result = await observeStores("opencode", filtered);
  expect(result.sessions.map(item => item.sessionId)).toEqual(["real"]);
  expect(result.truncated).toBeUndefined();
  const db = new DatabaseSync(file);
  try {
    db.exec(`WITH RECURSIVE n(x) AS (SELECT 15 UNION ALL SELECT x+1 FROM n WHERE x < 100)
      INSERT INTO session SELECT 'test-' || x, x FROM n`);
  } finally { db.close(); }
  expect(await observeStores("opencode", filtered)).toEqual({ sessions: [], truncated: true });
});
