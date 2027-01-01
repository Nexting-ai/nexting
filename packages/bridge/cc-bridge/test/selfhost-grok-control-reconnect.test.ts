import { sessionOwnership } from "../src/session-ownership.js";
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

const native = vi.hoisted(() => ({
  home: "/tmp/grok-create-uninitialized",
  serviceDirectory: "",
  probe: vi.fn((_command: string) => ""),
  readTerminalTabs: vi.fn(async () => []),
  calls: [] as Array<{ method: string; params: Record<string, unknown> }>,
  failCreate: false,
  closeAfterInitialize: false,
  transports: [] as Array<{ emit(value: unknown): void; close(): void; completePrompt(): void; alive: boolean; stops: number }>,
  responses: [] as Array<Record<string, unknown>>,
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
    execFileSync: native.probe,
    execFile: (_file: string, _args: unknown, _options: unknown, callback: (error: Error) => void) => callback(new Error("synthetic_process_probe")),
    spawn: taskOwnedServiceLockSpawn(() => native.serviceDirectory, module.spawn),
  };
});
vi.mock("../src/engine/grok/resolve-bin.js", () => ({ resolveGrokBin: () => "/synthetic/grok" }));
vi.mock("../src/engine/grok/leader.js", () => ({ applyGrokUseLeaderConfig() {} }));
vi.mock("../src/engine/grok/stdio-transport.js", () => ({
  startGrokStdioTransport: () => {
    let receive: (value: unknown) => void = () => {};
    const closed: Array<(error: Error) => void> = [];
    let failure: Error | undefined;
    let promptId = 0;
    const handle = {
      alive: true,
      stops: 0,
      emit(value: unknown) { receive(value); },
      close() {
        if (failure) return;
        failure = new Error("synthetic_native_closed");
        for (const handler of closed) handler(failure);
      },
      completePrompt() { receive({ id: promptId, result: { stopReason: "end_turn" } }); },
      onMessage(handler: typeof receive) { receive = handler; },
      onClose(handler: (error: Error) => void) { if (failure) handler(failure); else closed.push(handler); },
      send(value: { id: number; method?: string; params: Record<string, unknown> }) {
        if (failure) throw failure;
        if (!value.method) { native.responses.push(value); return; }
        native.calls.push({ method: value.method, params: value.params });
        if (value.method === "session/prompt") { promptId = value.id; return; }
        queueMicrotask(() => {
          receive({ id: value.id, result: {} });
          if (value.method === "initialize" && native.closeAfterInitialize) handle.close();
        });
      },
      stop() { handle.stops++; handle.alive = false; handle.close(); },
    };
    native.transports.push(handle);
    return handle;
  },
}));
vi.mock("../src/engine/ghostty-tab-pins.js", () => ({ listGhosttyPinnedTabsAsync: native.readTerminalTabs, applyGhosttyTabPins: () => ({}), persistGhosttyTabPins() {} }));

const savedEnv = { ...process.env };
let root = "";
let runtime: { stop(): void } | undefined;
let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined;
const sockets: WebSocket[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  releases.splice(0).forEach(release => release());
  runtime?.stop(); runtime = undefined;
  for (const socket of sockets.splice(0)) socket.terminate();
  await service?.close(); service = undefined;
  native.serviceDirectory = "";
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});
const sessionId = "synthetic-grok-control";
const permission = (promptId = "permission-one", options = [
  { optionId: "once", kind: "allow_once", name: "Allow once" },
  { optionId: "deny", kind: "reject_once", name: "Deny" },
]) => ({ jsonrpc: "2.0", id: promptId, method: "session/request_permission", params: {
  sessionId, promptId, options,
  toolCall: { toolCallId: "synthetic-tool", title: "Synthetic write", kind: "edit",
    rawInput: { variant: "Write", file_path: "/synthetic/marker", content: "synthetic" } },
} });
const wait = (check: () => unknown | Promise<unknown>) => vi.waitFor(check, { timeout: 2500, interval: 10 });

async function fixture(closeAfterInitialize = false, externalSessionId?: string, created = true) {
  vi.resetModules(); native.calls = []; native.transports = []; native.responses = [];
  native.closeAfterInitialize = closeAfterInitialize;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-grok-control-"));
  native.serviceDirectory = path.join(fs.realpathSync(root), "service");
  native.home = path.join(root, "home");
  const cwd = path.join(root, "project");
  const sessionRoot = path.join(native.home, ".grok", "sessions");
  const directory = path.join(sessionRoot, encodeURIComponent(cwd), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  if (externalSessionId) {
    fs.writeFileSync(path.join(native.home, ".grok", "active_sessions.json"),
      JSON.stringify([{ session_id: externalSessionId, pid: process.pid }]));
  }
  fs.writeFileSync(path.join(directory, "summary.json"), JSON.stringify({ info: { id: sessionId, cwd },
    generated_title: "Synthetic session", updated_at: Date.now() / 1000 }));
  delete process.env.XAI_API_KEY;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const timeout = globalThis.setTimeout;
  let recover: (() => void) | undefined;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const handle = timeout(callback, delay, ...args);
    if (delay === 30_000) recover = () => { clearTimeout(handle); callback(...args); };
    return handle;
  }) as typeof setTimeout);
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
  if (created) sessionOwnership("grok", connection.accountScope, connection.bridgeId, profile).created(sessionId);
  async function register(web = owner.web) {
    const identity = await createIdentity();
    const response = await fetch(`${origin}/api/v1/grok/device-keys`, {
      method: "POST", headers: { authorization: `Bearer ${web.token}`, "content-type": "application/json" },
      body: JSON.stringify({ deviceId: web.deviceId, deviceKind: "phone", publicKey: identity.publicKey }),
    });
    expect(response.status).toBe(200);
    return { web, identity, sequence: 0 };
  }
  const peer = await register();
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
    home: native.home, machineFingerprint: null, sessionRoot, e2eKeys: keys,
    selfHostedChannel: new SelfHostedGrokChannel(keys, store, connection.bridgeId),
    resolveEngineEgress: engine => ({ ok: true, engine, category: "direct", source: "direct-confirmed", env: {} }),
    connect(target, options) {
      expect(new URL(target).host).toBe(new URL(origin).host);
      const socket = new WebSocket(target, options as WebSocket.ClientOptions); sockets.push(socket); return socket;
    },
  });
  const nativeRecovery = recover;
  async function connect(target = peer) {
    const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
    const frames: Array<Record<string, unknown>> = [], received: Array<Record<string, unknown>> = [];
    web.on("message", raw => frames.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
    web.send(JSON.stringify({ type: "selfhost_auth", token: target.web.token, engine: "grok", bridgeId: connection.bridgeId }));
    await wait(() => expect(frames.some(frame => frame.type === "selfhost_ready")).toBe(true));
    const browser = new BrowserCodec(async (id, revision) => {
      const response = await fetch(`${origin}/api/v1/grok/session-keys?sessionId=${id}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${target.web.token}` } });
      expect(response.status).toBe(200);
      const result = await response.json() as { wrappedCek: string };
      return unwrap(result.wrappedCek, target.identity, id);
    }, target.web.deviceId, async () => ++target.sequence);
    let consumed = 0;
    const drain = async () => {
      const hello = frames.find(frame => frame.type === "gb_hello");
      while (hello && consumed < frames.length) {
        const wire = frames[consumed++]!;
        if (wire.type === "selfhost_grok_event") {
          expect(typeof wire.payload).toBe("string");
          const opened = await browser.decrypt(wire, connection.bridgeId, String(hello.e2eBridgeEpoch));
          received.push(opened.payload as Record<string, unknown>);
        }
      }
    };
    return { web, frames, received, drain,
      async ready() { await wait(async () => { await drain(); expect(received.some(frame => frame.type === "gb_snapshot")).toBe(true); }); },
      async send(payload: Record<string, unknown>) {
        const hello = frames.find(frame => frame.type === "gb_hello")!;
        const requestId = crypto.randomUUID();
        const frame = await browser.encrypt({ type: "selfhost_grok_request", sessionId: "__grok_control__", requestId, payload },
          String(hello.e2eBridgeEpoch), service!.store.value.peerRevisions.grok, keys.keyRevision!("__grok_control__"));
        web.send(JSON.stringify({ type: "selfhost_send", epoch: frames.find(frame => frame.type === "selfhost_ready")!.epoch, operationId: crypto.randomUUID(), frame }));
      },
      controls() { return received.filter(frame => frame.kind === "control_request"); },
      async close() { if (web.readyState === WebSocket.CLOSED) return; await new Promise<void>(resolve => { web.once("close", resolve); web.close(); }); },
    };
  }
  const first = await connect(); await first.ready();
  return { first, connect, keys, origin,
    recover() { expect(nativeRecovery).toBeDefined(); nativeRecovery!(); },
    holdKeys() {
      let release!: () => void, entered = false;
      const gate = new Promise<void>(resolve => { release = resolve; }); releases.push(release);
      function requireBatch(value: typeof keys): asserts value is typeof keys & { ensureSessions: (ids: string[]) => Promise<void> } {
        if (typeof value.ensureSessions !== "function") throw new Error("synthetic_fixture_requires_batch_keys");
      }
      requireBatch(keys);
      const ensure = keys.ensureSessions.bind(keys);
      const spy = vi.spyOn(keys, "ensureSessions").mockImplementation(async ids => { entered = true; await gate; return ensure(ids); });
      return { entered: () => entered, release() { spy.mockRestore(); release(); } };
    },
    async newPeer() {
      const response = await fetch(`${origin}/selfhost/pair`, { method: "POST",
        headers: { authorization: `Bearer ${owner.adminToken}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "Synthetic peer", engines: ["grok"] }) });
      expect(response.status).toBe(201);
      return register(await response.json() as typeof owner.web);
    },
  };
}

/** A native connector cannot emit before ACP initialize completes and the
 * runtime attaches to it; wait for that instead of only its creation. */
async function recoverNative(f: { recover(): void }) {
  f.recover();
  await wait(() => expect(native.transports).toHaveLength(2));
  await wait(() => expect(native.calls.filter(call => call.method === "initialize")).toHaveLength(2));
  await new Promise(resolve => setImmediate(resolve));
}

type Browser = Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["connect"]>>;
async function expectControl(web: Browser, promptId = "permission-one") {
  await wait(async () => { await web.drain(); expect(web.controls().some(frame => (frame.payload as Record<string, unknown>).promptId === promptId)).toBe(true); });
  return web.controls().find(frame => (frame.payload as Record<string, unknown>).promptId === promptId)!;
}

test("connecting a self-hosted Grok receiver schedules no usage-history scans", async () => {
  const intervals = vi.spyOn(globalThis, "setInterval");
  await fixture();
  expect(vi.mocked(setTimeout).mock.calls.map(([, delay]) => delay)).not.toContain(10_000);
  expect(intervals.mock.calls.map(([, delay]) => delay)).not.toContain(20 * 60_000);
});

test("an idle external Grok row cannot be loaded, prompted or stopped", async () => {
  const f = await fixture(false, undefined, false);
  for (const type of ["gb_prompt", "gb_session_cancel"]) {
    await f.first.send({ type, sessionId, requestId: type, content: "not delivered" });
    await wait(async () => {
      await f.first.drain();
      expect(f.first.received).toContainEqual(expect.objectContaining({ kind: "send_receipt",
        payload: expect.objectContaining({ requestId: type, ok: false, error: "external_session_unavailable" }) }));
    });
  }
  expect(native.calls.some(call => ["session/load", "session/prompt", "session/cancel"].includes(call.method))).toBe(false);
});

test("an external Grok holder stays readable without probing the shared leader or its terminal", async () => {
  native.probe.mockClear(); native.readTerminalTabs.mockClear();
  const f = await fixture(false, sessionId);
  const rows = f.first.received.filter(frame => frame.type === "gb_snapshot").flatMap(frame => frame.sessions as Record<string, unknown>[]);
  expect(rows).toContainEqual(expect.objectContaining({ sessionId, controlDisabledReason: "grok_session_active_elsewhere" }));
  expect(native.probe.mock.calls.map(([command]) => command)).not.toContain("/usr/sbin/lsof");
  expect(native.readTerminalTabs).not.toHaveBeenCalled();
});

test("same browser reconnect restores exact pending permission after a fresh encrypted snapshot without answering", async () => {
  const f = await fixture(); const request = permission();
  native.transports[0]!.emit(request); await expectControl(f.first);
  await f.first.close(); const second = await f.connect(); await second.ready();
  const frame = await expectControl(second);
  expect((frame.payload as Record<string, unknown>).payload).toEqual(request.params);
  expect(second.received.indexOf(frame)).toBeGreaterThan(second.received.findIndex(row => row.type === "gb_snapshot"));
  expect(native.responses).toHaveLength(0);
});

test("a new peer receives pending details only after its session keys are ready", async () => {
  const f = await fixture(); native.transports[0]!.emit(permission()); await expectControl(f.first);
  const held = f.holdKeys(); const peer = await f.newPeer(); const second = await f.connect(peer);
  await wait(() => expect(held.entered()).toBe(true)); await second.drain();
  expect(second.received).toHaveLength(0);
  held.release(); await second.ready(); await expectControl(second);
  const response = await fetch(`${f.origin}/api/v1/grok/session-keys?sessionId=${sessionId}&keyRevision=${f.keys.keyRevision!(sessionId)}`, { headers: { authorization: `Bearer ${peer.web.token}` } });
  expect(response.status).toBe(200); expect(native.responses).toHaveLength(0);
});

test("an answered permission during key synchronization and duplicate answers never revive its details", async () => {
  const f = await fixture(); const held = f.holdKeys(); native.transports[0]!.emit(permission());
  await expectControl(f.first); await wait(() => expect(held.entered()).toBe(true));
  await f.first.send({ type: "gb_control_response", sessionId, promptId: "permission-one", allow: false });
  await wait(() => expect(native.responses).toHaveLength(1));
  held.release(); await wait(async () => { await f.first.drain(); expect(f.first.received.some(frame => frame.kind === "control_resolved")).toBe(true); });
  await f.first.send({ type: "gb_control_response", sessionId, promptId: "permission-one", allow: true });
  await f.first.close(); const second = await f.connect(); await second.ready(); await second.drain();
  expect(second.controls()).toHaveLength(0); expect(native.responses).toHaveLength(1);
});

test("no matching native allow option keeps a failed response pending across reconnect", async () => {
  const f = await fixture(); native.transports[0]!.emit(permission("permission-one", [{ optionId: "deny", kind: "reject_once", name: "Deny" }]));
  await expectControl(f.first);
  await f.first.send({ type: "gb_control_response", sessionId, promptId: "permission-one", allow: true });
  await wait(async () => { await f.first.drain(); expect(f.first.received.some(frame => frame.kind === "control_resolved" && (frame.payload as Record<string, unknown>).ok === false)).toBe(true); });
  await f.first.close(); const second = await f.connect(); await second.ready(); await expectControl(second);
  expect(native.responses).toHaveLength(0);
});

test("native terminal outcome while snapshot keys wait cannot restore an ended permission", async () => {
  const f = await fixture();
  await f.first.send({ type: "gb_prompt", sessionId, requestId: "synthetic-turn", content: "synthetic" });
  await wait(() => expect(native.calls.some(call => call.method === "session/prompt")).toBe(true));
  // The initial control event is immediate, but its snapshot also republishes
  // the request after synchronizing keys. Hold that sync before emitting so
  // it cannot deliver a still-live request to the new peer before end_turn.
  const held = f.holdKeys();
  native.transports[0]!.emit(permission()); await expectControl(f.first);
  await wait(() => expect(held.entered()).toBe(true));
  await f.first.close(); const second = await f.connect();
  await second.drain(); expect(second.controls()).toHaveLength(0);
  native.transports[0]!.completePrompt();
  held.release(); await second.ready(); await second.drain(); expect(second.controls()).toHaveLength(0);
});

test("a replacement pending object during key synchronization is published only with its own snapshot", async () => {
  const f = await fixture(); const held = f.holdKeys();
  native.transports[0]!.emit(permission()); await expectControl(f.first);
  await wait(() => expect(held.entered()).toBe(true));
  native.transports[0]!.emit(permission("replacement")); await expectControl(f.first, "replacement");
  held.release();
  await wait(async () => {
    await f.first.drain();
    expect(f.first.received.some(frame => frame.type === "gb_snapshot" &&
      (frame.sessions as Array<Record<string, unknown>>).some(row => row.pendingPromptId === "replacement"))).toBe(true);
  });
  expect(f.first.controls().filter(frame => (frame.payload as Record<string, unknown>).promptId === "permission-one")).toHaveLength(1);
  await f.first.close(); const second = await f.connect(); await second.ready(); await expectControl(second, "replacement");
  expect(second.controls().every(frame => (frame.payload as Record<string, unknown>).promptId === "replacement")).toBe(true);
});

test("native pipe failure stops only its owned connector once and late callbacks cannot replay after replacement", async () => {
  const f = await fixture(); native.transports[0]!.emit(permission()); await expectControl(f.first);
  const original = native.transports[0]!;
  // A pipe/JSONL-reader failure reports close while its process is alive.
  expect(original.alive).toBe(true); original.close();
  expect(original.alive).toBe(false); expect(original.stops).toBe(1);
  original.close(); expect(original.stops).toBe(1);
  original.emit(permission("late-old-permission"));
  await f.first.close(); const second = await f.connect(); await second.ready(); await second.drain();
  expect(second.controls()).toHaveLength(0);
  await recoverNative(f);
  original.emit(permission("late-old-permission"));
  native.transports[1]!.emit(permission("new-native-permission")); await expectControl(second, "new-native-permission");
  await second.close(); const third = await f.connect(); await third.ready(); await expectControl(third, "new-native-permission");
  expect(third.controls().every(frame => (frame.payload as Record<string, unknown>).promptId === "new-native-permission")).toBe(true);
  expect(native.responses).toHaveLength(0);
  expect(native.transports[1]!.alive).toBe(true);
  runtime!.stop(); runtime = undefined;
  expect(original.stops).toBe(1);
  expect(native.transports[1]!.stops).toBe(1);
  expect(native.transports[1]!.alive).toBe(false);
});

test("native close before the runtime attaches its listener is observed without a live socket", async () => {
  const f = await fixture(true);
  native.closeAfterInitialize = false;
  native.transports[0]!.emit(permission("already-dead"));
  await recoverNative(f);
  native.transports[1]!.emit(permission("new-native-permission")); await expectControl(f.first, "new-native-permission");
  expect(f.first.controls().every(frame => (frame.payload as Record<string, unknown>).promptId === "new-native-permission")).toBe(true);
});
