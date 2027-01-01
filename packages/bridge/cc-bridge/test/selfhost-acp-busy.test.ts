import { sessionOwnership } from "../src/session-ownership.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ACP_PROVIDER_FAILED_TEXT, createAcpSessions, piStatusText } from "../src/selfhost/acp-sessions.js";

type U = Record<string, unknown>;

// A synthetic ACP agent. Its history is a JSON store replayed on load. A
// prompt answers per FAKE_ACP_MODE:
//   hold  — thinks, then waits until FAKE_ACP_RELEASE exists before answering;
//   pi-down — what pi-acp sends when its model gateway is not running: its
//             startup prelude and retry notices as agent text, no answer, end_turn.
const AGENT = String.raw`#!/usr/bin/env node
const fs = require("fs"); const store = process.env.FAKE_ACP_STORE;
const read = () => fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : [];
let buf = "";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const note = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } });
const say = (text) => note({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
process.stdin.on("data", d => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) handle(JSON.parse(line)); } });
async function handle(m) {
  if (m.id !== undefined && !m.method) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  if (m.method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
  if (m.method === "session/new") return reply({ sessionId: "s1" });
  if (m.method === "session/list") return reply({ sessions: [{ sessionId: "s1", cwd: process.env.FAKE_ACP_CWD, title: "Synthetic" }] });
  if (m.method === "session/load") { for (const u of read()) note(u); return reply({}); }
  if (m.method === "session/prompt") {
    const text = m.params.prompt[0].text;
    note({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    if (process.env.FAKE_ACP_MODE === "pi-down") {
      say("pi v1.5.1\n---\n\n## Skills\n- /synthetic/SKILL.md\n");
      for (const [n, s] of [[1, 2], [2, 4], [3, 8]]) say("Retrying (attempt " + n + "/3, waiting " + s + "s)...");
      say("Retry finished, resuming.");
      return reply({ stopReason: "end_turn" });
    }
    note({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Working on it" } });
    while (!fs.existsSync(process.env.FAKE_ACP_RELEASE)) await new Promise(r => setTimeout(r, 20));
    say("Done.");
    return reply({ stopReason: "end_turn" });
  }
  if (m.id !== undefined) send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "unknown" } });
}
`;

let root: string;
const saved = { ...process.env };
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-busy-"));
  const agent = path.join(root, "fake-acp");
  fs.writeFileSync(agent, AGENT, { mode: 0o755 });
  fs.mkdirSync(path.join(root, "work"));
  fs.writeFileSync(path.join(root, "store.json"), JSON.stringify([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi there" } },
  ]));
  process.env.NEXTING_KIMI_BIN = agent;
  process.env.NEXTING_PI_ACP_BIN = agent;
  process.env.FAKE_ACP_STORE = path.join(root, "store.json");
  process.env.FAKE_ACP_RELEASE = path.join(root, "release");
  process.env.FAKE_ACP_CWD = path.join(root, "work");
});
afterEach(() => { process.env = { ...saved }; fs.rmSync(root, { recursive: true, force: true }); });

async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error("timeout"); await new Promise(r => setTimeout(r, 20)); }
}

test("reopening a conversation while its turn runs shows its history and that it is working, not acp_session_busy", async () => {
  process.env.FAKE_ACP_MODE = "hold";
  const frames: U[] = [];
  const ownership = sessionOwnership("kimi", "test", "test", root);
  const creator = createAcpSessions("kimi", () => {}, undefined, { ownership });
  try {
    await creator.dispatch({ type: "gb_session_new", cwd: path.join(root, "work"), requestId: "create" });
    expect(ownership.owns("s1")).toBe(true);
  } finally { creator.stop(); }
  const sessions = createAcpSessions("kimi", frame => frames.push(frame), undefined, { ownership });
  const of = (kind: string) => frames.filter(f => f.kind === kind).map(f => f.payload as U);
  try {
    await sessions.list();
    const turn = sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "long task" });
    await until(() => of("thought").length > 0);
    await sessions.dispatch({ type: "gb_history", sessionId: "s1", requestId: "h1" });
    const snapshot = of("history_snapshot").find(p => p.requestId === "h1")!;
    expect(snapshot.outcome).toBe("complete");
    expect(snapshot.error).toBeUndefined();
    expect((snapshot.turns as U[]).map(t => [(t.acp as U).seq, (t.acp as U).kind, (t.acp as U).text])).toEqual([
      [0, "user", "hello"], [1, "assistant", "Hi there"], [2, "user", "long task"], [3, "thought", "Working on it"]]);
    // The reopened paper knows the turn is still running (the Stop/working line).
    const index = frames.findIndex(f => f.kind === "history_snapshot" && (f.payload as U).requestId === "h1");
    expect(frames.slice(index + 1).find(f => f.kind === "activity_status")?.payload).toEqual({ active: true, requestId: "p1" });
    fs.writeFileSync(process.env.FAKE_ACP_RELEASE!, "");
    await turn;
    expect(of("text").map(p => p.text).join("")).toBe("Done.");
    expect(of("turn_completed").at(-1)).toMatchObject({ requestId: "p1" });
  } finally { sessions.stop(); }
}, 30_000);

test("Pi without its model gateway ends with a readable error, not a finished turn", async () => {
  process.env.FAKE_ACP_MODE = "pi-down";
  const frames: U[] = [];
  const ownership = sessionOwnership("pi", "test", "test", root);
  ownership.created("s1");
  const sessions = createAcpSessions("pi", frame => frames.push(frame), undefined, { ownership });
  const of = (kind: string) => frames.filter(f => f.kind === kind).map(f => f.payload as U);
  try {
    await sessions.list();
    await sessions.dispatch({ type: "gb_prompt", sessionId: "s1", requestId: "p1", content: "hi" });
    expect(of("turn_completed")).toEqual([]);
    expect(of("error")).toEqual([{ requestId: "p1", text: ACP_PROVIDER_FAILED_TEXT, error: "acp_provider_request_failed" }]);
    // pi-acp's own status lines are not the model's answer and take no position.
    expect(of("text")).toEqual([]);
    expect(frames.some(f => (f.payload as U).acp && ((f.payload as U).acp as U).kind === "assistant")).toBe(false);
  } finally { sessions.stop(); }
}, 30_000);

test("pi-acp status lines are told apart from answers", () => {
  expect(piStatusText("Retrying (attempt 2/3, waiting 4s)...")).toBe("retry");
  expect(piStatusText("Retry finished, resuming.")).toBe("status");
  expect(piStatusText("pi v1.5.1\n---\n\n## Skills\n")).toBe("status");
  expect(piStatusText("Retrying is not needed.")).toBeUndefined();
  expect(piStatusText("你好")).toBeUndefined();
});
