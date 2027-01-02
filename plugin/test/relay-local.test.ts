import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { RelayClient } from "../src/relay-client.js";

test("local relay preserves endpoint, pairs only on request and withholds local authentication", { timeout: 10000 }, async t => {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const local = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const logs: string[] = [];
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string) => {
    requests.push(input);
    return Response.json({ code: "sample-pair-code" });
  });
  const log = (...args: unknown[]) => logs.push(args.join(" "));
  const frames: string[] = [];
  let client: RelayClient | undefined;
  t.after(async () => {
    client?.stop();
    await Promise.all([relay, local].map(async server => {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>(done => server.close(() => done()));
    }));
  });
  const listening = async (s: WebSocketServer) => {
    if (!s.address()) await once(s, "listening");
    const addr = s.address();
    assert.ok(addr && typeof addr === "object");
    return addr.port;
  };
  const [relayPort, localPluginPort] = await Promise.all([listening(relay), listening(local)]);
  const relayToken = "test+relay&private";
  const localAuthToken = "sample-local-credential";
  const claimed: string[] = [];
  client = new RelayClient({
    relayToken, relayUrl: "ws://127.0.0.1:" + relayPort + "/tenant", localPluginPort, localAuthToken,
    log: { info: log, warn: log, error: log }, onPairingClaimed: msg => claimed.push(msg.subdomain),
  });
  const connected = new Promise<void>((resolve, reject) => {
    relay.on("connection", (ws, req) => {
      try {
        const url = new URL(req.url!, "http://127.0.0.1");
        assert.equal(url.pathname, "/tenant/relay/connect");
        assert.equal(url.searchParams.has("token"), false);
        assert.equal(req.headers.authorization, "Bearer " + relayToken);
        assert.equal(url.searchParams.get("channel"), "plugin");
      } catch (err) { reject(err); }
      ws.on("message", raw => {
        if (JSON.parse(raw.toString()).type === "bridge_status") {
          for (const value of [relayToken, localAuthToken, "secret-reply"]) {
            if (raw.toString().includes(value)) reject(new Error("unexpected credential in status"));
          }
          return;
        }
        frames.push(raw.toString());
        if (JSON.parse(raw.toString()).type === "pong") {
          ws.send(JSON.stringify({ type: "pairing_claimed", userId: "sample-user", subdomain: "test-tenant" }));
          ws.send(JSON.stringify({ type: "ping" }));
        }
      });
    });
    local.on("connection", ws => {
      ws.on("message", raw => {
        try {
          const message = JSON.parse(raw.toString());
          if (message.type === "auth") {
            assert.equal(message.token, localAuthToken);
            ws.send(JSON.stringify({ type: "auth_ok", marker: "secret-reply" }));
            ws.send(JSON.stringify({ type: "pong" }));
          } else {
            assert.equal(message.type, "ping");
            resolve();
          }
        } catch (err) { reject(err); }
      });
    });
  });
  await client.start();
  await connected;
  assert.deepEqual(requests, []);
  assert.deepEqual(claimed, ["test-tenant"]);
  assert.deepEqual(frames, ['{"type":"pong"}']);
  for (const marker of [localAuthToken, relayToken, encodeURIComponent(relayToken), "secret-reply", "test-tenant", "sample-pair-code"]) {
    assert.ok(!logs.join("").includes(marker));
  }
});
