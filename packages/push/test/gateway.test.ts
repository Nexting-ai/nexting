import assert from "node:assert/strict";
import { test } from "node:test";
import { createPrivateKey } from "node:crypto";
import { readApnsCredentials } from "../src/apns.js";
import { answerChallenge, issueChallenge, type ChallengeResponse } from "../src/challenge.js";
import { apnsPayload, parseSend } from "../src/contract.js";
import { computerIdFromPublicKey, decodeCanonicalBase64 } from "../src/identity.js";
import { readLimits } from "../src/limits.js";
import { readGatewayConfig } from "../src/main.js";
import { MemoryStore } from "../src/store.js";
import { apnsKeyPem, computerKey, ORIGIN, registration, startGateway, TOKEN_A, TOKEN_B } from "./helpers.js";

test("computerId matches the shared test vectors (RFC 7748 public keys)", () => {
  // Same vectors as deploy/computer-identity.mjs and the relay's copy.
  assert.equal(computerIdFromPublicKey(decodeCanonicalBase64("hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=", 32)!), "MAyclgO5Kks57TlY");
  assert.equal(computerIdFromPublicKey(decodeCanonicalBase64("3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=", 32)!), "815WFhYKML88bnn6");
  assert.equal(decodeCanonicalBase64("hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmp=", 32), null, "non-canonical spelling refused");
  assert.throws(() => computerIdFromPublicKey(new Uint8Array(31)));
});

test("challenge: only the identity private key answers; wrong origin or key fails", () => {
  const key = computerKey(), other = computerKey();
  const issued = issueChallenge(key.publicKeyB64, ORIGIN, 10_000, 1000)!;
  const proof = answerChallenge(issued.response, key, ORIGIN, 1000);
  assert.equal(proof.length, 44);
  assert.throws(() => answerChallenge(issued.response, other, ORIGIN, 1000), /identity_mismatch/);
  assert.throws(() => answerChallenge(issued.response, key, "https://elsewhere.example", 1000));
  assert.throws(() => answerChallenge({ ...issued.response, expiresAt: issued.response.expiresAt + 1 }, key, ORIGIN, 1000));
  assert.throws(() => answerChallenge(issued.response, key, ORIGIN, 20_000), /expired/);
  assert.equal(issueChallenge("AAAA", ORIGIN, 10_000, 0), null);
  // The all-zero (low order) point cannot be used to learn the secret.
  assert.equal(issueChallenge(Buffer.alloc(32).toString("base64"), ORIGIN, 10_000, 0), null);
});

test("session: issued once per challenge, expires after its TTL, one per computer", async () => {
  const gw = await startGateway({ sessionTtlMs: 60_000, challengeTtlMs: 10_000 });
  try {
    const key = computerKey();
    const challenge = await gw.call("POST", "/v1/host/challenge", { v: 1, hostPublicKeyB64: key.publicKeyB64 });
    assert.equal(challenge.status, 200);
    assert.equal(challenge.body.computerId, computerIdFromPublicKey(Buffer.from(key.publicKeyB64, "base64")));
    const proofB64 = answerChallenge(challenge.body as ChallengeResponse, key, ORIGIN, gw.now());
    const wrong = await gw.call("POST", "/v1/host/session", { v: 1, challengeId: challenge.body.challengeId, proofB64: Buffer.alloc(32, 1).toString("base64") });
    assert.equal(wrong.status, 401);
    // A failed attempt consumed it: the right proof now fails too.
    assert.equal((await gw.call("POST", "/v1/host/session", { v: 1, challengeId: challenge.body.challengeId, proofB64 })).status, 401);

    const late = await gw.call("POST", "/v1/host/challenge", { v: 1, hostPublicKeyB64: key.publicKeyB64 });
    const lateProof = answerChallenge(late.body as ChallengeResponse, key, ORIGIN, gw.now());
    gw.advance(10_001);
    const expired = await gw.call("POST", "/v1/host/session", { v: 1, challengeId: late.body.challengeId, proofB64: lateProof });
    assert.deepEqual([expired.status, expired.body.error], [401, "challenge_expired"]);

    const first = await gw.login(key);
    assert.equal((await gw.call("GET", "/v1/devices", undefined, first.token)).status, 200);
    const second = await gw.login(key);
    assert.equal((await gw.call("GET", "/v1/devices", undefined, first.token)).status, 401, "a new session replaces the old");
    assert.equal((await gw.call("GET", "/v1/devices", undefined, second.token)).status, 200);
    gw.advance(60_001);
    assert.equal((await gw.call("GET", "/v1/devices", undefined, second.token)).status, 401, "24 h sessions expire (shortened here)");
  } finally { await gw.close(); }
});

test("unauthenticated challenge requests are limited per IP", async () => {
  const gw = await startGateway({ unauthenticatedPerMinutePerIp: 3 });
  try {
    const key = computerKey();
    for (let i = 0; i < 3; i++) assert.equal((await gw.call("POST", "/v1/host/challenge", { v: 1, hostPublicKeyB64: key.publicKeyB64 })).status, 200);
    assert.equal((await gw.call("POST", "/v1/host/challenge", { v: 1, hostPublicKeyB64: key.publicKeyB64 })).status, 429);
    gw.advance(60_000);
    assert.equal((await gw.call("POST", "/v1/host/challenge", { v: 1, hostPublicKeyB64: key.publicKeyB64 })).status, 200);
  } finally { await gw.close(); }
});

test("devices: upsert keeps the registration id, list hides tokens, per-computer cap, isolation between computers", async () => {
  const gw = await startGateway({ devicesPerComputer: 2 });
  try {
    const a = await gw.login(), b = await gw.login();
    const first = await gw.call("POST", "/v1/devices", registration("phone-1"), a.token);
    assert.equal(first.status, 201);
    const again = await gw.call("POST", "/v1/devices", registration("phone-1", TOKEN_B, "production"), a.token);
    assert.deepEqual([again.status, again.body.registrationId], [200, first.body.registrationId]);
    assert.equal((await gw.call("POST", "/v1/devices", registration("phone-2"), a.token)).status, 201);
    const full = await gw.call("POST", "/v1/devices", registration("phone-3"), a.token);
    assert.deepEqual([full.status, full.body.error], [409, "device_capacity"]);
    // Another computer has its own capacity and cannot see or delete a's rows.
    assert.equal((await gw.call("POST", "/v1/devices", registration("phone-1"), b.token)).status, 201);
    const listed = await gw.call("GET", "/v1/devices", undefined, a.token);
    assert.equal(listed.body.devices.length, 2);
    assert.ok(!JSON.stringify(listed.body).includes(TOKEN_A) && !JSON.stringify(listed.body).includes(TOKEN_B));
    assert.equal(listed.body.devices[0].apnsEnvironment, "production");
    assert.equal((await gw.call("DELETE", `/v1/devices/${first.body.registrationId}`, undefined, b.token)).status, 404);
    assert.equal((await gw.call("DELETE", `/v1/devices/${first.body.registrationId}`, undefined, a.token)).status, 204);
    assert.equal((await gw.call("DELETE", `/v1/devices/${first.body.registrationId}`, undefined, a.token)).status, 404);
    assert.equal((await gw.call("POST", "/v1/devices", registration("phone-3"), a.token)).status, 201, "deleting frees a slot");
    for (const bad of [{ ...registration("x"), platform: "android" }, { ...registration("x"), token: "XYZ" }, { ...registration("x"), apnsEnvironment: "dev" },
      { ...registration("x"), extra: 1 }, { ...registration("bad id!") }]) {
      assert.equal((await gw.call("POST", "/v1/devices", bad, a.token)).status, 400);
    }
    assert.equal((await gw.call("POST", "/v1/devices", registration("x"))).status, 401);
  } finally { await gw.close(); }
});

test("send: narrow body only, fixed topic, environment from the registration, no title when omitted", async () => {
  const gw = await startGateway();
  try {
    const a = await gw.login();
    const sandbox = (await gw.call("POST", "/v1/devices", registration("phone-1", TOKEN_A, "sandbox"), a.token)).body.registrationId;
    const production = (await gw.call("POST", "/v1/devices", registration("phone-2", TOKEN_B, "production"), a.token)).body.registrationId;
    const sent = await gw.call("POST", "/v1/send", { v: 1, registrationIds: [sandbox, production],
      notification: { kind: "needs_approval", computerLabel: "书房的 Mac", engine: "codex", sessionId: "019a-thread" } }, a.token);
    assert.equal(sent.status, 200);
    assert.deepEqual(sent.body.results.map((r: any) => r.status), ["sent", "sent"]);
    assert.deepEqual(gw.apns.requests.map(r => r.host), ["api.sandbox.push.apple.com", "api.push.apple.com"]);
    for (const request of gw.apns.requests) {
      assert.equal(request.headers["apns-topic"], "ai.nexting.opensource.sessions");
      assert.equal(request.headers["apns-push-type"], "alert");
      assert.match(request.headers.authorization!, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    }
    const payload = JSON.parse(gw.apns.requests[0]!.body);
    assert.deepEqual(payload.nexting, { v: 1, kind: "needs_approval", computerId: a.computerId, engine: "codex", sessionId: "019a-thread" });
    assert.equal(payload.aps.alert.title, "书房的 Mac");
    assert.equal(payload.aps.alert["loc-key"], "PUSH_NEEDS_APPROVAL");
    assert.equal(payload.aps.alert["loc-args"], undefined);
    assert.equal(gw.apns.requests[0]!.path, `/3/device/${TOKEN_A}`);

    await gw.call("POST", "/v1/send", { v: 1, registrationIds: [sandbox], notification: { kind: "done", computerLabel: "Mac", sessionTitle: "Fix login" } }, a.token);
    assert.deepEqual(JSON.parse(gw.apns.requests[2]!.body).aps.alert["loc-args"], ["Fix login"]);

    const reject = async (notification: unknown, extra: Record<string, unknown> = {}) =>
      (await gw.call("POST", "/v1/send", { v: 1, registrationIds: [sandbox], notification, ...extra }, a.token)).status;
    assert.equal(await reject({ kind: "done", computerLabel: "Mac", body: "the answer is 42" }), 400, "no content fields");
    assert.equal(await reject({ kind: "failed", computerLabel: "Mac" }), 400);
    assert.equal(await reject({ kind: "done", computerLabel: "x".repeat(41) }), 400, "label <= 40");
    assert.equal(await reject({ kind: "done", computerLabel: "Mac", sessionTitle: "标".repeat(81) }), 400, "title <= 80");
    assert.equal(await reject({ kind: "done", computerLabel: "标".repeat(40), sessionTitle: "标".repeat(80) }), 200, "scalars, not bytes");
    assert.equal(await reject({ kind: "done", computerLabel: "Mac", sessionTitle: "e2e:v1:abc" }), 400, "ciphertext is not a title");
    assert.equal(await reject({ kind: "done", computerLabel: "Mac\u202e" }), 400, "no bidi override");
    assert.equal(await reject({ kind: "done", computerLabel: "Mac", engine: "codex" }), 400, "route needs both fields");
    assert.equal(await reject({ kind: "done", computerLabel: "Mac" }, { cwd: "/Users/x" }), 400);
  } finally { await gw.close(); }
});

test("dead tokens: 410, Unregistered and BadDeviceToken stop delivery; a new token revives the registration", async () => {
  const gw = await startGateway();
  try {
    const a = await gw.login();
    const ids: string[] = [];
    for (const [i, token] of [TOKEN_A, TOKEN_B, "c3".repeat(32)].entries()) ids.push((await gw.call("POST", "/v1/devices", registration(`phone-${i}`, token), a.token)).body.registrationId);
    gw.apns.answers.push({ status: 410, body: JSON.stringify({ reason: "Unregistered" }) },
      { status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) }, { status: 400, body: JSON.stringify({ reason: "BadCollapseId" }) });
    const result = await gw.call("POST", "/v1/send", { v: 1, registrationIds: ids, notification: { kind: "done", computerLabel: "Mac" } }, a.token);
    assert.deepEqual(result.body.results.map((r: any) => r.status), ["dead", "dead", "failed"]);
    const listed = (await gw.call("GET", "/v1/devices", undefined, a.token)).body.devices;
    assert.deepEqual(listed.map((d: any) => d.dead), [true, true, false]);
    const again = await gw.call("POST", "/v1/send", { v: 1, registrationIds: ids, notification: { kind: "done", computerLabel: "Mac" } }, a.token);
    assert.deepEqual(again.body.results.map((r: any) => r.status), ["unknown", "unknown", "sent"]);
    assert.equal(gw.apns.requests.length, 4, "dead tokens are not sent to Apple again");
    await gw.call("POST", "/v1/devices", registration("phone-0", "d4".repeat(32)), a.token);
    const revived = await gw.call("POST", "/v1/send", { v: 1, registrationIds: [ids[0]], notification: { kind: "done", computerLabel: "Mac" } }, a.token);
    assert.equal(revived.body.results[0].status, "sent");
  } finally { await gw.close(); }
});

test("a token re-registered while Apple answers 410 for the old one stays alive", async () => {
  const store = new MemoryStore();
  const now = 1;
  await store.upsertDevice("computer-a", { deviceId: "p", platform: "ios", token: TOKEN_A, apnsEnvironment: "sandbox" }, 64, now);
  const [row] = await store.listDevices("computer-a");
  await store.upsertDevice("computer-a", { deviceId: "p", platform: "ios", token: TOKEN_B, apnsEnvironment: "sandbox" }, 64, now);
  await store.markDead("computer-a", row!.registrationId, TOKEN_A, now);
  assert.equal((await store.listDevices("computer-a"))[0]!.deadAt, null);
});

test("quota: per computer and kind, charged before sending and refunded when nothing reached Apple", async () => {
  const gw = await startGateway({ eventsPerWindow: 2, eventWindowMs: 60_000 });
  try {
    const a = await gw.login(), b = await gw.login();
    const id = (await gw.call("POST", "/v1/devices", registration("p"), a.token)).body.registrationId;
    const idB = (await gw.call("POST", "/v1/devices", registration("p"), b.token)).body.registrationId;
    const send = (token: string, registrationId: string, kind = "done") =>
      gw.call("POST", "/v1/send", { v: 1, registrationIds: [registrationId], notification: { kind, computerLabel: "Mac" } }, token);
    gw.apns.answers.push({ status: 500, body: JSON.stringify({ reason: "InternalServerError" }) });
    assert.equal((await send(a.token, id)).body.results[0].status, "failed");
    gw.apns.answers.push(new Error("socket hang up"));
    assert.equal((await send(a.token, id)).body.results[0].status, "failed");
    assert.equal((await send(a.token, "00000000-0000-4000-8000-000000000000")).body.results[0].status, "unknown");
    // Three failures cost nothing: both slots are still free.
    assert.equal((await send(a.token, id)).status, 200);
    assert.equal((await send(a.token, id)).status, 200);
    const limited = await send(a.token, id);
    assert.deepEqual([limited.status, limited.body.error], [429, "notification_quota_exceeded"]);
    assert.equal((await send(a.token, id, "needs_approval")).status, 200, "each kind has its own window");
    assert.equal((await send(b.token, idB)).status, 200, "each computer has its own window");
    gw.advance(60_000);
    assert.equal((await send(a.token, id)).status, 200, "a new window");
  } finally { await gw.close(); }
});

test("logs carry counters and error names only: no token, title, label, ids or full computerId", async () => {
  const printed: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...args: unknown[]) => { printed.push(args.map(String).join(" ")); };
  const gw = await startGateway();
  try {
    const a = await gw.login();
    const id = (await gw.call("POST", "/v1/devices", registration("phone-secret-device", TOKEN_A), a.token)).body.registrationId;
    gw.apns.answers.push({ status: 200, body: "" }, { status: 410, body: JSON.stringify({ reason: "Unregistered" }) });
    await gw.call("POST", "/v1/send", { v: 1, registrationIds: [id], notification: { kind: "done", computerLabel: "书房的 Mac", sessionTitle: "Secret merger plan" } }, a.token);
    await gw.call("POST", "/v1/send", { v: 1, registrationIds: [id], notification: { kind: "needs_approval", computerLabel: "书房的 Mac", sessionTitle: "Secret merger plan" } }, a.token);
    await gw.call("POST", "/v1/send", { v: 1, registrationIds: [id], notification: { kind: "done", computerLabel: "书房的 Mac", body: "leak" } }, a.token);
    gw.observability.error("TypeError");
    gw.observability.error("Error: token a1a1 leaked in a message");
    gw.observability.flush();
    const everything = [...gw.lines, ...printed].join("\n");
    assert.match(everything, /nexting_push_counters/);
    assert.match(everything, /"apns_sent":1/);
    assert.match(everything, /"apns_dead":1/);
    for (const secret of [TOKEN_A, "a1a1", "Secret merger plan", "书房", "phone-secret-device", id, a.computerId, a.token]) {
      assert.ok(!everything.includes(secret), `log must not contain ${secret.slice(0, 12)}`);
    }
  } finally {
    Object.assign(console, original);
    await gw.close();
  }
});

test("configuration: APNs key, key id and team id are all required; limits are env-overridable", () => {
  const pem = apnsKeyPem();
  const read = (env: NodeJS.ProcessEnv) => readApnsCredentials(env, () => pem);
  assert.throws(() => read({}), /all required/);
  assert.throws(() => read({ NEXTING_PUSH_APNS_KEY: pem, NEXTING_PUSH_APNS_KEY_ID: "ABCDEFGHIJ" }), /all required/);
  assert.throws(() => read({ NEXTING_PUSH_APNS_KEY_ID: "ABCDEFGHIJ", NEXTING_PUSH_APNS_TEAM_ID: "KLMNOPQRST" }), /all required/);
  assert.throws(() => read({ NEXTING_PUSH_APNS_KEY: pem, NEXTING_PUSH_APNS_KEY_ID: "short", NEXTING_PUSH_APNS_TEAM_ID: "KLMNOPQRST" }));
  assert.throws(() => read({ NEXTING_PUSH_APNS_KEY: "not a key", NEXTING_PUSH_APNS_KEY_ID: "ABCDEFGHIJ", NEXTING_PUSH_APNS_TEAM_ID: "KLMNOPQRST" }));
  const x25519 = createPrivateKey(computerKey().privateKey.export({ format: "pem", type: "pkcs8" })).export({ format: "pem", type: "pkcs8" }).toString();
  assert.throws(() => read({ NEXTING_PUSH_APNS_KEY: x25519, NEXTING_PUSH_APNS_KEY_ID: "ABCDEFGHIJ", NEXTING_PUSH_APNS_TEAM_ID: "KLMNOPQRST" }), /EC/);
  assert.equal(read({ NEXTING_PUSH_APNS_KEY_FILE: "/k.p8", NEXTING_PUSH_APNS_KEY_ID: "ABCDEFGHIJ", NEXTING_PUSH_APNS_TEAM_ID: "KLMNOPQRST" }).keyId, "ABCDEFGHIJ");

  assert.equal(readLimits({}).eventsPerWindow, 300);
  assert.equal(readLimits({}).devicesPerComputer, 64);
  assert.equal(readLimits({ NEXTING_PUSH_LIMIT_EVENTS_PER_WINDOW: "5" }).eventsPerWindow, 5);
  assert.equal(readLimits({ NEXTING_PUSH_LIMIT_SESSION_TTL_MS: "1000" }).sessionTtlMs, 1000);
  assert.throws(() => readLimits({ NEXTING_PUSH_LIMIT_DEVICES_PER_COMPUTER: "-1" }));

  assert.throws(() => readGatewayConfig({ NEXTING_PUSH_PUBLIC_URL: "http://push.example.com", NEXTING_PUSH_DATA_FILE: "/x" }), /https/);
  assert.throws(() => readGatewayConfig({ NEXTING_PUSH_PUBLIC_URL: "https://push.example.com" }), /DATABASE_URL/);
  assert.equal(readGatewayConfig({ NEXTING_PUSH_PUBLIC_URL: "https://push.example.com", NEXTING_PUSH_DATA_FILE: "/x" }).publicOrigin, "https://push.example.com");
});

test("APNs payload: localized keys, English fallback, routing ids only", () => {
  const parsed = parseSend({ v: 1, registrationIds: ["00000000-0000-4000-8000-000000000000"],
    notification: { kind: "done", computerLabel: " Mac ", sessionTitle: "Build" } }, 20);
  assert.equal(parsed.notification.computerLabel, "Mac");
  const payload = apnsPayload(parsed.notification, "MAyclgO5Kks57TlY") as any;
  assert.deepEqual(payload.aps.alert, { title: "Mac", body: "“Build” finished", "loc-key": "PUSH_DONE_TITLED", "loc-args": ["Build"] });
  assert.deepEqual(Object.keys(payload).sort(), ["aps", "nexting"]);
});
