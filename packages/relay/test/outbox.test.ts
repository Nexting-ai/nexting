import assert from "node:assert/strict";
import { test } from "node:test";
import { ClientOutbox, type OutboxSocket } from "../src/outbox.js";

/** A socket whose buffer drains only when the test says so (a slow phone link). */
function slowSocket() {
  const written: string[] = [];
  const pending: Array<() => void> = [];
  let buffered = 0;
  const socket: OutboxSocket & { closed?: number } = {
    readyState: 1,
    get bufferedAmount() { return buffered; },
    send(data, callback) {
      written.push(JSON.parse(data).type + (JSON.parse(data).n !== undefined ? `#${JSON.parse(data).n}` : ""));
      buffered += data.length;
      pending.push(() => { buffered -= data.length; callback?.(); });
    },
    close(code) { socket.closed = code; },
  };
  return { socket, written, drain: () => { while (pending.length) pending.shift()!(); } };
}
const catalog = (n: number) => ({ type: "cc_snapshot", n, sessions: "x".repeat(200_000) });

test("a slow phone gets one catalog in flight; newer catalogs replace unsent ones in order", () => {
  let now = 0;
  const { socket, written, drain } = slowSocket();
  const out = new ClientOutbox(socket, true, {}, () => now);
  out.snapshot(catalog(1));
  out.ordered({ type: "cc_event", n: 1 });
  out.snapshot(catalog(2));
  out.ordered({ type: "cc_event", n: 2 });
  out.snapshot(catalog(3));
  // Catalog 1 occupies the socket; nothing else is written yet.
  assert.deepEqual(written, ["cc_snapshot#1"]);
  drain();
  // Events keep their order; catalog 2 was superseded before it was written;
  // catalog 3 waits for the phone's receipt of catalog 1.
  assert.deepEqual(written, ["cc_snapshot#1", "cc_event#1", "cc_event#2"]);
  assert.equal(out.pendingSnapshots, 1);
  now = 1000; out.acknowledge();
  // Pacing: catalog 1 took 1 s to be acknowledged, so catalog 3 waits ~1 s more.
  assert.deepEqual(written.slice(3), []);
  now = 2000; (out as unknown as { pump(): void }).pump();
  assert.deepEqual(written.slice(3), ["cc_snapshot#3"]);
  assert.equal(socket.closed, undefined, "a slow phone is served, not disconnected");
});

test("sequence replies bypass queued catalogs and catalogs wait for the exchange", () => {
  let now = 1;
  const { socket, written, drain } = slowSocket();
  const out = new ClientOutbox(socket, true, { firstExchangeMs: 20_000 }, () => now);
  out.snapshot(catalog(1)); drain(); out.acknowledge();
  // The phone holds its first catalog and starts its exchange: the computer
  // keeps publishing, but no catalog may sit in front of the replies.
  out.snapshot(catalog(2));
  out.urgent({ type: "selfhost_sequence_challenge" });
  out.urgent({ type: "selfhost_sequence_floor" });
  assert.deepEqual(written, ["cc_snapshot#1", "selfhost_sequence_challenge", "selfhost_sequence_floor"]);
  out.releaseSnapshots();
  assert.deepEqual(written.at(-1), "cc_snapshot#2");
  // A peer change: one catalog goes at once, the next waits for the new exchange.
  drain(); now = 5000; out.acknowledge(); out.resynchronize();
  out.snapshot(catalog(3)); drain(); out.acknowledge();
  out.snapshot(catalog(4));
  assert.deepEqual(written.slice(-1), ["cc_snapshot#3"]);
  out.holdSnapshots(15_000); out.releaseSnapshots();
  assert.deepEqual(written.slice(-1), ["cc_snapshot#4"]);
});

test("an unacknowledged catalog stops gating after its timeout, and older clients are not gated", () => {
  let now = 0;
  const slow = slowSocket();
  const out = new ClientOutbox(slow.socket, true, { ackTimeoutMs: 30_000 }, () => now);
  out.snapshot(catalog(1)); slow.drain(); out.snapshot(catalog(2));
  assert.deepEqual(slow.written, ["cc_snapshot#1"]);
  now = 30_001; (out as unknown as { pump(): void }).pump();
  assert.deepEqual(slow.written, ["cc_snapshot#1", "cc_snapshot#2"]);
  const legacy = slowSocket();
  const old = new ClientOutbox(legacy.socket, false, {}, () => now);
  old.snapshot(catalog(1)); legacy.drain(); old.snapshot(catalog(2));
  assert.deepEqual(legacy.written, ["cc_snapshot#1", "cc_snapshot#2"]);
  out.dispose(); old.dispose();
});

test("ordered frames beyond the bound close a phone that cannot keep up", () => {
  const { socket } = slowSocket();
  const out = new ClientOutbox(socket, true, { maxQueuedBytes: 1000 });
  out.snapshot(catalog(1));
  for (let n = 0; n < 20; n++) out.ordered({ type: "cc_event", n, body: "y".repeat(100) });
  assert.equal(socket.closed, 1013);
});

test("a socket buffer filled by another writer is rechecked without waiting for new frames", async () => {
  const written: string[] = [];
  let buffered = 100_000;
  const socket: OutboxSocket = { readyState: 1, get bufferedAmount() { return buffered; },
    send(data, callback) { written.push(JSON.parse(data).type); callback?.(); }, close() {} };
  const out = new ClientOutbox(socket, true);
  out.snapshot(catalog(1));
  assert.deepEqual(written, [], "nothing written while the buffer is above the low-water mark");
  buffered = 0;
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(written, ["cc_snapshot"]);
  out.dispose();
});

test("a late receipt for an earlier catalog never releases a later one", () => {
  let now = 1;
  const { socket, written, drain } = slowSocket();
  const out = new ClientOutbox(socket, true, { ackTimeoutMs: 30_000 }, () => now);
  out.snapshot(catalog(1)); drain(); out.snapshot(catalog(2));
  now = 30_002; (out as unknown as { pump(): void }).pump(); drain();
  assert.deepEqual(written, ["cc_snapshot#1", "cc_snapshot#2"], "receipt timeout released catalog 2");
  out.snapshot(catalog(3));
  out.acknowledge(1);
  now = 40_000; (out as unknown as { pump(): void }).pump();
  assert.deepEqual(written.slice(2), [], "the late receipt for catalog 1 is ignored");
  out.acknowledge(2);
  now = 60_000; (out as unknown as { pump(): void }).pump();
  assert.deepEqual(written.slice(2), ["cc_snapshot#3"]);
  out.dispose();
});

test("without receipts (older clients) catalogs are never held for an exchange", () => {
  let now = 1;
  const { socket, written, drain } = slowSocket();
  const out = new ClientOutbox(socket, false, {}, () => now);
  out.snapshot(catalog(1)); drain(); out.resynchronize(); out.snapshot(catalog(2)); drain();
  assert.deepEqual(written, ["cc_snapshot#1", "cc_snapshot#2"]);
  out.dispose();
});
