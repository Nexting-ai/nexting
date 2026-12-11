// Hosted relay: many computers in one process. Every suite runs against the
// in-memory backend and, when a disposable Postgres is available, against
// Postgres (see postgres-fixture.ts).
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test, type TestContext } from "node:test";
import { WebSocket } from "ws";
import * as identity from "../src/identity.js";
import { createHostedRelayService } from "../src/hosted/service.js";
import { MemoryBackend, type HostedBackend } from "../src/hosted/store.js";
import { PostgresBackend } from "../src/hosted/postgres.js";
import { createHostedLog } from "../src/hosted/log.js";
import { HOSTED_DEFAULT_LIMITS, hostedLimitsFromEnv, type AdmissionLimits } from "../src/admission.js";
import { BRIDGE_PATHS, HELLO, SNAPSHOT } from "../src/protocol.js";
import type { Engine, Json } from "../src/types.js";
import { disposableDatabase, stopPostgres } from "./postgres-fixture.js";
// The computer side, exactly as `npm run computer` runs it.
// @ts-expect-error plain ESM launcher module without type declarations
import { connectHosted, prove, pairingUrl, parsePairingUrl } from "../../../deploy/hosted.mjs";

after(stopPostgres);

function spki(): string { return generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64"); }
function wrapped(): string { return "wrap:v1:" + Buffer.concat([Buffer.from(spki(), "base64"), randomBytes(60)]).toString("base64"); }
class Wire {
  readonly messages: Json[] = [];
  closeCode?: number;
  constructor(readonly ws: WebSocket) {
    ws.on("message", data => this.messages.push(JSON.parse(data.toString()) as Json));
    ws.on("close", code => { this.closeCode = code; });
  }
  send(frame: Json): void { this.ws.send(JSON.stringify(frame)); }
  async next(type: string, timeout = 3000, where: (frame: Json) => boolean = () => true): Promise<Json> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const index = this.messages.findIndex(message => message.type === type && where(message));
      if (index >= 0) return this.messages.splice(index, 1)[0]!;
      if (this.ws.readyState === WebSocket.CLOSED) throw new Error(`socket_closed_${this.closeCode}_waiting_${type}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    throw new Error(`timeout_waiting_${type}`);
  }
  async closed(timeout = 3000): Promise<number> {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) { if (this.closeCode !== undefined) return this.closeCode; await new Promise(resolve => setTimeout(resolve, 5)); }
    throw new Error("timeout_waiting_close");
  }
}
async function open(url: string, headers: Record<string, string> = {}): Promise<Wire> {
  const ws = new WebSocket(url, { headers });
  const wire = new Wire(ws);
  await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); ws.once("unexpected-response", (_req, res) => reject(new Error(`http_${res.statusCode}`))); });
  return wire;
}

type BackendKind = "memory" | "postgres";
const KINDS: BackendKind[] = ["memory", "postgres"];
async function backendFor(t: TestContext, kind: BackendKind): Promise<{ make: () => HostedBackend } | null> {
  if (kind === "memory") { const shared = new MemoryBackend(); return { make: () => shared }; }
  const database = await disposableDatabase();
  if (!database) return null;
  t.after(database.drop);
  return { make: () => new PostgresBackend(database.url, { max: 4 }) };
}

/** A hosted relay with helpers that act like computers and phones. */
async function hosted(t: TestContext, kind: BackendKind, limits: Partial<AdmissionLimits> = {}) {
  const source = await backendFor(t, kind);
  if (!source) { t.skip("no disposable Postgres (set NAC_TEST_DATABASE_URL or install initdb/pg_ctl)"); return null; }
  const lines: string[] = [];
  const options = { limits: { ...HOSTED_DEFAULT_LIMITS, ...limits }, log: createHostedLog(line => lines.push(line)), media: { maxBytes: 1024 * 1024, tenantBytes: 4096, totalBytes: 6000 } };
  let backend = source.make();
  let service = await createHostedRelayService({ publicUrl: "http://127.0.0.1:0", backend, ...options });
  let origin = await service.listen(0);
  const homes: string[] = [];
  t.after(async () => { await service.close(); for (const home of homes) await rm(home, { recursive: true, force: true }); });
  // A restart reuses the port; a pooled keep-alive socket of the old server
  // may still be picked once.
  const fetchOnce = async (url: string, init: RequestInit) => {
    try { return await fetch(url, init); } catch (error) { if (!(error instanceof TypeError)) throw error; return fetch(url, init); }
  };
  const api = async (route: string, token: string, init: { body?: unknown; method?: string; headers?: Record<string, string>; raw?: Buffer; type?: string } = {}) => {
    const result = await fetchOnce(origin + route, { method: init.method ?? (init.body !== undefined || init.raw ? "POST" : "GET"), redirect: "error",
      headers: { authorization: `Bearer ${token}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}), ...(init.type ? { "content-type": init.type } : {}), ...init.headers },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : init.raw ? { body: new Uint8Array(init.raw) } : {}) });
    const text = await result.text();
    return { status: result.status, body: (text ? JSON.parse(text) : {}) as Json };
  };
  /** A computer: identity key on disk, registered through the real launcher code. */
  const computer = async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "nac-hosted-computer-"));
    homes.push(home);
    const connected = await connectHosted({ origin, home, identity });
    const owner = connected.owner as { adminToken: string; computerId: string; accountScope: string; bridges: Record<Engine, { token: string; bridgeId: string }> };
    const admin = (route: string, init: Parameters<typeof api>[2] = {}) => api(route, owner.adminToken, init);
    const bridgeKey = async (engine: Engine, key = spki()) => {
      const result = await api(`/api/v1/${engine}/device-keys`, owner.bridges[engine].token, { body: { deviceId: owner.bridges[engine].bridgeId, deviceKind: "bridge", publicKey: key } });
      assert.equal(result.status, 200);
      return key;
    };
    const phone = async (engines: Engine[] = ["cc"]) => {
      const invitation = await admin("/selfhost/invitations", { body: { label: "Phone", engines } });
      assert.equal(invitation.status, 201);
      const code = String(invitation.body.url).split("#invite=")[1]!;
      const grant = await fetch(origin + "/selfhost/invitations/redeem", { method: "POST", headers: { authorization: `Bearer ${code}` } });
      assert.equal(grant.status, 201);
      const bundle = await grant.json() as { token: string; deviceId: string; computerId: string; accountScope: string; bridges: Record<string, string> };
      for (const engine of engines) {
        const result = await api(`/api/v1/${engine}/device-keys`, bundle.token, { body: { deviceId: bundle.deviceId, deviceKind: "phone", publicKey: spki() } });
        assert.equal(result.status, 200);
      }
      return bundle;
    };
    const bridge = async (engine: Engine, sessions: string[] = ["session-1"], headers: Record<string, string> = {}) => {
      const wire = await open(origin.replace("http:", "ws:") + BRIDGE_PATHS[engine], { authorization: `Bearer ${owner.bridges[engine].token}`, ...headers });
      const revision = (await api(`/api/v1/${engine}/peer-keys`, owner.bridges[engine].token)).body.revision;
      wire.send({ type: HELLO[engine], bridgeId: owner.bridges[engine].bridgeId, e2eBridgeEpoch: randomUUID() });
      await wire.next("e2e_policy");
      wire.send({ type: "e2e_policy_ack", enabled: true, revision: 1 });
      wire.send({ type: SNAPSHOT[engine], e2ePeerRevision: revision, sessions: sessions.map(sessionId => ({ sessionId })) });
      await wire.next("heartbeat_ack");
      return wire;
    };
    return { home, owner, connected, admin, bridgeKey, phone, bridge, computerId: owner.computerId };
  };
  const connectPhone = async (bundle: { token: string; computerId?: string }, engine: Engine, bridgeId: string, extra: Json = {}) => {
    const wire = await open(origin.replace("http:", "ws:") + "/selfhost/connect");
    wire.send({ type: "selfhost_auth", token: bundle.token, engine, bridgeId, snapshotAcks: 1, ...extra });
    return wire;
  };
  return {
    api, computer, connectPhone, lines, get origin() { return origin; }, get service() { return service; }, get backend() { return backend; },
    async restart() {
      await service.close();
      backend = source.make();
      service = await createHostedRelayService({ publicUrl: origin, backend, ...options });
      origin = await service.listen(Number(new URL(origin).port));
    },
  };
}

for (const kind of KINDS) {
  test(`${kind}: computer identity registers once, resumes, and recovers credentials without breaking phones`, async t => {
    const h = await hosted(t, kind); if (!h) return;
    const a = await h.computer();
    assert.equal(a.connected.fresh, true);
    assert.match(a.computerId, identity.COMPUTER_ID);
    const file = path.join(a.home, "hosted", "identity.json");
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
    const key = identity.loadComputerIdentity(JSON.parse(await readFile(file, "utf8")));
    // A second registration of the same key is refused; resume works.
    assert.equal((await prove(h.origin, key, "register", identity)).status, 409);
    assert.equal((await prove(h.origin, key, "resume", identity)).status, 200);
    // Connecting again (a restart) keeps the same credentials.
    const again = await connectHosted({ origin: h.origin, home: a.home, identity });
    assert.equal(again.fresh, false);
    assert.equal(again.owner.adminToken, a.owner.adminToken);
    // A phone paired before recovery keeps working afterwards.
    await a.bridgeKey("cc");
    const phone = await a.phone(["cc"]);
    assert.equal(phone.computerId, a.computerId);
    await rm(path.join(a.home, "hosted", "owner.json"));
    const recovered = await connectHosted({ origin: h.origin, home: a.home, identity });
    assert.equal(recovered.fresh, false);
    assert.notEqual(recovered.owner.adminToken, a.owner.adminToken);
    assert.equal(recovered.owner.bridges.cc.bridgeId, a.owner.bridges.cc.bridgeId);
    assert.equal((await a.admin("/selfhost/devices")).status, 401, "old administrator secret is gone");
    assert.equal((await h.api("/selfhost/devices", recovered.owner.adminToken)).status, 200);
    assert.equal((await h.api("/api/v1/cc/peer-keys", phone.token)).status, 200, "phone grant survives recovery");
    // Unknown computers cannot resume; nothing is created by a failed proof.
    const stranger = identity.loadComputerIdentity(identity.generateComputerIdentity());
    assert.equal((await prove(h.origin, stranger, "resume", identity)).status, 404);
  });

  test(`${kind}: proofs are bound to the challenge, the key and the origin`, async t => {
    const h = await hosted(t, kind); if (!h) return;
    const key = identity.loadComputerIdentity(identity.generateComputerIdentity());
    const post = (route: string, body: unknown) => fetch(h.origin + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const challenge = await (await post("/hosted/v1/challenge", { v: 1, identityPublicKey: key.publicKey })).json() as Json;
    assert.equal(challenge.computerId, key.computerId);
    const context = { origin: h.origin, challengeId: String(challenge.challengeId), computerId: key.computerId, identityPublicKey: key.publicKey,
      serverPublicKey: String(challenge.serverPublicKey), nonce: String(challenge.nonce), purpose: "register" as const };
    const proofKey = identity.proofKey(key.privateKey, identity.rawPublicKey(challenge.serverPublicKey)!, Buffer.from(String(challenge.nonce), "base64"));
    // Wrong origin in the transcript: refused, and the challenge is spent.
    const elsewhere = identity.computeProof(proofKey, { ...context, origin: "https://other.example" });
    assert.equal((await post("/hosted/v1/computers", { v: 1, challengeId: challenge.challengeId, purpose: "register", proof: elsewhere })).status, 401);
    const right = identity.computeProof(proofKey, context);
    assert.equal((await post("/hosted/v1/computers", { v: 1, challengeId: challenge.challengeId, purpose: "register", proof: right })).status, 401, "one attempt per challenge");
    // A proof from another key never registers this computer id.
    const other = identity.loadComputerIdentity(identity.generateComputerIdentity());
    const second = await (await post("/hosted/v1/challenge", { v: 1, identityPublicKey: key.publicKey })).json() as Json;
    const forged = identity.computeProof(identity.proofKey(other.privateKey, identity.rawPublicKey(second.serverPublicKey)!, Buffer.from(String(second.nonce), "base64")),
      { ...context, challengeId: String(second.challengeId), serverPublicKey: String(second.serverPublicKey), nonce: String(second.nonce) });
    assert.equal((await post("/hosted/v1/computers", { v: 1, challengeId: second.challengeId, purpose: "register", proof: forged })).status, 401);
    assert.equal((await prove(h.origin, key, "resume", identity)).status, 404, "no tenant was created");
    assert.equal((await post("/hosted/v1/challenge", { v: 1, identityPublicKey: Buffer.alloc(32).toString("base64") })).status, 400, "small-order key");
  });

  test(`${kind}: two computers are isolated in every store operation`, async t => {
    const h = await hosted(t, kind); if (!h) return;
    const a = await h.computer(), b = await h.computer();
    const keyA = await a.bridgeKey("cc"), keyB = await b.bridgeKey("cc");
    await a.bridgeKey("codex"); await b.bridgeKey("codex");
    const phoneA = await a.phone(["cc", "codex"]), phoneB = await b.phone(["cc"]);
    assert.notEqual(phoneA.accountScope, phoneB.accountScope);
    const claim = (computerId: string) => ({ "x-nexting-computer-id": computerId });
    // Cross-using a credential with the other computer named: 401, whatever the route.
    for (const route of ["/api/v1/e2e/policy", "/api/v1/cc/peer-keys", "/selfhost/devices", "/selfhost/bridge-keys"]) {
      assert.equal((await h.api(route, phoneA.token, { headers: claim(b.computerId) })).status, 401, route);
      assert.equal((await h.api(route, a.owner.adminToken, { headers: claim(b.computerId) })).status, 401, route);
    }
    assert.equal((await h.api("/api/v1/cc/peer-keys", phoneA.token, { headers: claim(a.computerId) })).status, 200);
    // A credential only ever reaches its own computer's rows.
    assert.equal((await h.api("/api/v1/cc/peer-keys", phoneA.token, { headers: { "x-bridge-id": b.owner.bridges.cc.bridgeId } })).status, 403);
    const peersA = await h.api("/api/v1/cc/peer-keys", phoneA.token);
    assert.deepEqual((peersA.body.peers as Json[]).map(peer => peer.publicKey), [keyA]);
    assert.equal(JSON.stringify(peersA.body).includes(keyB), false);
    const devicesA = await a.admin("/selfhost/devices");
    assert.equal(JSON.stringify(devicesA.body).includes(phoneB.deviceId), false);
    assert.equal(JSON.stringify(devicesA.body).includes(b.owner.bridges.cc.bridgeId), false);
    assert.deepEqual(Object.keys((await a.admin("/selfhost/bridge-keys")).body.keys as Json).sort(), ["cc", "codex"]);
    assert.equal(((await a.admin("/selfhost/bridge-keys")).body.keys as Record<string, Json>).cc!.publicKey, keyA);
    // Session keys: a bridge cannot wrap for the other computer's phone; a
    // phone cannot read the other computer's session.
    const revisionA = (await h.api("/api/v1/cc/peer-keys", a.owner.bridges.cc.token)).body.revision;
    const revisionB = (await h.api("/api/v1/cc/peer-keys", b.owner.bridges.cc.token)).body.revision;
    assert.equal((await h.api("/api/v1/cc/session-keys", a.owner.bridges.cc.token, { body: { sessionId: "s-a", keyRevision: 1, peerRevision: revisionA, keys: [{ deviceId: phoneB.deviceId, wrappedCek: wrapped() }] } })).status, 403);
    assert.equal((await h.api("/api/v1/cc/session-keys", a.owner.bridges.cc.token, { body: { sessionId: "shared-id", keyRevision: 1, peerRevision: revisionA, keys: [{ deviceId: phoneA.deviceId, wrappedCek: wrapped() }] } })).status, 200);
    assert.equal((await h.api("/api/v1/cc/session-keys/batch", b.owner.bridges.cc.token, { body: { entries: [{ sessionId: "shared-id", keyRevision: 1, peerRevision: revisionB, keys: [{ deviceId: phoneB.deviceId, wrappedCek: wrapped() }] }] } })).status, 200,
      "the same session id on another computer is a different row");
    const readA = await h.api("/api/v1/cc/session-keys?sessionId=shared-id&keyRevision=1", phoneA.token);
    const readB = await h.api("/api/v1/cc/session-keys?sessionId=shared-id&keyRevision=1", phoneB.token);
    assert.equal(readA.status, 200); assert.equal(readB.status, 200);
    assert.equal(readA.body.bridgePublicKey, keyA); assert.equal(readB.body.bridgePublicKey, keyB);
    assert.notEqual(readA.body.wrappedCek, readB.body.wrappedCek);
    assert.equal((await h.api("/api/v1/cc/session-keys?sessionId=s-b-only&keyRevision=1", phoneA.token)).status, 404);
    const lookup = await h.api("/api/v1/cc/session-keys/lookup", phoneB.token, { body: { requests: [{ sessionId: "shared-id", keyRevision: 1 }] } });
    assert.equal(((lookup.body.keys as Json[])[0]!).bridgePublicKey, keyB);
    // Revocation is scoped: A cannot revoke B's phone.
    assert.equal((await a.admin(`/selfhost/devices/${phoneB.deviceId}`, { method: "DELETE" })).status, 404);
    assert.equal((await h.api("/api/v1/cc/peer-keys", phoneB.token)).status, 200);
    // Media: capabilities and signing are per computer.
    const upload = await h.api("/api/v1/cc/media", phoneB.token, { raw: randomBytes(64), type: "application/octet-stream" });
    assert.equal(upload.status, 201);
    const signedByA = await h.api("/api/v1/cc/media/sign", phoneA.token, { body: { urls: [upload.body.url] } });
    assert.deepEqual(signedByA.body.urls, [null]);
    const signedByB = await h.api("/api/v1/cc/media/sign", phoneB.token, { body: { urls: [upload.body.url] } });
    assert.deepEqual(signedByB.body.urls, [upload.body.url]);
    assert.equal((await fetch(String(upload.body.url))).status, 200);
    // Bridges and phones on sockets: naming the other computer is refused.
    await assert.rejects(open(h.origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, { authorization: `Bearer ${a.owner.bridges.cc.token}`, ...claim(b.computerId) }), /http_401/);
    const crossed = await h.connectPhone({ ...phoneA, computerId: b.computerId }, "cc", phoneA.bridges.cc!, { computerId: b.computerId });
    assert.equal((await crossed.next("selfhost_error")).code, "unauthorized");
    assert.equal(await crossed.closed(), 4001);
    // Frames, readiness and status never cross computers.
    const bridgeA = await a.bridge("cc"), bridgeB = await b.bridge("cc");
    const wireA = await h.connectPhone(phoneA, "cc", phoneA.bridges.cc!, { features: ["engine_readiness"] });
    const wireB = await h.connectPhone(phoneB, "cc", phoneB.bridges.cc!, { features: ["engine_readiness"] });
    const readyA = await wireA.next("selfhost_ready"), readyB = await wireB.next("selfhost_ready");
    assert.notEqual(readyA.epoch, readyB.epoch, "connection generation is per computer");
    assert.equal((await b.admin("/selfhost/engine-readiness", { body: { engines: { cc: { state: "ready", signIn: "signed_in" } } } })).status, 200);
    await wireB.next("selfhost_engine_readiness");
    bridgeA.send({ type: "cc_event", e2ePeerRevision: (await h.api("/api/v1/cc/peer-keys", a.owner.bridges.cc.token)).body.revision, payload: "only-for-a" });
    await wireA.next("cc_event");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(wireB.messages.some(frame => JSON.stringify(frame).includes("only-for-a")), false);
    assert.equal(wireA.messages.some(frame => frame.type === "selfhost_engine_readiness"), false);
    bridgeA.ws.close(); bridgeB.ws.close(); wireA.ws.close(); wireB.ws.close();
  });

  test(`${kind}: revocation closes sockets, bumps only that computer and invalidates its media`, async t => {
    const h = await hosted(t, kind); if (!h) return;
    const a = await h.computer(), b = await h.computer();
    await a.bridgeKey("cc"); await b.bridgeKey("cc");
    const phoneA = await a.phone(["cc"]), keepA = await a.phone(["cc"]), phoneB = await b.phone(["cc"]);
    const media = await h.api("/api/v1/cc/media", phoneA.token, { raw: randomBytes(64), type: "application/octet-stream" });
    const wire = await h.connectPhone(phoneA, "cc", phoneA.bridges.cc!);
    await wire.next("selfhost_ready");
    const revisionB = (await h.api("/api/v1/cc/peer-keys", phoneB.token)).body.revision;
    const before = (await h.api("/api/v1/cc/peer-keys", keepA.token)).body.revision as number;
    assert.equal((await a.admin(`/selfhost/devices/${phoneA.deviceId}`, { method: "DELETE" })).status, 200);
    assert.equal(await wire.closed(), 4001);
    assert.equal((await h.api("/api/v1/cc/peer-keys", phoneA.token)).status, 401);
    assert.equal((await h.api("/api/v1/cc/peer-keys", keepA.token)).body.revision, before + 1);
    assert.equal((await h.api("/api/v1/cc/peer-keys", phoneB.token)).body.revision, revisionB, "other computer unchanged");
    assert.equal((await fetch(String(media.body.url))).status, 404);
    // After a relay restart the revocation still holds (state is persistent).
    await h.restart();
    assert.equal((await h.api("/api/v1/cc/peer-keys", phoneA.token)).status, 401);
    assert.equal((await h.api("/api/v1/cc/peer-keys", keepA.token)).status, 200);
  });

  test(`${kind}: receipts, keys and grants survive a relay restart; duplicates stay outcome_unknown`, async t => {
    const h = await hosted(t, kind); if (!h) return;
    const a = await h.computer();
    await a.bridgeKey("cc");
    const phone = await a.phone(["cc"]);
    const revision = (await h.api("/api/v1/cc/peer-keys", a.owner.bridges.cc.token)).body.revision as number;
    assert.equal((await h.api("/api/v1/cc/session-keys", a.owner.bridges.cc.token, { body: { sessionId: "session-1", keyRevision: 1, peerRevision: revision, keys: [{ deviceId: phone.deviceId, wrappedCek: wrapped() }] } })).status, 200);
    await h.restart();
    // Grant, bridge key and session key are all there after the restart.
    const keyRead = await h.api("/api/v1/cc/session-keys?sessionId=session-1&keyRevision=1", phone.token);
    assert.equal(keyRead.status, 200);
    assert.equal((await h.api("/api/v1/cc/peer-keys", phone.token)).body.revision, revision);
    // Admission receipts persist: replaying an operation id after restart is refused.
    const bridgeId = a.owner.bridges.cc.bridgeId;
    const bridge = await open(h.origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, { authorization: `Bearer ${a.owner.bridges.cc.token}` });
    const bridgeEpochValue = randomUUID();
    bridge.send({ type: "cc_hello", bridgeId, e2eBridgeEpoch: bridgeEpochValue });
    await bridge.next("e2e_policy");
    bridge.send({ type: "e2e_policy_ack", enabled: true, revision: 1 });
    bridge.send({ type: "cc_snapshot", e2ePeerRevision: revision, sessions: [{ sessionId: "session-1" }] });
    await bridge.next("heartbeat_ack");
    const wire = await h.connectPhone(phone, "cc", bridgeId);
    const ready = await wire.next("selfhost_ready");
    const operation = (operationId: string, frameId: string) => ({ type: "selfhost_send", epoch: ready.epoch, operationId, frame: { type: "cc_send", sessionId: "session-1", content: "e2e:v1:opaque",
      e2eAadVersion: 2, e2eKeyRevision: 1, e2ePeerRevision: revision, e2eSenderDeviceId: phone.deviceId, e2eFrameId: frameId, e2eSequence: 1, e2eFrameProof: "e2e:v1:opaque", e2eBridgeEpoch: bridgeEpochValue } });
    wire.send(operation("op-1", "frame-1"));
    assert.equal((await wire.next("selfhost_forwarded")).operationId, "op-1");
    await bridge.next("cc_send");
    wire.ws.close(); bridge.ws.close();
    await h.restart();
    const bridge2 = await open(h.origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, { authorization: `Bearer ${a.owner.bridges.cc.token}` });
    bridge2.send({ type: "cc_hello", bridgeId, e2eBridgeEpoch: bridgeEpochValue });
    await bridge2.next("e2e_policy");
    bridge2.send({ type: "e2e_policy_ack", enabled: true, revision: 1 });
    bridge2.send({ type: "cc_snapshot", e2ePeerRevision: revision, sessions: [{ sessionId: "session-1" }] });
    await bridge2.next("heartbeat_ack");
    const wire2 = await h.connectPhone(phone, "cc", bridgeId);
    const ready2 = await wire2.next("selfhost_ready");
    assert.notEqual(ready2.epoch, ready.epoch, "a relay restart is a new connection generation");
    wire2.send({ ...operation("op-1", "frame-2"), epoch: ready2.epoch });
    assert.equal((await wire2.next("selfhost_error")).code, "outcome_unknown");
    wire2.send({ ...operation("op-2", "frame-1"), epoch: ready2.epoch });
    assert.equal((await wire2.next("selfhost_error")).code, "outcome_unknown", "native frame id replay also refused");
    wire2.ws.close(); bridge2.ws.close();
  });
}

test("memory: a rejected write keeps the computer usable; an unknown outcome reloads it from storage", async t => {
  const h = await hosted(t, "memory"); if (!h) return;
  const a = await h.computer();
  await a.bridgeKey("cc");
  const backend = h.backend as MemoryBackend;
  backend.failNextCommit = "rejected";
  assert.equal((await a.admin("/selfhost/pair", { body: { label: "x", engines: ["cc"] } })).status, 503);
  assert.equal((await a.admin("/selfhost/devices")).status, 200, "still serving");
  const phone = await a.phone(["cc"]);
  backend.failNextCommit = "unknown";
  assert.equal((await a.admin(`/selfhost/devices/${phone.deviceId}`, { method: "DELETE" })).status, 503);
  // The write did land; the reloaded copy sees it.
  assert.equal((await h.api("/api/v1/cc/peer-keys", phone.token)).status, 401);
  assert.equal((await a.admin("/selfhost/devices")).status, 200);
  assert.ok(h.lines.some(line => line.startsWith("nac_relay event=computer_reloaded")));
});

test("admission: unauthenticated budget, per-computer sockets, pre-auth sockets, invitation and registration rates", async t => {
  const h = await hosted(t, "memory", { unauthenticatedPerMinutePerSource: 8, socketsPerTenant: 2, preAuthSocketsPerSource: 2, invitationsPerTenantPerMinute: 3, registrationsPerMinute: 3 });
  if (!h) return;
  const a = await h.computer();
  await a.bridgeKey("cc");
  const phone = await a.phone(["cc"]);
  // Per computer: two sockets (one bridge, one phone) then refused.
  const bridge = await a.bridge("cc");
  const first = await h.connectPhone(phone, "cc", phone.bridges.cc!);
  await first.next("selfhost_ready");
  const second = await h.connectPhone(phone, "cc", phone.bridges.cc!);
  assert.equal((await second.next("selfhost_error")).code, "connection_limit");
  // Pre-auth sockets per source.
  const idle1 = await open(h.origin.replace("http:", "ws:") + "/selfhost/connect");
  const idle2 = await open(h.origin.replace("http:", "ws:") + "/selfhost/connect");
  await assert.rejects(open(h.origin.replace("http:", "ws:") + "/selfhost/connect"), /http_429/);
  idle1.ws.close(); idle2.ws.close(); first.ws.close(); bridge.ws.close();
  // Invitations per computer and minute (one was used by a.phone()).
  assert.equal((await a.admin("/selfhost/invitations", { body: { label: "p", engines: ["cc"] } })).status, 201);
  assert.equal((await a.admin("/selfhost/invitations", { body: { label: "p", engines: ["cc"] } })).status, 201);
  assert.equal((await a.admin("/selfhost/invitations", { body: { label: "p", engines: ["cc"] } })).status, 429);
  // Unauthenticated requests: bad tokens burn the budget, then everything unauthenticated is 429.
  let limited = false;
  for (let i = 0; i < 12 && !limited; i++) limited = (await h.api("/selfhost/devices", "x".repeat(43))).status === 429;
  assert.ok(limited);
  assert.equal((await fetch(h.origin + "/selfhost/invitations/redeem", { method: "POST", headers: { authorization: "Bearer " + "y".repeat(43) } })).status, 429);
  // An authenticated computer keeps working from the same source.
  assert.equal((await a.admin("/selfhost/devices")).status, 200);
});

test("admission: registrations per minute and env overrides", async t => {
  const h = await hosted(t, "memory", { registrationsPerMinute: 1, unauthenticatedPerMinutePerSource: 100 });
  if (!h) return;
  await h.computer();
  const key = identity.loadComputerIdentity(identity.generateComputerIdentity());
  assert.equal((await prove(h.origin, key, "register", identity)).status, 429);
  assert.equal(hostedLimitsFromEnv({ NAC_LIMIT_SOCKETS_PER_COMPUTER: "9" }).socketsPerTenant, 9);
  assert.equal(hostedLimitsFromEnv({}).socketsPerTenant, HOSTED_DEFAULT_LIMITS.socketsPerTenant);
  assert.throws(() => hostedLimitsFromEnv({ NAC_LIMIT_SOCKETS: "-1" }), /invalid_nac_limit_sockets/);
});

test("logs carry counts and a 4-character computer prefix, never secrets or frames", async t => {
  const h = await hosted(t, "memory", { unauthenticatedPerMinutePerSource: 6 });
  if (!h) return;
  const a = await h.computer();
  const key = await a.bridgeKey("cc");
  const phone = await a.phone(["cc"]);
  const invitation = await a.admin("/selfhost/invitations", { body: { label: "Phone", engines: ["cc"] } });
  const code = String(invitation.body.url).split("#invite=")[1]!;
  await a.admin(`/selfhost/devices/${phone.deviceId}`, { method: "DELETE" });
  for (let i = 0; i < 8; i++) await h.api("/selfhost/devices", "z".repeat(43));
  const bridge = await a.bridge("cc");
  bridge.send({ type: "cc_event", e2ePeerRevision: 99, payload: "secret-frame-body" });
  bridge.ws.close();
  await new Promise(resolve => setTimeout(resolve, 50));
  const text = h.lines.join("\n");
  assert.ok(h.lines.length >= 3, text);
  for (const secret of [a.owner.adminToken, a.owner.bridges.cc.token, phone.token, code, key, a.computerId, a.owner.accountScope, "secret-frame-body", phone.deviceId]) {
    assert.equal(text.includes(secret), false, `log leaked ${secret.slice(0, 6)}…`);
  }
  assert.ok(h.lines.every(line => /^nac_relay event=[a-z0-9_]+( [a-z0-9_]+=[A-Za-z0-9_-]+)*$/.test(line)), text);
  assert.ok(text.includes(`computer=${a.computerId.slice(0, 4)}`));
});

test("pairing code v2 round-trips and pins the keys the computer holds", () => {
  const id = identity.generateComputerIdentity();
  const url = pairingUrl({ origin: "https://relay.example.com", computerId: id.computerId, identityPublicKey: id.publicKey, bridgeKeys: { cc: spki() }, invite: "a".repeat(43), secret: "s".repeat(43) });
  assert.match(url, /^nexting-agent-control-oss:\/\/pair\?v2=[A-Za-z0-9_-]+$/, "app-only link, never https");
  const parsed = parsePairingUrl(url);
  assert.equal(parsed.computerId, id.computerId);
  assert.equal(identity.computerIdFor(Buffer.from(parsed.identityPublicKey, "base64")), id.computerId);
});

test("the pairing code is drawn only for keys the relay lists exactly as the bridges hold them", async t => {
  const h = await hosted(t, "memory"); if (!h) return;
  // @ts-expect-error plain ESM launcher module without type declarations
  const { confirmBridgeKeys, localBridgeKey } = await import("../../../deploy/hosted.mjs");
  const a = await h.computer();
  const held = { cc: spki(), codex: spki(), cursor: spki() };
  await a.bridgeKey("cc", held.cc);
  await a.bridgeKey("codex", spki()); // the relay lists a different key for codex
  const result = await confirmBridgeKeys({ origin: h.origin, owner: a.owner, engines: ["cc", "codex", "cursor"], timeoutMs: 300, intervalMs: 50,
    localKey: async (engine: "cc" | "codex" | "cursor") => held[engine] });
  assert.deepEqual(result.confirmed, { cc: held.cc });
  assert.deepEqual(result.mismatched, ["codex"]);
  assert.deepEqual(result.waiting, ["cursor"]);
  // The bridge announces its key next to its state; only a matching bridge id counts.
  const folder = await mkdtemp(path.join(os.tmpdir(), "nac-bridge-key-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const { writeFile } = await import("node:fs/promises");
  await writeFile(path.join(folder, "bridge-public-key.json"), JSON.stringify({ version: 1, engine: "cc", bridgeId: "bridge-1", publicKey: held.cc }));
  assert.equal(await localBridgeKey(folder, "bridge-1"), held.cc);
  assert.equal(await localBridgeKey(folder, "bridge-2"), null);
});

test("phone approval requests are per computer, verified by the computer, one code per phone", async t => {
  const h = await hosted(t, "memory"); if (!h) return;
  // @ts-expect-error plain ESM launcher module without type declarations
  const { newPairingSecret, processApprovals, pairingKey, pairingMac, pairingIdFor, approvalMessage, PHONE_APPROVAL_INFO, readApprovedPhones } = await import("../../../deploy/hosted.mjs");
  const a = await h.computer(), b = await h.computer();
  await a.bridgeKey("cc"); await b.bridgeKey("cc");
  const first = await a.phone(["cc"]), second = await a.phone(["cc"]), other = await b.phone(["cc"]);
  const secret = await newPairingSecret(a.home);
  const request = (phone: { token: string; deviceId: string }, key: string, withSecret = secret, computerId = a.computerId) => h.api("/api/v1/cc/device-approval", phone.token, { body: {
    deviceId: phone.deviceId, publicKey: key, pairingId: pairingIdFor(secret), proof: pairingMac(pairingKey(withSecret, PHONE_APPROVAL_INFO), approvalMessage(computerId, phone.deviceId, "cc", key)) } });
  const key1 = spki();
  assert.equal((await request(first, key1)).status, 202);
  assert.equal((await request(other, spki())).status, 202, "another computer's phone files its own request");
  assert.equal(((await b.admin("/selfhost/device-approvals")).body.requests as Json[]).length, 1, "B sees only its own");
  assert.equal(((await a.admin("/selfhost/device-approvals")).body.requests as Json[]).length, 1);
  assert.equal((await h.api("/api/v1/cc/device-approval", first.token, { body: { deviceId: second.deviceId, publicKey: key1, pairingId: "x".repeat(22), proof: "y".repeat(43) } })).status, 400, "own device id only");
  const revision = (await h.api("/api/v1/cc/peer-keys", first.token)).body.revision as number;
  assert.deepEqual(await processApprovals({ origin: h.origin, owner: a.owner, home: a.home }), { approved: 1, rejected: 0 });
  assert.equal((await h.api("/api/v1/cc/peer-keys", first.token)).body.revision, revision + 1, "a new peer generation for the newly approved phone");
  assert.deepEqual(((await a.admin("/selfhost/device-approvals")).body.requests as Json[]), [], "handled requests are dropped");
  // The same code cannot approve a second phone, a changed key, or a wrong secret.
  assert.equal((await request(second, spki())).status, 202);
  assert.equal((await request(first, spki())).status, 202);
  assert.deepEqual(await processApprovals({ origin: h.origin, owner: a.owner, home: a.home }), { approved: 0, rejected: 2 });
  const third = await a.phone(["cc"]);
  const fresh = await newPairingSecret(a.home);
  assert.equal((await h.api("/api/v1/cc/device-approval", third.token, { body: { deviceId: third.deviceId, publicKey: spki(), pairingId: pairingIdFor(fresh),
    proof: pairingMac(pairingKey(secret, PHONE_APPROVAL_INFO), approvalMessage(a.computerId, third.deviceId, "cc", "k")) } })).status, 202);
  assert.deepEqual(await processApprovals({ origin: h.origin, owner: a.owner, home: a.home }), { approved: 0, rejected: 1 });
  // Expired unscanned codes approve nothing.
  const late = await newPairingSecret(a.home);
  const fourth = await a.phone(["cc"]);
  const lateKey = spki();
  await h.api("/api/v1/cc/device-approval", fourth.token, { body: { deviceId: fourth.deviceId, publicKey: lateKey, pairingId: pairingIdFor(late), proof: pairingMac(pairingKey(late, PHONE_APPROVAL_INFO), approvalMessage(a.computerId, fourth.deviceId, "cc", lateKey)) } });
  assert.deepEqual(await processApprovals({ origin: h.origin, owner: a.owner, home: a.home, now: Date.now() + 16 * 60_000 }), { approved: 0, rejected: 1 });
  const approved = await readApprovedPhones(a.home, a.computerId);
  assert.deepEqual(Object.keys(approved.devices), [first.deviceId]);
  assert.equal(approved.devices[first.deviceId].engines.cc, key1);
  if (process.platform !== "win32") assert.equal((await stat(path.join(a.home, "hosted", "approved-phones.json"))).mode & 0o777, 0o600);
});

test("malformed approval proofs are rejections, never a stalled pass", async t => {
  const h = await hosted(t, "memory"); if (!h) return;
  // @ts-expect-error plain ESM launcher module without type declarations
  const { newPairingSecret, processApprovals, pairingIdFor } = await import("../../../deploy/hosted.mjs");
  const a = await h.computer();
  await a.bridgeKey("cc");
  const phone = await a.phone(["cc"]);
  const secret = await newPairingSecret(a.home);
  // 43 JS characters but more UTF-8 bytes than the expected MAC: the relay's
  // shape check is bypassed here by filing the request through a stub.
  const requests = [{ deviceId: phone.deviceId, engine: "cc", publicKey: spki(), pairingId: pairingIdFor(secret), proof: "é".repeat(43) }];
  const handled: unknown[] = [];
  const fetchImpl = async (url: string, init?: RequestInit) => {
    if (url.endsWith("/selfhost/device-approvals")) return new Response(JSON.stringify({ requests }), { status: 200 });
    handled.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 200 });
  };
  assert.deepEqual(await processApprovals({ origin: h.origin, owner: a.owner, home: a.home, fetchImpl }), { approved: 0, rejected: 1 });
  assert.equal(handled.length, 1, "the pass completed and acknowledged the request");
});
