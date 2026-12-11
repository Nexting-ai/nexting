// Actual native protocol stacks against the service, with no installed runtime,
// credential store, model process, live session discovery or external network.
import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { initializeState } from "../../packages/relay/src/state.js";
import { createAgentControlService } from "../../packages/relay/src/server.js";
import { BRIDGE_PATHS } from "../../packages/relay/src/protocol.js";
import { BrowserCodec, createIdentity, unwrap, wrap } from "../../apps/web/src/crypto.js";
const require = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = require("ws") as typeof import("../../packages/relay/node_modules/@types/ws/index.js");

test("selfhost CC real directory discovery authenticates optional title metadata through service and browser", { timeout: 15_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-cc-catalog-"));
  const home = path.join(root, "home");
  const projects = path.join(home, ".claude", "projects");
  const bucket = path.join(projects, "-synthetic-project"); await mkdir(bucket, { recursive: true });
  const sessionId = "20000000-0000-4000-8000-000000000001";
  const untitledId = "20000000-0000-4000-8000-000000000002";
  const sparseId = "20000000-0000-4000-8000-000000000003";
  const cwd = path.join(root, "synthetic-project"); await mkdir(cwd);
  await writeFile(path.join(bucket, `${sessionId}.jsonl`), [
    { type: "user", sessionId, cwd, timestamp: "2026-11-15T00:00:00.000Z", message: { role: "user", content: "synthetic catalog question" } },
    { type: "assistant", sessionId, cwd, timestamp: "2026-11-15T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "synthetic catalog answer" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  // Metadata-only/empty native sessions have no title yet. Unlike the normal
  // row, title revision stamping cannot fill their optional metadata.
  await writeFile(path.join(bucket, `${untitledId}.jsonl`), JSON.stringify({ type: "system", sessionId: untitledId, cwd, timestamp: "2026-11-15T00:00:00.000Z" }) + "\n");
  await writeFile(path.join(bucket, `${sparseId}.jsonl`), JSON.stringify({ type: "system", sessionId: sparseId, cwd, timestamp: "2026-11-15T00:00:00.000Z" }) + "\n");
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  // Discovery reads a real temporary JSONL and its native summary. Process
  // discovery sees only this inert fixture, never the developer's catalog.
  const bin = path.join(root, "bin"); await mkdir(bin);
  await writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 });
  const inertCli = path.join(bin, "inert-cli"); await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.origin, origin, "CC fixture attempted external HTTP");
    return originalFetch(input, { ...init, redirect: "error" });
  });
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    handle?.stop(); for (const socket of sockets) socket.terminate(); await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const { discoverSessions } = await import("../../packages/bridge/cc-bridge/src/scanner.js");
  const discovered = await discoverSessions(projects);
  assert.equal(discovered.length, 3);
  assert.equal(Object.hasOwn(discovered[0]!, "titleRevision"), true);
  assert.equal(Object.hasOwn(discovered[0]!, "titleUpdatedAt"), true);
  assert.equal(discovered[0]!.titleRevision, undefined);
  assert.equal(discovered[0]!.titleUpdatedAt, undefined);
  const browserIdentity = await createIdentity();
  const registration = await fetch(`${origin}/api/v1/cc/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserIdentity.publicKey }) });
  assert.equal(registration.status, 200);
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  const identity = generateDeviceKeyPair();
  const persistence = memorySessionKeyPersistence();
  persistence.save(owner.accountScope, "cc", sparseId, 9, Buffer.alloc(32, 9));
  persistence.save(owner.accountScope, "cc", sparseId, 1_800_000_001, Buffer.alloc(32, 10));
  const prepare = t.mock.method(persistence, "prepareSessions");
  const logs: string[] = [];
  handle = startBridge({ url: origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, token: connection.token,
    bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId, home, engine: "claude",
    endpoints: [origin.replace("http:", "ws:") + BRIDGE_PATHS.cc], fallbackIps: [],
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: persistence,
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
  });
  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
  const frames: Record<string, any>[] = [];
  web.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "cc", bridgeId: connection.bridgeId }));
  const deadline = Date.now() + 5000;
  while (!frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready")) {
    if (Date.now() >= deadline) assert.fail(`CC catalog readiness timeout: ${logs.filter(line => line.includes("failed")).join("\n")}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const hello = frames.find(frame => frame.type === "cc_hello")!;
  const snapshot = frames.find(frame => frame.type === "cc_snapshot")!;
  assert.ok(snapshot); assert.equal(snapshot.sessions.length, 3);
  assert.equal(prepare.mock.callCount(), 1);
  assert.deepEqual(prepare.mock.calls[0]!.arguments, [owner.accountScope, "cc", [{ sessionId, minRevision: 1 }, { sessionId: untitledId, minRevision: 1 }]]);
  assert.equal(JSON.stringify(snapshot).includes("synthetic catalog"), false);
  assert.equal(JSON.stringify(snapshot).includes(cwd), false);
  const browser = new BrowserCodec(async (id, revision) => {
    const response = await fetch(`${origin}/api/v1/cc/session-keys?sessionId=${id}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${owner.web.token}` } });
    assert.equal(response.status, 200);
    return unwrap((await response.json() as { wrappedCek: string }).wrappedCek, browserIdentity, id);
  }, owner.web.deviceId, async () => 1);
  const opened = await browser.decrypt(snapshot, connection.bridgeId, String(hello.e2eBridgeEpoch));
  const titled = opened.sessions.find((row: { sessionId: string }) => row.sessionId === sessionId)!;
  assert.equal(titled.cwd, cwd);
  assert.equal(titled.title, "synthetic catalog question");
  assert.ok(titled.recentMessages.some((row: { text: string }) => row.text === "synthetic catalog answer"));
  assert.equal(typeof titled.titleRevision, "string");
  assert.equal(typeof titled.titleUpdatedAt, "string");
  const untitled = snapshot.sessions.find((row: { sessionId: string }) => row.sessionId === untitledId)!;
  assert.equal(Object.hasOwn(untitled, "titleRevision"), false);
  assert.equal(Object.hasOwn(untitled, "titleUpdatedAt"), false);
  assert.equal(opened.sessions.find((row: { sessionId: string }) => row.sessionId === sparseId)!.e2eKeyRevision, 1_800_000_001);
  assert.equal(logs.some(line => line.includes("canonical frame is malformed")), false);
  assert.equal(web.readyState, WebSocket.OPEN);
});

test("selfhost CC sends a churn-only catalog at most once per gap, but a new session immediately", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-cc-churn-"));
  const home = path.join(root, "home");
  const bucket = path.join(home, ".claude", "projects", "-synthetic-project"); await mkdir(bucket, { recursive: true });
  const cwd = path.join(root, "synthetic-project"); await mkdir(cwd);
  const line = (sessionId: string, index: number) => JSON.stringify({ type: "assistant", sessionId, cwd,
    timestamp: new Date(Date.UTC(2026, 10, 30, 0, 0, index)).toISOString(), message: { role: "assistant", content: [{ type: "text", text: `synthetic progress ${index}` }] } }) + "\n";
  const busyId = "20000000-0000-4000-8000-000000000011";
  const busyFile = path.join(bucket, `${busyId}.jsonl`);
  await writeFile(busyFile, JSON.stringify({ type: "user", sessionId: busyId, cwd, timestamp: "2026-11-30T00:00:00.000Z", message: { role: "user", content: "synthetic long task" } }) + "\n" + line(busyId, 1));
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const bin = path.join(root, "bin"); await mkdir(bin);
  await writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 });
  const inertCli = path.join(bin, "inert-cli"); await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    handle?.stop(); for (const socket of sockets) socket.terminate(); await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const browserIdentity = await createIdentity();
  assert.equal((await fetch(`${origin}/api/v1/cc/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserIdentity.publicKey }) })).status, 200);
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  const identity = generateDeviceKeyPair();
  const logs: string[] = [];
  const gapMs = 2_000;
  handle = startBridge({ url: origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, token: connection.token,
    bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId, home, engine: "claude",
    endpoints: [origin.replace("http:", "ws:") + BRIDGE_PATHS.cc], fallbackIps: [],
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 100, snapshotChurnGapMs: gapMs,
    e2eEnabled: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: memorySessionKeyPersistence(),
    onLog: entry => logs.push(entry), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
  });
  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
  const snapshots: number[] = [];
  let ready = false;
  web.on("message", raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === "cc_snapshot") snapshots.push(Date.now());
    if (frame.type === "selfhost_status" && frame.status === "ready") ready = true;
  });
  await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "cc", bridgeId: connection.bridgeId }));
  const until = async (condition: () => boolean, label: string, ms = 5000) => {
    const deadline = Date.now() + ms;
    while (!condition()) {
      if (Date.now() >= deadline) assert.fail(`${label}: ${logs.filter(entry => /snapshot|failed/.test(entry)).slice(-5).join("\n")}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  await until(() => ready && snapshots.length > 0, "catalog readiness");
  await new Promise(resolve => setTimeout(resolve, 300));
  const baseline = snapshots.length;
  const lastBaseline = snapshots[baseline - 1]!;
  // The session keeps writing (new text, newer mtime) on every 100 ms sweep.
  for (let index = 2; index < 10; index++) {
    await appendFile(busyFile, line(busyId, index));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(snapshots.length, baseline, "writing alone does not resend the whole catalog every sweep");
  await until(() => snapshots.length === baseline + 1, "one coalesced catalog after the gap", gapMs + 3000);
  assert.ok(snapshots[baseline]! - lastBaseline >= gapMs - 50, "the coalesced catalog waits for the gap");
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(snapshots.length, baseline + 1, "no further catalog without a change");
  // A new conversation is structural: it goes out on the next sweep.
  const startedAt = Date.now();
  const newId = "20000000-0000-4000-8000-000000000012";
  await writeFile(path.join(bucket, `${newId}.jsonl`), JSON.stringify({ type: "user", sessionId: newId, cwd, timestamp: "2026-11-30T00:01:00.000Z", message: { role: "user", content: "synthetic new task" } }) + "\n");
  await until(() => snapshots.length === baseline + 2, "new session catalog", gapMs);
  assert.ok(snapshots[baseline + 1]! - startedAt < gapMs, "a new session is not held back by the churn gap");
});

test("selfhost Codex successful creation preserves cached bootstrap keys through delayed publication and complete native frames", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-codex-create-"));
  const home = path.join(root, "home"); await mkdir(path.join(home, ".codex"), { recursive: true });
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const inertCli = path.join(root, "inert-cli");
  await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;
  // This is not a real credential and cannot authorize any upstream service.
  // The actual AccountFollower/parser and runtime login handshake still run.
  const claims = { exp: Math.floor(Date.now() / 1000) + 3600, "https://api.openai.com/auth": { chatgpt_account_id: "synthetic-account", user_id: "synthetic-user" } };
  const fakeToken = `fixture.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.invalid-signature`;
  await writeFile(path.join(home, ".codex", "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: fakeToken, account_id: "synthetic-account" } }), { mode: 0o600 });
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const originalFetch = globalThis.fetch;
  let releasePublication!: () => void;
  const publication = new Promise<void>(resolve => { releasePublication = resolve; });
  let waitingPublications = 0;
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.origin, origin, "Codex fixture attempted external HTTP");
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    if (method === "POST" && ["/api/v1/codex/session-keys", "/api/v1/codex/session-keys/batch"].includes(url.pathname)) {
      waitingPublications++;
      await publication;
    }
    return originalFetch(input, { ...init, redirect: "error" });
  });
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    releasePublication(); handle?.stop(); for (const socket of sockets) socket.terminate();
    await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges.codex, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const browserIdentity = await createIdentity();
  const registration = await fetch(`${origin}/api/v1/codex/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserIdentity.publicKey }) });
  assert.equal(registration.status, 200);
  const identity = generateDeviceKeyPair();
  const canonical = "10000000-0000-4000-8000-000000000001";
  const calls: string[] = [];
  const nativeMcp = {
    "private.proxy": { command: "/fixture/node", args: ["/fixture/mcp-device-proxy.js"],
      env: { NEXTING_ENGINE: "codex", NEXTING_SESSION_ID: "fixture", NEXTING_BUS_SOCKET: "/fixture/owned.sock", NEXTING_BUS_NONCE: "fixture-nonce" } },
    "user.docs": { url: "https://fixture.invalid/mcp" },
  };
  let creationConfig: unknown;
  let spawned = 0;
  const spawn: import("../../packages/bridge/cc-bridge/src/session-runner.js").SpawnFn = () => {
    spawned++;
    const child = new EventEmitter(); const stdout = new EventEmitter();
    let stopped = false;
    const emit = (frame: Record<string, unknown>) => { if (!stopped) stdout.emit("data", Buffer.from(JSON.stringify(frame) + "\n")); };
    return Object.assign(child, { stdout, stderr: new EventEmitter(), stdin: { write(line: string) {
      const message = JSON.parse(line); calls.push(String(message.method));
      if (message.method === "thread/start") creationConfig = message.params.config;
      queueMicrotask(() => {
        const result = message.method === "initialize" ? { userAgent: "codex/synthetic" }
          : message.method === "account/login/start" ? { type: "chatgptAuthTokens" }
          : message.method === "account/read" ? { account: { type: "chatgpt" }, workspaceRouting: { chatgptAccountId: "synthetic-account" } }
          : message.method === "config/read" ? { config: { mcp_servers: nativeMcp }, layers: [] }
          : message.method === "thread/start" ? { thread: { id: canonical, cwd: root } }
          : message.method === "turn/start" ? { turn: { id: "synthetic-turn" } }
          : {};
        emit({ id: message.id, result });
        if (message.method === "turn/start") {
          emit({ method: "item/agentMessage/delta", params: { threadId: canonical, turnId: "synthetic-turn", itemId: "synthetic-message", delta: "synthetic native answer" } });
          emit({ method: "turn/completed", params: { threadId: canonical, turn: { id: "synthetic-turn", status: "completed" } } });
        }
      });
      return true;
    } }, kill() { if (!stopped) { stopped = true; child.emit("exit", 0); } return true; } }) as unknown as import("../../packages/bridge/cc-bridge/src/session-runner.js").ChildLike;
  };
  const logs: string[] = [];
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  const url = origin.replace("http:", "ws:") + BRIDGE_PATHS.codex;
  handle = startBridge({ url, token: connection.token, bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId,
    home, hardwareDeviceId: null, machineFingerprint: null, engine: "codex", codexSpawnForTesting: spawn,
    endpoints: [url], fallbackIps: [], controlPlaneEnv: { NEXTING_CC_PROXY: "" },
    networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: memorySessionKeyPersistence(), e2eDiscoverSessions: async () => [],
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_real_engine" }) as never,
  });
  const until = async (predicate: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      assert.equal(logs.some(line => line.includes("e2e outbound blocked")), false, "native creation frame failed strict codec admission");
      assert.ok(Date.now() < deadline, `Synthetic Codex timeout; calls=${calls.join(",")}; logs=${logs.join("\n")}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
  const frames: Record<string, unknown>[] = [];
  web.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "codex", bridgeId: connection.bridgeId }));
  await until(() => frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready"));
  const hello = frames.find(frame => frame.type === "cc_hello")!;
  const provisional = crypto.randomUUID(); const initialKey = crypto.getRandomValues(new Uint8Array(32));
  const cache = new Map<string, Uint8Array>([[provisional, initialKey]]); let sequence = 0;
  const keys = async (sessionId: string, revision: number) => {
    const cached = cache.get(sessionId); if (cached) return cached;
    const response = await fetch(`${origin}/api/v1/codex/session-keys?sessionId=${sessionId}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${owner.web.token}` } });
    assert.equal(response.status, 200); const value = await response.json() as { wrappedCek: string };
    const key = await unwrap(value.wrappedCek, browserIdentity, sessionId); cache.set(sessionId, key); return key;
  };
  const browser = new BrowserCodec(keys, owner.web.deviceId, async () => ++sequence);
  const command = await browser.encrypt({ type: "cc_create_turn", provisionalSessionId: provisional, intentId: provisional,
    preferredMachineId: connection.bridgeId, cwd: root, content: "synthetic native first message", e2eBootstrapVersion: 1, keyEpoch: 1,
    wrappedCek: await wrap(initialKey, identity.publicKeyB64, provisional),
  }, String(hello.e2eBridgeEpoch), service.store.value.peerRevisions.codex, 1);
  web.send(JSON.stringify({ type: "selfhost_send", epoch: frames.find(frame => frame.type === "selfhost_ready")!.epoch, operationId: crypto.randomUUID(), frame: command }));
  await until(() => calls.includes("turn/start") && waitingPublications > 0);
  assert.equal(service.store.value.sessionKeys.codex[provisional], undefined);
  releasePublication();
  await until(() => frames.some(frame => frame.kind === "create_turn_receipt") && frames.some(frame => frame.kind === "stream_text_delta"));
  assert.equal(spawned, 1); assert.equal(calls.filter(method => method === "turn/start").length, 1);
  assert.ok(calls.indexOf("config/read") < calls.indexOf("thread/start"));
  assert.deepEqual(creationConfig, { mcp_servers: {
    ...nativeMcp, "private.proxy": { ...nativeMcp["private.proxy"], enabled: false },
  } });
  assert.equal(logs.some(line => line.includes("e2e outbound blocked")), false, "complete actual native frames must pass the strict codec");
  const selected = frames.filter(frame => frame.e2eFrameProof && (frame.sessionId === provisional || frame.sessionId === canonical));
  const decoded = [];
  for (const frame of selected) decoded.push(await browser.decrypt(frame, connection.bridgeId, String(hello.e2eBridgeEpoch)));
  assert.ok(decoded.some(frame => frame.kind === "system_init" && frame.payload.e2eKeyReadyExpected === true));
  const receipt = decoded.find(frame => frame.kind === "create_turn_receipt")!;
  assert.equal(receipt.payload.ok, true); assert.equal(receipt.payload.canonicalSessionId, canonical);
  assert.equal(receipt.payload.routeEvidence.runtimeKind, "managed");
  assert.ok(decoded.some(frame => frame.kind === "stream_text_delta" && frame.payload.text === "synthetic native answer"));
  cache.clear();
  const fresh = new BrowserCodec(keys, owner.web.deviceId, async () => 1);
  for (const frame of selected) await fresh.decrypt(frame, connection.bridgeId, String(hello.e2eBridgeEpoch));
  assert.equal(web.readyState, WebSocket.OPEN);
});

test("four native bridges complete readiness/reconnect; Cursor failed bootstrap reaches both encrypted peers", { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-native-"));
  const home = path.join(root, "home"); await mkdir(home);
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const inertCli = path.join(root, "inert-cli");
  await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN", "NEXTING_KIMI_BIN", "NEXTING_OPENCODE_BIN", "NEXTING_DSH_BIN", "NEXTING_PI_BIN"]) process.env[name] = inertCli;
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.origin, origin, "native fixture attempted external HTTP");
    return originalFetch(input, { ...init, redirect: "error" });
  });
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    handle?.stop(); for (const socket of sockets) socket.terminate();
    await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv);
    t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { SessionKeyStore, memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const browserKey = await createIdentity();
  const cursorCalls = { initialize: 0, create: 0, prompt: 0 };
  for (const engine of ["cc", "codex", "cursor", "grok"] as const) {
    const profile = path.join(root, engine); await mkdir(profile, { mode: 0o700 });
    const connection = { ...owner.bridges[engine], serverUrl: origin, accountScope: owner.accountScope };
    configureSelfHostedEnvironment(connection, profile, process.env);
    const register = await fetch(`${origin}/api/v1/${engine}/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserKey.publicKey }) });
    assert.equal(register.status, 200);
    const identity = generateDeviceKeyPair();
    const identityStore = { load: () => identity, save: () => {} };
    const url = origin.replace("http:", "ws:") + BRIDGE_PATHS[engine];
    const logs: string[] = [];
    if (engine === "grok") {
      const { createGrokE2EKeys } = await import("../../packages/bridge/cc-bridge/src/engine/grok/e2e-keys.js");
      const { SelfHostedGrokChannel } = await import("../../packages/bridge/cc-bridge/src/selfhost/grok-channel.js");
      const { startGrokRuntime } = await import("../../packages/bridge/cc-bridge/src/engine/grok/runtime.js");
      const keyStore = new SessionKeyStore(identityStore, { accountScope: null, engine: "grok", persistence: memorySessionKeyPersistence() });
      const keys = createGrokE2EKeys({ url, token: connection.token, bridgeId: connection.bridgeId, keyStore });
      const channel = new SelfHostedGrokChannel(keys, keyStore, connection.bridgeId);
      handle = await startGrokRuntime({ url, token: connection.token, sourceDeviceId: connection.bridgeId, home, machineFingerprint: null,
        e2eKeys: keys, selfHostedChannel: channel, sessionRoot: path.join(profile, "sessions"),
        resolveEngineEgress: (engineName) => ({ ok: false, engine: engineName, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
        connect: (target, options) => new WebSocket(target, options as ConstructorParameters<typeof WebSocket>[1]),
      });
    } else {
      const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
      handle = startBridge({ url, token: connection.token, bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId,
        home, hardwareDeviceId: null, machineFingerprint: null, engine: engine === "cc" ? "claude" : engine,
        endpoints: [url], fallbackIps: [], controlPlaneEnv: { NEXTING_CC_PROXY: "" },
        networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
        harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
        e2eEnabled: true, e2eIdentityStore: identityStore, e2eSessionKeyPersistence: memorySessionKeyPersistence(), e2eDiscoverSessions: async () => [],
        onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
        resolveEngineEgress: (engineName) => ({ ok: false, engine: engineName, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
        ...(engine === "cursor" ? { cursorRuntimeKind: "desktop" as const,
          cursorOperationStorePath: path.join(profile, "operations.sqlite"), cursorStatsHomeDir: home,
          cursorDesktopDiscoveryRoot: path.join(profile, "desktop"), cursorDesktopProjectsRoot: path.join(profile, "projects"),
          cursorDesktopRuntimeFactory: () => ({ refresh: async () => [], sidebarSnapshot: () => ({ authority: "unavailable" }),
            capabilitySnapshot: () => ({ configured: true, connected: true, supported: false, canList: true, canSend: false, canCreate: false, capabilityRevision: "fixture" }), stopAllFollows() {},
          }) as never,
          cursorAcpClientFactory: () => ({ initialize: async () => { cursorCalls.initialize++; throw new Error("fixture_no_engine_execution"); },
            newSession: async () => { cursorCalls.create++; throw new Error("unexpected_native_create"); },
            prompt: async () => { cursorCalls.prompt++; throw new Error("unexpected_native_prompt"); },
            onEvent: () => () => {}, close: async () => {}, stop: async () => {} }) as never,
          cursorDesktopLoginReader: async () => undefined, cursorStatsBackfillDelayMs: 60_000,
        } : {}),
      });
    }
    for (let connectionNumber = 0; connectionNumber < 2; connectionNumber++) {
      const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
      const frames: Record<string, unknown>[] = [];
      web.on("message", raw => frames.push(JSON.parse(raw.toString())));
      await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
      web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine, bridgeId: connection.bridgeId }));
      const deadline = Date.now() + 5000;
      while (!frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready")) {
        if (Date.now() >= deadline) assert.fail(`${engine} readiness timeout: ${JSON.stringify(frames)} ${logs.join("\n")}`);
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const snapshot = frames.find(frame => frame.type === (engine === "grok" ? "selfhost_grok_event" : engine === "cursor" ? "cursor_snapshot" : "cc_snapshot"));
      assert.ok(snapshot, `${engine} did not send fresh snapshot`);
      if (engine === "grok") {
        assert.equal(typeof snapshot.payload, "string"); assert.ok(String(snapshot.payload).startsWith("e2e:v1:"));
        assert.ok(service.store.value.sessionKeys.grok.__grok_control__);
      } else assert.deepEqual(snapshot.sessions, []);
      assert.equal(service.store.value.deviceKeys[engine][connection.bridgeId]?.publicKey, identity.publicKeyB64);
      web.terminate();
    }
    if (engine === "cursor") {
      // Exercise the actual service, native bootstrap/opening and browser AEAD
      // codecs. The second browser never receives the creator's provisional CEK.
      const secondKey = await createIdentity();
      const paired = await fetch(`${origin}/selfhost/pair`, { method: "POST", headers: { authorization: `Bearer ${owner.adminToken}`, "content-type": "application/json" }, body: JSON.stringify({ label: "Synthetic second browser", engines: ["cursor"] }) });
      assert.equal(paired.status, 201);
      const second = await paired.json() as { token: string; deviceId: string };
      const registered = await fetch(`${origin}/api/v1/cursor/device-keys`, { method: "POST", headers: { authorization: `Bearer ${second.token}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: second.deviceId, deviceKind: "phone", publicKey: secondKey.publicKey }) });
      assert.equal(registered.status, 200);
      const until = async (predicate: () => boolean) => {
        const deadline = Date.now() + 5000;
        while (!predicate()) { assert.ok(Date.now() < deadline, `Cursor bootstrap timeout: ${logs.join("\n")}`); await new Promise(resolve => setTimeout(resolve, 10)); }
      };
      const peers = [];
      for (const credentials of [{ ...owner.web, identity: browserKey }, { ...second, identity: secondKey }]) {
        const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
        const frames: Record<string, unknown>[] = [];
        web.on("message", raw => frames.push(JSON.parse(raw.toString())));
        await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
        web.send(JSON.stringify({ type: "selfhost_auth", token: credentials.token, engine, bridgeId: connection.bridgeId }));
        try { await until(() => frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready")); }
        catch (error) { throw new Error(`Synthetic peer readiness: ${JSON.stringify(frames)}`, { cause: error }); }
        peers.push({ web, frames, credentials });
      }
      const creator = peers[0];
      const hello = creator.frames.find(frame => frame.type === "cursor_hello")!;
      assert.equal(hello.selfhostRecovery, "cursor-local-v1");
      const provisionalSessionId = crypto.randomUUID(), intentId = crypto.randomUUID();
      const cek = crypto.getRandomValues(new Uint8Array(32));
      let sequence = 0;
      const sender = new BrowserCodec(async () => cek, owner.web.deviceId, async () => ++sequence);
      const frame = await sender.encrypt({ type: "cursor_create_turn", provisionalSessionId, intentId,
        preferredMachineId: connection.bridgeId, cwd: root, content: "synthetic bootstrap must fail before any model turn",
        cursorProtocolVersion: 2, capabilityRevision: hello.capabilityRevision, e2eBootstrapVersion: 1, keyEpoch: 1,
        wrappedCek: await wrap(cek, identity.publicKeyB64, provisionalSessionId),
      }, String(hello.e2eBridgeEpoch), service.store.value.peerRevisions.cursor, 1);
      creator.web.send(JSON.stringify({ type: "selfhost_send", epoch: creator.frames.find(frame => frame.type === "selfhost_ready")!.epoch, operationId: crypto.randomUUID(), frame }));
      await until(() => peers.every(peer => peer.frames.some(frame => frame.type === "cursor_event" && frame.kind === "delivery" && frame.sessionId === provisionalSessionId)));
      for (const peer of peers) {
        assert.equal(peer.web.readyState, WebSocket.OPEN);
        assert.equal(peer.frames.some(frame => frame.type === "selfhost_error"), false);
        let fetchedKeys = 0;
        const receiver = new BrowserCodec(async (sessionId, revision) => {
          const response = await fetch(`${origin}/api/v1/cursor/session-keys?sessionId=${sessionId}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${peer.credentials.token}` } });
          assert.equal(response.status, 200, "failure receipt must have an authenticated peer key before it is sent");
          const key = await response.json() as { wrappedCek: string; bridgeId: string };
          assert.equal(key.bridgeId, connection.bridgeId); fetchedKeys++;
          return unwrap(key.wrappedCek, peer.credentials.identity, sessionId);
        }, peer.credentials.deviceId, async () => 1);
        const opened = [];
        for (const event of peer.frames.filter(frame => frame.type === "cursor_event" && frame.sessionId === provisionalSessionId)) opened.push(await receiver.decrypt(event, connection.bridgeId, String(hello.e2eBridgeEpoch)));
        const receipt = opened.find(frame => frame.kind === "create_turn_receipt")?.payload as Record<string, unknown>;
        const delivery = opened.find(frame => frame.kind === "delivery")?.payload as Record<string, unknown>;
        assert.equal(receipt.ok, false); assert.equal(receipt.intentId, intentId); assert.equal(receipt.state, "failedBeforeHandoff");
        assert.equal(delivery.intentId, intentId); assert.equal(delivery.state, "failedBeforeHandoff");
        assert.ok(fetchedKeys > 0); peer.web.terminate();
      }
      assert.ok(cursorCalls.initialize > 0); assert.equal(cursorCalls.create, 0); assert.equal(cursorCalls.prompt, 0);
    }
    handle.stop(); handle = undefined;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
});

test("selfhost file open completes through the real codec and stays inside the conversation's workspace", { timeout: 20_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-file-open-"));
  const home = path.join(root, "home");
  const bucket = path.join(home, ".claude", "projects", "-synthetic-project"); await mkdir(bucket, { recursive: true });
  const cwd = path.join(root, "synthetic-project"); await mkdir(path.join(cwd, "src"), { recursive: true });
  await writeFile(path.join(cwd, "src", "Paging.swift"), "let limit = 200\n");
  await writeFile(path.join(root, "outside.md"), "outside secret\n");
  const { symlink } = await import("node:fs/promises");
  await symlink(path.join(root, "outside.md"), path.join(cwd, "notes.txt"));
  const sessionId = "20000000-0000-4000-8000-000000000021";
  await writeFile(path.join(bucket, `${sessionId}.jsonl`), JSON.stringify({ type: "user", sessionId, cwd, timestamp: "2026-11-30T00:00:00.000Z", message: { role: "user", content: "synthetic file question" } }) + "\n");
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const bin = path.join(root, "bin"); await mkdir(bin);
  await writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 });
  const inertCli = path.join(bin, "inert-cli"); await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;
  const owner = await initializeState(path.join(root, "service"), "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: path.join(root, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    handle?.stop(); for (const socket of sockets) socket.terminate(); await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  const connection = { ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const browserIdentity = await createIdentity();
  assert.equal((await fetch(`${origin}/api/v1/cc/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserIdentity.publicKey }) })).status, 200);
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  const identity = generateDeviceKeyPair();
  const logs: string[] = [];
  handle = startBridge({ url: origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, token: connection.token,
    bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId, home, engine: "claude",
    endpoints: [origin.replace("http:", "ws:") + BRIDGE_PATHS.cc], fallbackIps: [],
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: memorySessionKeyPersistence(),
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
  });
  const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
  const frames: Record<string, any>[] = [];
  web.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
  web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "cc", bridgeId: connection.bridgeId }));
  const until = async (condition: () => boolean, label: string) => {
    const deadline = Date.now() + 8000;
    while (!condition()) {
      if (Date.now() >= deadline) assert.fail(`${label}: ${logs.filter(line => /fail|reject|malformed|file/.test(line)).slice(-5).join("\n")}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await until(() => frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready") && frames.some(frame => frame.type === "cc_snapshot"), "readiness");
  const hello = frames.find(frame => frame.type === "cc_hello")!;
  const epoch = String(hello.e2eBridgeEpoch);
  const browser = new BrowserCodec(async (id, revision) => {
    const response = await fetch(`${origin}/api/v1/cc/session-keys?sessionId=${id}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${owner.web.token}` } });
    assert.equal(response.status, 200);
    return unwrap((await response.json() as { wrappedCek: string }).wrappedCek, browserIdentity, id);
  }, owner.web.deviceId, (() => { let sequence = 0; return async () => ++sequence; })());
  const send = async (frame: Record<string, unknown>) => {
    const wire = await browser.encrypt(frame, epoch, service.store.value.peerRevisions.cc, 1);
    web.send(JSON.stringify({ type: "selfhost_send", epoch: frames.find(f => f.type === "selfhost_ready")!.epoch, operationId: crypto.randomUUID(), frame: wire }));
  };
  const opened = async (type: string, requestId: string) => {
    await until(() => frames.some(frame => frame.type === type && frame.requestId === requestId), type);
    return browser.decrypt(frames.find(frame => frame.type === type && frame.requestId === requestId)!, connection.bridgeId, epoch);
  };
  // The same requests the phone's Codex paper makes (apps/web/src/codex-files.ts).
  const { CodexFileReads } = await import("../../apps/web/src/codex-files.js");
  const reads = new CodexFileReads({ base64: bytes => Buffer.from(bytes).toString("base64"), bytes: text => new Uint8Array(Buffer.from(text, "base64")) });
  const outbound: Record<string, unknown>[] = [];
  await send(reads.start("file-00000001", sessionId, path.join(cwd, "src", "Paging.swift"), cwd));
  assert.equal(reads.receive(await opened("cc_file_result", "file-00000001"), frame => { outbound.push(frame); }), undefined);
  const start = outbound.shift()!;
  assert.equal(start.type, "cc_file_stream_start");
  await send(start);
  let done: any;
  const streamId = String(start.requestId);
  for (let seen = 0; !done;) {
    await until(() => frames.filter(frame => frame.requestId === streamId && /^cc_file_stream_(chunk|end|error)$/.test(frame.type)).length > seen, "stream progress");
    const next = frames.filter(frame => frame.requestId === streamId && /^cc_file_stream_(chunk|end|error)$/.test(frame.type))[seen++]!;
    const result = reads.receive(await browser.decrypt(next, connection.bridgeId, epoch), frame => { outbound.push(frame); });
    // Every acknowledgement goes through the real codec (protected, with its session).
    while (outbound.length) await send(outbound.shift()!);
    if (result) done = result;
  }
  assert.equal(done.error, undefined, `file open failed: ${done.error}`);
  assert.equal(Buffer.from(done.data, "base64").toString(), "let limit = 200\n");
  // A workspace symlink to a file outside it, and a parent path, are refused.
  for (const [requestId, target] of [["file-00000002", "notes.txt"], ["file-00000003", "../outside.md"], ["file-00000004", path.join(root, "outside.md")]] as const) {
    await send(reads.start(requestId, sessionId, target, cwd));
    const refused = reads.receive(await opened("cc_file_result", requestId), frame => { outbound.push(frame); }) as { error: string };
    assert.equal(refused.error, "outside_workspace", target);
  }
  assert.equal(outbound.length, 0, "a refused file never starts a stream");
  assert.equal(JSON.stringify(frames).includes("outside secret"), false);
  assert.equal(logs.some(line => line.includes("unclassified")), false);
});
