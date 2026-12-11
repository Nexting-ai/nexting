import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request as requestHttps, type RequestOptions } from "node:https";
import { connect as connectTcp, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { request, type IncomingMessage } from "node:http";
import { createServer as createTlsServer } from "node:tls";
import { WebSocket } from "ws";
import { initializeState } from "../src/state.js";
import { createAgentControlService, type RunningService } from "../src/server.js";
import { BRIDGE_PATHS, HELLO, SNAPSHOT } from "../src/protocol.js";
import { type Engine, type Json, type OwnerBundle } from "../src/types.js";
import { SEQUENCE_RECOVERY } from "../../bridge/cc-bridge/src/selfhost/sequence-protocol.js";

function publicKey(): string { return generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64"); }
function wrappedKey(): string { return "wrap:v1:" + Buffer.concat([Buffer.from(publicKey(), "base64"), randomBytes(60)]).toString("base64"); }
class Wire {
  readonly messages: Json[] = [];
  constructor(readonly ws: WebSocket) { ws.on("message", (data) => this.messages.push(JSON.parse(data.toString()) as Json)); }
  send(frame: Json): void { this.ws.send(JSON.stringify(frame)); }
  async next(type: string): Promise<Json> {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const index = this.messages.findIndex((message) => message.type === type);
      if (index >= 0) return this.messages.splice(index, 1)[0]!;
      if (this.ws.readyState === WebSocket.CLOSED) throw new Error(`socket_closed_waiting_${type}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`timeout_waiting_${type}`);
  }
}
async function connect(url: string, token?: string, origin?: string, transport: WebSocket.ClientOptions = {}): Promise<Wire> {
  const ws = new WebSocket(url, { ...transport, ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}), ...(origin ? { origin } : {}) });
  const wire = new Wire(ws);
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  return wire;
}
async function fixture(t: TestContext, mediaOptions: { maxMediaBytes?: number; mediaTotalBytes?: number; mediaTtlMs?: number } = {}, firstBrowserEngines?: Engine[]) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nexting-service-test-"));
  const owner = await initializeState(directory, "http://127.0.0.1:0", firstBrowserEngines);
  let service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl, ...mediaOptions });
  let origin = await service.listen(0);
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  const api = async (route: string, token = owner.web.token, body?: unknown, method = body === undefined ? "GET" : "POST", headers: Record<string, string> = {}) => {
    const result = await fetch(origin + route, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: result.status, body: await result.json() as Json };
  };
  const register = async (engine: Engine, role: "bridge" | "web", key = publicKey()) => {
    const token = role === "bridge" ? owner.bridges[engine].token : owner.web.token;
    const deviceId = role === "bridge" ? owner.bridges[engine].bridgeId : owner.web.deviceId;
    const result = await api(`/api/v1/${engine}/device-keys`, token, { deviceId, publicKey: key, deviceKind: role === "bridge" ? "bridge" : "phone" });
    assert.equal(result.status, 200);
    return key;
  };
  const session = async (engine: Engine, sessionId = "session-1", keyRevision = 1) => {
    const directory = await api(`/api/v1/${engine}/peer-keys?exclude=${owner.bridges[engine].bridgeId}`, owner.bridges[engine].token);
    const wrappedCek = wrappedKey();
    const result = await api(`/api/v1/${engine}/session-keys`, owner.bridges[engine].token, { sessionId, keyRevision, peerRevision: directory.body.revision, keys: [{ deviceId: owner.web.deviceId, wrappedCek }] });
    assert.equal(result.status, 200);
    return wrappedCek;
  };
  const connectedBridges = new Map<Engine, Wire>();
  const bridge = async (engine: Engine, sessionId = "session-1", helloFields: Json = {}) => {
    const bridgeId = owner.bridges[engine].bridgeId;
    const wire = await connect(origin.replace("http:", "ws:") + BRIDGE_PATHS[engine], owner.bridges[engine].token);
    const bridgeEpoch = randomUUID();
    wire.send({ type: HELLO[engine], bridgeId, e2eBridgeEpoch: bridgeEpoch, ...(engine === "grok" ? { protectedTransport: "selfhost-grok-v2", controlSessionId: "__grok_control__", e2eEnabled: true } : {}), ...helloFields });
    const policy = await wire.next("e2e_policy");
    wire.send({ type: "e2e_policy_ack", enabled: true, revision: 1, ...(engine === "grok" ? { snapshotSynchronized: true, e2ePeerRevision: 3 } : {}) });
    if (engine !== "grok") wire.send({ type: SNAPSHOT[engine], e2ePeerRevision: 3, sessions: [{ sessionId }] });
    await wire.next(engine === "grok" ? "gb_heartbeat_ack" : "heartbeat_ack");
    connectedBridges.set(engine, wire);
    return { wire, bridgeEpoch, policy };
  };
  const web = async (engine: Engine) => {
    const wire = await connect(origin.replace("http:", "ws:") + "/selfhost/connect", undefined, origin);
    wire.send({ type: "selfhost_auth", token: owner.web.token, engine, bridgeId: owner.bridges[engine].bridgeId });
    const ready = await wire.next("selfhost_ready");
    const bridge = connectedBridges.get(engine);
    if (bridge) {
      await bridge.next(engine === "cursor" ? "e2e_policy" : "e2e_peer_keys_changed");
      if (engine === "grok") bridge.send({ type: "e2e_policy_ack", revision: 1, snapshotSynchronized: true, e2ePeerRevision: 3 });
      else bridge.send({ type: SNAPSHOT[engine], e2ePeerRevision: 3, sessions: [] });
      let state: Json;
      do { state = await wire.next("selfhost_status"); } while (state.status !== "ready");
      ready.status = state.status;
    }
    return { wire, ready };
  };
  return { directory, owner, api, register, session, bridge, web, get origin() { return origin; }, get service() { return service; }, async restart() { await service.close(); service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl, ...mediaOptions }); origin = await service.listen(0); } };
}
function command(engine: Engine, owner: OwnerBundle, epoch: unknown, bridgeEpoch: string, operationId = randomUUID()): Json {
  return { type: "selfhost_send", epoch, operationId, frame: { type: engine === "grok" ? "selfhost_grok_request" : engine === "cursor" ? "cursor_send" : "cc_send", sessionId: engine === "grok" ? "__grok_control__" : "session-1", requestId: operationId, content: "e2e:v1:opaque", ...(engine === "grok" ? { payload: "e2e:v1:opaque" } : {}), e2eAadVersion: 2, e2eKeyRevision: 1, e2ePeerRevision: 3, e2eSenderDeviceId: owner.web.deviceId, e2eFrameId: randomUUID(), e2eSequence: 1, e2eFrameProof: "e2e:v1:opaque", e2eBridgeEpoch: bridgeEpoch } };
}

for (const engine of ["cc", "codex", "cursor", "grok"] as const) test(`${engine}: sequence recovery is an exact scoped non-business route`, async t => {
  const f = await fixture(t);
  await f.register(engine, "bridge"); await f.register(engine, "web");
  const b = await f.bridge(engine, "session-1", { sequenceRecovery: SEQUENCE_RECOVERY });
  const w = await f.web(engine);
  const before = await readFile(path.join(f.directory, "state.json"), "utf8");
  const frame = { type: "selfhost_sequence_begin", version: 1, accountScope: f.owner.accountScope, engine,
    bridgeId: f.owner.bridges[engine].bridgeId, sourceDeviceId: f.owner.bridges[engine].accountDeviceId,
    senderDeviceId: f.owner.web.deviceId, bridgeEpoch: b.bridgeEpoch, peerRevision: 3, requestId: randomUUID(), payload: wrappedKey() };
  w.wire.send({ type: "selfhost_sequence", epoch: w.ready.epoch, frame });
  assert.deepEqual(await b.wire.next(frame.type), frame);
  const challenge = { ...frame, type: "selfhost_sequence_challenge", payload: "e2e:v1:opaque" };
  b.wire.send(challenge); assert.deepEqual(await w.wire.next(challenge.type), challenge);
  const confirm = { ...frame, type: "selfhost_sequence_confirm", payload: "e2e:v1:opaque" };
  w.wire.send({ type: "selfhost_sequence", epoch: w.ready.epoch, frame: confirm });
  assert.deepEqual(await b.wire.next(confirm.type), confirm);
  const floor = { ...frame, type: "selfhost_sequence_floor", payload: "e2e:v1:opaque" };
  b.wire.send(floor); assert.deepEqual(await w.wire.next(floor.type), floor);
  for (const patch of [{ accountScope: "different-account" }, { engine: engine === "cc" ? "codex" : "cc" },
    { bridgeId: "different-bridge" }, { sourceDeviceId: "different-source" }, { senderDeviceId: "different-sender" },
    { bridgeEpoch: "old-epoch" }, { peerRevision: 2 }, { type: "selfhost_sequence_floor" }, { content: "must-never-be-forwarded" }]) {
    w.wire.send({ type: "selfhost_sequence", epoch: w.ready.epoch, frame: { ...frame, ...patch } });
    const error = await w.wire.next("selfhost_error");
    assert.ok(["sequence_scope_denied", "sequence_frame_invalid"].includes(String(error.code)));
  }
  w.wire.send({ type: "selfhost_sequence", epoch: "old-relay", frame });
  assert.equal((await w.wire.next("selfhost_error")).code, "stale_sequence_epoch");
  assert.equal(b.wire.messages.some(message => String(message.type).startsWith("selfhost_sequence_")), false);
  assert.equal(await readFile(path.join(f.directory, "state.json"), "utf8"), before, "handshake never reserves a business operation or changes durable service state");
});

for (const engine of ["cc", "codex", "cursor", "grok"] as const) test(`${engine}: push registration is routed sealed, only between the sender and a bridge that supports it`, async t => {
  const f = await fixture(t);
  await f.register(engine, "bridge"); await f.register(engine, "web");
  const old = await f.bridge(engine, "session-1", { sequenceRecovery: SEQUENCE_RECOVERY });
  let w = await f.web(engine);
  const frame = { type: "selfhost_push_begin", version: 1, accountScope: f.owner.accountScope, engine,
    bridgeId: f.owner.bridges[engine].bridgeId, sourceDeviceId: f.owner.bridges[engine].accountDeviceId,
    senderDeviceId: f.owner.web.deviceId, bridgeEpoch: old.bridgeEpoch, peerRevision: 3, requestId: randomUUID(), payload: wrappedKey() };
  // A bridge that does not advertise push registration never receives it.
  w.wire.send({ type: "selfhost_push", epoch: w.ready.epoch, frame });
  assert.equal((await w.wire.next("selfhost_error")).code, "push_bridge_not_ready");
  old.wire.ws.close(); await once(old.wire.ws, "close");
  const b = await f.bridge(engine, "session-1", { sequenceRecovery: SEQUENCE_RECOVERY, pushRegistration: "selfhost-push-v1" });
  w = await f.web(engine);
  const scoped = { ...frame, bridgeEpoch: b.bridgeEpoch };
  const before = await readFile(path.join(f.directory, "state.json"), "utf8");
  w.wire.send({ type: "selfhost_push", epoch: w.ready.epoch, frame: scoped });
  assert.deepEqual(await b.wire.next(scoped.type), scoped);
  const challenge = { ...scoped, type: "selfhost_push_challenge", payload: "e2e:v1:opaque" };
  b.wire.send(challenge); assert.deepEqual(await w.wire.next(challenge.type), challenge);
  const register = { ...scoped, type: "selfhost_push_register", payload: "e2e:v1:sealed-token" };
  w.wire.send({ type: "selfhost_push", epoch: w.ready.epoch, frame: register });
  assert.deepEqual(await b.wire.next(register.type), register);
  const result = { ...scoped, type: "selfhost_push_result", payload: "e2e:v1:opaque" };
  b.wire.send(result); assert.deepEqual(await w.wire.next(result.type), result);
  for (const patch of [{ accountScope: "different-account" }, { engine: engine === "cc" ? "codex" : "cc" },
    { bridgeId: "different-bridge" }, { senderDeviceId: "different-sender" }, { bridgeEpoch: "old-epoch" }, { peerRevision: 2 },
    { type: "selfhost_push_result" }, { type: "selfhost_push_challenge" }, { token: "a1".repeat(32) }]) {
    w.wire.send({ type: "selfhost_push", epoch: w.ready.epoch, frame: { ...scoped, ...patch } });
    const error = await w.wire.next("selfhost_error");
    assert.ok(["push_scope_denied", "push_frame_invalid"].includes(String(error.code)), String(error.code));
  }
  w.wire.send({ type: "selfhost_push", epoch: "old-relay", frame: scoped });
  assert.equal((await w.wire.next("selfhost_error")).code, "stale_push_epoch");
  // A reply addressed to another device is not delivered to this phone.
  b.wire.send({ ...result, senderDeviceId: "another-phone" });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(w.wire.messages.some(message => message.type === "selfhost_push_result"), false);
  assert.equal(b.wire.messages.some(message => String(message.type).startsWith("selfhost_push_")), false);
  assert.equal(await readFile(path.join(f.directory, "state.json"), "utf8"), before, "registration never changes durable relay state");
});

test("initialization never stores bearer secrets or replaces state", async (t) => {
  const f = await fixture(t);
  const file = await readFile(path.join(f.directory, "state.json"), "utf8");
  assert.equal(file.includes(f.owner.web.token), false);
  assert.equal(f.owner.web.accountScope, f.owner.accountScope);
  assert.equal(file.includes(f.owner.adminToken), false);
  assert.equal((await stat(path.join(f.directory, "state.json"))).mode & 0o077, 0);
  await assert.rejects(initializeState(f.directory, "http://127.0.0.1:0"), { code: "EEXIST" });
  await assert.rejects(createAgentControlService({ dataDirectory: f.directory, publicUrl: f.owner.serverUrl }), /service_state_in_use/);
});

test("the first browser connects only to its selected engine and the owner can pair another later", async t => {
  const f = await fixture(t, {}, ["cursor"]);
  assert.deepEqual(f.owner.web.bridges, { cursor: f.owner.bridges.cursor.bridgeId });
  assert.equal((await f.api("/api/v1/cursor/peer-keys")).status, 200);
  assert.equal((await f.api("/api/v1/codex/peer-keys")).status, 403);
  const second = await f.api("/selfhost/pair", f.owner.adminToken, { engines: ["codex"], label: "Codex browser" });
  assert.equal(second.status, 201);
  assert.deepEqual(second.body.bridges, { codex: f.owner.bridges.codex.bridgeId });
  assert.equal((await f.api("/api/v1/codex/peer-keys", String(second.body.token))).status, 200);
  assert.equal((await f.api("/api/v1/codex/peer-keys")).status, 403);
});

test("separate service and computer pair over trusted HTTPS and reach a catalog through WSS", { timeout: 15_000 }, async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "agent-control-https-"));
  const peers = new Set<Socket>();
  let proxy: ReturnType<typeof createTlsServer> | undefined;
  let service: RunningService | undefined;
  t.after(async () => {
    try {
      for (const socket of peers) socket.destroy();
      if (proxy?.listening) await new Promise<void>(resolve => proxy!.close(() => resolve()));
      await service?.close();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
  const hostname = "agents.example.test";
  await writeFile(path.join(directory, "extensions.cnf"), [
    "[req]", "distinguished_name=dn", "[dn]", "[authority]", "basicConstraints=critical,CA:TRUE",
    "keyUsage=critical,keyCertSign", "[server]", "basicConstraints=critical,CA:FALSE",
    "keyUsage=critical,digitalSignature,keyEncipherment", "extendedKeyUsage=serverAuth", `subjectAltName=DNS:${hostname}`,
  ].join("\n"));
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, stdio: "pipe" });
  const newKey = ["-newkey", "rsa:2048", "-nodes", "-config", "extensions.cnf"];
  openssl("req", "-x509", "-sha256", "-days", "1", ...newKey, "-extensions", "authority", "-subj", "/CN=Agent Control Test CA", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", ...newKey, "-subj", `/CN=${hostname}`, "-keyout", "server.key", "-out", "server.csr");
  openssl("x509", "-req", "-sha256", "-days", "1", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", "2", "-extfile", "extensions.cnf", "-extensions", "server", "-out", "server.pem");
  const [ca, key, cert] = await Promise.all(["ca.pem", "server.key", "server.pem"].map(file => readFile(path.join(directory, file))));

  // Separate loopback interfaces permit both hosts to use the same ephemeral
  // port without reserving/releasing ports, public DNS, or system trust changes.
  proxy = createTlsServer({ key, cert }, client => {
    const upstream = connectTcp(port, "127.0.0.1");
    for (const socket of [client, upstream]) {
      peers.add(socket);
      socket.on("error", () => socket.destroy());
      socket.on("close", () => { peers.delete(socket); client.destroy(); upstream.destroy(); });
    }
    client.pipe(upstream).pipe(client);
  });
  const listening = once(proxy, "listening");
  proxy.listen(0, "::1");
  await listening;
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  const origin = `https://${hostname}:${port}`;
  const owner = await initializeState(path.join(directory, "state"), origin, ["cursor"]);
  service = await createAgentControlService({ dataDirectory: path.join(directory, "state"), publicUrl: origin });
  assert.equal(await service.listen(port, "127.0.0.1"), origin);

  const transport: Pick<RequestOptions, "lookup" | "family" | "ca"> = {
    ca, family: 6, lookup(name, _options, callback) {
      assert.equal(name, hostname);
      callback(null, "::1", 6);
    },
  };
  const api = async (route: string, token: string, body?: unknown, options: RequestOptions = {}) => {
    const req = requestHttps(origin + route, {
      ...transport, agent: false, method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin }, ...options,
    });
    const response = once(req, "response");
    req.end(body === undefined ? undefined : JSON.stringify(body));
    const [res] = await response as [IncomingMessage];
    return { status: res.statusCode, body: JSON.parse(Buffer.concat(await res.toArray()).toString()) as Json };
  };
  await assert.rejects(api("/health", "", undefined, { ca: [] }), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
  const wrongHost = await api("/health", "", undefined, { servername: hostname, headers: { host: "localhost" } });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.body.error, "host_denied");

  const pairing = await api("/selfhost/pair", owner.adminToken, { engines: ["cursor"], label: "Remote browser" });
  assert.equal(pairing.status, 201);
  const browser = pairing.body;
  const bridge = owner.bridges.cursor;
  assert.equal(browser.serverUrl, origin);
  assert.deepEqual(browser.bridges, { cursor: bridge.bridgeId });
  for (const [token, deviceId, deviceKind] of [[String(browser.token), browser.deviceId, "phone"], [bridge.token, bridge.bridgeId, "bridge"]] as const) {
    assert.equal((await api("/api/v1/cursor/device-keys", token, { deviceId, deviceKind, publicKey: publicKey() })).status, 200);
  }
  const browserUrl = String(browser.serverUrl).replace("https:", "wss:") + "/selfhost/connect";
  await assert.rejects(connect(browserUrl, undefined, "https://other.example.test", transport), /403/);
  const web = await connect(browserUrl, undefined, origin, transport);
  web.send({ type: "selfhost_auth", token: browser.token, engine: "cursor", bridgeId: bridge.bridgeId });
  const first = await web.next("selfhost_ready");
  assert.equal(first.status, "offline");
  const computer = await connect(origin.replace("https:", "wss:") + BRIDGE_PATHS.cursor, bridge.token, undefined, transport);
  computer.send({ type: HELLO.cursor, bridgeId: bridge.bridgeId, e2eBridgeEpoch: randomUUID() });
  assert.equal((await computer.next("e2e_policy")).accountScope, owner.accountScope);
  computer.send({ type: "e2e_policy_ack", revision: 1, enabled: true });
  computer.send({ type: SNAPSHOT.cursor, e2ePeerRevision: first.peerRevision, sessions: [{ sessionId: "remote-session" }] });
  assert.deepEqual((await web.next(SNAPSHOT.cursor)).sessions, [{ sessionId: "remote-session" }]);
  let status: Json;
  do { status = await web.next("selfhost_status"); } while (status.status !== "ready");
  assert.equal(status.bridgeId, bridge.bridgeId);
});

test("HTTP authentication, DNS rebinding, origins, roles and engine scopes fail closed", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.api("/api/v1/e2e/policy", "invalid")).status, 401);
  assert.equal((await f.api("/api/v1/e2e/policy?token=wrong")).status, 400);
  assert.equal((await f.api("/api/v1/e2e/policy", undefined, undefined, "GET", { origin: "https://evil.example" })).status, 403);
  const rebound = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(f.origin + "/health", { headers: { host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end();
  });
  assert.equal(rebound, 403);
  assert.equal((await f.api("/api/v1/codex/peer-keys", f.owner.bridges.cc.token)).status, 403);
  assert.equal((await f.api("/selfhost/devices")).status, 403);
  assert.equal((await f.api("/api/v1/cc/session-keys", undefined, {})).status, 403);
  await assert.rejects(connect(f.origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, f.owner.web.token));
});

test("pairing another phone supplies retained history without overwriting prior envelopes or lowering the current key revision", async t => {
  const f = await fixture(t);
  await f.register("cc", "bridge"); await f.register("cc", "web");
  const first = await f.session("cc", "history", 1);
  const current = await f.session("cc", "history", 3);
  const phone = (await f.api("/selfhost/pair", f.owner.adminToken, { label: "Second phone", engines: ["cc"] })).body;
  await f.api("/api/v1/cc/device-keys", phone.token, { deviceId: phone.deviceId, deviceKind: "phone", publicKey: publicKey() });
  const bridge = f.owner.bridges.cc.token;
  const directory = (await f.api("/api/v1/cc/peer-keys", bridge)).body;
  const envelope = wrappedKey();
  const entry = { sessionId: "history", keyRevision: 1, peerRevision: directory.revision,
    keys: [{ deviceId: phone.deviceId, wrappedCek: envelope }, { deviceId: f.owner.web.deviceId, wrappedCek: wrappedKey() }] };
  assert.equal((await f.api("/api/v1/cc/session-keys/batch", bridge, { entries: [entry] })).status, 200);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=history&keyRevision=1", phone.token)).body.wrappedCek, envelope);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=history&keyRevision=1")).body.wrappedCek, first);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=history")).body.wrappedCek, current);
  assert.equal((await f.api("/api/v1/cc/session-keys", bridge, { ...entry, keyRevision: 2 })).status, 409);
  await f.api("/selfhost/devices/" + phone.deviceId, f.owner.adminToken, undefined, "DELETE");
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=history&keyRevision=1", phone.token)).status, 401);
});

test("device keys are immutable and session keys are recipient-scoped and revision-aware", async (t) => {
  const f = await fixture(t);
  await f.register("cc", "bridge"); const webKey = await f.register("cc", "web");
  const before = await f.api("/api/v1/cc/peer-keys");
  await f.register("cc", "web", webKey);
  assert.equal((await f.api("/api/v1/cc/peer-keys")).body.revision, before.body.revision);
  assert.equal((await f.api("/api/v1/cc/device-keys", undefined, { deviceId: f.owner.web.deviceId, deviceKind: "phone", publicKey: publicKey() })).status, 409);
  const first = await f.session("cc", "session-1", 1);
  const second = await f.session("cc", "session-1", 2);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=session-1&keyRevision=1")).body.wrappedCek, first);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=session-1&e2eKeyRevision=2")).body.wrappedCek, second);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=session-1&deviceId=another")).status, 403);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=constructor")).status, 400);
  assert.equal((await f.api("/api/v1/codex/session-keys?sessionId=session-1")).status, 404);
  assert.equal((await f.api("/api/v1/cc/session-keys", f.owner.bridges.cc.token, { sessionId: "session-1", keyRevision: 1, peerRevision: before.body.revision, keys: [] })).status, 409);
  const upload = { sessionId: "batch-session", keyRevision: 1, peerRevision: before.body.revision,
    keys: [{ deviceId: f.owner.web.deviceId, wrappedCek: first }] };
  const batchUrl = "/api/v1/cc/session-keys/batch";
  assert.equal((await f.api(batchUrl, f.owner.web.token, { entries: [upload] })).status, 403);
  assert.equal((await f.api(batchUrl, f.owner.bridges.cc.token, { entries: [upload, { ...upload, peerRevision: 99999 }] })).status, 409);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=batch-session")).status, 404);
  assert.equal((await f.api(batchUrl, f.owner.bridges.cc.token, { entries: [upload] })).status, 200);
  assert.equal((await f.api("/api/v1/cc/session-keys?sessionId=batch-session")).body.wrappedCek, first);
  const third = await f.session("cc", "session-2", 1);
  const lookup = await f.api("/api/v1/cc/session-keys/lookup", undefined, { requests: [
    { sessionId: "session-1", keyRevision: 2 }, { sessionId: "session-2", keyRevision: 1 },
    { sessionId: "session-2", keyRevision: 9 }, { sessionId: "missing", keyRevision: 1 }, { sessionId: "constructor" } ] });
  assert.equal(lookup.status, 200);
  assert.deepEqual(lookup.body.keys.map((row: { wrappedCek?: string; error?: string }) => row.wrappedCek ?? row.error),
    [second, third, "key_unavailable", "session_unavailable", "session_key_lookup_invalid"]);
  assert.equal(lookup.body.keys[0].bridgeId, f.owner.bridges.cc.bridgeId);
  // Bridges never read wrapped keys; other engines see nothing.
  assert.equal((await f.api("/api/v1/cc/session-keys/lookup", f.owner.bridges.cc.token, { requests: [] })).status, 403);
  assert.deepEqual((await f.api("/api/v1/codex/session-keys/lookup", undefined, { requests: [{ sessionId: "session-1", keyRevision: 1 }] })).body.keys
    .map((row: { error?: string }) => row.error), ["session_unavailable"]);
  assert.equal((await f.api("/api/v1/cc/session-keys/lookup", undefined, { requests: Array.from({ length: 1001 }, () => ({})) })).status, 400);
});

for (const engine of ["cc", "codex", "cursor", "grok"] as const) {
  test(`${engine}: real WebSockets route only the admitted engine and never replay a mutation`, async (t) => {
    const f = await fixture(t);
    await f.register(engine, "bridge"); await f.register(engine, "web");
    await f.session(engine, engine === "grok" ? "__grok_control__" : "session-1");
    const b = await f.bridge(engine);
    const w = await f.web(engine);
    assert.equal(w.ready.status, "ready");
    const message = command(engine, f.owner, w.ready.epoch, b.bridgeEpoch);
    w.wire.send(message);
    assert.equal((await b.wire.next(engine === "grok" ? "selfhost_grok_request" : engine === "cursor" ? "cursor_send" : "cc_send")).requestId, message.operationId);
    await w.wire.next("selfhost_forwarded");
    w.wire.send(message);
    assert.equal((await w.wire.next("selfhost_error")).code, "outcome_unknown");
    w.wire.send({ ...message, operationId: randomUUID() });
    assert.equal((await w.wire.next("selfhost_error")).code, "outcome_unknown");
    const other = command(engine, f.owner, "old-server-epoch", b.bridgeEpoch);
    w.wire.send(other);
    assert.equal((await w.wire.next("selfhost_error")).code, "stale_epoch_or_invalid_frame");
    const foreign = command(engine, f.owner, w.ready.epoch, b.bridgeEpoch);
    (foreign.frame as Json).sessionId = "other-session";
    w.wire.send(foreign);
    assert.equal((await w.wire.next("selfhost_error")).code, "session_unavailable");
    if (engine === "grok") {
      w.wire.send({ type: "selfhost_send", epoch: w.ready.epoch, operationId: randomUUID(), frame: { type: "gb_prompt", sessionId: "__grok_control__", content: "plaintext" } });
      assert.equal((await w.wire.next("selfhost_error")).code, "operation_not_supported");
    }
  });
}

test("managed Claude Stop is a write routed only to Claude and never replayed", async t => {
  const f = await fixture(t);
  for (const engine of ["cc", "codex"] as const) {
    await f.register(engine, "bridge"); await f.register(engine, "web"); await f.session(engine);
    const b = await f.bridge(engine), w = await f.web(engine);
    const message = command(engine, f.owner, w.ready.epoch, b.bridgeEpoch);
    message.frame = { ...(message.frame as Json), type: "cc_term_interrupt", termId: "term-a", expectedTurnId: "native-turn-a" };
    delete (message.frame as Json).content;
    w.wire.send(message);
    if (engine === "cc") {
      const receipt = await w.wire.next("selfhost_forwarded");
      assert.equal(receipt.operationId, message.operationId);
      const forwarded = await b.wire.next("cc_term_interrupt");
      assert.equal(forwarded.termId, "term-a"); assert.equal(forwarded.expectedTurnId, "native-turn-a");
      w.wire.send(message);
      assert.equal((await w.wire.next("selfhost_error")).code, "outcome_unknown");
    } else {
      assert.equal((await w.wire.next("selfhost_error")).code, "operation_not_supported");
      assert.equal(b.wire.messages.some(frame => frame.type === "cc_term_interrupt"), false);
    }
  }
});

test("mutation receipts survive service restart and epoch changes", async (t) => {
  const f = await fixture(t);
  await f.register("cc", "bridge"); await f.register("cc", "web"); await f.session("cc");
  const b = await f.bridge("cc"); const w = await f.web("cc");
  const message = command("cc", f.owner, w.ready.epoch, b.bridgeEpoch);
  w.wire.send(message); await b.wire.next("cc_send"); await w.wire.next("selfhost_forwarded");
  await f.restart();
  const b2 = await f.bridge("cc"); const w2 = await f.web("cc");
  assert.notEqual(w.ready.epoch, w2.ready.epoch);
  w2.wire.send({ ...message, epoch: w2.ready.epoch, frame: { ...(message.frame as Json), e2eBridgeEpoch: b2.bridgeEpoch } });
  assert.equal((await w2.wire.next("selfhost_error")).code, "outcome_unknown");
});

test("Cursor transport ACK requires negotiated computer recovery and a current scoped encrypted event", async t => {
  const f = await fixture(t);
  await f.register("cursor", "bridge"); await f.register("cursor", "web"); await f.session("cursor");
  const bridgeId = f.owner.bridges.cursor.bridgeId;
  const event = (epoch: string): Json => ({ type: "cursor_event", eventId: randomUUID(), sessionId: "session-1", sourceDeviceId: bridgeId,
    kind: "content", payload: "e2e:v1:opaque", e2eAadVersion: 2, e2eSenderDeviceId: bridgeId, e2eBridgeEpoch: epoch,
    e2eFrameId: randomUUID(), e2eSequence: 1, e2ePeerRevision: 3, e2eFrameProof: "e2e:v1:opaque" });
  const old = await f.bridge("cursor"); const w = await f.web("cursor");
  old.wire.send(event(old.bridgeEpoch)); await w.wire.next("cursor_event");
  old.wire.send({ type: "heartbeat" }); await old.wire.next("heartbeat_ack");
  assert.equal(old.policy.selfhostRecovery, undefined);
  assert.equal(old.wire.messages.some(frame => frame.type === "cursor_event_ack"), false, "old bridges must retain their spool");
  await new Promise<void>(resolve => { old.wire.ws.once("close", () => resolve()); old.wire.ws.close(); });

  const b = await f.bridge("cursor", "session-1", { accountDeviceId: bridgeId, selfhostRecovery: "cursor-local-v1" });
  assert.equal(b.policy.selfhostRecovery, "cursor-local-v1");
  b.wire.send({ ...event(b.bridgeEpoch), e2ePeerRevision: 2 });
  b.wire.send({ ...event(b.bridgeEpoch), e2ePeerRevision: 4 });
  const accepted = event(b.bridgeEpoch); b.wire.send(accepted);
  assert.equal((await w.wire.next("cursor_event")).eventId, accepted.eventId);
  assert.deepEqual(await b.wire.next("cursor_event_ack"), { type: "cursor_event_ack", eventId: accepted.eventId, sessionId: "session-1",
    sourceDeviceId: bridgeId, e2eBridgeEpoch: b.bridgeEpoch, selfhostRecovery: "cursor-local-v1" });

  w.wire.send({ type: "selfhost_send", epoch: w.ready.epoch, operationId: randomUUID(), frame: { type: "cursor_event_ack", sessionId: "session-1", eventId: randomUUID() } });
  assert.equal((await w.wire.next("selfhost_error")).code, "operation_not_supported");
  await new Promise<void>(resolve => { w.wire.ws.once("close", () => resolve()); w.wire.ws.close(); });
  const offline = event(b.bridgeEpoch); b.wire.send(offline);
  assert.equal((await b.wire.next("cursor_event_ack")).eventId, offline.eventId, "transport cleanup does not depend on an open browser");
  await new Promise<void>(resolve => { b.wire.ws.once("close", () => resolve()); b.wire.ws.close(); });

  for (const [changed, code] of [
    [{ e2eBridgeEpoch: old.bridgeEpoch }, "cursor_recovery_event_invalid"],
    [{ e2eSenderDeviceId: "foreign-bridge" }, "cursor_recovery_event_invalid"],
    [{ sourceDeviceId: "foreign-device" }, "cursor_recovery_event_invalid"],
    [{ e2eFrameProof: undefined }, "cursor_recovery_event_invalid"],
    [{ eventId: "not-a-native-event-id" }, "cursor_recovery_event_invalid"],
    [{ sessionId: "foreign-session" }, "session_unavailable"],
  ] as const) {
    const rejected = await f.bridge("cursor", "session-1", { accountDeviceId: bridgeId, selfhostRecovery: "cursor-local-v1" });
    rejected.wire.send({ ...event(rejected.bridgeEpoch), ...changed });
    assert.equal((await rejected.wire.next("selfhost_error")).code, code);
    if (rejected.wire.ws.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => rejected.wire.ws.once("close", () => resolve()));
    assert.equal(rejected.wire.messages.some(frame => frame.type === "cursor_event_ack"), false);
  }
});

test("revocation closes live access, removes wrapped keys and advances peer revision", async (t) => {
  const f = await fixture(t);
  await f.register("cc", "bridge"); await f.register("cc", "web"); await f.session("cc");
  const b = await f.bridge("cc"); const w = await f.web("cc");
  const result = await f.api(`/selfhost/devices/${f.owner.web.deviceId}`, f.owner.adminToken, undefined, "DELETE");
  assert.equal(result.status, 200);
  const change = await b.wire.next("e2e_peer_keys_changed");
  assert.equal(change.reason, "device_revoked");
  assert.equal(change.deviceId, f.owner.web.deviceId);
  assert.equal((await f.api("/api/v1/e2e/policy")).status, 401);
  assert.equal(Object.hasOwn(f.service.store.value.sessionKeys.cc["session-1"]!.revisions["1"]!.keys, f.owner.web.deviceId), false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(w.wire.ws.readyState, WebSocket.CLOSED);
});

test("ciphertext media is bounded, capability protected, scoped and invalidated on revoke", async (t) => {
  const f = await fixture(t, { maxMediaBytes: 128, mediaTotalBytes: 256 });
  const bytes = randomBytes(64);
  const upload = await fetch(f.origin + "/api/v1/cc/media", { method: "POST", headers: { authorization: `Bearer ${f.owner.web.token}`, "content-type": "application/octet-stream" }, body: bytes });
  assert.equal(upload.status, 201);
  const value = await upload.json() as { url: string; id: string };
  assert.equal(new URL(value.url).search, "");
  assert.deepEqual(Buffer.from(await (await fetch(value.url)).arrayBuffer()), bytes);
  assert.equal((await fetch(value.url.slice(0, -1) + (value.url.endsWith("A") ? "B" : "A"))).status, 404);
  assert.equal((await f.api("/api/v1/codex/media/sign", undefined, { urls: [value.url] })).body.urls instanceof Array, true);
  assert.deepEqual((await f.api("/api/v1/codex/media/sign", undefined, { urls: [value.url] })).body.urls, [null]);
  const bridgeUpload = await fetch(f.origin + "/api/v1/cc/media", { method: "POST", headers: { authorization: `Bearer ${f.owner.bridges.cc.token}`, "content-type": "application/octet-stream" }, body: bytes });
  const bridgeMedia = await bridgeUpload.json() as { url: string };
  assert.equal(bridgeUpload.status, 201);
  const tooLarge = await fetch(f.origin + "/api/v1/cc/media", { method: "POST", headers: { authorization: `Bearer ${f.owner.web.token}`, "content-type": "application/octet-stream" }, body: randomBytes(129) });
  assert.equal(tooLarge.status, 413);
  await f.api(`/selfhost/devices/${f.owner.web.deviceId}`, f.owner.adminToken, undefined, "DELETE");
  assert.equal((await fetch(value.url)).status, 404);
  assert.equal((await fetch(bridgeMedia.url)).status, 404);
});

for (const engine of ["cc", "codex", "cursor"] as const) {
  test(`${engine}: bootstrap admits only a fresh session addressed to the scoped bridge`, async (t) => {
    const f = await fixture(t);
    await f.register(engine, "bridge"); await f.register(engine, "web");
    const b = await f.bridge(engine); const w = await f.web(engine);
    const envelope = command(engine, f.owner, w.ready.epoch, b.bridgeEpoch);
    const frame = envelope.frame as Json;
    const type = engine === "cc" ? "cc_term_start" : engine === "cursor" ? "cursor_create_turn" : "cc_create_turn";
    delete frame.sessionId;
    Object.assign(frame, { type, [engine === "cc" ? "sessionId" : "provisionalSessionId"]: "new-session", intentId: randomUUID(), preferredMachineId: f.owner.bridges[engine].bridgeId, e2eBootstrapVersion: 1, keyEpoch: 1, wrappedCek: wrappedKey() });
    w.wire.send({ ...envelope, frame: { ...frame, preferredMachineId: "foreign-bridge" } });
    assert.equal((await w.wire.next("selfhost_error")).code, "bridge_mismatch");
    w.wire.send({ ...envelope, frame: { ...frame, wrappedCek: "wrap:v1:invalid" } });
    assert.equal((await w.wire.next("selfhost_error")).code, "bootstrap_invalid");
    w.wire.send(envelope);
    assert.equal((await b.wire.next(type)).wrappedCek, frame.wrappedCek);
    await w.wire.next("selfhost_forwarded");
    assert.equal(f.service.store.value.sessionKeys[engine]["new-session"], undefined);
    w.wire.send({ ...envelope, operationId: randomUUID(), frame: { ...frame, requestId: randomUUID(), intentId: randomUUID(), e2eFrameId: randomUUID() } });
    assert.equal((await w.wire.next("selfhost_error")).code, "outcome_unknown");
    await f.session(engine, "new-session");
    w.wire.send({ ...envelope, operationId: randomUUID() });
    assert.equal((await w.wire.next("selfhost_error")).code, "bootstrap_session_exists");
  });
}


test("stale peer snapshots cannot reopen writes after a new browser is paired", async (t) => {
  const f = await fixture(t);
  await f.register("cc", "bridge"); await f.register("cc", "web"); await f.session("cc");
  const b = await f.bridge("cc"); const w = await f.web("cc");
  const pair = await f.api("/selfhost/pair", f.owner.adminToken, { label: "Second browser", engines: ["cc"] });
  assert.equal(pair.status, 201);
  const registered = await f.api("/api/v1/cc/device-keys", String(pair.body.token), { deviceId: pair.body.deviceId, deviceKind: "phone", publicKey: publicKey() });
  assert.equal(registered.status, 200);
  const change = await b.wire.next("e2e_peer_keys_changed");
  assert.equal(change.revision, 4);
  b.wire.send({ type: "cc_snapshot", sessions: [], e2ePeerRevision: 3 });
  w.wire.send(command("cc", f.owner, w.ready.epoch, b.bridgeEpoch));
  assert.equal((await w.wire.next("selfhost_error")).code, "bridge_not_ready");
  b.wire.send({ type: "cc_snapshot", sessions: [], e2ePeerRevision: 4 });
  let state: Json;
  do { state = await w.wire.next("selfhost_status"); } while (state.status !== "ready");
});

for (const engine of ["cc", "codex", "cursor", "grok"] as const) {
  test(`${engine} does not relay in-flight protected events from another peer generation to a new browser`, async (t) => {
    const f = await fixture(t);
    await f.register(engine, "bridge"); await f.register(engine, "web"); await f.session(engine);
    const b = await f.bridge(engine);
    const existing = await f.web(engine);
    const pair = await f.api("/selfhost/pair", f.owner.adminToken, { label: "New browser", engines: [engine] });
    assert.equal(pair.status, 201);
    assert.equal((await f.api(`/api/v1/${engine}/device-keys`, String(pair.body.token), {
      deviceId: pair.body.deviceId, deviceKind: "phone", publicKey: publicKey(),
    })).status, 200);
    const revision = f.service.store.value.peerRevisions[engine];
    assert.equal(revision, 4);
    const newcomer = await connect(f.origin.replace("http:", "ws:") + "/selfhost/connect", undefined, f.origin);
    newcomer.send({ type: "selfhost_auth", token: pair.body.token, engine, bridgeId: f.owner.bridges[engine].bridgeId });
    assert.equal((await newcomer.next("selfhost_ready")).peerRevision, revision);
    // The bridge has not processed the notification yet. Its already encrypted
    // event is valid for the old peer directory, which contains no newcomer key.
    // Exercise both a queued old event and an invalid future generation.
    const type = engine === "grok" ? "selfhost_grok_event" : engine === "cursor" ? "cursor_event" : "cc_event";
    const event = { type, kind: "term_turn", sessionId: "session-1", e2eAadVersion: 2,
      e2eKeyRevision: 1, e2eSenderDeviceId: f.owner.bridges[engine].bridgeId,
      e2eFrameProof: "e2e:v1:opaque", e2eBridgeEpoch: b.bridgeEpoch, payload: "e2e:v1:opaque" };
    for (const peerRevision of [revision - 1, revision + 1]) b.wire.send({ ...event,
      e2ePeerRevision: peerRevision, e2eFrameId: randomUUID(), e2eSequence: peerRevision });
    // Same socket ordering gives a deterministic delivery fence without a
    // timed absence assertion. Only the current generation may reach either
    // browser; neither browser should have to try an unavailable CEK first.
    const current = { ...event, e2ePeerRevision: revision, e2eFrameId: randomUUID(), e2eSequence: 10 };
    b.wire.send(current);
    for (const reader of [existing.wire, newcomer]) {
      assert.deepEqual(await reader.next(type), current);
      assert.equal(reader.messages.some(frame => frame.type === type), false);
    }
    // Generation filtering must not stall the bridge control-plane heartbeat.
    b.wire.send({ type: engine === "grok" ? "gb_heartbeat" : "heartbeat" });
    await b.wire.next(engine === "grok" ? "gb_heartbeat_ack" : "heartbeat_ack");
  });

  test(`${engine} rejects protected frames without an unambiguous peer generation`, async t => {
    const f = await fixture(t);
    await f.register(engine, "bridge"); await f.register(engine, "web"); await f.session(engine);
    const type = engine === "grok" ? "selfhost_grok_event" : engine === "cursor" ? "cursor_event" : "cc_event";
    for (const revision of [undefined, null, "3", -1, 1.5]) {
      const b = await f.bridge(engine);
      b.wire.send({ type, sessionId: "session-1", e2eAadVersion: 2, e2ePeerRevision: revision,
        e2eFrameProof: "e2e:v1:opaque", payload: "e2e:v1:opaque" });
      assert.equal((await b.wire.next("selfhost_error")).code, "bridge_frame_peer_revision_invalid");
      if (b.wire.ws.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => b.wire.ws.once("close", () => resolve()));
    }
  });
}


test("Cursor history reads use the native load-history operation and owned session", async (t) => {
  const f = await fixture(t);
  await f.register("cursor", "bridge"); await f.register("cursor", "web"); await f.session("cursor");
  const b = await f.bridge("cursor"); const w = await f.web("cursor");
  const envelope = command("cursor", f.owner, w.ready.epoch, b.bridgeEpoch);
  (envelope.frame as Json).type = "cursor_load_history";
  w.wire.send(envelope);
  assert.equal((await b.wire.next("cursor_load_history")).sessionId, "session-1");
  await w.wire.next("selfhost_forwarded");
  w.wire.send({ ...envelope, frame: { ...(envelope.frame as Json), sessionId: "foreign" } });
  assert.equal((await w.wire.next("selfhost_error")).code, "session_unavailable");
});

test("a phone invitation is admin-issued, scoped to one engine and spendable only once", async t => {
  const f = await fixture(t);
  const grant = { engines: ["cursor"], label: "Phone" };
  assert.equal((await f.api("/selfhost/invitations", f.owner.web.token, grant)).status, 403);
  const issued = await f.api("/selfhost/invitations", f.owner.adminToken, grant);
  assert.equal(issued.status, 201);
  const code = new URLSearchParams(new URL(String(issued.body.url)).hash.slice(1)).get("invite")!;
  assert.match(code, /^[A-Za-z0-9_-]{43}$/);
  const redeem = () => f.api("/selfhost/invitations/redeem", code, undefined, "POST");
  const pair = await Promise.all([redeem(), redeem()]);
  assert.deepEqual(pair.map(r => r.status).sort(), [201, 410]);
  const device = pair.find(r => r.status === 201)!.body;
  assert.deepEqual(Object.keys(device.bridges as object), ["cursor"]);
  assert.equal(device.adminToken, undefined);
  assert.equal((await f.api("/selfhost/devices", String(device.token))).status, 403);
  const pending = await f.api("/selfhost/invitations", f.owner.adminToken, grant);
  const stale = new URLSearchParams(new URL(String(pending.body.url)).hash.slice(1)).get("invite")!;
  await f.restart();
  assert.equal((await f.api("/selfhost/invitations/redeem", stale, undefined, "POST")).status, 410);
});

test("an expired phone invitation cannot create a device grant", async t => {
  const f = await fixture(t);
  const issued = await f.api("/selfhost/invitations", f.owner.adminToken, { engines: ["codex"], label: "Expiring" });
  const code = new URLSearchParams(new URL(String(issued.body.url)).hash.slice(1)).get("invite")!;
  const now = t.mock.method(Date, "now", () => Number(issued.body.expiresAt));
  try { assert.equal((await f.api("/selfhost/invitations/redeem", code, undefined, "POST")).status, 410); }
  finally { now.mock.restore(); }
});

test("adding a mode to an old service is owner-scoped and does not widen phone grants", async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nexting-upgrade-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const owner = await initializeState(directory, "http://127.0.0.1:0", ["cc"]);
  const file = path.join(directory, "state.json"), previous = JSON.parse(await readFile(file, "utf8"));
  previous.credentials = previous.credentials.filter((c: { deviceId: string }) => c.deviceId !== owner.bridges.kimi.bridgeId);
  for (const key of ["peerRevisions", "deviceKeys", "sessionKeys", "mediaRevokedAt"]) delete previous[key].kimi;
  await writeFile(file, JSON.stringify(previous));
  const service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl });
  try {
    const origin = await service.listen(0);
    const provision = (token: string, scope = owner.accountScope) => fetch(origin + "/selfhost/add-engine", { method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ engine: "kimi", accountScope: scope }) });
    assert.equal((await provision(owner.web.token)).status, 403);
    assert.equal((await provision(owner.adminToken, "other")).status, 400);
    const first = await provision(owner.adminToken); assert.equal(first.status, 200);
    const config = await first.json(); assert.deepEqual(await (await provision(owner.adminToken)).json(), config);
    const current = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(current.credentials.find((c: { deviceId: string }) => c.deviceId === owner.web.deviceId).bridges, owner.web.bridges);
    assert.equal(current.credentials.filter((c: { role: string; bridges: Record<string,string> }) => c.role === "bridge" && c.bridges.kimi).length, 1);
  } finally { await service.close(); }
});

for (const engine of ["cc", "codex", "cursor"] as const) test(`${engine}: a joining or reconnecting phone gets the current catalog without disturbing other phones or the computer`, async t => {
  const f = await fixture(t);
  await f.register(engine, "bridge"); await f.register(engine, "web"); await f.session(engine);
  const b = await f.bridge(engine, "session-1", { sequenceRecovery: SEQUENCE_RECOVERY });
  const first = await f.web(engine); // legacy client: still asks the computer to republish
  const catalog = { type: SNAPSHOT[engine], e2ePeerRevision: 3, e2eBridgeEpoch: b.bridgeEpoch, e2eSequence: 41, sessions: [{ sessionId: "session-1" }] };
  b.wire.send(catalog);
  await first.wire.next(SNAPSHOT[engine]);
  b.wire.messages.length = 0; first.wire.messages.length = 0;
  const join = async (claim?: Json) => {
    const wire = await connect(f.origin.replace("http:", "ws:") + "/selfhost/connect", undefined, f.origin);
    wire.send({ type: "selfhost_auth", token: f.owner.web.token, engine, bridgeId: f.owner.bridges[engine].bridgeId, snapshotAcks: 1, ...(claim ? { catalog: claim } : {}) });
    return wire;
  };
  const joined = await join();
  const ready = await joined.next("selfhost_ready");
  assert.equal(ready.status, "ready", "a ready computer stays ready for a joining phone");
  assert.deepEqual(await joined.next(SNAPSHOT[engine]), catalog, "the latest authenticated catalog, unchanged");
  joined.send({ type: "selfhost_snapshot_ack" });
  // A reconnect that still holds catalog 41 can prove its sequence at once.
  const again = await join({ epoch: b.bridgeEpoch, sequence: 41, peerRevision: 3 });
  assert.equal((await again.next("selfhost_ready")).status, "ready");
  const held = await again.next("selfhost_catalog_held");
  assert.deepEqual(held, { type: "selfhost_catalog_held", e2eBridgeEpoch: b.bridgeEpoch, e2ePeerRevision: 3 });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(again.messages.some(message => message.type === SNAPSHOT[engine]), false, "an identical catalog is not downloaded again");
  // Neither join asked the computer to rescan nor changed the first phone's readiness.
  assert.equal(b.wire.messages.some(message => message.type === "e2e_peer_keys_changed" || message.type === "e2e_policy"), false);
  assert.equal(first.wire.messages.some(message => message.type === "selfhost_status" && message.status !== "ready"), false);
  // The next catalog reaches the held phone after its sequence exchange (or
  // the bounded wait), never in front of the exchange's replies.
  const begin = { type: "selfhost_sequence_begin", version: 1, accountScope: f.owner.accountScope, engine,
    bridgeId: f.owner.bridges[engine].bridgeId, sourceDeviceId: f.owner.bridges[engine].accountDeviceId,
    senderDeviceId: f.owner.web.deviceId, bridgeEpoch: b.bridgeEpoch, peerRevision: 3, requestId: randomUUID(), payload: wrappedKey() };
  again.send({ type: "selfhost_sequence", epoch: ready.epoch, frame: begin });
  await b.wire.next("selfhost_sequence_begin");
  b.wire.send({ ...catalog, e2eSequence: 42 });
  b.wire.send({ ...begin, type: "selfhost_sequence_challenge", payload: "e2e:v1:opaque" });
  assert.equal((await again.next("selfhost_sequence_challenge")).type, "selfhost_sequence_challenge");
  assert.equal(again.messages.some(message => message.type === SNAPSHOT[engine]), false, "no catalog ahead of the exchange");
  b.wire.send({ ...begin, type: "selfhost_sequence_floor", payload: "e2e:v1:opaque" });
  await again.next("selfhost_sequence_floor");
  assert.equal((await again.next(SNAPSHOT[engine])).e2eSequence, 42);
  joined.ws.terminate(); again.ws.terminate();
});

test("the computer's per-Agent readiness reaches the phone as codes, live only for clients that asked", async t => {
  const f = await fixture(t);
  const report = (engines: Json, token = f.owner.adminToken) => f.api("/selfhost/engine-readiness", token, { engines });
  assert.equal((await report({ cursor: { state: "ready", signIn: "signed_in" } }, f.owner.web.token)).status, 403);
  assert.equal((await report({ cursor: { state: "ready", signIn: "signed_in" } }, f.owner.bridges.cursor.token)).status, 403);
  for (const invalid of [{}, { typo: { state: "ready", signIn: "unknown" } }, { cursor: { state: "maybe", signIn: "unknown" } },
    { cursor: { state: "blocked", signIn: "unknown", reason: "Free text with /Users/someone" } },
    { cursor: { state: "blocked", signIn: "unknown", detail: "extra field" } }]) {
    assert.equal((await report(invalid)).status, 400);
  }
  assert.equal((await report({ cursor: { state: "blocked", signIn: "signed_in", reason: "egress_shell_export_dynamic" } })).status, 200);
  await f.register("cursor", "web");
  // A phone that did not ask gets the field inside selfhost_ready only, never a new frame type.
  const legacy = await connect(f.origin.replace("http:", "ws:") + "/selfhost/connect", undefined, f.origin);
  legacy.send({ type: "selfhost_auth", token: f.owner.web.token, engine: "cursor", bridgeId: f.owner.bridges.cursor.bridgeId });
  const legacyReady = await legacy.next("selfhost_ready");
  assert.deepEqual(legacyReady.engineReadiness, { state: "blocked", signIn: "signed_in", reason: "egress_shell_export_dynamic", checkedAt: (legacyReady.engineReadiness as Json).checkedAt });
  assert.equal(typeof (legacyReady.engineReadiness as Json).checkedAt, "number");
  const live = await connect(f.origin.replace("http:", "ws:") + "/selfhost/connect", undefined, f.origin);
  live.send({ type: "selfhost_auth", token: f.owner.web.token, engine: "cursor", bridgeId: f.owner.bridges.cursor.bridgeId, features: ["engine_readiness"] });
  await live.next("selfhost_ready");
  assert.equal((await report({ cursor: { state: "ready", signIn: "signed_in" }, codex: { state: "login_required", signIn: "login_required", reason: "login_required" } })).status, 200);
  const update = await live.next("selfhost_engine_readiness");
  assert.equal(update.engine, "cursor"); assert.equal(update.bridgeId, f.owner.bridges.cursor.bridgeId);
  assert.deepEqual({ ...(update.readiness as Json), checkedAt: 0 }, { state: "ready", signIn: "signed_in", checkedAt: 0 });
  // An unchanged report is not repeated; other engines never reach this client.
  assert.equal((await report({ cursor: { state: "ready", signIn: "signed_in" } })).status, 200);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(live.messages.some(message => message.type === "selfhost_engine_readiness"), false);
  assert.equal(legacy.messages.some(message => message.type === "selfhost_engine_readiness"), false);
  live.ws.close(); legacy.ws.close();
});

test("engine readiness and catalog receipts negotiate together and stay in order", async t => {
  const f = await fixture(t);
  await f.register("cc", "bridge"); await f.register("cc", "web"); await f.session("cc");
  const b = await f.bridge("cc", "session-1", { sequenceRecovery: SEQUENCE_RECOVERY });
  assert.equal((await f.api("/selfhost/engine-readiness", f.owner.adminToken, { engines: { cc: { state: "ready", signIn: "signed_in" } } })).status, 200);
  const phone = await connect(f.origin.replace("http:", "ws:") + "/selfhost/connect", undefined, f.origin);
  phone.send({ type: "selfhost_auth", token: f.owner.web.token, engine: "cc", bridgeId: f.owner.bridges.cc.bridgeId, snapshotAcks: 1, features: ["engine_readiness"] });
  const ready = await phone.next("selfhost_ready");
  assert.equal(ready.snapshotAcks, true);
  assert.equal((ready.engineReadiness as Json).state, "ready");
  // Catalogs awaiting this phone's receipt never hold back a readiness change.
  b.wire.send({ type: "cc_snapshot", e2ePeerRevision: 3, e2eBridgeEpoch: b.bridgeEpoch, e2eSequence: 7, sessions: [{ sessionId: "session-1" }] });
  await phone.next("cc_snapshot");
  assert.equal((await f.api("/selfhost/engine-readiness", f.owner.adminToken, { engines: { cc: { state: "login_required", signIn: "login_required", reason: "login_required" } } })).status, 200);
  assert.equal(((await phone.next("selfhost_engine_readiness")).readiness as Json).state, "login_required");
  phone.ws.terminate();
});
