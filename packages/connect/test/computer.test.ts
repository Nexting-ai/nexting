// The launcher's client (deploy/connect.mjs) against this service's logic.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as identity from "../../relay/src/identity.ts";
// @ts-expect-error plain ESM launcher module without type declarations
import { connectOrigin, connectPaths, requestTunnel, savedTunnel } from "../../../deploy/connect.mjs";
import { DEFAULT_LIMITS, challenge, tunnel, type Config } from "../src/service.ts";
import { memoryDb, FakeCloudflare } from "./fixtures.ts";

const config: Config = { origin: "https://connect.example.com", tunnelZone: "example.net", hostPrefix: "", localPort: 7799, maxTunnels: 10, idleDays: 30, limits: DEFAULT_LIMITS };

function service() {
  const db = memoryDb(), cf = new FakeCloudflare();
  let down = false;
  const fetchImpl = async (url: string, init: RequestInit) => {
    if (down) throw new TypeError("fetch failed");
    const route = new URL(url);
    assert.equal(route.origin, config.origin);
    const body = JSON.parse(String(init.body));
    const reply = route.pathname === "/connect/v1/challenge" ? await challenge(db, config, body, "9.9.9.9")
      : route.pathname === "/connect/v1/tunnel" ? await tunnel(db, cf, config, body, "9.9.9.9") : { status: 404, body: {} };
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  };
  return { db, cf, fetchImpl, setDown: (value: boolean) => { down = value; } };
}

test("launcher client: proves the identity, saves the tunnel 0600, keeps the address, falls back when the service is down", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "connect-client-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const s = service();
  const first = await requestTunnel({ origin: config.origin, home, identity, fetchImpl: s.fetchImpl });
  assert.match(first.publicUrl, /^https:\/\/[a-z2-7]{20}\.example\.net$/);
  assert.equal(first.localPort, 7799);
  assert.equal(first.changed, false);
  const files = connectPaths(home);
  assert.equal((await stat(files.tunnel)).mode & 0o777, 0o600);
  assert.equal((await stat(files.identity)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(files.tunnel, "utf8"));
  assert.equal(saved.tunnelToken, first.tunnelToken);

  const again = await requestTunnel({ origin: config.origin, home, identity, fetchImpl: s.fetchImpl });
  assert.equal(again.publicUrl, first.publicUrl, "a restart keeps the same address");
  assert.equal(again.changed, false);
  assert.equal(s.cf.tunnels.size, 1);

  s.setDown(true);
  await assert.rejects(requestTunnel({ origin: config.origin, home, identity, fetchImpl: s.fetchImpl }), TypeError);
  const offline = await savedTunnel({ origin: config.origin, home, identity });
  assert.equal(offline.publicUrl, first.publicUrl);
  assert.equal(await savedTunnel({ origin: "https://other.example.com", home, identity }), null, "a tunnel from another service is not used");
});

test("connect origin must be a bare https origin", () => {
  assert.equal(connectOrigin({ env: {} }), null);
  assert.equal(connectOrigin({ env: { NEXTING_AGENT_CONTROL_CONNECT_ORIGIN: "https://connect.example.com" } }), "https://connect.example.com");
  assert.throws(() => connectOrigin({ flag: "http://connect.example.com" }), /https/);
  assert.throws(() => connectOrigin({ flag: "https://connect.example.com/path" }), /https/);
});
