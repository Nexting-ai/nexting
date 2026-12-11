// Push end to end with no Apple, model or external network: a phone registers
// its APNs token over the relay to a real Claude Code bridge, a native turn
// finishes, the computer launcher asks the real push gateway, and a fake APNs
// transport receives exactly one alert. Revoking the phone deletes it.
import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { initializeState } from "../../packages/relay/src/state.js";
import { createAgentControlService } from "../../packages/relay/src/server.js";
import { BRIDGE_PATHS } from "../../packages/relay/src/protocol.js";
import { createIdentity } from "../../apps/web/src/crypto.js";
import { BrowserPushRegistration } from "../../apps/web/src/push-registration.js";
import { startGateway } from "../../packages/push/test/helpers.js";
// @ts-expect-error plain ESM launcher modules
import { createComputerPush } from "../../deploy/computer-push.mjs";
// @ts-expect-error plain ESM launcher modules
import { loadOrCreateComputerIdentity } from "../../deploy/computer-identity.mjs";
const require = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = require("ws") as typeof import("../../packages/relay/node_modules/@types/ws/index.js");

const TOKEN = "c0ffee".repeat(10) + "abcd";

test("phone registers through the relay; a finished Claude Code turn sends one alert; revocation deletes the registration", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-push-"));
  const home = path.join(root, "home");
  const bucket = path.join(home, ".claude", "projects", "-synthetic-project"); await mkdir(bucket, { recursive: true });
  const sessionId = "30000000-0000-4000-8000-000000000001";
  const cwd = path.join(root, "synthetic-project"); await mkdir(cwd);
  const file = path.join(bucket, `${sessionId}.jsonl`);
  const ids = () => ({ user: randomUUID(), reply: randomUUID(), end: randomUUID(), at: new Date().toISOString() });
  const rows = (question: string, id = ids()) => ({
    user: JSON.stringify({ type: "user", sessionId, cwd, uuid: id.user, timestamp: id.at, message: { role: "user", content: question } }) + "\n",
    end: [
      { type: "assistant", sessionId, cwd, uuid: id.reply, timestamp: id.at, message: { id: `msg_${id.reply.replace(/-/g, "")}`, role: "assistant", content: [{ type: "text", text: "synthetic answer" }], stop_reason: "end_turn" } },
      { type: "system", subtype: "turn_duration", sessionId, cwd, uuid: id.end, timestamp: id.at, durationMs: 10 },
    ].map(row => JSON.stringify(row)).join("\n") + "\n",
  });
  const turn = (question: string) => { const parts = rows(question); return parts.user + parts.end; };
  // A turn finished before the bridge started: its replay must not notify.
  await writeFile(file, turn("synthetic push question"));

  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const bin = path.join(root, "bin"); await mkdir(bin);
  await writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 });
  const inertCli = path.join(bin, "inert-cli"); await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;

  const gateway = await startGateway();
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);

  // The launcher's push coordinator, reached over the bridge's parent IPC
  // (here this process stands in for the guardian and launcher).
  const computerHome = path.join(root, "computer");
  const identity = await loadOrCreateComputerIdentity(computerHome);
  const toGateway: { method: string; url: string; body?: string }[] = [];
  const realFetch = globalThis.fetch;
  const push = createComputerPush({ mode: "hosted", gatewayUrl: "http://127.0.0.1:1", home: computerHome, identity, label: "Synthetic Mac",
    fetch: (url: string, init: RequestInit) => { toGateway.push({ method: String(init.method), url, body: init.body as string | undefined }); return realFetch(url.replace("http://127.0.0.1:1", gateway.base), init); },
    listGrants: async () => new Set([owner.web.deviceId]), now: gateway.now });
  const ipc = process as unknown as { send?: unknown; connected?: unknown };
  const savedSend = ipc.send, savedConnected = Object.getOwnPropertyDescriptor(process, "connected");
  ipc.send = (message: unknown) => { push.handle(message, (reply: unknown) => setImmediate(() => process.emit("message" as never, reply as never))); return true; };
  Object.defineProperty(process, "connected", { value: true, configurable: true, writable: true });

  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.ok(url.origin === origin || url.origin === gateway.base, "fixture attempted external HTTP");
    return originalFetch(input, { ...init, redirect: "error" });
  });
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    handle?.stop(); for (const socket of sockets) socket.terminate(); await service.close(); await gateway.close();
    if (savedSend === undefined) delete ipc.send; else ipc.send = savedSend;
    if (savedConnected) Object.defineProperty(process, "connected", savedConnected); else delete ipc.connected;
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });

  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const phone = await createIdentity();
  const keyResult = await fetch(`${origin}/api/v1/cc/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: phone.publicKey }) });
  assert.equal(keyResult.status, 200);
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  const bridgeIdentity = generateDeviceKeyPair();
  const logs: string[] = [];
  handle = startBridge({ url: origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, token: connection.token,
    bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId, home, engine: "claude",
    endpoints: [origin.replace("http:", "ws:") + BRIDGE_PATHS.cc], fallbackIps: [],
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2eIdentityStore: { load: () => bridgeIdentity, save() {} }, e2eSessionKeyPersistence: memorySessionKeyPersistence(),
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
  });

  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
  const frames: Record<string, any>[] = [];
  web.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "cc", bridgeId: connection.bridgeId }));
  const until = async (what: string, ready: () => unknown, ms = 8000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const value = ready();
      if (value) return value;
      if (Date.now() >= deadline) assert.fail(`timeout: ${what}\n${logs.filter(line => /fail|reject/i.test(line)).join("\n")}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await until("bridge ready", () => frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready"));
  const ready = frames.find(frame => frame.type === "selfhost_ready")!;
  const hello = frames.find(frame => frame.type === "cc_hello")!;
  assert.equal(hello.pushRegistration, "selfhost-push-v1");
  const directory = await (await fetch(`${origin}/api/v1/cc/peer-keys?exclude=${owner.web.deviceId}`, { headers: { authorization: `Bearer ${owner.web.token}` } })).json() as { revision: number; peers: { deviceId: string; publicKey: string }[] };
  const bridgeKey = directory.peers.find(peer => peer.deviceId === connection.bridgeId)!.publicKey;
  assert.equal(bridgeKey, bridgeIdentity.publicKeyB64);

  const register = async (request: ConstructorParameters<typeof BrowserPushRegistration>[3]) => {
    const scope = { accountScope: owner.accountScope, engine: "cc" as const, bridgeId: connection.bridgeId, sourceDeviceId: connection.accountDeviceId,
      senderDeviceId: owner.web.deviceId, bridgeEpoch: String(hello.e2eBridgeEpoch), peerRevision: directory.revision, requestId: randomUUID() };
    const exchange = new BrowserPushRegistration(scope, phone, bridgeKey, request);
    web.send(JSON.stringify({ type: "selfhost_push", epoch: ready.epoch, frame: await exchange.begin() }));
    const challenge = await until("challenge", () => frames.find(frame => frame.type === "selfhost_push_challenge" && frame.requestId === scope.requestId));
    web.send(JSON.stringify({ type: "selfhost_push", epoch: ready.epoch, frame: await exchange.receive(challenge) }));
    const result = await until("result", () => frames.find(frame => frame.type === "selfhost_push_result" && frame.requestId === scope.requestId));
    return exchange.receive(result);
  };
  assert.equal(await register({ op: "register", registration: { deviceId: owner.web.deviceId, token: TOKEN, apnsEnvironment: "sandbox", bundleId: "ai.nexting.opensource.sessions", titleEnabled: true } }), "registered");
  assert.equal(frames.some(frame => JSON.stringify(frame).includes(TOKEN)), false, "the token never crosses the relay in clear");
  const session = await gateway.login(identity);
  const registered = (await gateway.call("GET", "/v1/devices", undefined, session.token)).body.devices;
  assert.deepEqual(registered.map((row: { deviceId: string }) => row.deviceId), [owner.web.deviceId]);

  // The bridge replays the turn that finished before it started (its native
  // watcher starts with the first catalog change). The replay reaches the
  // phone as a terminal frame but must not be announced.
  await appendFile(file, JSON.stringify({ type: "summary", summary: "synthetic", leafUuid: randomUUID() }) + "\n");
  await until("startup replay", () => frames.some(frame => frame.type === "cc_event" && frame.kind === "term_turn"), 10_000);
  await push.idle();
  assert.equal(gateway.apns.requests.length, 0, "a turn finished before the bridge started is not announced");

  // A new native turn runs and finishes on the computer.
  const next = rows("second synthetic question");
  await appendFile(file, next.user);
  await new Promise(resolve => setTimeout(resolve, 1500));
  await appendFile(file, next.end);
  await until("one APNs alert", () => gateway.apns.requests.length >= 1, 10_000);
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal(gateway.apns.requests.length, 1, "exactly one alert per finished turn");
  const alert = JSON.parse(gateway.apns.requests[0]!.body);
  assert.deepEqual(alert.nexting, { v: 1, kind: "done", computerId: identity.computerId, engine: "cc", sessionId });
  assert.equal(alert.aps.alert.title, "Synthetic Mac");
  assert.equal(alert.aps.alert["loc-key"], "PUSH_DONE_TITLED");
  assert.equal(typeof alert.aps.alert["loc-args"][0], "string");
  assert.equal(gateway.apns.requests[0]!.headers["apns-topic"], "ai.nexting.opensource.sessions");
  assert.ok(!gateway.apns.requests[0]!.body.includes("synthetic answer"), "no reply text in the notification");

  // Revoking the phone on the computer removes its registration.
  const revoked = await fetch(`${origin}/selfhost/devices/${owner.web.deviceId}`, { method: "DELETE", headers: { authorization: `Bearer ${owner.adminToken}` } });
  assert.equal(revoked.status, 200);
  await until("gateway registration deleted", () => toGateway.some(request => request.method === "DELETE"));
  await push.idle();
  const after = await gateway.login(identity);
  assert.deepEqual((await gateway.call("GET", "/v1/devices", undefined, after.token)).body.devices, []);
  assert.equal(toGateway.some(request => (request.body ?? "").includes("synthetic answer")), false);
});
