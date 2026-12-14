import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { observeJournals } from "../src/observe/journals.js";
import type { ObserveOptions } from "../src/observe/types.js";

let o: ObserveOptions;
const ts = "2026-01-01T00:00:00.000Z";
const at = Date.parse(ts);

beforeEach(() => {
  o = { home: fs.mkdtempSync(path.join(os.tmpdir(), "observe-journals-")), now: at, env: {}, limit: 10 };
});
afterEach(() => fs.rmSync(o.home, { recursive: true, force: true }));

function save(rel: string, bytes: string | Buffer) {
  const file = path.join(o.home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, new Date(at), new Date(at));
  return file;
}
const jsonl = (...rows: object[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

it("observes Cursor Desktop turns while SQLite and ACP metadata prove only the session identity", async () => {
  const file = ".cursor/projects/w/agent-transcripts/a/a.jsonl";
  save(file, jsonl({ role: "user", message: "not in output" }, { type: "turn_ended", error: "not in output" }));
  save(".cursor/acp-sessions/b/meta.json", jsonl({ cwd: "/work", title: "not in output" }));
  save(".cursor/acp-sessions/b/store.db", "not in output");
  save(".cursor/chats/w/c/meta.json", jsonl({ hasConversation: false }));
  save(".cursor/chats/w/d/store.db", "not in output");
  save(".cursor/projects/w/private/a.jsonl", jsonl({ type: "turn_started" }));
  const initial = await observeJournals("cursor", o);
  expect(initial.sessions).toHaveLength(3);
  expect(initial.sessions).toContainEqual(expect.objectContaining({ sessionId: "a", state: "idle" }));
  expect(initial.sessions).toContainEqual(expect.objectContaining({ sessionId: "b", workspaceDir: "/work", state: "unknown" }));
  expect(initial.sessions).toContainEqual(expect.objectContaining({ sessionId: "d", state: "unknown" }));
  expect(JSON.stringify(initial)).not.toContain("not in output");
  save(file, jsonl({ type: "turn_ended" }, { role: "user" }));
  expect((await observeJournals("cursor", o)).sessions.find(s => s.sessionId === "a")?.state).toBe("unknown");
});

it("resolves Grok permission phases and terminal updates in event time order", async () => {
  const root = ".grok/sessions/%2Fwork/g";
  save(root + "/events.jsonl", jsonl({ ts, type: "turn_started" }, { ts, type: "phase_changed", phase: "permission_prompt" }));
  expect((await observeJournals("grok", o)).sessions).toEqual([
    { sessionId: "g", state: "waiting_user", workspaceDir: "/work", evidence: "turn", lastActivityAt: at },
  ]);
  save(root + "/updates.jsonl", jsonl({ timestamp_us: (at + 100) * 1000, params: { update: { sessionUpdate: "turn_completed" } } }));
  expect((await observeJournals("grok", o)).sessions).toMatchObject([{ state: "idle", lastActivityAt: at + 100 }]);
});

it("recognizes Kimi main loop and ignores archived sessions, side files, and child agents", async () => {
  o.env.KIMI_CODE_HOME = "~/custom";
  const dir = "custom/sessions/bucket/";
  save(dir + "x/agents/main/wire.jsonl", jsonl({ type: "context.append_loop_event", event: { type: "step.begin" }, time: at }));
  save(dir + "x/state.json", jsonl({ id: "x", cwd: "/project" }));
  save(dir + "y/agents/main/wire.jsonl", jsonl({ type: "turn.prompt" }));
  save(dir + "y/state.json", jsonl({ id: "y", archived: true }));
  save(dir + "z/agents/child/wire.jsonl", jsonl({ type: "turn.prompt" }));
  expect((await observeJournals("kimi", o)).sessions).toMatchObject([{ state: "working", sessionId: "x", workspaceDir: "/project" }]);
  save(dir + "x/agents/main/wire.jsonl", jsonl({ type: "interaction.request" }));
  expect((await observeJournals("kimi", o)).sessions[0].state).toBe("waiting_user");
  save(dir + "x/agents/main/wire.jsonl", jsonl({ type: "interaction.resolved" }, { type: "turn.ended" }));
  expect((await observeJournals("kimi", o)).sessions[0].state).toBe("idle");
});

it("distinguishes Pi tool handoff and final stop; a torn tail cannot resurrect stale work", async () => {
  o.env.PI_CODING_AGENT_SESSION_DIR = path.join(o.home, "pi");
  const file = "pi/stamp_p.jsonl";
  const start = jsonl({ type: "session", id: "p", cwd: "/work" },
    { type: "message", message: { role: "assistant", stopReason: "toolUse" }, timestamp: ts });
  save(file, start);
  expect((await observeJournals("pi", o)).sessions).toMatchObject([{ state: "working", sessionId: "p", workspaceDir: "/work" }]);
  save(file, start + '{"type":');
  expect(await observeJournals("pi", o)).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
  save(file, start + jsonl({ type: "message", message: { role: "assistant", stopReason: "aborted" } }));
  expect((await observeJournals("pi", o)).sessions[0].state).toBe("idle");
});

it("chooses the highest DSH generation; rejects ambiguous files and identity mismatch", async () => {
  const dir = ".dsh/sessions/w/d/";
  const header = { type: "session", id: "d" };
  save(dir + "session.v2.jsonl", jsonl(header, { type: "turn/start" }));
  save(dir + "session.v10.jsonl", jsonl(header, { type: "turn/end" }));
  expect((await observeJournals("dsh", o)).sessions).toMatchObject([{ sessionId: "d", state: "idle" }]);
  save(dir + "session.v10.jsonl.zstd", "bad");
  expect(await observeJournals("dsh", o)).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
  save(dir + "session.v11.jsonl", jsonl({ ...header, id: "other" }, { type: "turn/start" }));
  expect(await observeJournals("dsh", o)).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
});

it.skipIf(!zlib.zstdCompressSync)("reads native unversioned DSH zstd records", async () => {
  save(".dsh/sessions/w/d/session.jsonl.zstd", zlib.zstdCompressSync(jsonl(
    { type: "session", id: "d", cwd: "/work" }, { type: "turn/start", time: at })));
  expect((await observeJournals("dsh", o)).sessions).toMatchObject([{ sessionId: "d", state: "working", lastActivityAt: at }]);
});

it("distinguishes an absent source from a truncated result and avoids symlink targets", async () => {
  expect(await observeJournals("pi", o)).toEqual({ issue: "not_found", sessions: [] });
  const dir = ".pi/agent/sessions/w/";
  const file = save(dir + "stamp_a.jsonl", jsonl({ type: "session", id: "a" }));
  save(dir + "stamp_b.jsonl", jsonl({ type: "session", id: "b" }));
  if (process.platform !== "win32") fs.symlinkSync(file, path.join(o.home, dir, "stamp_c.jsonl"));
  expect((await observeJournals("pi", o)).sessions).toHaveLength(2);
  const page = await observeJournals("pi", { ...o, limit: 1 });
  expect(page.truncated).toBe(true);
  expect(page.sessions).toHaveLength(1);
});

it("does not combine Grok events from conflicting workspace identities", async () => {
  save(".grok/sessions/%2Fa/g/events.jsonl", jsonl({ ts, type: "turn_started" }));
  save(".grok/sessions/%2Fb/g/updates.jsonl", jsonl({ timestamp: at / 1000, params: { sessionUpdate: "turn_completed" } }));
  expect(await observeJournals("grok", o)).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
});

it("uses only the last complete prompt size, never generated output or cumulative totals", async () => {
  save(".pi/agent/sessions/w/stamp_p.jsonl", jsonl(
    { type: "session", id: "p" },
    { type: "message", message: { role: "assistant", usage: { input: 99, cacheRead: 0, cacheWrite: 0 } } },
    { type: "message", message: { role: "assistant", model: "sample", usage: { input: 3, cacheRead: 5, cacheWrite: 1, output: 80 }, stopReason: "stop" } },
  ));
  expect((await observeJournals("pi", o)).sessions).toMatchObject([{ model: "sample", contextTokens: 9, state: "idle" }]);
});

it("ignores duplicate DSH sequence numbers after a completed turn", async () => {
  save(".dsh/sessions/w/d/session.jsonl", jsonl(
    { type: "session", id: "d" }, { type: "turn/start", seq: 0 }, { type: "turn/end", seq: 8 }, { type: "turn/start", seq: 0 },
  ));
  expect((await observeJournals("dsh", o)).sessions[0].state).toBe("idle");
});

it("never resolves a relative agent home against an unrelated project", async () => {
  o.env.GROK_HOME = "./project";
  expect(await observeJournals("grok", o)).toEqual({ issue: "unreadable", sessions: [] });
});

it("excludes registered ids, unknowns and workspaces before limiting real sessions", async () => {
  for (let i = 0; i < 47; i++) {
    save(`.grok/sessions/%2Fa/test-${i}/events.jsonl`, "{");
    save(`.grok/sessions/%2Fa/test-${i}/updates.jsonl`, jsonl({ ts, type: "turn_started" }));
  }
  save(".grok/sessions/%2Fb/test-dir/events.jsonl", jsonl({ ts, type: "turn_started" }));
  save(".grok/sessions/%2Fc/real/events.jsonl", jsonl({ ts, type: "turn_ended" }));
  expect(await observeJournals("grok", {
    ...o, limit: 1, exclude: s => /^test-\d+$/.test(s.sessionId) || s.workspaceDir === "/b",
  })).toMatchObject({ sessions: [{ sessionId: "real", state: "idle" }] });
});

it("keeps Cursor's completed turn when its chat database flushes last", async () => {
  const transcript = ".cursor/projects/w/agent-transcripts/a/a.jsonl";
  const meta = ".cursor/chats/w/a/meta.json";
  save(transcript, jsonl({ role: "assistant" }, { type: "turn_ended", status: "success" }));
  save(meta, jsonl({ hasConversation: true, cwd: "/work", updatedAtMs: at - 2 }));
  const db = save(".cursor/chats/w/a/store.db", "not transcript data");
  fs.utimesSync(db, new Date(at + 6), new Date(at + 6));
  const read = async () => (await observeJournals("cursor", o)).sessions[0];
  expect(await read()).toMatchObject({ state: "idle", evidence: "turn", lastActivityAt: at, workspaceDir: "/work" });
  save(meta, jsonl({ hasConversation: true, updatedAtMs: at + 1 }));
  expect((await read()).state).toBe("unknown");
  save(meta, jsonl({ hasConversation: true, updatedAtMs: at - 2 }));
  save(transcript, jsonl({ type: "turn_ended" }, { role: "user" }));
  expect((await read()).state).toBe("unknown");
  save(transcript, jsonl({ type: "turn_ended" }));
  fs.utimesSync(db, new Date(at + 60_000), new Date(at + 60_000));
  expect((await read()).state).toBe("unknown");
});

it.skipIf(!zlib.zstdCompressSync)("reads all DSH frames and rejects a truncated final frame", async () => {
  const file = ".dsh/sessions/w/d/session.v4.jsonl.zstd";
  const first = zlib.zstdCompressSync(jsonl({ type: "session", id: "d", cwd: "/work" }, { type: "turn/start", seq: 0, time: at - 1 }));
  const last = zlib.zstdCompressSync(jsonl({ type: "turn/end", seq: 1, time: at }));
  save(file, Buffer.concat([first, last]));
  expect((await observeJournals("dsh", o)).sessions).toMatchObject([
    { sessionId: "d", state: "idle", lastActivityAt: at, workspaceDir: "/work" },
  ]);
  save(file, Buffer.concat([first, last.subarray(0, -2)]));
  expect(await observeJournals("dsh", o)).toMatchObject({ issue: "partial", sessions: [{ state: "unknown" }] });
});
