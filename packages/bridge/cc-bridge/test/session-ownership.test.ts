import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { allowCliResume, sessionOwnership, RELAY_UNAVAILABLE } from "../src/session-ownership.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";
import { ACP_ENGINES } from "../src/selfhost/agent-engines.js";
import { CursorDesktopRuntime } from "../src/cursor/cursor-desktop-runtime.js";
import { sendCursorDesktopMessage, type CursorDesktopInstance, type CursorDesktopSendResult, type CursorDesktopThread } from "../src/cursor/cursor-desktop-bridge.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-ownership-"));
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", root);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

it("requires scoped creation on every resume, including another worker and restart", () => {
  const make = (engine = "codex", account = "user", device = "device") => sessionOwnership(engine, account, device, root);
  const owner = make();
  for (const id of ["new", "new:temporary", " ", ""]) expect(() => owner.created(id)).toThrow();
  expect(allowCliResume(undefined, "native")).toBe(false);
  expect(allowCliResume(owner, "native")).toBe(false);
  owner.created("native");
  make().created("native");
  expect(allowCliResume(make(), "native")).toBe(true);
  for (const other of [make("claude"), make("codex", "other"), make("codex", "user", "other")])
    expect(other.owns("native")).toBe(false);
  const base = path.join(root, "cli-creation-v1");
  const dir = path.join(base, fs.readdirSync(base)[0]!);
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  fs.renameSync(file, file + ".old");
  fs.symlinkSync(file + ".old", file);
  expect(owner.owns("native")).toBe(false);
  fs.unlinkSync(file);
  // Damaged, far too large, or the record of another conversation.
  owner.created("other");
  const other = path.join(dir, fs.readdirSync(dir).find(name => !file.endsWith(name) && !name.endsWith(".old"))!);
  for (const content of ["", "x".repeat(64), "x".repeat(1024 * 1024), fs.readFileSync(other, "utf8")]) {
    fs.writeFileSync(file, content);
    expect(owner.owns("native")).toBe(false);
    expect(() => owner.created("native")).toThrow();
  }
  // A store that cannot be written or read confers nothing.
  fs.rmSync(base, { recursive: true });
  fs.writeFileSync(base, "");
  expect(() => owner.created("native")).toThrow();
  expect(owner.owns("native")).toBe(false);
});

it.each(ACP_ENGINES)("%s never loads or prompts a discovered external session", async engine => {
  const frames: Record<string, unknown>[] = [];
  const sessions = createAcpSessions(engine, frame => frames.push(frame), undefined, {
    ownership: sessionOwnership(engine, "user", "device", root),
  });
  try {
    for (const type of ["gb_history", "gb_prompt"]) {
      await sessions.dispatch({ type, sessionId: "outside", requestId: type, content: "test" });
      expect(frames.at(-1)).toMatchObject({ sessionId: "outside",
        payload: { requestId: type, ok: false, error: RELAY_UNAVAILABLE } });
    }
    expect(sessions.owns("outside")).toBe(false);
  } finally { sessions.stop(); }
});

// An agent whose conversations outlive it: "outside" was there before, "made"
// is created by Nexting. It writes down every request it gets.
const AGENT = String.raw`#!/usr/bin/env node
const fs = require("fs"), file = name => process.env.FAKE_AGENT_ROOT + "/" + name;
if (process.argv.includes("--version")) { console.log("1.6.7"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("Usage of antigravity:"); process.exit(0); }
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
require("readline").createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line), sessionId = params.sessionId;
  fs.appendFileSync(file("calls"), method + (sessionId ? " " + sessionId : "") + "\n");
  const say = (sessionUpdate, text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
  let result = {};
  if (method === "initialize") result = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } };
  if (method === "session/list") result = { sessions: ["outside", ...(fs.existsSync(file("made")) ? ["made"] : [])].map(sessionId => ({ sessionId, cwd: process.env.FAKE_AGENT_ROOT })) };
  if (method === "session/new") { fs.writeFileSync(file("made"), ""); while (!fs.existsSync(file("answer"))) await new Promise(r => setTimeout(r, 10)); result = { sessionId: "made" }; }
  if (method === "session/load") say("user_message_chunk", "earlier");
  if (method === "session/prompt") { say("agent_message_chunk", "answer"); result = { stopReason: "end_turn" }; }
  send({ id, result });
});
`;
it.each(ACP_ENGINES)("%s continues what it created after a restart, and nothing else", async engine => {
  const agent = path.join(root, "agent"), frames: any[] = [];
  fs.writeFileSync(agent, AGENT, { mode: 0o755 });
  vi.stubEnv("HOME", path.join(root, "home")); vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(root, "state")); vi.stubEnv("FAKE_AGENT_ROOT", root);
  vi.stubEnv(`NEXTING_${engine === "pi" ? "PI_ACP" : engine.toUpperCase()}_BIN`, agent);
  const start = (account = "user", device = "device") => createAcpSessions(engine, frame => frames.push(frame), undefined, { ownership: sessionOwnership(engine, account, device, root) });
  const calls = () => fs.readFileSync(path.join(root, "calls"), "utf8").trim().split("\n").filter(line => line.includes(" "));
  const before = start();
  try {
    await before.list();
    const creation = before.dispatch({ type: "gb_session_new", cwd: root, requestId: "new" });
    // The catalog may name the new conversation before its creator answers.
    await vi.waitFor(() => expect(fs.existsSync(path.join(root, "made"))).toBe(true), 5_000);
    expect(await before.list()).toHaveLength(2);
    fs.writeFileSync(path.join(root, "answer"), "");
    await creation;
    expect(frames.at(-1)).toMatchObject({ kind: "send_receipt", payload: { ok: true, sessionId: "made" } });
  } finally { before.stop(); }
  const after = start(), otherAccount = start("another"), otherComputer = start("user", "another");
  try {
    // Asked while the first listing after the start is still running.
    const listing = after.list();
    await after.dispatch({ type: "gb_history", sessionId: "made", requestId: "h" });
    expect(frames.at(-1)).toMatchObject({ kind: "history_snapshot", payload: { requestId: "h", outcome: "complete", turns: [{ text: "earlier" }] } });
    await after.dispatch({ type: "gb_prompt", sessionId: "made", requestId: "p", content: "go" });
    expect(frames.at(-1)).toMatchObject({ kind: "turn_completed", payload: { requestId: "p" } });
    await listing;
    expect(calls()).toEqual(["session/load made", "session/load made", "session/prompt made"]);
    for (const [sessions, sessionId] of [[after, "outside"], [otherAccount, "made"], [otherComputer, "made"]] as const) {
      await sessions.list();
      for (const type of ["gb_history", "gb_prompt"]) {
        await sessions.dispatch({ type, sessionId, requestId: `${type}-refused`, content: "go" });
        expect(frames.at(-1)).toMatchObject({ sessionId, payload: { ok: false, error: RELAY_UNAVAILABLE } });
      }
    }
    expect(calls()).toHaveLength(3);
  } finally { for (const sessions of [after, otherAccount, otherComputer]) sessions.stop(); }
}, 30_000);

it("relays to the same Cursor thread once, never clones or launches on failure", async () => {
  const instance: CursorDesktopInstance = { protocolVersion: 1, pid: 1, socketPath: "synthetic",
    token: "", appName: "fixture", appVersion: "1", userDataDir: root, createdAt: 1, label: "test", requestTimeoutMs: 100 };
  const thread: CursorDesktopThread = { instance, id: "desktop-id", title: "fixture", source: "local",
    status: "idle", lastUpdatedAt: 1, windowId: 5 };
  const sendMessage = vi.fn(async (..._message: Parameters<typeof sendCursorDesktopMessage>): Promise<CursorDesktopSendResult> =>
    ({ status: "submitted", threadId: thread.id, windowId: 5, threadTitle: thread.title }));
  const createSession = vi.fn(), launchCursor = vi.fn();
  let live = true;
  const runtime = new CursorDesktopRuntime({ sourceDeviceId: "device", cursorCliPath: "fixture",
    writableTwinStorePath: path.join(root, "twins"), createdTerminalStorePath: path.join(root, "created"),
    dependencies: { discoverInstances: async () => live ? [instance] : [], listThreads: async () => [thread],
      discoverTranscripts: async () => [], readConfiguration: async () => undefined,
      readSidebarState: async () => ({ authority: "unavailable", reason: "query_failed" }),
      sendMessage, createSession, launchCursor } });
  const id = (await runtime.refresh())[0]!.sessionId;
  for (let i = 0; i < 2; i++) expect((await runtime.send(id, "hello", "one")).accepted).toBe(true);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(sendMessage).toHaveBeenCalledWith(thread, "hello", false);
  sendMessage.mockResolvedValueOnce({ status: "submitted", threadId: thread.id, windowId: 8, threadTitle: thread.title });
  expect(await runtime.send(id, "test", "two")).toMatchObject({ accepted: false, safeToRetry: false });
  // Cursor closed after it was listed: the message never left, so the next one is not blocked.
  sendMessage.mockImplementationOnce((target, text, force) =>
    sendCursorDesktopMessage({ ...target, instance: { ...instance, socketPath: path.join(root, "gone.sock") } }, text, force));
  expect(await runtime.send(id, "closed", "closed")).toMatchObject({ accepted: false, code: "cursor_desktop_thread_not_sendable", safeToRetry: true });
  live = false;
  await runtime.refresh();
  expect((await runtime.send(id, "offline", "three")).accepted).toBe(false);
  expect(sendMessage).toHaveBeenCalledTimes(3);
  expect(createSession).not.toHaveBeenCalled();
  expect(launchCursor).not.toHaveBeenCalled();
});
