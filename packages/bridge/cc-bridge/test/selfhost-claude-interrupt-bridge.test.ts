import { sessionOwnership } from "../src/session-ownership.js";
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { EnvelopeCodec } from "../src/e2e/codec.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence, SessionKeyStore } from "../src/e2e/key-store.js";
import type { PtyLike } from "../src/pty-mirror.js";
import { BrowserCodec } from "../../../../apps/web/src/crypto.js";
import * as tabRenames from "../src/engine/claude-tab-renames.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), file: "" }));
vi.mock("../src/pty-spawn.js", async original => ({
  ...await original<typeof import("../src/pty-spawn.js")>(),
  realSpawnPty: mocks.spawn, realSpawnPtySelfHealing: mocks.spawn,
}));
vi.mock("../src/scanner.js", () => ({
  discoverSessions: async () => [], discoverCodexSessions: async () => [],
  readFullTranscript: async () => [], listDir: async () => ({ path: "", parent: "", entries: [] }),
  findSessionFile: async () => mocks.file,
}));
vi.mock("../src/engine/claude-adapter.js", async original => ({
  ...await original<typeof import("../src/engine/claude-adapter.js")>(),
  resolveClaudeBin: () => "synthetic-cli", createClaudeAdapter: () => ({ runningMarkers: [] }),
}));
vi.mock("../src/claude-harness-command.js", async original => ({
  ...await original<typeof import("../src/claude-harness-command.js")>(),
  providerLaunchForResume: () => ({ extraEnv: {}, settingsArgs: [], source: "session-store" }),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); mocks.spawn.mockReset(); mocks.file = ""; });

it.each(["official", "process selfhost", "injected selfhost"])("registers the external Claude tab watcher only for the official bridge: %s", async profile => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "claude-tab-watch-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  const state = path.join(home, "state");
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", profile === "process selfhost" ? state : "");
  const watcher = { observe: vi.fn(), sample: vi.fn(), stop: vi.fn() };
  const register = vi.spyOn(tabRenames, "createClaudeTabRenameWatch").mockReturnValue(watcher);
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>(resolve => server.once("listening", resolve));
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { startBridge } = await import("../src/bridge.js");
  const handle = startBridge({
    url, endpoints: [url], fallbackIps: [], controlPlaneEnv: { NEXTING_CC_PROXY: "" },
    networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(home, "harness"),
    token: "synthetic-token", engine: "claude", home, hardwareDeviceId: null, machineFingerprint: null,
    engineEnv: profile === "injected selfhost" ? { NEXTING_SELF_HOSTED_STATE_DIR: state } : {},
    e2eSessionKeyPersistence: memorySessionKeyPersistence(),
    resolveEngineEgress: engine => ({ ok: true, engine, category: "direct", source: "direct-default", env: {} }), onLog() {},
  });
  try {
    expect(register).toHaveBeenCalledTimes(profile === "official" ? 1 : 0);
  } finally {
    await handle.stop();
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const sessionId = "20000000-0000-4000-8000-000000000001";
const turnId = "20000000-0000-4000-8000-000000000002";
const markerId = "20000000-0000-4000-8000-000000000003";
const termId = "synthetic-managed-term";
async function until(test: () => boolean, timeout = 4_000) {
  const deadline = performance.now() + timeout;
  while (!test()) {
    if (performance.now() >= deadline) throw new Error("bounded synthetic bridge wait expired");
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

it.each(["exact", "replaced-process", "pending-successor"])("Web creates, writes and fences owned-PTY Stop without a hub socket under a long private profile: %s", async mode => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-cc-stop-bridge-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  mocks.file = path.join(home, "session.jsonl"); fs.writeFileSync(mocks.file, "");
  const server = new WebSocketServer({ port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const state = path.join(home, "state-" + "界".repeat(50));
  fs.mkdirSync(state, { mode: 0o700 });
  expect(Buffer.byteLength(path.join(state, "cc-hub.sock"))).toBeGreaterThan(108);
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", state);
  vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", origin);
  vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "account-test");
  const identity = generateDeviceKeyPair(), phone = generateDeviceKeyPair(), cek = Buffer.alloc(32, 71);
  const persistence = memorySessionKeyPersistence(); persistence.save("account-test", "cc", sessionId, 1, cek);
  const phoneKeys = new SessionKeyStore({ load: () => phone, save() {} }, { accountScope: "account-test", engine: "cc", persistence });
  const opened: Array<Record<string, any>> = [], wire: Array<Record<string, any>> = [], errors: unknown[] = [];
  let socket: WebSocket | undefined, epoch = "", sequence = 0;
  const writes: string[] = [];
  let onData: ((data: string) => void) | undefined;
  const pty: PtyLike = { pid: 987654, onData: fn => { onData = fn; }, onExit() {}, write: data => writes.push(data), resize() {}, kill() {} };
  mocks.spawn.mockReturnValue(pty);
  vi.stubGlobal("fetch", async (input: string | Request | URL) => {
    const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
    expect(url.origin).toBe(origin);
    if (url.pathname.endsWith("/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.pathname.endsWith("/peer-keys")) return Response.json({ revision: 1, peers: [{ deviceId: "phone-test", publicKey: phone.publicKeyB64 }] });
    if (url.pathname.endsWith("/device-keys") || url.pathname.endsWith("/session-keys")) return Response.json({ ok: true });
    throw new Error("unexpected synthetic endpoint");
  });
  server.on("connection", peer => {
    socket = peer;
    peer.on("message", raw => {
      const frame = JSON.parse(raw.toString()); wire.push(frame);
      if (frame.type === "cc_hello") { epoch = frame.e2eBridgeEpoch; peer.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 })); }
      if (frame.type === "cc_event") {
        try { opened.push(new EnvelopeCodec(phoneKeys, () => true, "phone-test", epoch).decryptOutbound(frame) as Record<string, any>); }
        catch (error) { errors.push(error); }
      }
    });
  });
  const webCodec = new BrowserCodec(async () => cek, "phone-test", async () => ++sequence);
  async function send(frame: Record<string, any>) {
    // Exercise the actual Web encryption/canonical routing shape against the
    // real bridge; only the external CLI/PTY and account homes are synthetic.
    socket!.send(JSON.stringify(await webCodec.encrypt(frame, epoch, 1, 1)));
  }
  const append = (row: unknown) => fs.appendFileSync(mocks.file, JSON.stringify(row) + "\n");
  const { startBridge } = await import("../src/bridge.js");
  const handle = startBridge({ url: origin.replace("http:", "ws:"), token: "synthetic-token", bridgeId: "synthetic-cc",
    accountDeviceId: "synthetic-device", engine: "claude", home, snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2ePolicyMigrated: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: persistence,
    e2eDiscoverSessions: async () => [], controlPlaneEnv: { NEXTING_CC_PROXY: "" },
    networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(home, "harness"),
    resolveEngineEgress: engine => ({ ok: true, engine, category: "direct", source: "direct-default", env: {} }), onLog() {},
  });
  try {
    await until(() => wire.some(frame => frame.type === "e2e_policy_ack"));
    await send({ type: "cc_term_start", sessionId, termId: "external-term", cwd: home, cols: 100, rows: 30 });
    await until(() => wire.some(frame => frame.type === "cc_term_bye" && frame.termId === "external-term"));
    expect(mocks.spawn).not.toHaveBeenCalled();
    sessionOwnership("claude", "account-test", "synthetic-device", state).created(sessionId);
    await send({ type: "cc_term_start", sessionId, termId, cwd: home, cols: 100, rows: 30 });
    await until(() => !!onData); onData!("synthetic prompt\r\n");
    await send({ type: "cc_term_input", sessionId, termId, requestId: "send-request", data: "synthetic task\r" });
    await until(() => opened.some(frame => frame.kind === "send_receipt" && frame.payload.requestId === "send-request" && frame.payload.ok));
    append({ type: "user", sessionId, uuid: turnId, timestamp: new Date().toISOString(), message: { role: "user", content: "synthetic task" } });
    append({ type: "assistant", sessionId, uuid: randomUUID(), message: { role: "assistant", id: "msg_synthetic", content: [], stop_reason: null } });
    if (mode === "replaced-process") pty.pid = 987655;
    if (mode === "pending-successor") {
      await send({ type: "cc_term_input", sessionId, termId, requestId: "next-request", data: "next task\r" });
      await until(() => opened.some(frame => frame.kind === "send_receipt" && frame.payload.requestId === "next-request" && frame.payload.ok));
    }
    await send({ type: "cc_term_interrupt", sessionId, termId, requestId: "stop-request", expectedTurnId: turnId });
    await until(() => opened.some(frame => frame.kind === "interrupt_receipt" && frame.payload.requestId === "stop-request"));
    if (mode !== "exact") {
      expect(opened.find(frame => frame.kind === "interrupt_receipt")?.payload).toMatchObject({ ok: false, accepted: false });
      expect(writes.filter(data => data === "\x1b")).toEqual([]);
      expect(mocks.spawn).toHaveBeenCalledTimes(1);
      expect(errors).toEqual([]);
      return;
    }
    expect(opened.find(frame => frame.kind === "interrupt_receipt")?.payload).toMatchObject({ ok: true, accepted: true, state: "unknown", termId, turnId });
    expect(writes.filter(data => data === "\x1b")).toHaveLength(1);
    expect(opened.some(frame => frame.kind === "term_turn" && frame.payload.outcome === "interrupted")).toBe(false);
    await send({ type: "cc_term_interrupt", sessionId, termId, requestId: "stop-duplicate", expectedTurnId: turnId });
    await until(() => opened.some(frame => frame.kind === "interrupt_receipt" && frame.payload.requestId === "stop-duplicate"));
    expect(opened.find(frame => frame.payload?.requestId === "stop-duplicate")?.payload.accepted).toBe(false);
    expect(writes.filter(data => data === "\x1b")).toHaveLength(1);
    append({ type: "user", sessionId, uuid: markerId, timestamp: new Date().toISOString(), interruptedMessageId: "msg_synthetic", interruptedByShutdown: false,
      message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });
    await until(() => opened.some(frame => frame.kind === "term_turn" && frame.payload.outcome === "interrupted"));
    expect(opened.find(frame => frame.payload?.outcome === "interrupted")?.payload).toMatchObject({ requestId: "send-request", turnId, stopRequestId: "stop-request", eventId: markerId, interruptedMessageId: "msg_synthetic" });
    expect(errors).toEqual([]);
  } finally {
    handle.stop(); for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(fs.existsSync(path.join(state, "cc-hub.sock"))).toBe(false);
    expect(fs.existsSync(path.join(state, "cc-hub.sock.lock"))).toBe(false);
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15_000);
