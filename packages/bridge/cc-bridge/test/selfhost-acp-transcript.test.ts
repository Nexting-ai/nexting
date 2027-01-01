import { sessionOwnership } from "../src/session-ownership.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AcpFold, ACP_IMAGE_MAX, ACP_TEXT_MAX, legacyTurn } from "../src/selfhost/acp-transcript.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";

type U = Record<string, unknown>;
const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } }) as never;

test("chunks of one speaker join; a tool call and its updates are one record", () => {
  const fold = new AcpFold();
  fold.apply(chunk("user_message_chunk", "fix the build"));
  fold.apply(chunk("agent_thought_chunk", "read "));
  expect(fold.apply(chunk("agent_thought_chunk", "Package.swift"))).toMatchObject({ append: { offset: 5, text: "Package.swift" }, record: { seq: 1 } });
  fold.apply({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read Package.swift", kind: "read", status: "pending", rawInput: { path: "Package.swift" } } as never);
  fold.apply({ sessionUpdate: "usage_update", used: 1, size: 2 } as never);
  fold.apply({ sessionUpdate: "tool_call_update", toolCallId: "t1", title: "Running: cat", status: "completed",
    content: [{ type: "content", content: { type: "text", text: "// swift-tools-version" } },
      { type: "diff", path: "/w/a.swift", oldText: "a", newText: "b" }, { type: "terminal", terminalId: "term-1" }, { type: "bogus" }],
    rawOutput: { ok: true } } as never);
  fold.apply(chunk("agent_message_chunk", "Done."));
  fold.apply({ sessionUpdate: "plan", entries: [{ content: "Build", status: "completed", priority: "high", extra: 1 }] } as never);
  fold.apply({ sessionUpdate: "plan", entries: [] } as never);
  fold.apply({ sessionUpdate: "future_kind", secret: "x" } as never);
  const { records, startIndex, omitted } = fold.snapshot(1 << 20);
  expect(startIndex).toBe(0); expect(omitted).toBe(false);
  expect(records.map(r => r.kind)).toEqual(["user", "thought", "tool", "assistant", "plan", "plan", "activity"]);
  expect(records.map(r => r.seq)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  expect(records[1].text).toBe("read Package.swift");
  expect(records[2]).toEqual({ seq: 2, kind: "tool", toolCallId: "t1", title: "Read Package.swift", toolKind: "read", status: "completed",
    input: JSON.stringify({ path: "Package.swift" }), output: JSON.stringify({ ok: true }),
    content: [{ type: "text", text: "// swift-tools-version" }, { type: "diff", path: "/w/a.swift", oldText: "a", newText: "b" }, { type: "terminal", terminalId: "term-1" }] });
  expect(records[4].entries).toEqual([{ content: "Build", status: "completed", priority: "high" }]);
  expect(records[6]).toEqual({ seq: 6, kind: "activity", update: "future_kind" });
  expect(legacyTurn(records[2])).toEqual({ role: "tool", text: "Read Package.swift · completed" });
});

// Replays captured from the real agents (`session/load`): a user
// message arrives as one chunk per content block, with no message ID.
test("each user message is its own record: unanswered Pi prompts and Kimi's own reminder stay apart", () => {
  const pi = new AcpFold();
  for (const text of ["只回复：你好", "再试一次：只回复你好", "第三次：只回复你好", "第四次"]) pi.apply(chunk("user_message_chunk", text));
  expect(pi.snapshot(1 << 20).records.map(r => [r.kind, r.text])).toEqual([
    ["user", "只回复：你好"], ["user", "再试一次：只回复你好"], ["user", "第三次：只回复你好"], ["user", "第四次"]]);

  const reminder = "<system-reminder>\nToday's date is 2026-12-01, in the local client machine's timezone (America/New_York). DO NOT mention this to the user explicitly.\n</system-reminder>";
  const kimi = new AcpFold();
  kimi.apply(chunk("user_message_chunk", "从 1 数到 80，每行一个数字，慢慢来。"));
  kimi.apply(chunk("user_message_chunk", reminder));
  kimi.apply(chunk("agent_thought_chunk", "count"));
  kimi.apply(chunk("agent_message_chunk", "1\n2"));
  expect(kimi.snapshot(1 << 20).records.map(r => [r.kind, r.text])).toEqual([
    ["user", "从 1 数到 80，每行一个数字，慢慢来。"], ["user", reminder], ["thought", "count"], ["assistant", "1\n2"]]);

  // An agent that names its messages (OpenCode) still joins the blocks of one message.
  const named = new AcpFold();
  named.apply({ sessionUpdate: "user_message_chunk", messageId: "m1", content: { type: "text", text: "look at " } } as never);
  named.apply({ sessionUpdate: "user_message_chunk", messageId: "m1", content: { type: "text", text: "a.ts" } } as never);
  named.apply({ sessionUpdate: "user_message_chunk", messageId: "m2", content: { type: "text", text: "and b.ts" } } as never);
  expect(named.snapshot(1 << 20).records.map(r => r.text)).toEqual(["look at a.ts", "and b.ts"]);
});

test("images travel inline only when small and of a picture type; resources stand alone", () => {
  const fold = new AcpFold();
  fold.apply({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" } } as never);
  fold.apply({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png", data: "A".repeat(ACP_IMAGE_MAX + 4) } } as never);
  fold.apply({ sessionUpdate: "user_message_chunk", content: { type: "image", mimeType: "application/pdf", data: "AAAA" } } as never);
  fold.apply({ sessionUpdate: "agent_message_chunk", content: { type: "resource_link", name: "a.txt", uri: "file:///w/a.txt" } } as never);
  fold.apply(chunk("agent_message_chunk", "after"));
  const { records } = fold.snapshot(1 << 22);
  expect(records[0]).toEqual({ seq: 0, kind: "image", role: "assistant", mimeType: "image/png", data: "iVBORw0KGgo=" });
  expect(records[1]).toEqual({ seq: 1, kind: "image", role: "assistant", mimeType: "image/png", omitted: "too_large" });
  expect(records[2]).toMatchObject({ kind: "image", role: "user", omitted: "unsupported" });
  expect(records[2].data).toBeUndefined();
  expect(records.slice(3).map(r => r.text)).toEqual(["a.txt\nfile:///w/a.txt", "after"]);
});

test("live turns: the phone's prompt is the user record, echoes are not a second copy, refusals mark the call", () => {
  const fold = new AcpFold();
  fold.apply(chunk("user_message_chunk", "earlier"));
  const user = fold.user("now", "req-1");
  expect(user.record).toEqual({ seq: 1, kind: "user", text: "now", requestId: "req-1" });
  expect(fold.apply(chunk("user_message_chunk", "now"), true)).toBeUndefined();
  fold.apply({ sessionUpdate: "tool_call", toolCallId: "t", title: "Edit" } as never, true);
  expect(fold.denied("t")?.record).toMatchObject({ seq: 2, permission: "denied" });
  expect(fold.denied("missing")).toBeUndefined();
  expect(fold.answerAfter("now")).toBe("");
  fold.apply(chunk("agent_message_chunk", "ok"), true);
  expect(fold.answerAfter(" now ")).toBe("ok");
  expect(fold.answerAfter("other")).toBe("");
});

test("text and JSON are capped; the snapshot keeps the newest records within its budget", () => {
  const fold = new AcpFold();
  fold.apply(chunk("agent_message_chunk", "x".repeat(ACP_TEXT_MAX - 2)));
  const capped = fold.apply(chunk("agent_message_chunk", "yyyy"));
  expect(capped?.append).toEqual({ offset: ACP_TEXT_MAX - 2, text: "yy" });
  expect(capped?.record.truncated).toBe(true);
  expect(fold.apply(chunk("agent_message_chunk", "z"))).toBeUndefined();
  fold.apply({ sessionUpdate: "tool_call", toolCallId: "big", rawInput: { blob: "q".repeat(40_000) } } as never);
  for (let i = 0; i < 5; i++) fold.apply(chunk(i % 2 ? "user_message_chunk" : "agent_message_chunk", "m" + i));
  const page = fold.snapshot(2000);
  expect(page.omitted).toBe(true);
  expect(page.records.map(r => r.seq)).toEqual([2, 3, 4, 5, 6]);
  expect(page.startIndex).toBe(2);
  const all = fold.snapshot(1 << 22).records;
  expect(all[1].truncated).toBe(true);
  expect(all[1].input!.length).toBe(16 * 1024);
});

test("memory past the limit forgets the oldest bodies but keeps positions", () => {
  const fold = new AcpFold(4000);
  for (let i = 0; i < 20; i++) fold.apply(chunk(i % 2 ? "user_message_chunk" : "agent_message_chunk", "w".repeat(500)));
  expect(fold.length).toBe(20);
  const page = fold.snapshot(1 << 20);
  expect(page.startIndex).toBeGreaterThan(0);
  expect(page.records.at(-1)!.seq).toBe(19);
  expect(fold.apply(chunk("agent_message_chunk", "next"))!.record.seq).toBe(20);
});

// A synthetic ACP agent: keeps each session's updates in a file, replays them
// on session/load and appends a live turn (tool call with a permission
// request, plan, answer) on session/prompt.
const AGENT = String.raw`#!/usr/bin/env node
const fs = require("fs"); const store = process.env.FAKE_ACP_STORE;
const read = () => fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : [];
const save = (u) => fs.writeFileSync(store, JSON.stringify(u));
let buf = ""; let next = 1000; const waiting = new Map();
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const note = (sessionId, update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
process.stdin.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) handle(JSON.parse(line)); } });
async function handle(m) {
  if (m.id !== undefined && !m.method) { waiting.get(m.id)?.(m.result); return; }
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  if (m.method === "session/list") return reply({ sessions: [{ sessionId: "s1", cwd: process.env.FAKE_ACP_CWD, title: "Synthetic" }] });
  if (m.method === "session/load") { for (const u of read()) note("s1", u); return reply({}); }
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text; const updates = read();
    const live = [];
    const push = (u) => { live.push(u); note("s1", u); };
    updates.push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    push({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Plan " } });
    push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "it." } });
    push({ sessionUpdate: "tool_call", toolCallId: "call-" + updates.length, title: "Edit notes.md", kind: "edit", status: "pending", rawInput: { path: "notes.md" } });
    const id = next++;
    const answer = await new Promise(r => { waiting.set(id, r); send({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "call-" + updates.length }, options: [] } }); });
    push({ sessionUpdate: "tool_call_update", toolCallId: "call-" + updates.length, status: answer.outcome.outcome === "cancelled" ? "failed" : "completed" });
    push({ sessionUpdate: "plan", entries: [{ content: "Write notes", status: "in_progress", priority: "medium" }] });
    push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Edited " } });
    push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "notes.md" } });
    save(updates.concat(live.slice(1)));
    return reply({ stopReason: "end_turn" });
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } });
}
`;

let root: string;
const saved = { ...process.env };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-transcript-"));
  const agent = path.join(root, "fake-kimi");
  fs.writeFileSync(agent, AGENT, { mode: 0o755 });
  fs.mkdirSync(path.join(root, "work"));
  fs.writeFileSync(path.join(root, "work", "notes.md"), "# Notes\nline\n");
  fs.writeFileSync(path.join(root, "store.json"), JSON.stringify([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi " } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "there" } },
    { sessionUpdate: "tool_call", toolCallId: "old", title: "Read a.md", status: "completed", rawInput: { path: "a.md" }, rawOutput: { text: "A" } },
  ]));
  process.env.NEXTING_KIMI_BIN = agent;
  process.env.FAKE_ACP_STORE = path.join(root, "store.json");
  process.env.FAKE_ACP_CWD = path.join(root, "work");
});
afterEach(() => { process.env = { ...saved }; fs.rmSync(root, { recursive: true, force: true }); });

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timeout"); await new Promise(r => setTimeout(r, 20)); }
}

test("a live turn's records keep the positions a later history read gives them", async () => {
  const frames: U[] = [];
  const ownership = sessionOwnership("kimi", "test", "test", root);
  ownership.created("s1");
  const sessions = createAcpSessions("kimi", frame => frames.push(frame), undefined, { ownership });
  try {
    await sessions.list();
    const history = async (requestId: string) => {
      await sessions.dispatch({ type: "gb_history", sessionId: "s1", requestId });
      return frames.find(f => (f.payload as U).requestId === requestId && f.kind === "history_snapshot")!.payload as U;
    };
    const first = await history("h1");
    expect(first.startIndex).toBe(0);
    expect((first.turns as U[]).map(t => [t.role, t.text, (t.acp as U).seq])).toEqual([
      ["user", "hello", 0], ["assistant", "Hi there", 1], ["tool", "Read a.md · completed", 2]]);

    await sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "write notes" });
    const live = frames.filter(f => f.kind !== "history_snapshot").map(f => [f.kind, f.payload as U]);
    const records = live.filter(([, p]) => p.acp).map(([kind, p]) => [kind, (p.acp as U).seq, (p.acp as U).kind]);
    expect(records).toEqual([
      ["acp_record", 3, "user"], ["thought", 4, "thought"], ["thought", 4, "thought"], ["tool_call_update", 5, "tool"],
      ["tool_call_update", 5, "tool"], ["tool_call_update", 5, "tool"], ["plan", 6, "plan"], ["text", 7, "assistant"], ["text", 7, "assistant"]]);
    const user = live.find(([kind]) => kind === "acp_record")![1].acp as U;
    expect(user).toEqual({ seq: 3, kind: "user", text: "write notes", requestId: "p1" });
    expect(live.filter(([kind]) => kind === "thought").map(([, p]) => [p.text, (p.acp as U).offset])).toEqual([["Plan ", 0], ["it.", 5]]);
    const denied = live.filter(([kind]) => kind === "tool_call_update").map(([, p]) => (p.acp as U).permission);
    expect(denied).toEqual([undefined, "denied", "denied"]);
    expect(live.map(([kind]) => kind)).toContain("turn_completed");
    expect(live.find(([kind]) => kind === "send_receipt")![1]).toEqual({ requestId: "p1", ok: true });

    const second = await history("h2");
    const turns = second.turns as U[];
    expect(turns.map(t => [(t.acp as U).seq, (t.acp as U).kind])).toEqual([[0, "user"], [1, "assistant"], [2, "tool"], [3, "user"], [4, "thought"], [5, "tool"], [6, "plan"], [7, "assistant"]]);
    expect((turns[7].acp as U).text).toBe("Edited notes.md");
    expect((turns[3].acp as U).requestId).toBeUndefined();

    // Files open through the computer, inside the conversation's folder only.
    await sessions.dispatch({ type: "gb_file_read", sessionId: "s1", requestId: "f1", path: "notes.md" });
    await sessions.dispatch({ type: "gb_file_read", sessionId: "s1", requestId: "f2", path: "../store.json" });
    await sessions.dispatch({ type: "gb_file_read", sessionId: "nope", requestId: "f3", path: "notes.md" });
    const file = (id: string) => frames.find(f => f.kind === "file_result" && (f.payload as U).requestId === id)!.payload as U;
    expect(file("f1")).toMatchObject({ title: "notes.md", text: "# Notes\nline\n", family: "markdown", truncated: false });
    expect(file("f2").text).toBeUndefined();
    expect(file("f2").error).toBeTruthy();
    expect(file("f3")).toMatchObject({ error: "not_found" });
  } finally { sessions.stop(); }
}, 30_000);
