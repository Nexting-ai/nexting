// Real service, Grok runtime/channel, ACP client and browser crypto. Only the
// native process transport is synthetic; no installed engine or model runs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import WebSocket from "ws";
import { initializeState } from "../../../relay/src/state.js";
import { createAgentControlService } from "../../../relay/src/server.js";
import { BrowserCodec, createIdentity, unwrap } from "../../../../apps/web/src/crypto.js";
import { taskOwnedServiceLockSpawn } from "./helpers/task-owned-service-lock.js";

const native = vi.hoisted(() => ({
  home: "/tmp/grok-create-uninitialized",
  serviceDirectory: "",
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  failCreate: false,
}));
vi.mock("../src/network-recovery-watch.js", () => ({ watchNetworkRecovery: () => () => {} }));
vi.mock("node:os", async original => {
  const module = await original<typeof import("node:os")>();
  return { ...module, default: { ...module, homedir: () => native.home }, homedir: () => native.home };
});
vi.mock("node:fs", async original => {
  const module = await original<typeof import("node:fs")>();
  const existsSync = (file: fs.PathLike) => String(file) === path.join(native.home, ".grok", "leader.sock") || module.existsSync(file);
  return { ...module, default: { ...module, existsSync }, existsSync };
});
vi.mock("node:child_process", async original => {
  const module = await original<typeof import("node:child_process")>();
  const { taskOwnedServiceLockSpawn } = await import("./helpers/task-owned-service-lock.js");
  return {
    execFileSync: () => "",
    execFile: (_file: string, _args: unknown, _options: unknown, callback: (error: Error) => void) => callback(new Error("synthetic_process_probe")),
    spawn: taskOwnedServiceLockSpawn(() => native.serviceDirectory, module.spawn),
  };
});
vi.mock("../src/engine/grok/resolve-bin.js", () => ({ resolveGrokBin: () => "/synthetic/grok" }));
vi.mock("../src/engine/grok/leader.js", () => ({ applyGrokUseLeaderConfig() {} }));
vi.mock("../src/engine/grok/stdio-transport.js", () => ({
  startGrokStdioTransport: () => {
    let receive: (value: unknown) => void = () => {};
    return {
      onMessage(handler: typeof receive) { receive = handler; },
      send(value: { id: number; method: string; params: Record<string, unknown> }) {
        native.calls.push({ method: value.method, params: value.params });
        queueMicrotask(() => receive(native.failCreate && value.method === "session/new"
          ? { id: value.id, error: { code: -32000, message: "synthetic_native_failure" } }
          : { id: value.id, result: value.method === "session/new" ? { sessionId: `synthetic-grok-${native.calls.length}` } : {} }));
      },
      stop() {},
      // Stands in for this bridge's own no-leader agent (a live pid that is not the test).
      child: { pid: process.ppid },
    };
  },
}));
vi.mock("../src/engine/ghostty-tab-pins.js", () => ({ listGhosttyPinnedTabsAsync: async () => [], applyGhosttyTabPins: () => ({}), persistGhosttyTabPins() {} }));

const savedEnv = { ...process.env };
let root = "";
let runtime: { stop(): void } | undefined;
let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  runtime?.stop(); runtime = undefined;
  for (const socket of sockets.splice(0)) socket.terminate();
  await service?.close(); service = undefined;
  native.serviceDirectory = "";
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")("synthetic lock exception still rejects engines, shells, foreign descriptors and unsafe sentinels", () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-grok-lock-guard-")));
  const directory = path.join(root, "service");
  const sentinel = path.join(directory, ".nexting");
  fs.mkdirSync(sentinel, { recursive: true, mode: 0o700 });
  const file = path.join(sentinel, "agent-control-service-owner.lock");
  const fd = fs.openSync(file, "wx+", 0o600);
  const other = fs.openSync(path.join(root, "other-empty-file"), "wx+", 0o600);
  const forwarded = vi.fn<typeof import("node:child_process").spawn>(() => { throw new Error("synthetic_lock_spawn_observed"); });
  const options: import("node:child_process").SpawnOptions = { stdio: ["ignore", "ignore", "ignore", fd], windowsHide: true };
  try {
    for (const platform of ["darwin", "linux"] as const) {
      const command = platform === "darwin" ? "/usr/bin/lockf" : "/usr/bin/flock";
      const args = platform === "darwin" ? ["-s", "-t", "0", "3"] : ["-n", "3"];
      const spawn = taskOwnedServiceLockSpawn(() => directory, forwarded, platform);
      expect(() => spawn(command, args, options)).toThrow("synthetic_lock_spawn_observed");
      const count = forwarded.mock.calls.length;
      for (const binary of ["claude", "codex", "cursor", "grok", "security", "/usr/bin/security", "/bin/sh", "flock", "/usr/bin/lockf;echo"]) {
        expect(() => spawn(binary, args, options)).toThrow("unexpected_real_process_spawn");
      }
      expect(() => spawn(command, [...args, "/bin/sh"], options)).toThrow("unexpected_real_process_spawn");
      expect(() => spawn(command, args, { ...options, shell: true })).toThrow("unexpected_real_process_spawn");
      expect(() => spawn(command, args, { ...options, env: {} })).toThrow("unexpected_real_process_spawn");
      expect(() => spawn(command, args, { ...options, stdio: ["ignore", "ignore", "ignore", other] })).toThrow("unexpected_real_process_spawn");
      expect(() => spawn(command, args, { ...options, stdio: ["ignore", "pipe", "ignore", fd] })).toThrow("unexpected_real_process_spawn");
      expect(() => taskOwnedServiceLockSpawn(() => "", forwarded, platform)(command, args, options)).toThrow("unexpected_real_process_spawn");
      fs.chmodSync(file, 0o644);
      expect(() => spawn(command, args, options)).toThrow("unexpected_real_process_spawn"); fs.chmodSync(file, 0o600);
      fs.writeSync(fd, "x");
      expect(() => spawn(command, args, options)).toThrow("unexpected_real_process_spawn"); fs.ftruncateSync(fd, 0);
      const alias = path.join(root, "lock-hardlink"); fs.linkSync(file, alias);
      expect(() => spawn(command, args, options)).toThrow("unexpected_real_process_spawn"); fs.unlinkSync(alias);
      fs.renameSync(file, alias); fs.symlinkSync(alias, file);
      expect(() => spawn(command, args, options)).toThrow("unexpected_real_process_spawn"); fs.unlinkSync(file); fs.renameSync(alias, file);
      expect(forwarded.mock.calls).toHaveLength(count);
    }
    expect(() => taskOwnedServiceLockSpawn(() => directory, forwarded, "win32")("/usr/bin/flock", ["-n", "3"], options)).toThrow("unexpected_real_process_spawn");
  } finally { fs.closeSync(other); fs.closeSync(fd); }
});

async function fixture() {
  vi.resetModules(); native.calls = []; native.failCreate = false;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-grok-create-"));
  native.serviceDirectory = path.join(fs.realpathSync(root), "service");
  native.home = path.join(root, "home");
  fs.mkdirSync(path.join(native.home, ".grok", "sessions"), { recursive: true });
  delete process.env.XAI_API_KEY;
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin, "fixture attempted external HTTP").toBe(origin);
    return realFetch(input, { ...init, redirect: "error" });
  });
  const { configureSelfHostedEnvironment } = await import("../src/selfhost/config.js");
  const connection = { ...owner.bridges.grok, serverUrl: origin, accountScope: owner.accountScope };
  const profile = path.join(root, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
  configureSelfHostedEnvironment(connection, profile, process.env);
  const browserIdentity = await createIdentity();
  const registered = await fetch(`${origin}/api/v1/grok/device-keys`, {
    method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserIdentity.publicKey }),
  });
  expect(registered.status).toBe(200);
  const { generateDeviceKeyPair } = await import("../src/e2e/crypto.js");
  const { SessionKeyStore, memorySessionKeyPersistence } = await import("../src/e2e/key-store.js");
  const { createGrokE2EKeys } = await import("../src/engine/grok/e2e-keys.js");
  const { SelfHostedGrokChannel } = await import("../src/selfhost/grok-channel.js");
  const { startGrokRuntime } = await import("../src/engine/grok/runtime.js");
  const identity = generateDeviceKeyPair();
  const store = new SessionKeyStore({ load: () => identity, save() {} }, { engine: "grok", accountScope: null, persistence: memorySessionKeyPersistence() });
  const url = origin.replace("http:", "ws:") + "/grok-bridge/connect";
  const keys = createGrokE2EKeys({ url, token: connection.token, bridgeId: connection.bridgeId, keyStore: store });
  runtime = await startGrokRuntime({ url, token: connection.token, sourceDeviceId: connection.bridgeId,
    home: native.home, machineFingerprint: null, sessionRoot: path.join(native.home, ".grok", "sessions"),
    e2eKeys: keys, selfHostedChannel: new SelfHostedGrokChannel(keys, store, connection.bridgeId),
    resolveEngineEgress: engine => ({ ok: true, engine, category: "direct", source: "direct-confirmed", env: {} }),
    connect(target, options) {
      expect(new URL(target).host).toBe(new URL(origin).host);
      const socket = new WebSocket(target, options as WebSocket.ClientOptions); sockets.push(socket); return socket;
    },
  });
  expect(native.calls.map(call => call.method)).toEqual(["initialize"]);
  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
  const frames: Array<Record<string, unknown>> = [];
  web.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "grok", bridgeId: connection.bridgeId }));
  await vi.waitFor(() => expect(frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready")).toBe(true), { timeout: 3000, interval: 10 });
  const hello = frames.find(frame => frame.type === "gb_hello")!;
  let sequence = 0;
  const browser = new BrowserCodec(async (sessionId, revision) => {
    const response = await fetch(`${origin}/api/v1/grok/session-keys?sessionId=${sessionId}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${owner.web.token}` } });
    expect(response.status).toBe(200);
    const result = await response.json() as { wrappedCek: string };
    return unwrap(result.wrappedCek, browserIdentity, sessionId);
  }, owner.web.deviceId, async () => ++sequence);
  let consumed = 0;
  const received: Array<Record<string, unknown>> = [];
  async function receiptFor(requestId: string) {
    await vi.waitFor(async () => {
      while (consumed < frames.length) {
        const wire = frames[consumed++]!;
        if (wire.type === "selfhost_grok_event") {
          const opened = await browser.decrypt(wire, connection.bridgeId, String(hello.e2eBridgeEpoch));
          received.push(opened.payload as Record<string, unknown>);
        }
      }
      expect(received.some(value => value.kind === "send_receipt" && (value.payload as Record<string, unknown>).requestId === requestId)).toBe(true);
    }, { timeout: 1000, interval: 10 });
    return received.find(value => value.kind === "send_receipt" && (value.payload as Record<string, unknown>).requestId === requestId)!.payload as Record<string, unknown>;
  }
  return {
    /** What a bridge started later reads. */
    async recorded(sessionId: string) {
      const { sessionOwnership } = await import("../src/session-ownership.js");
      return sessionOwnership("grok", owner.accountScope, connection.bridgeId, profile).owns(sessionId);
    },
    async prompt(sessionId: string) {
      const requestId = crypto.randomUUID();
      const frame = await browser.encrypt({ type: "selfhost_grok_request", sessionId: "__grok_control__", requestId,
        payload: { type: "gb_prompt", requestId, sessionId, content: "synthetic prompt" },
      }, String(hello.e2eBridgeEpoch), service!.store.value.peerRevisions.grok, keys.keyRevision!("__grok_control__"));
      web.send(JSON.stringify({ type: "selfhost_send", epoch: frames.find(frame => frame.type === "selfhost_ready")!.epoch, operationId: crypto.randomUUID(), frame }));
      return receiptFor(requestId);
    },
    async create(permission: { permissionMode?: unknown }) {
      const requestId = crypto.randomUUID();
      const frame = await browser.encrypt({ type: "selfhost_grok_request", sessionId: "__grok_control__", requestId,
        payload: { type: "gb_session_new", requestId, cwd: path.join(root, "project"), ...permission },
      }, String(hello.e2eBridgeEpoch), service!.store.value.peerRevisions.grok, keys.keyRevision!("__grok_control__"));
      web.send(JSON.stringify({ type: "selfhost_send", epoch: frames.find(frame => frame.type === "selfhost_ready")!.epoch, operationId: crypto.randomUUID(), frame }));
      await vi.waitFor(async () => {
        while (consumed < frames.length) {
          const wire = frames[consumed++]!;
          if (wire.type === "selfhost_grok_event") {
            expect(typeof wire.payload).toBe("string");
            const opened = await browser.decrypt(wire, connection.bridgeId, String(hello.e2eBridgeEpoch));
            received.push(opened.payload as Record<string, unknown>);
          }
        }
        expect(received.some(value => value.kind === "send_receipt" && (value.payload as Record<string, unknown>).requestId === requestId)).toBe(true);
      }, { timeout: 1000, interval: 10 });
      const receipts = received.filter(value => value.kind === "send_receipt" && (value.payload as Record<string, unknown>).requestId === requestId);
      expect(receipts).toHaveLength(1);
      return { requestId, payload: receipts[0]!.payload as Record<string, unknown> };
    },
  };
}

test("invalid Grok permission modes return an encrypted correlated failure without native create or prompt", async () => {
  const runtime = await fixture();
  for (const mode of ["default", "synthetic-sensitive-invalid", "", null, 1, {}, ["ask"]]) {
    const { requestId, payload } = await runtime.create({ permissionMode: mode });
    expect(payload).toEqual({ requestId, ok: false, error: "invalid_permission_mode", code: "INVALID_GROK_PERMISSION_MODE" });
    expect(native.calls.map(call => call.method)).toEqual(["initialize"]);
  }
});

test("valid Grok permission modes and omitted legacy default preserve native metadata and failure receipts", async () => {
  const runtime = await fixture();
  for (const [mode, meta] of [
    ["ask", { permissionMode: "default" }], ["auto", { autoMode: true }],
    ["acceptEdits", { permissionMode: "acceptEdits" }], ["always-approve", { yoloMode: true }],
    [undefined, { yoloMode: true }],
  ] as const) {
    const { requestId, payload } = await runtime.create(mode === undefined ? {} : { permissionMode: mode });
    expect(payload).toMatchObject({ requestId, ok: true, _meta: meta });
    expect(native.calls.at(-1)).toMatchObject({ method: "session/new", params: { _meta: meta } });
  }
  expect(native.calls.filter(call => call.method === "session/new")).toHaveLength(5);
  native.failCreate = true;
  const { requestId, payload } = await runtime.create({ permissionMode: "ask" });
  expect(payload).toMatchObject({ requestId, ok: false, _meta: { permissionMode: "default" } });
  expect(payload.error).toContain("synthetic_native_failure");
  expect(native.calls.filter(call => call.method === "session/prompt")).toHaveLength(0);
});

test("Grok keeps a record of what it creates and never runs another conversation", async () => {
  const f = await fixture();
  const created = String((await f.create({ permissionMode: "ask" })).payload.sessionId), before = native.calls.length;
  expect(await f.recorded(created)).toBe(true);
  expect(await f.prompt("somebody-elses")).toMatchObject({ ok: false, error: "external_session_unavailable" });
  expect(await f.recorded("somebody-elses")).toBe(false);
  expect(native.calls).toHaveLength(before);
});

test.skipIf(process.platform === "win32")("a session another local Grok process holds is refused before any native call", async () => {
  const f = await fixture();
  const sessionId = "01a1e842-0000-7000-8000-000000000001";
  fs.writeFileSync(path.join(native.home, ".grok", "active_sessions.json"),
    JSON.stringify([{ session_id: sessionId, pid: process.pid, cwd: "/synthetic" }]));
  const before = native.calls.length;
  const receipt = await f.prompt(sessionId);
  expect(receipt).toMatchObject({ ok: false, code: "grok_session_active_elsewhere" });
  expect(native.calls.slice(before)).toEqual([]);
});

test.skipIf(process.platform === "win32")("this bridge's own row cannot hide another holder of the same Grok session", async () => {
  const f = await fixture();
  const sessionId = "01a1e842-0000-7000-8000-000000000002";
  const file = path.join(native.home, ".grok", "active_sessions.json");
  // Own agent row first, then a live foreign holder of the same session.
  fs.writeFileSync(file, JSON.stringify([{ session_id: sessionId, pid: process.ppid }, { session_id: sessionId, pid: process.pid }]));
  expect(await f.prompt(sessionId)).toMatchObject({ ok: false, code: "grok_session_active_elsewhere" });
  // Only our own agent holds it: not refused as elsewhere.
  fs.writeFileSync(file, JSON.stringify([{ session_id: sessionId, pid: process.ppid }]));
  expect(await f.prompt(sessionId)).not.toMatchObject({ code: "grok_session_active_elsewhere" });
});
