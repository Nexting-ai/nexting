import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { readCodexSession } from "../src/native/codex.js";
import { runHarnessCli } from "../src/cli.js";
import { ACTIVE_EVIDENCE_MS, observeSessions } from "../src/observe/index.js";
import { listFiles, readTail, readText } from "../src/observe/files.js";
import { SCHEDULER_ENGINES } from "../src/portable/engines.js";

const now = Date.now();
const id = "01900000-0000-4000-8000-000000000001";
const session = ".codex/sessions/2026/01/01/rollout-" + id + ".jsonl";
const meta = { type: "session_meta", payload: { id, cwd: "/project" }, timestamp: now };
const event = (type: string, timestamp = now, turn_id = "one") => ({ type: "event_msg", timestamp, payload: { type, turn_id } });
let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "observe-test-")); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
function write(relative: string, ...rows: unknown[]) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n"));
  return file;
}
const observe = async (engine: "codex" | "cc" = "codex") =>
  (await observeSessions({ engine, home, now, env: {} })).engines[0];

it("keeps the child identity across copied parent history, including approval and completion", async () => {
  const parent = { ...meta, payload: { id: "parent", cwd: "/private" } };
  const file = write(session, { ...meta, payload: { ...meta.payload, parent_thread_id: "parent" } }, parent, event("task_started"), event("request_user_input"));
  expect((await observe()).sessions).toMatchObject([{ sessionId: id, parentSessionId: "parent", state: "waiting_user", workspaceDir: "/project" }]);
  fs.appendFileSync(file, "\n" + JSON.stringify({ type: "response_item", timestamp: now, payload: { type: "function_call" } }));
  expect((await observe()).sessions[0].state).toBe("working");
  fs.appendFileSync(file, "\n" + JSON.stringify(event("task_complete", now, "older")));
  expect((await observe()).sessions[0].state).toBe("working");
  fs.appendFileSync(file, "\n" + JSON.stringify(event("turn_aborted")));
  expect((await observe()).sessions[0].state).toBe("idle");
  expect((await readCodexSession(file, { computerId: "local" })).seed).toMatchObject({ sessionId: id, workspaceDir: "/project" });
  expect((await observeSessions({ home, env: {}, engine: "codex", activeOnly: true })).engines[0])
    .toMatchObject({ sessions: [], counts: { idle: 1, working: 0 } });
});

it("does not convert old starts or damaged tails into current work", async () => {
  write(session, meta, event("task_started", now - ACTIVE_EVIDENCE_MS - 1));
  expect((await observe()).sessions[0]).toMatchObject({ state: "unknown", stale: true });
  write(session, meta, event("task_started"), '{"type":');
  expect(await observe()).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
  write(".claude/projects/a/" + id + ".jsonl", { type: "api-request", timestamp: now }, "{");
  expect(await observe("cc")).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
});

it("merges live Claude status and transcript metadata, without conversation content", async () => {
  write(".claude/projects/a/" + id + ".jsonl", { type: "assistant", timestamp: now - 500, cwd: "/demo",
    message: { model: "example", usage: { input_tokens: 17 }, stop_reason: "tool_use", content: "private-sample" } });
  write(".claude/sessions/" + process.pid + ".json", { sessionId: id, pid: process.pid, updatedAt: now, status: "idle" });
  const result = await observe("cc");
  expect(result.sessions).toMatchObject([{ state: "idle", evidence: "runtime", contextTokens: 17, model: "example", workspaceDir: "/demo" }]);
  expect(JSON.stringify(result)).not.toContain("private-sample");
});

it("preserves unknown and test filtering across all engines, rejecting relative profiles", async () => {
  const empty = await observeSessions({ home, env: {} });
  expect(empty.engines.map(r => r.engine)).toEqual(SCHEDULER_ENGINES);
  expect(empty.engines.every(r => r.issue === "not_found" && !r.sessions.length)).toBe(true);
  write(session, meta, event("task_started"));
  write(".nexting-harness/test-sessions.json", { sessionIds: [id] });
  expect((await observe()).sessions).toEqual([]);
  const bad = await observeSessions({ home, env: { CODEX_HOME: "./project" }, engine: "codex" });
  expect(bad.engines[0].issue).toBe("unreadable");
  await expect(observeSessions({ home, limit: 0 })).rejects.toThrow("invalid_limit");
});

it("offers bounded CLI observations without returning the raw prompt", async () => {
  write(session, meta, event("task_started"), { type: "event_msg", timestamp: now, payload: { type: "user_message", message: "private-sample" } });
  const lines: string[] = [];
  expect(await runHarnessCli(["observe", "--engine", "codex", "--json"], { HOME: home }, line => lines.push(line))).toBe(0);
  expect(JSON.parse(lines[0]).engines).toMatchObject([{ engine: "codex", sessions: [{ state: "working" }] }]);
  expect(lines[0]).not.toContain("private-sample");
  expect(await runHarnessCli(["observe", "--limit", "51"], { HOME: home }, () => {}, () => {})).toBe(2);
});

it("reads exact tail boundaries and rejects oversized files", async () => {
  const file = write("record", "old\nstart\n");
  expect(await readTail(file, 6)).toBe("start\n");
  await expect(readText(file, 5)).rejects.toThrow("oversize");
  expect((await listFiles(home, { depth: 0, match: () => true, limit: 1 })).files).toHaveLength(1);
});

it.skipIf(process.platform === "win32")("does not follow symlinks to other journals", async () => {
  const file = write("record", "sample");
  const link = path.join(home, "link");
  fs.symlinkSync(file, link);
  await expect(readText(link)).rejects.toThrow("not_regular");
  expect((await listFiles(home, { depth: 0, match: () => true, limit: 10 })).files.map(f => f.file)).toEqual([file]);
});
