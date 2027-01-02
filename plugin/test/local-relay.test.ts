import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { handlePairing, LocalRelay, relayConnection } from "../src/local-relay.js";

test("relay headers reject invalid credentials without including user input", () => {
  for (const token of ["", "sample bad", "sample\nheader"]) {
    assert.throws(() => relayConnection("wss://relay.example.org", token), /^Error: Invalid relay address or credential\.$/);
  }
  assert.throws(() => relayConnection("ws://relay.example.org", "sample"));
  const notices: unknown[] = [];
  for (const message of [{}, { subdomain: "name" }, { subdomain: "ok", userId: "id", token: "sample" }]) {
    assert.equal(handlePairing(Buffer.from(JSON.stringify({ type: "pairing_claimed", ...message })),
      false, value => notices.push(value)), true);
  }
  assert.deepEqual(notices, [{ subdomain: "ok", userId: "id" }]);
});

test("pending messages wait for login and honor the current owner at delivery", { timeout: 4000 }, async t => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const replies: string[] = [];
  const state: boolean[] = [];
  const channel = {
    relayWs: { readyState: WebSocket.OPEN, send: (data: string) => replies.push(data) } as unknown as WebSocket,
    localWs: null as WebSocket | null,
  };
  const link = new LocalRelay(channel, addr.port, "local-only", ready => state.push(ready));
  t.after(async () => {
    link.close();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const auth = new Promise<WebSocket>(resolve => {
    server.once("connection", peer => {
      peer.once("message", data => {
        assert.equal(JSON.parse(data.toString()).type, "auth");
        resolve(peer);
      });
    });
  });
  let owner = true;
  link.forward(Buffer.from("obsolete"), false, () => owner);
  link.forward(Buffer.from("first"), false, () => true);
  link.forward(Buffer.from("second"), true, () => true);
  const peer = await auth;
  owner = false;
  const received: Array<[string, boolean]> = [];
  peer.on("message", (data, binary) => {
    received.push([data.toString(), binary]);
    if (received.length === 2) peer.send("done");
  });
  peer.send("before login");
  peer.send('{"type":"auth_ok"}');
  peer.send('{"type":"auth_ok"}');
  while (!replies.length) await once(channel.localWs!, "message");
  assert.deepEqual(received, [["first", false], ["second", true]]);
  assert.deepEqual(replies, ["done"]);
  link.close();
  assert.deepEqual(state, [true, false]);
  assert.equal(channel.localWs, null);
});

test("a stalled login cannot accumulate unbounded pending frames", () => {
  const closed: number[] = [];
  const channel = {
    relayWs: { readyState: WebSocket.OPEN, close: (code: number) => closed.push(code) } as unknown as WebSocket,
    localWs: { readyState: WebSocket.CONNECTING, terminate() {} } as unknown as WebSocket,
  };
  const link = new LocalRelay(channel, 1, "fixture");
  for (let i = 0; i < 65; i++) link.forward(Buffer.from("request"), false, () => true);
  assert.deepEqual(closed, [1013]);
  assert.equal(channel.localWs, null);
});
