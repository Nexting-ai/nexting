import assert from "node:assert/strict";
import { test } from "node:test";
import * as identity from "../../relay/src/identity.ts";
import type { CloudflareApi } from "../src/cloudflare.ts";
import { FakeCloudflare, memoryDb } from "./fixtures.ts";
import { hostLabel } from "../src/proof.ts";
import { DEFAULT_LIMITS, challenge, hostnameFor, reap, tunnel, type Config, type Db } from "../src/service.ts";

const config: Config = { origin: "https://connect.example.com", tunnelZone: "example.net", hostPrefix: "nac-", localPort: 7799, maxTunnels: 3, idleDays: 30,
  limits: { ...DEFAULT_LIMITS, newComputersPerHourPerSource: 2 } };

/** The computer side, with the relay's own Node implementation. */
async function prove(db: Db, cf: CloudflareApi, key = identity.loadComputerIdentity(identity.generateComputerIdentity()), opts: { origin?: string; source?: string; now?: number; tamper?: boolean } = {}) {
  const now = opts.now ?? Date.now();
  const c = await challenge(db, config, { v: 1, identityPublicKey: key.publicKey }, opts.source ?? "1.1.1.1", now);
  assert.equal(c.status, 201);
  const b = c.body as { challengeId: string; computerId: string; serverPublicKey: string; nonce: string };
  assert.equal(b.computerId, key.computerId);
  const proofKey = identity.proofKey(key.privateKey, identity.rawPublicKey(b.serverPublicKey)!, Buffer.from(b.nonce, "base64"));
  let proof = identity.computeProof(proofKey, { origin: opts.origin ?? config.origin, challengeId: b.challengeId, computerId: key.computerId,
    identityPublicKey: key.publicKey, serverPublicKey: b.serverPublicKey, nonce: b.nonce, purpose: "tunnel" as never });
  if (opts.tamper) proof = (proof[0] === "A" ? "B" : "A") + proof.slice(1);
  const reply = await tunnel(db, cf, config, { v: 1, challengeId: b.challengeId, proof }, opts.source ?? "1.1.1.1", now);
  return { key, reply, challengeId: b.challengeId, proof };
}

test("hostname label is lowercase base32 of the id and unique per id", () => {
  const a = identity.generateComputerIdentity(), b = identity.generateComputerIdentity();
  assert.match(hostLabel(a.computerId), /^[a-z2-7]{20}$/);
  assert.notEqual(hostLabel(a.computerId), hostLabel(b.computerId));
  assert.equal(hostnameFor(config, a.computerId), `nac-${hostLabel(a.computerId)}.example.net`);
});

test("a computer that proves its key gets one tunnel, fixed ingress and a proxied CNAME; repeats return the same", async () => {
  const db = memoryDb(), cf = new FakeCloudflare();
  const first = await prove(db, cf);
  assert.equal(first.reply.status, 200, JSON.stringify(first.reply.body));
  const body = first.reply.body as { hostname: string; origin: string; localPort: number; tunnelId: string; tunnelToken: string };
  assert.equal(body.hostname, hostnameFor(config, first.key.computerId));
  assert.equal(body.origin, `https://${body.hostname}`);
  assert.equal(body.localPort, 7799);
  assert.equal(body.tunnelToken, `token-for-${body.tunnelId}-${"x".repeat(32)}`);
  assert.deepEqual(cf.tunnels.get(body.tunnelId)!.ingress, [{ hostname: body.hostname, service: "http://localhost:7799" }, { service: "http_status:404" }]);
  const records = [...cf.dns.values()];
  assert.deepEqual(records.map(r => [r.name, r.type, r.content, r.proxied]), [[body.hostname, "CNAME", `${body.tunnelId}.cfargotunnel.com`, true]]);

  cf.calls = [];
  const again = await prove(db, cf, first.key);
  assert.equal(again.reply.status, 200);
  assert.equal((again.reply.body as { tunnelId: string }).tunnelId, body.tunnelId);
  assert.equal(cf.calls.includes("createTunnel") || cf.calls.includes("createCname") || cf.calls.includes("putIngress"), false, cf.calls.join(","));
  assert.equal(cf.tunnels.size, 1);
});

test("drifted ingress, a deleted tunnel and a lost row are repaired without a second tunnel", async () => {
  const db = memoryDb(), cf = new FakeCloudflare();
  const first = await prove(db, cf);
  const id = (first.reply.body as { tunnelId: string }).tunnelId;
  cf.tunnels.get(id)!.ingress = [{ hostname: "evil.example.net", service: "http://localhost:22" }];
  await prove(db, cf, first.key);
  assert.equal(cf.tunnels.get(id)!.ingress![0]!.service, "http://localhost:7799");

  // Row lost (e.g. a crash between create and update): found by name.
  await db.run("UPDATE computers SET tunnel_id = NULL");
  const found = await prove(db, cf, first.key);
  assert.equal((found.reply.body as { tunnelId: string }).tunnelId, id);
  assert.equal(cf.tunnels.size, 1);

  // Tunnel deleted out of band: a new one, DNS repointed.
  cf.tunnels.get(id)!.deleted = true;
  const replaced = await prove(db, cf, first.key);
  const newId = (replaced.reply.body as { tunnelId: string }).tunnelId;
  assert.notEqual(newId, id);
  assert.equal([...cf.dns.values()][0]!.content, `${newId}.cfargotunnel.com`);
  assert.equal(cf.dns.size, 1);
});

test("wrong origin, tampered proof, reused or expired challenges are refused", async () => {
  const db = memoryDb(), cf = new FakeCloudflare();
  assert.equal((await prove(db, cf, undefined, { origin: "https://other.example.com" })).reply.status, 401);
  assert.equal((await prove(db, cf, undefined, { tamper: true })).reply.status, 401);
  const ok = await prove(db, cf);
  assert.equal(ok.reply.status, 200);
  const replay = await tunnel(db, cf, config, { v: 1, challengeId: ok.challengeId, proof: ok.proof }, "1.1.1.1");
  assert.equal(replay.status, 401);
  const key = identity.loadComputerIdentity(identity.generateComputerIdentity());
  const c = await challenge(db, config, { v: 1, identityPublicKey: key.publicKey }, "1.1.1.1", 1_000);
  const late = await tunnel(db, cf, config, { v: 1, challengeId: (c.body as { challengeId: string }).challengeId, proof: "x".repeat(43) }, "1.1.1.1", 20_000);
  assert.equal(late.status, 401);
  assert.equal((await challenge(db, config, { v: 1, identityPublicKey: "AAAA" }, "1.1.1.1")).status, 400);
  assert.equal(cf.tunnels.size, 1, "only the proven computer got a tunnel");
});

test("new computers are limited per source and by the global cap; check-ins are not", async () => {
  const db = memoryDb(), cf = new FakeCloudflare();
  const a = await prove(db, cf, undefined, { source: "2.2.2.2" });
  await prove(db, cf, undefined, { source: "2.2.2.2" });
  assert.equal((await prove(db, cf, undefined, { source: "2.2.2.2" })).reply.status, 429);
  assert.equal((await prove(db, cf, a.key, { source: "2.2.2.2" })).reply.status, 200, "an existing computer still checks in");
  await prove(db, cf, undefined, { source: "3.3.3.3" });
  assert.equal((await prove(db, cf, undefined, { source: "4.4.4.4" })).reply.status, 503, "global cap of 3");
});

test("a Cloudflare failure is a retryable 502 and a later proof finishes the job", async () => {
  const db = memoryDb(), cf = new FakeCloudflare();
  const key = identity.loadComputerIdentity(identity.generateComputerIdentity());
  cf.failNext = "createCname";
  const failed = await prove(db, cf, key);
  assert.equal(failed.reply.status, 502);
  const ok = await prove(db, cf, key);
  assert.equal(ok.reply.status, 200);
  assert.equal(cf.tunnels.size, 1);
  assert.equal(cf.dns.size, 1);
});

test("the reaper removes only idle computers, their CNAME and tunnel", async () => {
  const db = memoryDb(), cf = new FakeCloudflare();
  const day = 86_400_000, now = Date.now();
  const idle = await prove(db, cf, undefined, { now: now - 31 * day, source: "5.5.5.5" });
  const active = await prove(db, cf, undefined, { now: now - 2 * day, source: "6.6.6.6" });
  const idleBody = idle.reply.body as { tunnelId: string; hostname: string };
  // Someone else's record under a different name is never touched.
  cf.dns.set("other", { id: "other", name: "keep.example.net", type: "A", content: "192.0.2.1", proxied: false });
  const result = await reap(db, cf, config, now);
  assert.deepEqual(result, { removed: 1, failed: 0 });
  assert.equal(cf.tunnels.get(idleBody.tunnelId)!.deleted, true);
  assert.equal([...cf.dns.values()].some(r => r.name === idleBody.hostname), false);
  assert.ok(cf.dns.has("other"));
  assert.equal((await prove(db, cf, active.key, { source: "6.6.6.6" })).reply.status, 200);
  // The idle computer coming back later gets a fresh tunnel at the same hostname.
  const back = await prove(db, cf, idle.key, { source: "7.7.7.7" });
  assert.equal((back.reply.body as { hostname: string }).hostname, idleBody.hostname);
});
