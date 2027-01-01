import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import {
  createAntigravityCompanion, installAntigravityCompanion, removeAntigravityCompanion, runAntigravityAppTurn, type AntigravityAppView,
} from "../src/acp/antigravity-companion.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";

const ID = "11111111-1111-4111-8111-111111111111", GONE = "22222222-2222-4222-8222-222222222222";
const posix = process.platform === "darwin" || process.platform === "linux";
let home: string;
const sidecar = () => path.join(home, ".gemini", "config", "sidecars", "nexting");
// A short root: a socket path may hold about 100 characters.
beforeEach(() => { home = fs.mkdtempSync("/tmp/agy-c-"); fs.mkdirSync(path.join(home, ".gemini", "antigravity", "conversations"), { recursive: true }); });
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

describe.runIf(posix)("the sidecar's files", () => {
  it("are written only beside an App, kept current, and removed without touching others", () => {
    expect(installAntigravityCompanion({ home: path.join(home, "none") })).toBe(false);
    expect(installAntigravityCompanion({ home, platform: "win32" })).toBe(false);
    expect(installAntigravityCompanion({ home })).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(sidecar(), "sidecar.json"), "utf8"));
    expect(manifest).toMatchObject({ command: "node", args: ["main.mjs"], display_name: "Nexting" });
    // Turning it on is the person's choice, made in the App.
    expect(fs.existsSync(path.join(home, ".gemini", "config", "config.json"))).toBe(false);
    fs.writeFileSync(path.join(sidecar(), "main.mjs"), "old"); fs.writeFileSync(path.join(sidecar(), "mine"), "");
    installAntigravityCompanion({ home });
    expect(fs.readFileSync(path.join(sidecar(), "main.mjs"), "utf8")).toContain("--as-user");
    removeAntigravityCompanion({ home });
    expect(fs.readdirSync(sidecar())).toEqual(["mine"]);
  });
});

/** The App: starts the real sidecar program and answers what it calls. */
async function app(state: { steps: unknown[]; running: boolean }) {
  installAntigravityCompanion({ home });
  const calls: Array<{ method: string; body: any; token: unknown }> = [], waiting = new Set<number>([4]);
  const server = http.createServer(async (request, response) => {
    let input = ""; for await (const part of request) input += part;
    const method = request.url!.split("/").pop()!, body = JSON.parse(input);
    calls.push({ method, body, token: request.headers["x-antigravity-csrf-token"] });
    const step = body.interaction?.stepIndex;
    if (method === "HandleCascadeUserInteraction" && !waiting.delete(step)) { response.statusCode = 500; return response.end("{}"); }
    response.end(JSON.stringify(method === "GetConversation" ? { state: { runState: state.running ? "RUN_STATE_RUNNING" : "RUN_STATE_IDLE" } }
      : method === "GetCascadeTrajectorySteps" ? { steps: state.steps.slice(body.stepOffset) } : {}));
  }).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const agentapi = path.join(home, "agentapi");
  fs.writeFileSync(agentapi, `#!${process.execPath}
const a = process.argv.slice(2); require("fs").appendFileSync(${JSON.stringify(path.join(home, "sent"))}, JSON.stringify(a) + "\\n");
if (a.at(-2) === "${GONE}") { console.log("rpc error: code = NotFound"); process.exit(1); }
if (a.at(-1) === "lost") process.exit(1);`, { mode: 0o755 });
  const manifest = JSON.parse(fs.readFileSync(path.join(sidecar(), "sidecar.json"), "utf8"));
  // Behind a parent, as in the App, so a crash can be tested.
  const parent = spawn(process.execPath, ["-e", `require("child_process").spawn(process.execPath, ["main.mjs"], { stdio: "ignore" }); setInterval(() => {}, 1e6)`],
    { cwd: sidecar(), stdio: "ignore", env: { ...process.env, ...manifest.env, HOME: home, ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${(server.address() as AddressInfo).port}`, ANTIGRAVITY_CSRF_TOKEN: "scoped", ANTIGRAVITY_AGENTAPI_EXE: agentapi } });
  const companion = createAntigravityCompanion({ home });
  await vi.waitFor(async () => expect(await companion.ready()).toBe(true), { timeout: 10_000, interval: 50 });
  return { companion, calls, parent, sent: () => fs.readFileSync(path.join(home, "sent"), "utf8").trim().split("\n").map(line => JSON.parse(line)),
    async close(child: ChildProcess = parent) { child.kill("SIGKILL"); server.close(); await vi.waitFor(async () => expect(await companion.ready()).toBe(false), { timeout: 5_000 }); } };
}
const user = (text: string, status = "DONE") => ({ type: "CORTEX_STEP_TYPE_USER_INPUT", status: `CORTEX_STEP_STATUS_${status}`, userInput: { userResponse: text } });
const asks = (stepIndex: number, requestedInteraction: unknown) => ({ status: "CORTEX_STEP_STATUS_WAITING", requestedInteraction,
  metadata: { toolCall: { id: "call_1" }, sourceTrajectoryStepInfo: { trajectoryId: "t", stepIndex } } });

describe.runIf(posix)("the sidecar the App runs", () => {
  it("passes text on exactly, and says when delivery is certain", async () => {
    const running = await app({ steps: [], running: false });
    try {
      const odd = '--title=x "q" $HOME\nsecond line 你好';
      expect(await running.companion.send(ID, odd)).toBe("yes");
      expect(running.sent()[0]).toEqual(["agentapi", "send-message", "--as-user", "--", ID, odd]);
      expect(await running.companion.send(GONE, "x")).toBe("no");
      expect(await running.companion.send(ID, "lost")).toBe("unknown");
      expect(fs.statSync(path.join(home, ".nexting", "antigravity-app")).mode & 0o077).toBe(0);
      await expect(running.companion.send("../x", "x")).rejects.toMatchObject({ code: "antigravity_app_refused" });
    } finally { await running.close(); }
  }, 30_000);

  it("shows what the App waits for, answers once, and only this time", async () => {
    const running = await app({ running: true, steps: [user("a"), {}, {}, {}, asks(4, { permission: { actionDescription: "Make it", resource: { action: "command", target: "touch x" } } }), asks(5, { deploy: {} })] });
    try {
      const view = await running.companion.look(ID);
      expect(view).toMatchObject({ running: true, next: 6, inputs: [{ index: 0, text: "a", done: true }],
        waiting: [{ kind: "permission", trajectoryId: "t", stepIndex: 4, toolCallId: "call_1", title: "Make it", action: "command", target: "touch x" }] });
      expect(view.waiting).toHaveLength(1);
      expect((await running.companion.look(ID, 5)).next).toBe(6);
      expect(await running.companion.answer(ID, view.waiting[0], { allow: true })).toBe(true);
      expect(await running.companion.answer(ID, view.waiting[0], { allow: true })).toBe(false);
      const answered = running.calls.filter(call => call.method === "HandleCascadeUserInteraction");
      expect(answered[0]).toMatchObject({ token: "scoped", body: { cascadeId: ID, interaction: { trajectoryId: "t", stepIndex: 4, permission: { allow: true, scope: "PERMISSION_SCOPE_ONCE" } } } });
      // An incomplete answer never reaches the App, which fails on one.
      await expect(running.companion.answer(ID, view.waiting[0], {} as never)).rejects.toBeDefined();
      expect(running.calls.filter(call => call.method === "HandleCascadeUserInteraction")).toHaveLength(2);
      await running.companion.cancel(ID);
      expect(running.calls.at(-1)).toMatchObject({ method: "CancelCascadeInvocation", body: { cascadeId: ID } });
    } finally { await running.close(); }
  }, 30_000);

  it("reads the conversation as updates that keep their names", async () => {
    const tool = (id: string, status: string, step: unknown, metadata = {}, args: unknown = {}) => ({ status: `CORTEX_STEP_STATUS_${status}`, ...step as object,
      metadata: { ...metadata, toolCall: { id, name: "native_name", argumentsJson: JSON.stringify(args) } } });
    const steps: unknown[] = [user("Fix it"), { ephemeralMessage: { content: "internal" } }, { status: "CORTEX_STEP_STATUS_DONE", plannerResponse: { thinking: "Look first", response: "I will", modifiedResponse: "other" } },
      tool("c1", "DONE", { runCommand: {} }, { toolSummary: "Run tests" }, { CommandLine: "npm test", Content: "x".repeat(20_000) }), tool("c2", "ERROR", { viewFile: {} }), tool("c3", "WAITING", { codeAction: {} }),
      tool("c4", "DONE", { notifyUser: { notificationContent: "Done" } })];
    const running = await app({ steps, running: false });
    try {
      const updates = await running.companion.read(ID) as Array<Record<string, any>>;
      expect(updates).toMatchObject([
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Fix it" } },
        { sessionUpdate: "agent_thought_chunk", messageId: "step-2", content: { text: "Look first" } },
        { sessionUpdate: "agent_message_chunk", messageId: "step-2", content: { text: "I will" } },
        { sessionUpdate: "tool_call", toolCallId: "c1", title: "Run tests", kind: "execute", status: "completed", rawInput: { CommandLine: "npm test" } },
        { sessionUpdate: "tool_call", toolCallId: "c2", title: "native_name", kind: "read", status: "failed" },
        { sessionUpdate: "tool_call", toolCallId: "c3", kind: "edit", status: "pending" },
        { sessionUpdate: "agent_message_chunk", messageId: "step-6", content: { text: "Done" } },
      ]);
      expect(updates).toHaveLength(7);
      expect(updates[3].rawInput.Content).toHaveLength(16_384);
      expect(running.calls.at(-1)).toMatchObject({ method: "GetCascadeTrajectorySteps", token: "scoped", body: { cascadeId: ID, stepOffset: steps.length } });
      steps.push(user("Again"));
      expect((await running.companion.read(ID)).slice(0, 7)).toEqual(updates);
    } finally { await running.close(); }
    await expect(running.companion.read(ID)).rejects.toMatchObject({ code: "antigravity_app_unreachable" });
  }, 30_000);

  it("leaves with the App, even when the App crashes", async () => {
    const running = await app({ steps: [], running: false });
    await running.close();
    expect(fs.existsSync(path.join(home, ".nexting", "antigravity-app", "s.sock"))).toBe(false);
  }, 30_000);
});

describe("one message through the App", () => {
  const view = (value: Partial<AntigravityAppView>): AntigravityAppView => ({ running: false, next: 3, inputs: [], waiting: [], ...value });
  function turn(views: Array<AntigravityAppView | "lost">, sent: "yes" | "no" | "unknown" = "yes", stopped = () => false) {
    const log: string[] = []; let at = 0;
    return { log, run: runAntigravityAppTurn({ id: ID, text: "hi ", pollMs: 1, stopped, accepted: () => log.push("accepted"), refresh: async () => { log.push("refresh"); }, waiting: list => { if (list.length) log.push("asks"); },
      companion: { send: async () => sent, look: async () => { const next = views[Math.min(at++, views.length - 1)]; if (next === "lost") throw new Error("lost"); return next; } } }) };
  }
  const mine = (done = true) => [{ index: 3, text: "hi", done }];
  it("waits behind the App's own turn until this message is answered", async () => {
    const { run, log } = turn([view({}), view({ running: true }), view({}), view({ inputs: mine(false) }), view({ running: true, inputs: mine() }), "lost", view({ inputs: mine() }), view({ inputs: mine() })]);
    expect(await run).toBe("completed");
    expect(log.filter(entry => entry === "refresh")).toHaveLength(6);
  });
  it("tells a refusal from an unknown outcome", async () => {
    expect(await turn(["lost"]).run).toBe("rejected");
    expect(await turn([view({})], "no").run).toBe("rejected");
    expect(await turn([view({}), "lost"]).run).toBe("unconfirmed");
    expect(await turn([view({})]).run).toBe("unconfirmed");
    // An unclear hand-over is settled by what the App then shows.
    const unclear = turn([view({}), view({ inputs: mine() })], "unknown");
    expect(await unclear.run).toBe("completed"); expect(unclear.log).not.toContain("accepted");
  });
});

describe.runIf(process.platform === "darwin")("self-hosted sessions of the App", () => {
  const text = (sessionUpdate: string, value: string, messageId?: string) => ({ sessionUpdate, ...(messageId ? { messageId } : {}), content: { type: "text", text: value } }) as SessionUpdate;
  const before = [text("user_message_chunk", "before"), text("agent_message_chunk", "ok", "step-1")];
  const APP_PROCESS = "/Applications/Antigravity.app/Contents/MacOS/Antigravity";
  /** Every request any `agy` process receives. Only listing is allowed. */
  function agy() {
    const bin = path.join(home, "agy.mjs"), log = path.join(home, "calls");
    fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs"; import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("1.6.7"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("Usage of antigravity:"); process.exit(0); }
const app = process.argv.includes("--app-data-dir"), send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", line => { const m = JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)}, m.method + "\\n");
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  if (m.method === "session/list") send({ id: m.id, result: { sessions: app ? [{ sessionId: "${ID}", cwd: "/work" }] : [] } });
});`, { mode: 0o755 });
    vi.stubEnv("HOME", home); vi.stubEnv("NEXTING_ANTIGRAVITY_BIN", bin);
    return () => [...new Set(fs.readFileSync(log, "utf8").trim().split("\n"))].sort();
  }
  /** The App: `stored` is its conversation, `now` what it is doing. */
  function openApp() {
    const state = { ready: true, stored: before, now: { running: false, next: 2, inputs: [], waiting: [] } as AntigravityAppView, sent: [] as string[], answers: [] as unknown[] };
    const store = (updates: SessionUpdate[]) => { state.stored = updates; fs.writeFileSync(path.join(home, ".gemini", "antigravity", "conversations", `${ID}.db`), JSON.stringify(updates)); };
    const gone = () => { if (!state.ready) throw new Error("gone"); };
    store(before);
    return Object.assign(state, { store, companion: { ready: async () => state.ready, cancel: async () => {},
      look: async () => { gone(); return state.now; }, read: async () => { gone(); return state.stored; },
      send: async (_id: string, text: string) => { state.sent.push(text); return "yes" as const; },
      answer: async (_id: string, _at: unknown, reply: unknown) => { state.answers.push(reply); return true; } } });
  }
  function start(app: ReturnType<typeof openApp>, processes: string[]) {
    const events: Array<Record<string, any>> = [];
    return { events, sessions: createAcpSessions("antigravity", frame => events.push(frame), () => {}, { companion: app.companion, log: () => {}, store: { home, processes: async () => processes } }) };
  }

  it("runs the turn in the App, shows its approval, and reads its answer there", async () => {
    const calls = agy(), app = openApp(), { events, sessions } = start(app, [APP_PROCESS]);
    const after = [...before, text("user_message_chunk", "go")], send = app.companion.send, answer = app.companion.answer;
    app.companion.send = async (id, value) => { app.store(after);
      app.now = { ...app.now, running: true, inputs: [{ index: 2, text: "go", done: true }], waiting: [{ kind: "permission", trajectoryId: "t", stepIndex: 3, toolCallId: "c", title: "Run", action: "command", target: "ls", reason: "" }] };
      return send(id, value); };
    app.companion.answer = async (id, at, reply) => { app.store([...after, text("agent_message_chunk", "do", "step-4")]);
      app.now = { ...app.now, running: false, waiting: [] };
      // The last words come after its file was read, and do not change it again.
      const read = app.companion.read;
      app.companion.read = async () => { const now = await read(); app.stored = [...after, text("agent_message_chunk", "done", "step-4")]; return now; };
      return answer(id, at, reply); };
    try {
      await sessions.list();
      const turn = sessions.dispatch({ type: "gb_prompt", sessionId: ID, requestId: "p", content: "go" });
      const request = await vi.waitFor(() => { const found = events.find(event => event.kind === "control_request"); expect(found).toBeDefined(); return found!; }, 15_000);
      expect(request.payload.payload).toMatchObject({ toolCall: { title: "Run", rawInput: { command: "ls" } }, options: [{ kind: "allow_once" }, { kind: "reject_once" }] });
      await sessions.dispatch({ type: "gb_control_response", sessionId: ID, promptId: request.payload.promptId, allow: true, payload: { optionId: "once" } });
      await turn;
      expect(app.sent).toEqual(["go"]); expect(app.answers).toEqual([{ allow: true }]);
      expect(events.filter(event => event.kind === "text").map(event => event.payload.text).join("")).toBe("done");
      expect(events.filter(event => event.kind === "acp_record").map(event => event.payload.acp.kind)).toEqual(["user"]);
      expect(events.at(-1)).toMatchObject({ kind: "turn_completed", payload: { requestId: "p", outcome: "end_turn" } });
      await sessions.dispatch({ type: "gb_history", sessionId: ID, requestId: "h" });
      expect(events.at(-1)).toMatchObject({ kind: "history_snapshot", payload: { requestId: "h", outcome: "complete",
        turns: [{ role: "user", text: "before" }, { role: "assistant", text: "ok" }, { role: "user", text: "go" }, { role: "assistant", text: "done" }] } });
      expect(calls()).toEqual(["initialize", "session/list"]);
    } finally { sessions.stop(); }
  }, 30_000);

  it.each([["closed", [], "external_session_unavailable"], ["open without Nexting", [APP_PROCESS], "acp_app_in_use"]])("starts nothing while the App is %s", async (_state, processes, error) => {
    const calls = agy(), app = openApp(), { events, sessions } = start(app, processes);
    app.ready = false;
    try {
      await sessions.list();
      await sessions.dispatch({ type: "gb_history", sessionId: ID, requestId: "h" });
      expect(events.at(-1)).toMatchObject({ kind: "history_snapshot", payload: { ok: false, outcome: "unavailable", failure: { code: error } } });
      await sessions.dispatch({ type: "gb_prompt", sessionId: ID, requestId: "p", content: "go" });
      expect(events.at(-1)).toMatchObject({ kind: "send_receipt", payload: { requestId: "p", ok: false, safeToRetry: true, error } });
      expect(events).toHaveLength(2); expect(app.sent).toEqual([]);
      // The same request is delivered once the App is there.
      app.ready = true; app.now = { ...app.now, inputs: [{ index: 2, text: "go", done: true }] };
      await sessions.dispatch({ type: "gb_prompt", sessionId: ID, requestId: "p", content: "go" });
      expect(app.sent).toEqual(["go"]); expect(events.at(-1)).toMatchObject({ kind: "turn_completed" });
      expect(calls()).toEqual(["initialize", "session/list"]);
    } finally { sessions.stop(); }
  }, 30_000);

  it("never delivers twice when the App closes during delivery", async () => {
    const calls = agy(), app = openApp(), { events, sessions } = start(app, []);
    const send = app.companion.send;
    app.companion.send = async (id, value) => { await send(id, value); app.ready = false; return "unknown" as never; };
    try {
      await sessions.list();
      const prompt = { type: "gb_prompt", sessionId: ID, requestId: "p", content: "go" };
      await sessions.dispatch(prompt);
      expect(events.find(event => event.kind === "send_receipt")).toMatchObject({ payload: { requestId: "p", ok: false, state: "unknown", safeToRetry: false } });
      app.ready = true;
      await sessions.dispatch(prompt);
      expect(events.at(-1)).toMatchObject({ kind: "send_receipt", payload: { requestId: "p", ok: false, state: "unknown", duplicate: true } });
      expect(app.sent).toEqual(["go"]); expect(calls()).toEqual(["initialize", "session/list"]);
    } finally { sessions.stop(); }
  }, 30_000);
});
