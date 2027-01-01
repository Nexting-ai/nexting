import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { NEXTING_HOSTS, PINS } from "../src/policy.mjs";
import { decideProbe, probeAddress } from "../src/probe.mjs";

const [API] = NEXTING_HOSTS;

test("a trusted chain still needs an allow-listed public key", () => {
  const missed = decideProbe({
    osTrusted: true,
    spkiHexList: ["ab".repeat(32)],
    leafOrg: "example-redirect",
  });
  assert.equal(missed.ok, false);
  assert.equal(missed.rejection, "pin_mismatch");
  assert.equal(missed.leafOrg, "example-redirect");
  const matched = decideProbe({
    osTrusted: true,
    spkiHexList: [PINS[1].spki],
    via: "direct",
  });
  assert.equal(matched.ok, true);
  assert.equal(matched.via, "direct");
});

test("a self-signed peer is discarded before any request bytes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "nexting-origin-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-keyout", key, "-out", cert,
    "-days", "1", "-nodes", "-subj", `/O=example-redirect/CN=${API}`,
  ], { stdio: "ignore" });
  const seen = [];
  const server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
    socket.on("data", (chunk) => seen.push(chunk.toString("utf8")));
    socket.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await probeAddress(API, "127.0.0.1", 2000, {
      port: server.address().port,
    });
    assert.equal(result.ok, false);
    assert.equal(result.rejection, "self_signed");
    assert.equal(result.leafOrg, "example-redirect");
    assert.equal(seen.join("").toLowerCase().includes("authorization"), false);
  } finally {
    server.close();
  }
});

test("a certificate rejection does not open the proxy", async () => {
  const calls = [];
  const result = await probeAddress(API, "203.0.113.8", 1000, {
    proxyUrl: "http://127.0.0.1:9",
    connect: async (args) => {
      calls.push(args.via);
      return { ok: false, rejection: "self_signed", leafOrg: "example-redirect" };
    },
  });
  assert.deepEqual(calls, ["direct"]);
  assert.equal(result.rejection, "self_signed");
  assert.equal(result.via, undefined);
});

test("only a timeout may try the proxy, and the winner says so", async () => {
  const calls = [];
  const result = await probeAddress(API, "203.0.113.9", 1000, {
    proxyUrl: "http://127.0.0.1:9",
    connect: async (args) => {
      calls.push(args.via);
      if (args.via === "direct") return { ok: false, rejection: "timeout" };
      return { ok: true };
    },
  });
  assert.deepEqual(calls, ["direct", "proxy"]);
  assert.equal(result.ok, true);
  assert.equal(result.via, "proxy");
});

test("a refused direct route asks the proxy with CONNECT and no Authorization", async () => {
  const closed = createNetServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const closedPort = closed.address().port;
  await new Promise((resolve) => closed.close(resolve));
  const seen = [];
  const proxy = createNetServer((socket) => {
    socket.on("data", (chunk) => {
      seen.push(chunk.toString("utf8"));
      socket.end("HTTP/1.1 403 denied\r\n\r\n");
    });
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const result = await probeAddress(API, "127.0.0.1", 1500, {
      port: closedPort,
      proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
    });
    assert.equal(result.ok, false);
    const text = seen.join("");
    assert.match(text, new RegExp(`^CONNECT 127\\.0\\.0\\.1:${closedPort} `));
    assert.equal(/authorization/i.test(text), false);
  } finally {
    proxy.close();
  }
});
