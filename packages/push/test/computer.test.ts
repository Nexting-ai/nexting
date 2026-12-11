// The computer's push client (deploy/computer-push.mjs) against this gateway,
// with a fake APNs transport: what actually leaves the computer.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
// @ts-expect-error plain ESM launcher module without type declarations
import { createComputerPush, clip, PUSH_IPC_CHANNEL, revokeComputerPush, startComputerPush } from "../../../deploy/computer-push.mjs";
// @ts-expect-error plain ESM launcher module without type declarations
import { computerIdFromPublicKey as launcherComputerId, loadOrCreateComputerIdentity, parseComputerIdentity } from "../../../deploy/computer-identity.mjs";
import { computerIdFromPublicKey } from "../src/identity.js";
import { startGateway, TOKEN_A, TOKEN_B } from "./helpers.js";

const OFFICIAL = "ai.nexting.opensource.sessions";
type Sent = { url: string; method: string; body?: any };

// Default: every phone counts as approved, and reconcile deletes nothing.
const ALL_APPROVED = { has: () => true } as unknown as Set<string>;
async function setup(t: import("node:test").TestContext, grants: Set<string> | null = ALL_APPROVED) {
  const gw = await startGateway();
  const home = await mkdtemp(path.join(os.tmpdir(), "nexting-computer-push-"));
  const identity = await loadOrCreateComputerIdentity(home);
  const sent: Sent[] = [];
  // Every request the computer makes, recorded before it reaches the gateway.
  const fetchSpy = async (url: string, init: RequestInit) => {
    sent.push({ url, method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : undefined });
    // The gateway binds its own origin into challenges; route there.
    return fetch(url.replace("http://127.0.0.1:1", gw.base), init);
  };
  const logs: string[] = [];
  const push = createComputerPush({ mode: "hosted", gatewayUrl: "http://127.0.0.1:1", home, identity, label: "书房的 Mac",
    listGrants: async () => grants, fetch: fetchSpy, now: gw.now, log: (line: string) => logs.push(line) });
  const replies: any[] = [];
  const ask = async (message: Record<string, unknown>) => {
    push.handle({ channel: PUSH_IPC_CHANNEL, requestId: crypto.randomUUID(), ...message }, (reply: unknown) => replies.push(reply));
    await push.idle();
    return replies.at(-1)?.state;
  };
  const tell = async (message: Record<string, unknown>) => { push.handle({ channel: PUSH_IPC_CHANNEL, ...message }); await push.idle(); };
  const registration = (deviceId: string, titleEnabled: boolean, token = TOKEN_A, bundleId = OFFICIAL) =>
    ({ type: "register", engine: "cc", registration: { deviceId, token, apnsEnvironment: "sandbox", bundleId, titleEnabled } });
  t.after(async () => { await gw.close(); await rm(home, { recursive: true, force: true }); });
  return { gw, home, identity, push, sent, logs, ask, tell, registration };
}

test("computer identity: 0600 file, stable across restarts, same computerId as the gateway", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "nexting-computer-identity-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const first = await loadOrCreateComputerIdentity(home);
  const again = await loadOrCreateComputerIdentity(home);
  assert.equal(again.publicKeyB64, first.publicKeyB64);
  assert.equal(first.computerId, computerIdFromPublicKey(Buffer.from(first.publicKeyB64, "base64")));
  assert.equal(launcherComputerId(Buffer.from("hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=", "base64")), "MAyclgO5Kks57TlY");
  assert.equal((await stat(path.join(home, "identity"))).mode & 0o777, 0o600);
  const pem = first.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  assert.equal(parseComputerIdentity(pem).computerId, first.computerId, "a PEM identity is accepted too");
  const der = first.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const hosted = JSON.stringify({ version: 1, privateKey: der, publicKey: first.publicKeyB64, computerId: first.computerId });
  assert.equal(parseComputerIdentity(hosted).computerId, first.computerId, "the hosted relay's identity.json format");
  assert.throws(() => parseComputerIdentity(JSON.stringify({ version: 1, privateKey: der, computerId: "tampered0000000x" })));
});

test("completion and approval each produce exactly one send; a phone with titles off never gets the title", async t => {
  const f = await setup(t);
  assert.equal(await f.ask(f.registration("phone-titles", true, TOKEN_A)), "registered");
  assert.equal(await f.ask(f.registration("phone-private", false, TOKEN_B)), "registered");
  const registry = JSON.parse(await readFile(path.join(f.home, "push/registrations.json"), "utf8"));
  assert.equal(registry.devices["phone-private"].titleEnabled, false);
  assert.ok(!JSON.stringify(registry).includes(TOKEN_A), "the computer does not keep tokens");
  assert.equal((await stat(path.join(f.home, "push/registrations.json"))).mode & 0o777, 0o600);

  await f.tell({ type: "signal", engine: "cc", kind: "done", sessionId: "session-1", sessionTitle: "Secret merger plan" });
  const sends = f.sent.filter(r => r.url.endsWith("/v1/send"));
  assert.equal(sends.length, 2, "one request per title preference");
  const titled = sends.find(r => r.body.notification.sessionTitle);
  const plain = sends.find(r => !("sessionTitle" in r.body.notification));
  assert.deepEqual(titled!.body.notification, { kind: "done", computerLabel: "书房的 Mac", sessionTitle: "Secret merger plan", engine: "cc", sessionId: "session-1" });
  assert.equal(plain!.body.registrationIds.length, 1);
  // Nothing in any request for the private phone carries the title.
  for (const request of f.sent) if (request.body?.registrationIds?.includes(plain!.body.registrationIds[0])) assert.ok(!JSON.stringify(request.body).includes("Secret"));
  assert.equal(f.gw.apns.requests.length, 2, "exactly one APNs alert per phone");
  const privateAlert = f.gw.apns.requests.find(r => r.path.endsWith(TOKEN_B))!;
  assert.ok(!privateAlert.body.includes("Secret"));
  assert.equal(JSON.parse(privateAlert.body).aps.alert["loc-key"], "PUSH_DONE");

  await f.tell({ type: "signal", engine: "codex", kind: "needs_approval", sessionId: "thread-9" });
  assert.equal(f.gw.apns.requests.length, 4);
  assert.equal(JSON.parse(f.gw.apns.requests[3]!.body).nexting.kind, "needs_approval");
  await f.tell({ type: "signal", engine: "cc", kind: "failed", sessionId: "x" });
  assert.equal(f.gw.apns.requests.length, 4, "only done / needs_approval");
  assert.ok(f.logs.every(line => !line.includes(TOKEN_A) && !line.includes("Secret")));
});

test("titles and labels are clipped to the gateway's limits on the computer", async t => {
  const f = await setup(t);
  assert.equal(clip("标".repeat(100), 80).length, 80);
  assert.equal(clip("a\u202eb\nc", 40), "a b c");
  assert.equal(clip("   ", 40), undefined);
  await f.ask(f.registration("phone", true));
  await f.tell({ type: "signal", engine: "cc", kind: "done", sessionId: "s", sessionTitle: "标".repeat(100) });
  assert.equal([...f.sent.find(r => r.url.endsWith("/v1/send"))!.body.notification.sessionTitle].length, 80);
  assert.equal(f.gw.apns.requests.length, 1);
});

test("a build with another bundle id is never registered", async t => {
  const f = await setup(t);
  assert.equal(await f.ask(f.registration("phone", true, TOKEN_A, "dev.example.agentcontrol")), "unsupported_app");
  assert.equal(f.sent.length, 0);
});

test("revoking a phone on the computer deletes its gateway registration", async t => {
  const f = await setup(t);
  await f.ask(f.registration("phone-1", true));
  const registrationId = JSON.parse(await readFile(path.join(f.home, "push/registrations.json"), "utf8")).devices["phone-1"].registrationId;
  await f.tell({ type: "revoked", engine: "cc", deviceId: "phone-1" });
  await f.tell({ type: "revoked", engine: "codex", deviceId: "phone-1" }); // every bridge reports it
  const deletes = f.sent.filter(r => r.method === "DELETE");
  assert.deepEqual(deletes.map(r => r.url), [`http://127.0.0.1:1/v1/devices/${registrationId}`]);
  const session = await f.gw.login(f.identity);
  assert.equal((await f.gw.call("GET", "/v1/devices", undefined, session.token)).body.devices.length, 0);
  await f.tell({ type: "signal", engine: "cc", kind: "done", sessionId: "s" });
  assert.equal(f.gw.apns.requests.length, 0);
  assert.equal(await f.ask({ type: "unregister", engine: "cc", deviceId: "phone-1" }), "unregistered");
});

test("startup reconcile removes registrations of revoked or unknown phones and forgets what the gateway lost", async t => {
  const f = await setup(t, new Set(["phone-kept", "phone-lost-locally"]));
  await f.ask(f.registration("phone-kept", true));
  await f.ask(f.registration("phone-revoked", true));
  // Registered directly, as if this computer's local file had been lost.
  const session = await f.gw.login(f.identity);
  await f.gw.call("POST", "/v1/devices", { v: 1, deviceId: "phone-lost-locally", platform: "ios", token: TOKEN_B, apnsEnvironment: "production" }, session.token);
  await f.push.reconcile();
  const after = await f.gw.login(f.identity);
  const remote = (await f.gw.call("GET", "/v1/devices", undefined, after.token)).body.devices.map((d: any) => d.deviceId).sort();
  assert.deepEqual(remote, ["phone-kept", "phone-lost-locally"]);
  const local = JSON.parse(await readFile(path.join(f.home, "push/registrations.json"), "utf8")).devices;
  assert.deepEqual(Object.keys(local).sort(), ["phone-kept", "phone-lost-locally"]);
  assert.equal(local["phone-lost-locally"].titleEnabled, false, "unknown preference: no title");
});

test("a dead token reported by the gateway is dropped and deleted", async t => {
  const f = await setup(t);
  await f.ask(f.registration("phone", true));
  f.gw.apns.answers.push({ status: 410, body: JSON.stringify({ reason: "Unregistered" }) });
  await f.tell({ type: "signal", engine: "cc", kind: "done", sessionId: "s" });
  assert.deepEqual(JSON.parse(await readFile(path.join(f.home, "push/registrations.json"), "utf8")).devices, {});
  assert.equal(f.sent.filter(r => r.method === "DELETE").length, 1);
});

test("self-hosted computers never call a gateway, even with a URL configured", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "nexting-computer-selfhost-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error("no network"); }) as typeof fetch;
  try {
    const logs: string[] = [];
    const push = await startComputerPush({ hosted: false, gatewayUrl: "https://push.example.com", home, log: (l: string) => logs.push(l) });
    assert.equal(push.enabled, false);
    const replies: any[] = [];
    push.handle({ channel: PUSH_IPC_CHANNEL, type: "register", requestId: "r1", registration: { deviceId: "p", token: TOKEN_A, apnsEnvironment: "sandbox", bundleId: OFFICIAL, titleEnabled: true } }, (r: unknown) => replies.push(r));
    push.handle({ channel: PUSH_IPC_CHANNEL, type: "signal", engine: "cc", kind: "done", sessionId: "s", sessionTitle: "t" });
    push.handle({ channel: PUSH_IPC_CHANNEL, type: "revoked", deviceId: "p" });
    await push.reconcile(); await push.idle();
    assert.deepEqual(replies.map(r => r.state), ["self_hosted"]);
    assert.equal(calls, 0);
    assert.match(logs.join("\n"), /--self-host/);
    await assert.rejects(stat(path.join(home, "identity")), "no identity is created for push in self-host mode");
  } finally { globalThis.fetch = original; }
});

test("only a phone this computer approved can register", async t => {
  const f = await setup(t, new Set(["approved-phone"]));
  assert.equal(await f.ask(f.registration("stranger", true)), "unavailable");
  assert.equal(f.sent.filter(r => r.url.endsWith("/v1/devices")).length, 0, "nothing reaches the gateway for an unapproved phone");
  assert.equal(await f.ask(f.registration("approved-phone", true)), "registered");
  assert.match(f.logs.join("\n"), /not approved/);
  assert.ok(!f.logs.join("\n").includes("stranger"), "device ids stay out of the log");
});

test("hosted launcher proves the hosted relay's identity; revoke removes the registration at once", async t => {
  const gw = await startGateway();
  const home = await mkdtemp(path.join(os.tmpdir(), "nexting-computer-hosted-"));
  t.after(async () => { await gw.close(); await rm(home, { recursive: true, force: true }); });
  // The hosted relay's identity.json (packages/relay/src/identity.ts format), not <home>/identity.
  const key = await loadOrCreateComputerIdentity(path.join(home, "scratch"));
  const der = key.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const identityFile = path.join(home, "identity.json");
  await writeFile(identityFile, JSON.stringify({ version: 1, privateKey: der, publicKey: key.publicKeyB64, computerId: key.computerId }), { mode: 0o600 });
  const original = globalThis.fetch;
  const routed = ((url: string | URL, init?: RequestInit) => original(String(url).replace("http://127.0.0.1:1", gw.base), init)) as typeof fetch;
  globalThis.fetch = routed;
  try {
    const push = await startComputerPush({ hosted: true, gatewayUrl: "http://127.0.0.1:1", home, identityFile,
      listGrants: async () => new Set(["phone"]), log: () => {} });
    assert.equal(push.enabled, true);
    const replies: any[] = [];
    push.handle({ channel: PUSH_IPC_CHANNEL, type: "register", requestId: "r1", registration: { deviceId: "phone", token: TOKEN_A, apnsEnvironment: "sandbox", bundleId: OFFICIAL, titleEnabled: true } }, (r: unknown) => replies.push(r));
    await push.idle();
    assert.deepEqual(replies.map(r => r.state), ["registered"]);
    await assert.rejects(stat(path.join(home, "identity")), "no second identity is created next to the hosted one");
    const registry = JSON.parse(await readFile(path.join(home, "push/registrations.json"), "utf8"));
    assert.ok(registry.devices.phone);
    assert.equal(await revokeComputerPush({ gatewayUrl: "http://127.0.0.1:1", home, identityFile, deviceId: "phone", fetch: routed }), true);
    const after = JSON.parse(await readFile(path.join(home, "push/registrations.json"), "utf8"));
    assert.deepEqual(after.devices, {});
    assert.equal(await revokeComputerPush({ gatewayUrl: "http://127.0.0.1:1", home, identityFile, deviceId: "phone", fetch: routed }), false);
  } finally { globalThis.fetch = original; }
});
