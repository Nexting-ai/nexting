import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import {
  AntigravityReplayMirror, antigravityAppRunning, antigravityConversationRevision, antigravityConversationSource,
  antigravityProjects,
} from "../src/acp/antigravity-stores.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";

const APP = "11111111-1111-4111-8111-111111111111", CLI = "22222222-2222-4222-8222-222222222222";
let home: string;
const appFile = (id: string) => path.join(home, ".gemini", "antigravity", "conversations", `${id}.db`);
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stores-"));
  fs.mkdirSync(path.dirname(appFile(APP)), { recursive: true });
  fs.writeFileSync(appFile(APP), "one");
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

const text = (sessionUpdate: string, value: string, messageId?: string) =>
  ({ sessionUpdate, content: { type: "text", text: value }, ...(messageId ? { messageId } : {}) }) as unknown as SessionUpdate;
const tool = (toolCallId: string, status: string) => ({ sessionUpdate: "tool_call", toolCallId, status, title: "Read" }) as unknown as SessionUpdate;

describe("Antigravity's two stores", () => {
  it("routes a conversation by the store that holds it and never by a path-like id", () => {
    expect(antigravityConversationSource(APP, { home })).toBe("app");
    expect(antigravityConversationSource(CLI, { home })).toBe("cli");
    expect(antigravityConversationSource("../conversations/" + APP, { home })).toBe("cli");
  });

  it("notices recorded changes and ignores the empty WAL a reader leaves", () => {
    const first = antigravityConversationRevision(APP, { home });
    fs.writeFileSync(`${appFile(APP)}-wal`, "");
    expect(antigravityConversationRevision(APP, { home })).toBe(first);
    fs.writeFileSync(`${appFile(APP)}-wal`, "more");
    expect(antigravityConversationRevision(APP, { home })).not.toBe(first);
    expect(antigravityConversationRevision(CLI, { home })).toBeUndefined();
  });

  it("recognizes the App and its server, not the CLI, and treats an unreadable process list as running", async () => {
    const running = (line: string) => antigravityAppRunning({ platform: "darwin", processes: async () => [line] });
    expect(await running("/Applications/Antigravity.app/Contents/MacOS/Antigravity")).toBe(true);
    expect(await running("/x/bin/language_server --standalone --app_data_dir antigravity --y")).toBe(true);
    expect(await running("/x/bin/language_server --app_data_dir antigravity-ide")).toBe(false);
    expect(await running("/Users/a/.local/bin/agy acp --app-data-dir antigravity")).toBe(false);
    expect(await antigravityAppRunning({ platform: "darwin", processes: async () => { throw new Error("denied"); } })).toBe(true);
    // No sidecar there, so the advice is always to use the App itself.
    expect(await antigravityAppRunning({ platform: "win32", processes: async () => { throw new Error("no ps"); } })).toBe(false);
  });

  it("reads project names and the App's own project order", () => {
    const projects = path.join(home, ".gemini", "config", "projects"), storage = path.join(home, "Library", "Application Support", "Antigravity");
    fs.mkdirSync(projects, { recursive: true }); fs.mkdirSync(storage, { recursive: true });
    const project = (id: string, folder: string) => fs.writeFileSync(path.join(projects, `${id}.json`),
      JSON.stringify({ id, name: `Name ${id}`, projectResources: { resources: [{ gitFolder: { folderUri: `file://${folder}` } }] } }));
    project("a", "/work/a"); project("b", "/work/b"); project("c", "/work/c%20d");
    fs.writeFileSync(path.join(projects, "broken.json"), "{");
    fs.writeFileSync(path.join(storage, "app_storage.json"), JSON.stringify({ projectsOrder: JSON.stringify(["b", "a"]) }));
    const found = antigravityProjects({ home, platform: "darwin" });
    expect(found.get("/work/b")).toEqual({ name: "Name b", position: 0 });
    expect(found.get("/work/a")).toEqual({ name: "Name a", position: 1 });
    expect(found.get("/work/c d")).toEqual({ name: "Name c" });
    expect(antigravityProjects({ home: path.join(home, "none") }).size).toBe(0);
  });
});

describe("following a conversation the App is writing", () => {
  const start = [text("user_message_chunk", "Hi"), text("agent_message_chunk", "Hel", "step-1"), tool("t1", "in_progress")];
  it("sends only what is new", () => {
    const mirror = new AntigravityReplayMirror();
    expect(mirror.apply(start)).toMatchObject({ replaced: false, updates: [{}, {}, {}] });
    expect(mirror.matches(start)).toBe(true);
    expect(mirror.matches([...start, text("user_message_chunk", "Hi")])).toBe(false);
    expect(mirror.apply(start)).toEqual({ replaced: false, updates: [] });
    const next = mirror.apply([start[0], text("agent_message_chunk", "Hello", "step-1"), tool("t1", "completed"), text("user_message_chunk", "Hi")]);
    expect(next.replaced).toBe(false);
    expect(next.updates).toMatchObject([
      { sessionUpdate: "agent_message_chunk", content: { text: "lo" }, sourcePartId: "agent_message_chunk:step-1#0" },
      { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
      { sessionUpdate: "user_message_chunk", sourcePartId: "user:1#0" },
    ]);
  });
  it("replaces the conversation when earlier content was undone or edited", () => {
    const mirror = new AntigravityReplayMirror();
    mirror.apply(start);
    expect(mirror.apply(start.slice(0, 1))).toMatchObject({ replaced: true, updates: [{}] });
    expect(mirror.apply([text("user_message_chunk", "Other")])).toMatchObject({ replaced: true, updates: [{}] });
  });
  it("joins one message sent in several chunks", () => {
    const mirror = new AntigravityReplayMirror();
    mirror.apply([text("agent_message_chunk", "a", "step-1"), text("agent_message_chunk", "b", "step-1")]);
    expect(mirror.apply([text("agent_message_chunk", "abc", "step-1")]).updates).toMatchObject([{ content: { text: "c" } }]);
  });
});

describe.runIf(process.platform === "darwin")("self-hosted sessions", () => {
  function fakeAgy() {
    const bin = path.join(home, "agy.mjs"), log = path.join(home, "calls.log");
    fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs"; import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("1.6.7"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("Usage of antigravity:"); process.exit(0); }
const app = process.argv.includes("--app-data-dir"), store = app ? "app" : "cli";
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)}, store + " " + m.method + "\\n");
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  if (m.method === "session/list") {
    if (app && fs.existsSync(${JSON.stringify(path.join(home, "fail"))})) send({ id: m.id, error: { code: -32603, message: "x" } });
    else send({ id: m.id, result: { sessions: [{ sessionId: app ? ${JSON.stringify(APP)} : ${JSON.stringify(CLI)}, cwd: "/work", title: store }] } });
  }
  if (m.method === "session/load") send({ id: m.id, result: {} });
  if (m.method === "session/prompt") { send({ method: "session/update", params: { sessionId: m.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } }); send({ id: m.id, result: { stopReason: "end_turn" } }); }
});
`, { mode: 0o755 });
    vi.stubEnv("HOME", home); vi.stubEnv("NEXTING_ANTIGRAVITY_BIN", bin);
    return () => fs.readFileSync(log, "utf8");
  }

  it("lists the App first, keeps its last rows through a failure, and loads neither store for a row it only listed", async () => {
    const calls = fakeAgy(), events: Array<Record<string, any>> = [];
    const sessions = createAcpSessions("antigravity", frame => events.push(frame), () => {}, { store: { home, processes: async () => [] } });
    try {
      const rows = [{ sessionId: APP, store: "app" }, { sessionId: CLI, store: "cli" }];
      expect(await sessions.list()).toMatchObject(rows);
      fs.writeFileSync(path.join(home, "fail"), "");
      expect(await sessions.list()).toMatchObject(rows);
      for (const sessionId of [APP, CLI]) for (const type of ["gb_history", "gb_prompt"]) {
        await sessions.dispatch({ type, sessionId, requestId: `${type}-${sessionId}`, content: "hello" });
        expect(events.at(-1)).toMatchObject({ sessionId, payload: { ok: false, error: "external_session_unavailable" } });
      }
      expect(calls()).not.toMatch(/session\/(?:load|prompt|new)/);
    } finally { sessions.stop(); }
  });
});
