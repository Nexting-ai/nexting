import { afterEach, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { ChildLike } from "../src/session-runner.js";
import { memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import { managedThreadLedgerPath, readManagedThreadLedger } from "../src/codex-managed-thread-ledger.js";

type Frame = Record<string, any>;
const fixture = vi.hoisted(() => ({ spawn: vi.fn() }));

// Model execution and Desktop discovery are synthetic, while the bridge's
// creation, native lifecycle, ledger persistence and snapshots remain real.
// No installed CLI, real login, native socket or official state is accessed.
vi.mock("../src/codex-daemon-transport.js", async original => ({
  ...await original<typeof import("../src/codex-daemon-transport.js")>(),
  createCodexDaemonSpawn: () => fixture.spawn,
  startCodexDaemonWatchdog: () => ({ ensureLive() {}, stop() {} }),
}));
vi.mock("../src/engine/codex-account-follow.js", async original => {
  const actual = await original<typeof import("../src/engine/codex-account-follow.js")>();
  return { ...actual, CodexAccountFollower: class extends actual.CodexAccountFollower {
    constructor() { super({ readConfig: () => "", readAuth: () => JSON.stringify({ tokens: { access_token:
      `header.${Buffer.from(JSON.stringify({ exp: 4102444800, "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-ledger", chatgpt_user_id: "synthetic-user" } })).toString("base64url")}.sig` } }) }); }
  } };
});
vi.mock("../src/engine/codex-engine-select.js", async original => ({
  ...await original<typeof import("../src/engine/codex-engine-select.js")>(),
  createCodexDesktopRuntime: () => ({ isAvailable: () => false, isReady: () => false, isThreadHosted: () => false,
    makeAdapter() { throw new Error("synthetic_desktop_must_not_execute"); }, makeChild() { throw new Error("synthetic_desktop_must_not_execute"); } }),
}));
vi.mock("../src/codex-thread-source.js", async original => ({
  ...await original<typeof import("../src/codex-thread-source.js")>(),
  createCodexThreadSource: () => ({ listSessions: async () => [], readTitle: async () => null, stop() {} }),
}));
vi.mock("../src/codex-managed-thread-ledger.js", async original => ({
  ...await original<typeof import("../src/codex-managed-thread-ledger.js")>(),
  // Prove recovery from this bridge's own creation receipt, independently of
  // the optional database backfill or any later Desktop catalog import.
  readManagedStateDbThreads: async () => [],
}));
vi.mock("../src/mcp-config.js", () => ({
  cloudHttpBaseFromWsUrl: (raw: string) => raw.replace(/^ws/, "http"),
  removeAllCodexMcpConfig() {}, writeMcpConfig: () => null, cleanupMcpConfig() {}, releaseMcpRelay() {},
  scrubLegacyBusTokenConfigs: () => ({ removedFiles: 0, strippedCodexBlocks: 0 }),
}));

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function eventually(predicate: () => boolean, description: string): Promise<void> {
  await vi.waitFor(() => expect(predicate(), description).toBe(true), { timeout: 5000, interval: 10 });
}

test.each([
  { cwd: "/synthetic-user-projects/isolated-ledger-project", visible: true },
  { cwd: "/private/tmp/synthetic-ledger-project", visible: false },
])("completed managed $cwd remains correctly scoped after a fresh bridge", async ({ cwd, visible }) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-ledger-restart-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.stubEnv("NEXTING_CODEX_HOME", path.join(home, "codex-home"));
  const inert = path.join(home, process.platform === "win32" ? "codex.cmd" : "codex");
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(home, "codex.cjs"), "process.exit(93);\n");
    fs.writeFileSync(inert, '@echo off\r\nnode "%dp0%\\codex.cjs" %*\r\n');
  } else fs.writeFileSync(inert, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  for (const name of ["NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN"]) vi.stubEnv(name, inert);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accountScope: "synthetic-ledger", enabled: false, revision: 1 })));
  const canonical = "019ef7f4-7978-7d51-9e5a-b54e6c6081ef";
  const writes: Frame[] = [];
  let nativeOutput: EventEmitter | undefined;
  fixture.spawn.mockReset().mockImplementation(() => {
    const stdout = nativeOutput = new EventEmitter(); const events = new EventEmitter();
    return {
      stdin: { write: (line: string) => {
        const message = JSON.parse(line); writes.push(message);
        queueMicrotask(() => {
          const reply = (result: unknown) => stdout.emit("data", Buffer.from(JSON.stringify({ id: message.id, result }) + "\n"));
          if (message.method === "initialize") reply({ userAgent: "codex/synthetic" });
          if (message.method === "account/login/start") reply({ type: "chatgptAuthTokens" });
          if (message.method === "account/read") reply({ account: { type: "chatgpt" } });
          if (["thread/start", "thread/read", "thread/resume"].includes(message.method)) reply({ thread: { id: canonical, cwd, turns: [], status: { type: "idle" } } });
          if (message.method === "turn/start") reply({ turn: { id: "synthetic-native-turn", items: [], status: "inProgress" } });
        });
      } }, stdout, stderr: new EventEmitter(), on: events.on.bind(events), kill: () => events.emit("exit", 0),
    } as ChildLike;
  });
  const { startBridge } = await import("../src/bridge.js");
  const start = async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 }); const frames: Frame[] = [];
    let socket: WebSocket | undefined;
    server.on("connection", ws => {
      socket = ws; ws.on("message", raw => {
        const frame = JSON.parse(raw.toString()); frames.push(frame);
        if (frame.type === "cc_hello") ws.send(JSON.stringify({ type: "e2e_policy", enabled: false, revision: 1 }));
      });
    });
    await new Promise<void>(resolve => server.once("listening", resolve));
    const handle = startBridge({ home, engine: "codex", codexManagedLedger: true,
      url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "pbt.synthetic.ledger",
      hardwareDeviceId: null, machineFingerprint: null, controlPlaneEnv: { NEXTING_CC_PROXY: "" },
      networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
      harnessSessionsDir: path.join(home, "unused-harness"), e2eEnabled: false, e2ePolicyMigrated: true,
      e2eSessionKeyPersistence: memorySessionKeyPersistence(), snapshotIntervalMs: 60_000, onLog: () => {},
    });
    let stopped = false;
    const stop = async () => { if (stopped) return; stopped = true; await handle.stop(); for (const client of server.clients) client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())); };
    cleanups.push(stop);
    await eventually(() => frames.some(frame => frame.type === "cc_snapshot"), "empty official catalog synchronized");
    return { frames, stop, send: (frame: Frame) => socket!.send(JSON.stringify(frame)) };
  };
  const first = await start();
  first.send({ type: "cc_create_turn", provisionalSessionId: "new:ledger-test", intentId: "ledger-test", cwd, content: "Synthetic completed task" });
  await eventually(() => first.frames.some(frame => frame.kind === "create_turn_receipt" && frame.payload?.ok === true), "canonical native creation accepted");
  const emit = (method: string, params: Frame) => nativeOutput!.emit("data", Buffer.from(JSON.stringify({ method, params }) + "\n"));
  emit("turn/started", { threadId: canonical, turn: { id: "synthetic-native-turn", status: "inProgress" } });
  await eventually(() => first.frames.some(frame => frame.kind === "term_turn" && frame.payload?.running === true), "native turn started");
  emit("turn/completed", { threadId: canonical, turn: { id: "synthetic-native-turn", status: "completed", items: [] } });
  await eventually(() => first.frames.some(frame => frame.kind === "term_turn" && frame.payload?.running === false), "native turn completed");
  const count = first.frames.filter(frame => frame.type === "cc_snapshot").length;
  first.send({ type: "cc_refresh_sessions", requestId: "synthetic-after-idle" });
  await eventually(() => first.frames.filter(frame => frame.type === "cc_snapshot").length > count, "fresh catalog after native completion");
  const idle = first.frames.filter(frame => frame.type === "cc_snapshot").at(-1)!;
  expect(idle.sessions.some((row: Frame) => row.sessionId === canonical)).toBe(visible);
  const ledger = readManagedThreadLedger(managedThreadLedgerPath());
  expect(Boolean(ledger[canonical])).toBe(visible);
  if (visible) expect(ledger[canonical].cwd).toBe(cwd);
  await first.stop();
  const executions = writes.filter(frame => frame.method === "turn/start").length;
  const restarted = await start();
  const restored = restarted.frames.find(frame => frame.type === "cc_snapshot")!;
  expect(restored.sessions.some((row: Frame) => row.sessionId === canonical)).toBe(visible);
  if (visible) expect(restored.sessions.find((row: Frame) => row.sessionId === canonical)).toMatchObject({ cwd, status: "idle", origin: "bridge" });
  expect(writes.filter(frame => frame.method === "turn/start")).toHaveLength(executions);
  expect(writes.filter(frame => frame.method === "thread/start")).toHaveLength(1);
  const external = "019ef7f4-7978-7d51-9e5a-b54e6c6081ea";
  const baseline = fixture.spawn.mock.calls.length;
  restarted.send({ type: "cc_send", sessionId: external, requestId: "external", cwd, content: "Do not run" });
  await eventually(() => restarted.frames.some(frame => frame.kind === "send_receipt" &&
    frame.payload?.requestId === "external" && frame.payload?.error === "external_session_unavailable"),
    "unloaded external session stays external");
  expect(fixture.spawn).toHaveBeenCalledTimes(baseline);
  restarted.send({ type: "cc_send", sessionId: canonical, requestId: "owned", cwd, content: "Resume" });
  await eventually(() => writes.some(frame => frame.method === "thread/resume" &&
    frame.params?.threadId === canonical), "a native creation receipt survives restart");
  expect(writes.filter(frame => frame.method === "thread/resume")).toHaveLength(1);
}, 20_000);
