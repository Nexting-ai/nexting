import assert from "node:assert/strict";
import test from "node:test";
import { relayEndpoints } from "../src/relay-endpoints.js";

test("relay transport stays bound to the configured origin and base path", () => {
  assert.equal(relayEndpoints(), undefined);
  assert.equal(relayEndpoints("  "), undefined);
  const expected = { websocket: "wss://relay.example.org/tenant", http: "https://relay.example.org/tenant" };
  for (const address of ["https://relay.example.org/tenant/", " wss://relay.example.org/tenant "]) {
    assert.deepEqual(relayEndpoints(address), expected);
  }
  assert.equal(relayEndpoints("ws://[::1]:9444")?.http, "http://[::1]:9444");
  assert.equal(relayEndpoints("http://127.0.0.1:9010/")?.websocket, "ws://127.0.0.1:9010");
  for (const address of [
    "https:relay.example.org", "http://relay.example.org", "ws://localhost.example.org",
    "wss://name:private@relay.example.org", "https://relay.example.org/?token=private",
    "wss://relay.example.org/#private", "file:///home/private",
  ]) {
    assert.throws(() => relayEndpoints(address), error =>
      error instanceof Error && /relay address/.test(error.message) && !error.message.includes("private"));
  }
});
