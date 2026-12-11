import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfHostedGrokChannel, SELF_HOSTED_GROK_SESSION } from "../src/selfhost/grok-channel.js";
import { SessionKeyStore, memorySessionKeyPersistence, type IdentityStore } from "../src/e2e/key-store.js";
import { EnvelopeCodec, e2eAADv2, e2eFrameProofAADv2 } from "../src/e2e/codec.js";
import { sealEnvelope, generateDeviceKeyPair, type DeviceKeyPair } from "../src/e2e/crypto.js";
import { createGrokE2EKeys, type GrokE2EKeys } from "../src/engine/grok/e2e-keys.js";
import { BrowserSequenceRecovery } from "../../../../apps/web/src/sequence-recovery.js";
import { createIdentity } from "../../../../apps/web/src/crypto.js";

function store() {
  let pair: DeviceKeyPair | null = null;
  const identity: IdentityStore = { load: () => pair, save: value => { pair = value; } };
  return new SessionKeyStore(identity, { accountScope: "selfhost:test", engine: "grok", persistence: memorySessionKeyPersistence() });
}

function fixture() {
  const keyStore = store();
  let revision = 1;
  const keys: GrokE2EKeys = {
    enabled: () => true, peerRevision: () => revision, policyRevision: () => 1,
    hasSession: id => keyStore.hasCek(id), cekForSession: id => keyStore.cekFor(id),
    syncFromCloud: async () => {}, ensureSession: async id => { keyStore.cekFor(id); }, handleCloudFrame() {},
  };
  const channel = new SelfHostedGrokChannel(keys, keyStore, "bridge-grok");
  return { channel, keyStore, keys, changePeers() { revision += 1; } };
}

function request(channel: SelfHostedGrokChannel, keyStore: SessionKeyStore, payload: unknown, sequence = 1): Record<string, unknown> {
  const frame: Record<string, unknown> = {
    type: "selfhost_grok_request", sessionId: SELF_HOSTED_GROK_SESSION, requestId: randomUUID(), payload,
    e2ePeerRevision: 1, e2eKeyRevision: keyStore.currentRevision(SELF_HOSTED_GROK_SESSION),
    e2eAadVersion: 2, e2eFrameId: randomUUID(), e2eSenderDeviceId: "web-device", e2eSequence: sequence,
    e2eBridgeEpoch: channel.hello().e2eBridgeEpoch,
  };
  const cek = keyStore.cekFor(SELF_HOSTED_GROK_SESSION);
  frame.payload = sealEnvelope(JSON.stringify(payload), cek, e2eAADv2(frame, ["payload"], SELF_HOSTED_GROK_SESSION));
  frame.e2eFrameProof = sealEnvelope("nexting-e2e-frame-proof:v2", cek, e2eFrameProofAADv2(frame, SELF_HOSTED_GROK_SESSION));
  return frame;
}

afterEach(() => vi.unstubAllEnvs());

describe("self-hosted Grok full-frame transport", () => {
  it("holds every business frame until key publication and encrypts approvals, folders and options", async () => {
    const { channel, keyStore } = fixture();
    const event = { type: "gb_control_request", sessionId: "native-session", input: { path: "/private/project", command: "private command" }, options: ["private permission"] };
    expect(() => channel.encrypt(event)).toThrow("not_ready");
    await channel.synchronize();
    const encrypted = channel.encrypt(event);
    expect(JSON.stringify(encrypted)).not.toContain("private");
    const reader = new EnvelopeCodec(keyStore, () => true);
    expect(reader.decryptOutbound(encrypted)).toMatchObject({ payload: event });
    channel.pause();
    expect(() => channel.encrypt(event)).toThrow("not_ready");
  });

  it("accepts a native request only after authenticated opening, and rejects tampering, replay, reflection and plaintext", async () => {
    const { channel, keyStore } = fixture();
    await channel.synchronize();
    const payload = { type: "gb_session_new", cwd: "/private/project", permissionMode: "default" };
    const wire = request(channel, keyStore, payload);
    expect(() => channel.decrypt({ ...wire, requestId: randomUUID() })).toThrow();
    expect(() => channel.decrypt({ ...wire, e2eBridgeEpoch: "another-process" })).toThrow();
    expect(() => channel.decrypt({ ...wire, e2ePeerRevision: 2 })).toThrow();
    expect(() => channel.decrypt({ ...wire, payload })).toThrow();
    expect(() => channel.decrypt(payload)).toThrow();
    expect(() => channel.decrypt(channel.encrypt(payload) as Record<string, unknown>)).toThrow();
    expect(channel.decrypt(wire)).toEqual({ ...payload, e2eSenderDeviceId: "web-device" });
    expect(() => channel.decrypt(wire)).toThrow();
    const spoofed = request(channel, keyStore, { ...payload, e2eSenderDeviceId: "spoofed-device" }, 2);
    expect(channel.decrypt(spoofed)).toEqual({ ...payload, e2eSenderDeviceId: "web-device" });
  });

  it("rejects old peer generations and stale asynchronous synchronization", async () => {
    const { channel, keyStore, keys, changePeers } = fixture();
    await channel.synchronize();
    const wire = request(channel, keyStore, { type: "gb_prompt", sessionId: "s", text: "protected" });
    changePeers();
    expect(() => channel.decrypt(wire)).toThrow();
    let release!: () => void;
    keys.syncFromCloud = () => new Promise<void>(resolve => { release = resolve; });
    const pending = channel.synchronize();
    channel.pause();
    release();
    await expect(pending).rejects.toThrow("generation_changed");
    expect(() => channel.encrypt({ type: "gb_snapshot" })).toThrow("not_ready");
  });

  it("rotates the outer key on process restart even if a revocation happened offline", async () => {
    const { channel, keyStore, keys } = fixture();
    await channel.synchronize();
    const oldKey = keyStore.cekFor(SELF_HOSTED_GROK_SESSION);
    const restarted = new SelfHostedGrokChannel(keys, keyStore, "bridge-grok");
    await restarted.synchronize();
    expect(keyStore.cekFor(SELF_HOSTED_GROK_SESSION)).not.toEqual(oldKey);
    expect(restarted.hello().e2eBridgeEpoch).not.toBe(channel.hello().e2eBridgeEpoch);
  });
});

describe("self-hosted Grok key refresh", () => {
  it("real native key-directory synchronization admits recovery only for the current peer", async () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/tmp/selfhost-grok-fixture");
    vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:test");
    const keyStore = store(), peer = await createIdentity();
    let revision = 1, peers = [{ deviceId: "web-device", publicKey: peer.publicKey }];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input).endsWith("/policy")
      ? { enabled: true, revision: 1, accountScope: "selfhost:test" } : String(input).includes("/peer-keys") ? { revision, peers } : { ok: true })));
    const keys = createGrokE2EKeys({ url: "wss://example.test/grok-bridge/connect", token: "test", bridgeId: "bridge-grok", keyStore, fetchImpl });
    const channel = new SelfHostedGrokChannel(keys, keyStore, "bridge-grok");
    const scope = { accountScope: "selfhost:test", engine: "grok" as const, bridgeId: "bridge-grok", sourceDeviceId: "bridge-grok",
      senderDeviceId: "web-device", bridgeEpoch: String(channel.hello().e2eBridgeEpoch), peerRevision: 1, requestId: randomUUID() };
    let floor = 0;
    const browser = new BrowserSequenceRecovery(scope, peer, keyStore.publicKeyB64(), () => true, async value => { floor = value; });
    const begin = await browser.begin();
    expect(() => channel.recoverSequence(begin)).toThrow();
    await channel.synchronize();
    expect(keyStore.sequenceRecoveryDirectory()).toBeNull(); // Grok owns a different directory implementation.
    const confirm = await browser.receive(channel.recoverSequence(begin));
    await browser.receive(channel.recoverSequence(confirm));
    expect(browser.complete).toBe(true); expect(floor).toBe(1);
    const next = new BrowserSequenceRecovery({ ...scope, requestId: randomUUID() }, peer, keyStore.publicKeyB64(), () => true, async () => {});
    const stale = await next.receive(channel.recoverSequence(await next.begin()));
    channel.pause(); revision = 2; peers = [];
    await channel.synchronize();
    expect(() => channel.recoverSequence(stale)).toThrow();
  });
  it("fails closed after malformed policy and rotates the control key on peer removal", async () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/tmp/selfhost-grok-fixture");
    vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:test");
    const keyStore = store();
    const peer = generateDeviceKeyPair();
    let revision = 1;
    let peers = [{ deviceId: "web-device", publicKey: peer.publicKeyB64 }];
    let validPolicy = true;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe("error");
      const url = String(input);
      const body = url.endsWith("/policy") ? validPolicy ? { enabled: true, revision: 1, accountScope: "selfhost:test" } : {}
        : url.includes("/peer-keys") ? { revision, peers } : { ok: true };
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
    const keys = createGrokE2EKeys({ url: "wss://example.test/grok-bridge/connect", token: "test", bridgeId: "bridge-grok", keyStore, fetchImpl });
    const channel = new SelfHostedGrokChannel(keys, keyStore, "bridge-grok");
    await channel.synchronize();
    const oldKey = keyStore.cekFor(SELF_HOSTED_GROK_SESSION);
    const directoryCalls = fetchImpl.mock.calls.filter(([input]) => String(input).includes("/peer-keys")).length;
    await keys.ensureSessions!(["native-one", "native-two", "native-one"]);
    expect(fetchImpl.mock.calls.filter(([input]) => String(input).includes("/peer-keys"))).toHaveLength(directoryCalls + 1);
    expect(keys.keyRevision!("native-one")).toBeGreaterThan(0);
    expect(keys.keyRevision!("native-two")).toBeGreaterThan(0);
    const published = fetchImpl.mock.calls.filter(([input]) => String(input).endsWith("/session-keys"))
      .map(([, init]) => JSON.parse(String(init?.body)).sessionId);
    expect(published).toEqual(expect.arrayContaining(["native-one", "native-two"]));
    revision += 1; peers = [];
    await channel.synchronize();
    expect(keyStore.cekFor(SELF_HOSTED_GROK_SESSION)).not.toEqual(oldKey);
    validPolicy = false;
    await expect(channel.synchronize()).rejects.toThrow("policy_invalid");
    expect(() => channel.encrypt({ type: "gb_snapshot" })).toThrow("not_ready");
  });
});
