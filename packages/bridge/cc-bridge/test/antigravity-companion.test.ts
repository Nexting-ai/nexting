import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe.runIf(process.platform === "darwin")("self-hosted sessions while the App is open", () => {
  it("runs the turn in the App, shows its approval, and never opens a second writer", async () => {
    const file = path.join(home, ".gemini", "antigravity", "conversations", `${ID}.db`), bin = path.join(home, "agy.mjs"), log = path.join(home, "calls");
    const store = (turns: unknown[]) => fs.writeFileSync(file, JSON.stringify(turns));
    const user = (text: string) => ({ sessionUpdate: "user_message_chunk", content: { type: "text", text } });
    const agent = (text: string, messageId: string) => ({ sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } });
    store([user("before"), agent("ok", "step-1")]);
    fs.writeFileSync(bin, `#!/usr/bin/env node
import fs from "node:fs"; import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("1.6.7"); process.exit(0); }
if (process.argv.includes("--help")) { console.log("Usage of antigravity:"); process.exit(0); }
const app = process.argv.includes("--app-data-dir"), send = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", line => { const m = JSON.parse(line); fs.appendFileSync(${JSON.stringify(log)}, m.method + "\\n");
  if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
  if (m.method === "session/list") send({ id: m.id, result: { sessions: app ? [{ sessionId: "${ID}", cwd: "/work" }] : [] } });
  if (m.method === "session/load") { for (const update of JSON.parse(fs.readFileSync(${JSON.stringify(file)}, "utf8"))) send({ method: "session/update", params: { sessionId: "${ID}", update } }); send({ id: m.id, result: {} }); }
});`, { mode: 0o755 });
    vi.stubEnv("HOME", home); vi.stubEnv("NEXTING_ANTIGRAVITY_BIN", bin);
    const events: Array<Record<string, any>> = [], answers: unknown[] = [];
    let now: AntigravityAppView = { running: false, next: 2, inputs: [], waiting: [] };
    const companion = { ready: async () => true, look: async () => now, cancel: async () => {},
      send: async () => { store([user("before"), agent("ok", "step-1"), user("go")]);
        now = { ...now, running: true, inputs: [{ index: 2, text: "go", done: true }], waiting: [{ kind: "permission", trajectoryId: "t", stepIndex: 3, toolCallId: "c", title: "Run", action: "command", target: "ls", reason: "" }] }; return "yes" as const; },
      answer: async (_id: string, _at: unknown, reply: unknown) => { answers.push(reply); store([user("before"), agent("ok", "step-1"), user("go"), agent("done", "step-4")]); now = { ...now, running: false, waiting: [] }; return true; } };
    const sessions = createAcpSessions("antigravity", frame => events.push(frame), () => {}, { companion, log: () => {}, store: { home, processes: async () => ["/Applications/Antigravity.app/Contents/MacOS/Antigravity"] } });
    try {
      await sessions.list();
      const turn = sessions.dispatch({ type: "gb_prompt", sessionId: ID, requestId: "p", content: "go" });
      const request = await vi.waitFor(() => { const found = events.find(event => event.kind === "control_request"); expect(found).toBeDefined(); return found!; }, 15_000);
      expect(request.payload.payload).toMatchObject({ toolCall: { title: "Run", rawInput: { command: "ls" } }, options: [{ kind: "allow_once" }, { kind: "reject_once" }] });
      await sessions.dispatch({ type: "gb_control_response", sessionId: ID, promptId: request.payload.promptId, allow: true, payload: { optionId: "once" } });
      await turn;
      expect(answers).toEqual([{ allow: true }]);
      expect(events.filter(event => event.kind === "text").map(event => event.payload.text)).toEqual(["done"]);
      expect(events.filter(event => event.kind === "acp_record").map(event => event.payload.acp.kind)).toEqual(["user"]);
      expect(events.at(-1)).toMatchObject({ kind: "turn_completed", payload: { requestId: "p", outcome: "end_turn" } });
      expect(fs.readFileSync(log, "utf8")).not.toContain("session/prompt");
    } finally { sessions.stop(); }
  }, 30_000);
});
