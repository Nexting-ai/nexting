import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { SessionKeyStore } from "../src/e2e/key-store.js";
import { controlledSecurity } from "./helpers/controlled-security.js";
import { SelfHostedSequenceRecovery, type SequenceReceiverScope } from "../src/selfhost/sequence-recovery.js";
import { MAX_SEQUENCE_FLOOR, sequenceAAD, type SequenceScope } from "../src/selfhost/sequence-protocol.js";
import { generateDeviceKeyPair, sealEnvelope, unwrapCEK } from "../src/e2e/crypto.js";
import { EnvelopeCodec } from "../src/e2e/codec.js";
import { BrowserSequenceRecovery } from "../../../../apps/web/src/sequence-recovery.js";
import { createIdentity, BrowserCodec } from "../../../../apps/web/src/crypto.js";

test.each(["cc", "codex", "cursor", "grok"] as const)("%s persisted Web sender recovers after a trusted receiver restart, without replay", async engine => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-sequence-recovery-"));
  try {
    const profile = path.join(directory, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
    const security = controlledSecurity(directory);
    const open = () => {
      const stores = createSelfHostedE2EStores(`ai.nexting.selfhost.0123456789abcdef01234567.${engine}`, profile,
        { platform: "darwin", securityCommand: security.command, securityCommandArgs: security.commandArgs });
      return new SessionKeyStore(stores.identity, { accountScope: "selfhost:sequence-test", engine, persistence: stores.persistence });
    };
    const first = open();
    expect(first.claimInboundSequenceWithMinimum("web-peer", 1).accepted).toBe(true);
    expect(first.claimInboundSequenceWithMinimum("web-peer", 8).accepted).toBe(true);
    first.cekFor("synthetic-session");
    const restarted = open();
    // Baseline: the browser currently persists +1, while receiver restart
    // intentionally burns the remainder of the trusted 1024-value window.
    expect(restarted.claimInboundSequenceWithMinimum("web-peer", 9)).toEqual({ accepted: false, minimumNextSequence: 1025 });
    const identity = await createIdentity();
    const scope: SequenceScope = { accountScope: "selfhost:sequence-test", engine, bridgeId: "bridge", sourceDeviceId: "bridge",
      senderDeviceId: "web-peer", bridgeEpoch: randomUUID(), peerRevision: 1, requestId: randomUUID() };
    const receiver = new SelfHostedSequenceRecovery(restarted, () => ({ ...scope, peers: [{ deviceId: "web-peer", publicKey: identity.publicKey }] }));
    let allocated = 8;
    const browser = new BrowserSequenceRecovery(scope, identity, restarted.publicKeyB64(), () => true,
      async floor => { allocated = Math.max(allocated, floor - 1); });
    const before = security.invocations().filter(row => row.command[0] === "add-generic-password").length;
    const begin = await browser.begin(), confirm = await browser.receive(receiver.handle(begin));
    expect(confirm?.type).toBe("selfhost_sequence_confirm");
    await browser.receive(receiver.handle(confirm));
    expect(browser.complete).toBe(true); expect(allocated).toBe(1024);
    expect(security.invocations().filter(row => row.command[0] === "add-generic-password")).toHaveLength(before);
    // Actual native/browser codecs: the first newly issued request works;
    // neither the rejected sequence nor an old operation is replayed.
    const codec = new EnvelopeCodec(restarted, () => true, "bridge", scope.bridgeEpoch);
    const webCodec = new BrowserCodec(async () => restarted.cekFor("synthetic-session"), "web-peer", async () => ++allocated);
    const wire = await webCodec.encrypt({ type: "cursor_load_history", sessionId: "synthetic-session", sourceDeviceId: "bridge", requestId: "fresh-history" }, scope.bridgeEpoch, 1, 1);
    expect(wire.e2eSequence).toBe(1025);
    expect(codec.decryptInbound(wire)).toMatchObject({ type: "cursor_load_history", requestId: "fresh-history" });
    expect(() => codec.decryptInbound(wire)).toThrow("E2E replay rejected");
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}, 15_000);

async function fixture() {
  const bridge = generateDeviceKeyPair(), identity = await createIdentity();
  const scope: SequenceScope = { accountScope: "selfhost:test", engine: "cursor", bridgeId: "bridge", sourceDeviceId: "bridge",
    senderDeviceId: "sender", bridgeEpoch: randomUUID(), peerRevision: 7, requestId: randomUUID() };
  let current: SequenceReceiverScope | null = { ...scope, peers: [{ deviceId: scope.senderDeviceId, publicKey: identity.publicKey }] };
  let now = 1000, connected = true;
  const floor = vi.fn(() => 1025), advance = vi.fn(async (_minimum: number, guard: () => boolean) => { expect(guard()).toBe(true); });
  const receiver = new SelfHostedSequenceRecovery({ deviceIdentity: () => bridge, sequenceRecoveryFloor: floor }, () => current, () => now);
  const browser = new BrowserSequenceRecovery(scope, identity, bridge.publicKeyB64, () => connected, advance, () => now);
  return { scope, bridge, identity, floor, advance, receiver, browser, setScope: (value: SequenceReceiverScope | null) => { current = value; },
    directory: () => current!, expire: () => { now += 15000; }, disconnect: () => { connected = false; } };
}

test("begin and unproved, malformed or cross-scope confirms never read replay authority", async () => {
  const f = await fixture(), begin = await f.browser.begin();
  for (const field of ["accountScope", "engine", "bridgeId", "sourceDeviceId", "senderDeviceId", "bridgeEpoch", "peerRevision", "requestId"] as const) {
    expect(() => f.receiver.handle({ ...begin, [field]: field === "peerRevision" ? 8 : "wrong" })).toThrow();
  }
  const challenge = f.receiver.handle(begin); expect(f.floor).not.toHaveBeenCalled();
  expect(() => f.receiver.handle({ ...begin, type: "selfhost_sequence_confirm", payload: "e2e:v1:invalid" })).toThrow();
  const confirm = await f.browser.receive(challenge);
  expect(() => f.receiver.handle(confirm)).toThrow(); expect(f.floor).not.toHaveBeenCalled();
});

test("revocation, epoch rotation, peer key rotation and expiry fence a pending proof", async () => {
  for (const change of ["revoke", "epoch", "key", "expiry"] as const) {
    const f = await fixture(), confirm = await f.browser.receive(f.receiver.handle(await f.browser.begin()));
    if (change === "expiry") f.expire();
    else f.setScope({ ...f.directory(), ...(change === "epoch" ? { bridgeEpoch: "new-epoch" } : {}),
      ...(change === "revoke" ? { peers: [] } : change === "key" ? { peers: [{ deviceId: "sender", publicKey: generateDeviceKeyPair().publicKeyB64 }] } : {}) });
    expect(() => f.receiver.handle(confirm)).toThrow(); expect(f.floor).not.toHaveBeenCalled(); expect(f.advance).not.toHaveBeenCalled();
  }
});

test("valid private-key proof is one-use and current peer is checked again after floor read", async () => {
  const f = await fixture(), confirm = await f.browser.receive(f.receiver.handle(await f.browser.begin()));
  f.floor.mockImplementation(() => { f.setScope(null); return 1025; });
  expect(() => f.receiver.handle(confirm)).toThrow(); expect(f.floor).toHaveBeenCalledTimes(1);
  expect(() => f.receiver.handle(confirm)).toThrow(); expect(f.floor).toHaveBeenCalledTimes(1); expect(f.advance).not.toHaveBeenCalled();
});

test("a sender has one pending challenge; a reconnect supersedes only its own challenge", async () => {
  const f = await fixture(), old = await f.browser.receive(f.receiver.handle(await f.browser.begin()));
  const newer = new BrowserSequenceRecovery({ ...f.scope, requestId: randomUUID() }, f.identity, f.bridge.publicKeyB64, () => true, f.advance);
  const confirm = await newer.receive(f.receiver.handle(await newer.begin()));
  expect(() => f.receiver.handle(old)).toThrow(); expect(f.floor).not.toHaveBeenCalled();
  await newer.receive(f.receiver.handle(confirm)); expect(newer.complete).toBe(true); expect(f.floor).toHaveBeenCalledTimes(1);
});

test("forged, stale and unsafe authenticated floors do not advance browser storage", async () => {
  for (const value of [0, -1, 1.5, MAX_SEQUENCE_FLOOR + 1, "1025", null]) {
    const f = await fixture(), begin = await f.browser.begin();
    await f.browser.receive(f.receiver.handle(begin));
    const key = unwrapCEK(begin.payload, f.bridge.privateKeyB64, sequenceAAD(f.scope, "begin-wrap"));
    const response = { ...begin, type: "selfhost_sequence_floor", payload: sealEnvelope(JSON.stringify({ minimumNextSequence: value }), key, sequenceAAD(f.scope, "floor")) };
    await expect(f.browser.receive(response)).rejects.toThrow(); expect(f.advance).not.toHaveBeenCalled(); expect(f.browser.complete).toBe(false);
  }
  const f = await fixture(), confirm = await f.browser.receive(f.receiver.handle(await f.browser.begin())), response = f.receiver.handle(confirm);
  f.disconnect(); await expect(f.browser.receive(response)).rejects.toThrow(); expect(f.advance).not.toHaveBeenCalled();
});

test("knowing a registered sender ID without its private key cannot query the floor", async () => {
  const f = await fixture(), attacker = await createIdentity();
  const impersonation = new BrowserSequenceRecovery(f.scope, attacker, f.bridge.publicKeyB64, () => true, f.advance);
  const challenge = f.receiver.handle(await impersonation.begin());
  await expect(impersonation.receive(challenge)).rejects.toThrow();
  expect(f.floor).not.toHaveBeenCalled(); expect(f.advance).not.toHaveBeenCalled();
});

test("a fake bridge and a connection change during real async decrypt cannot publish readiness", async () => {
  const f = await fixture(), begin = await f.browser.begin();
  const attacker = new SelfHostedSequenceRecovery({ deviceIdentity: generateDeviceKeyPair, sequenceRecoveryFloor: f.floor }, f.directory);
  expect(() => attacker.handle(begin)).toThrow(); expect(f.floor).not.toHaveBeenCalled();
  const confirm = await f.browser.receive(f.receiver.handle(begin)), response = f.receiver.handle(confirm);
  const receiving = f.browser.receive(response); f.disconnect();
  await expect(receiving).rejects.toThrow(); expect(f.advance).not.toHaveBeenCalled(); expect(f.browser.complete).toBe(false);
});

test("floor persistence completion after disconnection does not reopen sending", async () => {
  const f = await fixture();
  let finish!: () => void, entered!: () => void;
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { finish = resolve; });
  f.advance.mockImplementation(async () => { entered(); await held; });
  const confirm = await f.browser.receive(f.receiver.handle(await f.browser.begin()));
  const receiving = f.browser.receive(f.receiver.handle(confirm));
  await writing; f.disconnect(); finish();
  await expect(receiving).rejects.toThrow(); expect(f.browser.complete).toBe(false);
});
