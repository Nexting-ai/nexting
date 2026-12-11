import assert from "node:assert/strict";
import { test } from "node:test";
import { edge, inTunnelZone } from "../src/edge.ts";

const ZONE = "oss.example.net";
const ADDRESS = "https://k3f9x2.oss.example.net";

function deps(reply: (request: Request) => Response = () => Response.json({ ok: true })) {
  const forwarded: Request[] = [];
  const served: string[] = [];
  return {
    forwarded, served,
    forward: async (request: Request) => { forwarded.push(request); return reply(request); },
    assets: { fetch: async (request: Request) => { served.push(new URL(request.url).pathname); return new Response("<!doctype html>", { headers: { "content-type": "text/html", "set-cookie": "a=b" } }); } },
  };
}

test("only one label below the zone is an address", async () => {
  assert.equal(inTunnelZone("K3F9X2.oss.example.net", ZONE), true);
  assert.equal(inTunnelZone("oss.example.net", ZONE), true);
  assert.equal(inTunnelZone("xoss.example.net", ZONE), false);
  for (const url of ["https://oss.example.net/health", "https://a.b.oss.example.net/health", "https://-x.oss.example.net/health"]) {
    const d = deps();
    assert.equal((await edge(new Request(url), ZONE, d)).status, 404, url);
    assert.equal(d.forwarded.length, 0, url);
  }
});

test("the relay API is forwarded without cookies and answered without cookies", async () => {
  const d = deps(() => new Response('{"ok":true}', { headers: { "content-type": "application/json; charset=utf-8", "set-cookie": "session=x; Domain=example.net" } }));
  const response = await edge(new Request(ADDRESS + "/selfhost/invitations/redeem", {
    method: "POST", headers: { cookie: "nexting_session=secret", authorization: "Bearer t" } }), ZONE, d);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.match(response.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.equal(d.forwarded[0]!.headers.get("cookie"), null);
  assert.equal(d.forwarded[0]!.headers.get("authorization"), "Bearer t");
  for (const path of ["/health", "/api/v1/cc/device-keys"]) {
    const e = deps();
    assert.equal((await edge(new Request(ADDRESS + path), ZONE, e)).status, 200, path);
    assert.equal(e.forwarded.length, 1, path);
  }
});

test("a page, script or image from the computer is refused", async () => {
  for (const type of ["text/html; charset=utf-8", "application/xhtml+xml", "image/svg+xml", "text/javascript", "text/plain", "image/png"]) {
    const d = deps(() => new Response("<script>phish()</script>", { headers: { "content-type": type } }));
    const response = await edge(new Request(ADDRESS + "/api/v1/anything"), ZONE, d);
    assert.equal(response.status, 502, type);
    assert.doesNotMatch(await response.text(), /phish/, type);
  }
  const binary = deps(() => new Response(new Uint8Array([1, 2]), { headers: { "content-type": "application/octet-stream" } }));
  assert.equal((await edge(new Request(ADDRESS + "/api/v1/cc/media/x"), ZONE, binary)).status, 200);
});

test("the web client comes from the operator's build, never the computer", async () => {
  const d = deps();
  for (const path of ["/", "/assets/app.js"]) {
    const response = await edge(new Request(ADDRESS + path, { headers: { cookie: "x=y" } }), ZONE, d);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get("set-cookie"), null, path);
    assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'self'/, path);
  }
  assert.deepEqual(d.served, ["/", "/assets/app.js"]);
  assert.equal(d.forwarded.length, 0);
  for (const path of ["/login", "/index.html", "/hosted/v1/computers", "/.well-known/x"]) {
    const e = deps();
    assert.equal((await edge(new Request(ADDRESS + path), ZONE, e)).status, 404, path);
    assert.equal(e.forwarded.length + e.served.length, 0, path);
  }
  const posted = deps();
  assert.equal((await edge(new Request(ADDRESS + "/", { method: "POST" }), ZONE, posted)).status, 404);
  const none = { forward: deps().forward };
  assert.equal((await edge(new Request(ADDRESS + "/"), ZONE, none)).status, 404, "no web build configured");
});

test("plain http is refused", async () => {
  const d = deps();
  assert.equal((await edge(new Request("http://k3f9x2.oss.example.net/health"), ZONE, d)).status, 400);
  assert.equal(d.forwarded.length, 0);
});
