import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { initializeState } from "../src/state.js";
import { createAgentControlService } from "../src/server.js";

const PUBLIC = "https://tunnel-name.trycloudflare.com";
function publicKey(): string { return generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64"); }
async function computer(t: TestContext) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-local-origin-")));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const local = `http://127.0.0.1:${port}`;
  const owner = await initializeState(directory, local);
  const service = await createAgentControlService({ dataDirectory: directory, publicUrl: PUBLIC, localUrl: local, clientIpHeader: "cf-connecting-ip" });
  await service.listen(port, "127.0.0.1");
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  // A local tunnel delivers public requests from loopback with the public Host.
  const call = (host: string, route: string, token: string, body?: unknown, headers: Record<string, string> = {}) => new Promise<{ status: number; body: any }>((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const req = request({ host: "127.0.0.1", port, path: route, method: payload ? "POST" : "GET", headers: { host, authorization: `Bearer ${token}`, ...(payload ? { "content-type": Buffer.isBuffer(body) ? "application/octet-stream" : "application/json", "content-length": payload.length } : {}), ...headers } }, (res) => {
      const chunks: Buffer[] = []; res.on("data", (c) => chunks.push(c)); res.on("end", () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode!, body: res.headers["content-type"]?.includes("json") && text ? JSON.parse(text) : text }); });
    });
    req.on("error", reject); req.end(payload);
  });
  return { owner, local, port, call, publicHost: new URL(PUBLIC).host, localHost: new URL(local).host };
}

test("bridges use the loopback origin while phones use the public tunnel origin", async t => {
  const c = await computer(t);
  const bridge = c.owner.bridges.cursor;
  assert.equal((await c.call(c.localHost, "/api/v1/cursor/device-keys", bridge.token, { deviceId: bridge.bridgeId, publicKey: publicKey(), deviceKind: "bridge" })).status, 200);
  assert.equal((await c.call(c.publicHost, "/api/v1/cursor/device-keys", c.owner.web.token, { deviceId: c.owner.web.deviceId, publicKey: publicKey(), deviceKind: "phone" })).status, 200);
  assert.deepEqual(await c.call("evil.example", "/health", c.owner.web.token), { status: 403, body: { error: "host_denied" } });
  // Invitations always name the public address the phone can reach.
  const invite = await c.call(c.localHost, "/selfhost/invitations", c.owner.adminToken, { label: "Phone", engines: ["cursor"] });
  assert.equal(invite.status, 201);
  assert.ok(invite.body.url.startsWith(PUBLIC + "/#invite="));
});

test("only an administrator can cancel an invitation, and only that invitation is invalidated", async t => {
  const c = await computer(t);
  const invite = async () => {
    const reply = await c.call(c.localHost, "/selfhost/invitations", c.owner.adminToken, { label: "Phone", engines: ["cursor"] });
    assert.equal(reply.status, 201);
    return new URL(reply.body.url).hash.slice("#invite=".length);
  };
  const a = await invite(), b = await invite();
  const cancel = (token: string) => c.call(c.localHost, "/selfhost/invitations/cancel", token, { code: a });
  assert.equal((await cancel(c.owner.web.token)).status, 403);
  assert.equal((await cancel(c.owner.adminToken)).status, 200);
  assert.equal((await cancel(c.owner.adminToken)).status, 200);
  assert.equal((await c.call(c.publicHost, "/selfhost/invitations/redeem", a, {})).status, 410);
  assert.equal((await c.call(c.publicHost, "/selfhost/invitations/redeem", b, {})).status, 201);
});

test("media uploaded over loopback is addressed publicly and can be re-signed from either origin", async t => {
  const c = await computer(t);
  const bridge = c.owner.bridges.cursor;
  await c.call(c.localHost, "/api/v1/cursor/device-keys", bridge.token, { deviceId: bridge.bridgeId, publicKey: publicKey(), deviceKind: "bridge" });
  const upload = await c.call(c.localHost, "/api/v1/cursor/media", bridge.token, randomBytes(64));
  assert.equal(upload.status, 201);
  assert.ok(upload.body.url.startsWith(PUBLIC + "/selfhost/media/"));
  // The bridges read the object lifetime with Date.parse; phones decode it as text.
  assert.equal(typeof upload.body.expiresAt, "string");
  assert.ok(Date.parse(upload.body.expiresAt) > Date.now());
  const pathname = new URL(upload.body.url).pathname;
  const signed = await c.call(c.localHost, "/api/v1/cursor/media/sign", bridge.token, { urls: [upload.body.url, c.local + pathname, "https://other.example" + pathname] });
  assert.deepEqual(signed.body.urls, [PUBLIC + pathname, PUBLIC + pathname, null]);
  const fetched = await c.call(c.publicHost, pathname, c.owner.web.token);
  assert.equal(fetched.status, 200);
});

test("the forwarded client address only counts from a loopback tunnel", async t => {
  const c = await computer(t);
  // 600 requests per minute per client: one noisy client must not lock out others behind the same tunnel.
  for (let i = 0; i < 600; i++) await c.call(c.publicHost, "/health", c.owner.web.token, undefined, { "cf-connecting-ip": "203.0.113.1" });
  assert.equal((await c.call(c.publicHost, "/health", c.owner.web.token, undefined, { "cf-connecting-ip": "203.0.113.1" })).status, 429);
  assert.equal((await c.call(c.publicHost, "/health", c.owner.web.token, undefined, { "cf-connecting-ip": "203.0.113.2" })).status, 200);
});
