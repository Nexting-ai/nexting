import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACP_ENGINES, SCHEDULER_CHANNEL, isSchedulerChannel, usesAgentChannel } from "../src/selfhost/agent-engines.js";
import { SELF_HOSTED_CHANNELS, SELF_HOSTED_ENGINES, parseSelfHostedConnection, selfHostedBridgeUrl } from "../src/selfhost/config.js";
import { SELF_HOSTED_GROK_SESSION } from "../src/selfhost/grok-channel.js";
import { SchedulerToolApprovals } from "../src/selfhost/scheduler-tool-approvals.js";
import { pushScopeKey } from "../src/selfhost/push-protocol.js";
import { sequenceScopeKey } from "../src/selfhost/sequence-protocol.js";
import {
  SCHEDULER_ENGINES,
  SelfHostedSchedulerChannel,
  compactSchedulerSnapshot, gateDocument,
  parseSchedulerInboundPayload,
  parseSchedulerOutboundPayload,
  parseSchedulerSnapshot,
  sanitizeSchedulerSnapshot,
  type SchedulerInboundPayload,
  type SchedulerSnapshot,
} from "../src/selfhost/scheduler-protocol.js";
import { EnvelopeCodec, e2eAADv2, e2eFrameProofAADv2 } from "../src/e2e/codec.js";
import { sealEnvelope, type DeviceKeyPair } from "../src/e2e/crypto.js";
import { SessionKeyStore, memorySessionKeyPersistence, type IdentityStore } from "../src/e2e/key-store.js";
import { createGrokE2EKeys, type GrokE2EKeys } from "../src/engine/grok/e2e-keys.js";
import { createIdentity } from "../../../../apps/web/src/crypto.js";
import { BrowserSequenceRecovery } from "../../../../apps/web/src/sequence-recovery.js";

function createStore() {
  let pair: DeviceKeyPair | null = null;
  const identity: IdentityStore = { load: () => pair, save: value => { pair = value; } };
  return new SessionKeyStore(identity, { accountScope: "selfhost:test", engine: "scheduler", persistence: memorySessionKeyPersistence() });
}

function channelFixture() {
  const keyStore = createStore();
  let revision = 1;
  const keys: GrokE2EKeys = {
    enabled: () => true,
    peerRevision: () => revision,
    policyRevision: () => 1,
    hasSession: id => keyStore.hasCek(id),
    cekForSession: id => keyStore.cekFor(id),
    syncFromCloud: async () => {},
    ensureSession: async id => { keyStore.cekFor(id); },
    handleCloudFrame() {},
  };
  const channel = new SelfHostedSchedulerChannel(keys, keyStore, "bridge-scheduler");
  return { channel, keyStore, keys, bumpPeerRevision() { revision += 1; } };
}

function sealedRequest(channel: SelfHostedSchedulerChannel, keyStore: SessionKeyStore, payload: unknown, sequence = 1): Record<string, unknown> {
  const frame: Record<string, unknown> = {
    type: "selfhost_grok_request",
    sessionId: SELF_HOSTED_GROK_SESSION,
    requestId: randomUUID(),
    payload,
    e2ePeerRevision: 1,
    e2eKeyRevision: keyStore.currentRevision(SELF_HOSTED_GROK_SESSION),
    e2eAadVersion: 2,
    e2eFrameId: randomUUID(),
    e2eSenderDeviceId: "web-device",
    e2eSequence: sequence,
    e2eBridgeEpoch: channel.hello().e2eBridgeEpoch,
  };
  const cek = keyStore.cekFor(SELF_HOSTED_GROK_SESSION);
  frame.payload = sealEnvelope(JSON.stringify(payload), cek, e2eAADv2(frame, ["payload"], SELF_HOSTED_GROK_SESSION));
  frame.e2eFrameProof = sealEnvelope("nexting-e2e-frame-proof:v2", cek, e2eFrameProofAADv2(frame, SELF_HOSTED_GROK_SESSION));
  return frame;
}

const sampleSnapshot = (): SchedulerSnapshot => ({
  version: 1,
  now: 1_700_000_000_000,
  mode: "confirm",
  prefs: { order: [...SCHEDULER_ENGINES], off: ["openclaw"] },
  picked: ["cc", "codex"],
  down: { grok: { until: 1_700_000_900_000, why: "quota_exhausted" } },
  works: [{
    id: "w1",
    text: "private task prompt",
    cwd: "/private/workspace",
    workdir: "/private/worktree/w1",
    title: "scheduler task",
    status: "running",
    createdAt: 1_700_000_000_000,
    prefer: ["cc"],
    planner: { engine: "cc", why: "warm context", usage: { input: 100, cacheRead: 20, cacheWrite: 0, output: 50 } },
    owner: "codex",
    ownerWhy: "available window",
    cant: ["kimi"],
    order: { goal: "ship contract", deliverable: "validated schema", done: ["tests green"], scope: ["src/**"], askWhen: ["scope widens"] },
    promising: "codex",
    pledge: {
      id: "p1", who: "codex", workId: "w1", cwd: "/private/workspace", make: "deliver schema",
      minutes: 25, touch: ["src/scheduler.ts"], given: [], madeAt: 1_700_000_001_000,
      madeBy: "owner", status: "live", breaches: [], revisions: [],
    },
    go: true,
    used: 152,
    budget: 1_500_000,
    replans: 0,
    acceptedDespiteCheck: false,
    verdict: "good",
    followups: [{ text: "verify edge cases", at: 1_700_000_010_000, n: 2 }],
    steps: [{
      id: "w1s1", i: 0, act: "implement", kind: "code", size: "M", brief: "write module",
      inputs: [], acceptance: "passes unit tests", status: "done", proposed: "codex", engine: "codex",
      usage: { input: 80, cacheRead: 0, cacheWrite: 0, output: 40 }, costUsd: 0.02,
      startedAt: 1_700_000_002_000, endedAt: 1_700_000_008_000, origin: "plan",
      verify: { ok: true, facts: ["exit 0"] }, changed: ["src/scheduler.ts"],
    }],
    changes: [{ at: 1_700_000_002_000, text: "owner assigned", kind: "owner", by: "next" }],
  }],
  pledges: [{
    id: "p2", who: "external-session", cwd: "/private/workspace", make: "hold docs",
    by: 1_700_000_600_000, touch: ["docs/**"], given: ["p1"], madeAt: 1_700_000_005_000,
    madeBy: "you", status: "kept", breaches: [{ at: 1_700_000_500_000, kind: "late", text: "past deadline" }],
    revisions: [{ at: 1_700_000_100_000, why: "extended", by: "external-session" }], keptAt: 1_700_000_550_000, usedMs: 300_000,
  }],
  keep: { codex: { total: 3, clean: 2, late: 1, ratio: 0.9 } },
  tide: [{
    engine: "cc", plan: "max", sourceMode: "subscription", freshness: "fresh",
    observedAt: 1_700_000_000_000, sourceAt: 1_700_000_000_000, retryAt: null, exhaustedUntil: null,
    windows: [{ id: "five_hour", label: "5h", usedPercent: 35, resetsAt: 1_700_010_000_000, lengthMinutes: 300, remaining: 65, held: 5, effective: 60, resetsInMs: 10_000_000, refilled: false }],
    holds: [{ id: "h1", engine: "cc", stepId: "w1s1", size: "M", createdAt: 1_700_000_002_000, endedAt: null }],
  }],
  nextRise: 1_700_010_000_000,
});

afterEach(() => vi.unstubAllEnvs());

describe("scheduler channel registration", () => {
  it("keeps CLI engine lists intact while enabling scheduler transport and scopes", () => {
    expect(ACP_ENGINES).toHaveLength(7);
    expect(SELF_HOSTED_ENGINES).toHaveLength(11);
    expect(SELF_HOSTED_ENGINES).not.toContain(SCHEDULER_CHANNEL);
    expect(SELF_HOSTED_CHANNELS).toEqual([...SELF_HOSTED_ENGINES, "scheduler"]);
    expect(isSchedulerChannel("scheduler")).toBe(true);
    expect(isSchedulerChannel("grok")).toBe(false);
    expect(usesAgentChannel("scheduler")).toBe(true);
    const conn = parseSelfHostedConnection({
      version: 1, serverUrl: "https://relay.example.test", accountScope: "selfhost:test",
      bridges: { scheduler: { engine: "scheduler", token: "synthetic", bridgeId: "b-sched", accountDeviceId: "d-sched" } },
    }, "scheduler");
    expect(selfHostedBridgeUrl(conn)).toBe("wss://relay.example.test/scheduler-bridge/connect");
    const scope = { accountScope: "selfhost:test", engine: "scheduler" as const, bridgeId: "b-sched", sourceDeviceId: "d-sched", senderDeviceId: "w-1", bridgeEpoch: "e-1", peerRevision: 1, requestId: "r-1" };
    expect(sequenceScopeKey(scope)).toContain('"scheduler"');
    expect(pushScopeKey(scope)).toContain('"scheduler"');
  });
});

describe("scheduler strict Zod contracts", () => {
  it("validates snapshot, outbound events, and all 16 inbound control requests while rejecting extra fields", () => {
    const snap = sampleSnapshot();
    expect(parseSchedulerSnapshot(snap)).toEqual(snap);
    expect(() => parseSchedulerSnapshot({ ...snap, extra: true })).toThrow("selfhost_scheduler_frame_rejected");
    expect(() => parseSchedulerSnapshot({ ...snap, works: [{ ...snap.works[0]!, leakedPath: "/etc" }] })).toThrow("selfhost_scheduler_frame_rejected");

    const outbound = [
      { type: "scheduler_snapshot" as const, revision: 1, snapshot: snap },
      { type: "scheduler_event" as const, revision: 2, kind: "command_receipt" as const, requestId: "req-1", ok: true, workId: "w1", snapshot: snap },
    ];
    for (const frame of outbound) expect(parseSchedulerOutboundPayload(frame)).toEqual(frame);
    expect(() => parseSchedulerOutboundPayload({ type: "gb_snapshot", sessions: [] })).toThrow("selfhost_scheduler_frame_rejected");
    expect(() => parseSchedulerOutboundPayload({ ...outbound[1]!, unexpected: 1 })).toThrow("selfhost_scheduler_frame_rejected");

    const inbound: SchedulerInboundPayload[] = [
      { type: "scheduler_get_snapshot", requestId: "r1" },
      { type: "scheduler_work_create", requestId: "r2", text: "build", cwd: "/repo", prefer: ["cc"], budget: 500_000 },
      { type: "scheduler_work_go", requestId: "r3", workId: "w1" },
      { type: "scheduler_work_approve", requestId: "r4", decision: "allow", workId: "w1", stepId: "w1s1", expectedRevision: 3, expectedReason: "scope", expectedOutside: ["extra.ts"], expectedScope: ["src/**"] },
      { type: "scheduler_work_retry", requestId: "r5", workId: "w1", stepId: "w1s1" },
      { type: "scheduler_work_cancel", requestId: "r6", workId: "w1" },
      { type: "scheduler_work_verdict", requestId: "r7", workId: "w1", verdict: "good" },
      { type: "scheduler_work_followup", requestId: "r8", workId: "w1", text: "add tests" },
      { type: "scheduler_set_mode", requestId: "r9", mode: "auto" },
      { type: "scheduler_set_prefs", requestId: "r10", order: ["codex", "cc"], off: ["pi"] },
      { type: "scheduler_set_picked", requestId: "r11", picked: ["codex"] },
      { type: "scheduler_tide_refresh", requestId: "r12", engines: ["cc", "codex"] },
      { type: "scheduler_pledge_make", requestId: "r13", who: "cli-session", make: "edit api", minutes: 30, cwd: "/repo", touch: ["api/**"], given: ["p1"] },
      { type: "scheduler_pledge_revise", requestId: "r14", pledgeId: "p1", why: "more tests", minutes: 45, make: "edit api + tests" },
      { type: "scheduler_pledge_keep", requestId: "r15", pledgeId: "p1" },
      { type: "scheduler_pledge_drop", requestId: "r16", pledgeId: "p1", why: "superseded" },
    ];
    for (const req of inbound) {
      expect(parseSchedulerInboundPayload(req)).toEqual(req);
      expect(() => parseSchedulerInboundPayload({ ...req, rogue: "field" })).toThrow("selfhost_scheduler_frame_rejected");
    }
    expect(() => parseSchedulerInboundPayload({ type: "gb_prompt", requestId: "r1" })).toThrow("selfhost_scheduler_frame_rejected");
  });
});

describe("SelfHostedSchedulerChannel encrypted transport", () => {
  it("seals scheduler_snapshot without leaking private fields and rejects unready or malformed frames", async () => {
    const { channel, keyStore, bumpPeerRevision } = channelFixture();
    const out = { type: "scheduler_snapshot" as const, revision: 1, snapshot: sampleSnapshot() };
    expect(() => channel.encrypt(out)).toThrow("selfhost_scheduler_channel_not_ready");
    await channel.synchronize();

    const wire = channel.encrypt(out);
    expect(JSON.stringify(wire)).not.toContain("private");
    const reader = new EnvelopeCodec(keyStore, () => true);
    expect(reader.decryptOutbound(wire)).toMatchObject({ type: "selfhost_grok_event", sessionId: SELF_HOSTED_GROK_SESSION, payload: out });
    expect(() => channel.encrypt({ type: "gb_snapshot", sessions: [] })).toThrow("selfhost_scheduler_frame_rejected");
    expect(() => channel.encrypt({ ...out, extra: 1 })).toThrow("selfhost_scheduler_frame_rejected");

    const cmd: SchedulerInboundPayload = { type: "scheduler_work_create", requestId: "req-create", text: "private prompt", cwd: "/private/workspace" };
    const reqWire = sealedRequest(channel, keyStore, cmd, 1);
    expect(() => channel.decrypt({ ...reqWire, requestId: randomUUID() })).toThrow("selfhost_scheduler_frame_rejected");
    expect(() => channel.decrypt({ ...reqWire, e2ePeerRevision: 99 })).toThrow("selfhost_scheduler_frame_rejected");
    expect(() => channel.decrypt({ ...reqWire, payload: cmd })).toThrow("selfhost_scheduler_frame_rejected");
    expect(() => channel.decrypt(wire as Record<string, unknown>)).toThrow("selfhost_scheduler_frame_rejected");
    expect(channel.decrypt(reqWire)).toEqual(cmd);
    expect(() => channel.decrypt(reqWire)).toThrow("selfhost_scheduler_frame_rejected");

    const badPrefixWire = sealedRequest(channel, keyStore, { type: "gb_session_new", requestId: "r2" }, 2);
    expect(() => channel.decrypt(badPrefixWire)).toThrow("selfhost_scheduler_frame_rejected");
    const extraFieldWire = sealedRequest(channel, keyStore, { ...cmd, extra: true }, 3);
    expect(() => channel.decrypt(extraFieldWire)).toThrow("selfhost_scheduler_frame_rejected");

    const stalePeerWire = sealedRequest(channel, keyStore, { type: "scheduler_get_snapshot", requestId: "r4" }, 4);
    bumpPeerRevision();
    expect(() => channel.decrypt(stalePeerWire)).toThrow("selfhost_scheduler_frame_rejected");
    channel.pause();
    expect(() => channel.encrypt(out)).toThrow("selfhost_scheduler_channel_not_ready");
  });

  it("transports a large Unicode report within the encrypted frame limit", async () => {
    const { channel, keyStore } = channelFixture();
    await channel.synchronize();
    const reader = new EnvelopeCodec(keyStore, () => true);
    const text = "始" + "🌏".repeat(320000);
    const digest = createHash("sha256").update(text).digest("hex");
    const meta = { reportId: "report", originSessionKey: "conversation", matterId: "matter", matterRevision: 1,
      transferId: randomUUID(), totalLength: text.length, digest, chunkCount: Math.ceil(text.length / 65536) };
    let received = "";
    for (let chunkIndex = 0; chunkIndex < meta.chunkCount; chunkIndex++) {
      const origin = { ...meta, chunkIndex, chunk: text.slice(chunkIndex * 65536, (chunkIndex + 1) * 65536) };
      const wire = channel.encrypt({ type: "scheduler_event", revision: chunkIndex + 1, requestId: randomUUID(), kind: "origin_report", origin });
      expect(Buffer.byteLength(JSON.stringify(wire))).toBeLessThanOrEqual(1500000);
      const decoded = reader.decryptOutbound(wire) as { payload: { origin: typeof origin } };
      expect(decoded.payload.origin).toEqual(origin);
      received += decoded.payload.origin.chunk;
    }
    expect(received.length).toBe(meta.totalLength);
    expect(createHash("sha256").update(received).digest("hex")).toBe(digest);
  });

  it("seals origin delivery and rejects forged or replayed receiver reads", async () => {
    const { channel, keyStore } = channelFixture();
    await channel.synchronize();
    const address = { reportId: "report", originSessionKey: "conversation" };
    const message = { ...address, matterId: "matter", matterRevision: 1, transferId: randomUUID(), chunkIndex: 0, chunkCount: 1, totalLength: 14, digest: "d".repeat(64), chunk: "private result" };
    const payload = { type: "scheduler_event", revision: 1, requestId: randomUUID(), kind: "origin_report", origin: message };
    const wire = channel.encrypt(payload);
    expect(JSON.stringify(wire)).not.toContain(message.chunk);
    expect(new EnvelopeCodec(keyStore, () => true).decryptOutbound(wire)).toMatchObject({ payload });
    const result = { type: "scheduler_origin_result", requestId: payload.requestId, ...address,
      transferId: message.transferId, chunkIndex: 0, actualMessageCountForReportId: 1, storedDigest: message.digest };
    const sealed = sealedRequest(channel, keyStore, result);
    expect(() => channel.decrypt({ ...sealed, payload: result })).toThrow();
    expect(channel.decrypt(sealed)).toEqual(result);
    expect(() => channel.decrypt(sealed)).toThrow();
  });

  it("completes sequence recovery for scheduler scope and rotates control key on restart", async () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/tmp/selfhost-scheduler-fixture");
    vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:test");
    const keyStore = createStore();
    const peer = await createIdentity();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(
      String(input).endsWith("/policy") ? { enabled: true, revision: 1, accountScope: "selfhost:test" }
        : String(input).includes("/peer-keys") ? { revision: 1, peers: [{ deviceId: "web-device", publicKey: peer.publicKey }] }
        : { ok: true },
    )));
    const keys = createGrokE2EKeys({ url: "wss://example.test/scheduler-bridge/connect", token: "test", bridgeId: "bridge-scheduler", keyStore, fetchImpl, selfHostedEngine: "scheduler" });
    const channel = new SelfHostedSchedulerChannel(keys, keyStore, "bridge-scheduler");
    await channel.synchronize();
    const firstKey = keyStore.cekFor(SELF_HOSTED_GROK_SESSION);
    const scope = {
      accountScope: "selfhost:test", engine: "scheduler" as const, bridgeId: "bridge-scheduler", sourceDeviceId: "bridge-scheduler",
      senderDeviceId: "web-device", bridgeEpoch: String(channel.hello().e2eBridgeEpoch), peerRevision: 1, requestId: randomUUID(),
    };
    let floor = 0;
    const browser = new BrowserSequenceRecovery(scope, peer, keyStore.publicKeyB64(), () => true, async value => { floor = value; });
    const confirm = await browser.receive(channel.recoverSequence(await browser.begin()));
    await browser.receive(channel.recoverSequence(confirm));
    expect(browser.complete).toBe(true);
    expect(floor).toBe(1);

    const restarted = new SelfHostedSchedulerChannel(keys, keyStore, "bridge-scheduler");
    await restarted.synchronize();
    expect(keyStore.cekFor(SELF_HOSTED_GROK_SESSION)).not.toEqual(firstKey);
  });

  it("compacts large historical snapshots below the relay 2 MiB ceiling and honors synchronize abort signals", async () => {
    const { channel } = channelFixture();
    await channel.synchronize();

    const base = sampleSnapshot();
    const hugeWorks = Array.from({ length: 120 }, (_, idx) => ({
      ...base.works[0]!,
      id: `w_hist_${idx}`,
      status: idx < 2 ? ("running" as const) : ("done" as const),
      createdAt: 1_700_000_000_000 - idx * 1000,
      text: "x".repeat(5000),
      steps: base.works[0]!.steps.map(step => ({
        ...step,
        id: `w_hist_${idx}_s0`,
        brief: "b".repeat(4000),
        detail: "d".repeat(6000),
      })),
    }));
    const wire = channel.encrypt({
      type: "scheduler_snapshot",
      revision: 9,
      snapshot: { ...base, works: hugeWorks },
    }) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(wire), "utf8")).toBeLessThanOrEqual(1_500_000);

    // Preserves all active works plus 50 history works and isolates corrupt historical rows
    const manyActive = Array.from({ length: 120 }, (_, idx) => ({
      ...base.works[0]!,
      id: `w_mix_${idx}`,
      title: "T".repeat(20_000),
      status: idx < 60 ? ("running" as const) : ("done" as const),
      createdAt: 1_700_000_000_000 - idx * 1000,
    }));
    const lvl0 = compactSchedulerSnapshot({ ...base, works: manyActive }, 0);
    expect(lvl0.works.filter(w => w.status === "running")).toHaveLength(60);
    expect(lvl0.works.filter(w => w.status === "done")).toHaveLength(50);

    const wireCorrupt = channel.encrypt({
      type: "scheduler_snapshot",
      revision: 10,
      snapshot: { ...base, works: [...manyActive, { id: "corrupt", broken: true } as any] },
    }) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(wireCorrupt), "utf8")).toBeLessThanOrEqual(1_500_000);

    // Oversized inbound requestId (> 200 chars) is rejected before command execution; max-valid requestId (200 chars) preserves exact receipt correlation
    expect(() => parseSchedulerInboundPayload({ type: "scheduler_get_snapshot", requestId: "r".repeat(201) })).toThrow("selfhost_scheduler_frame_rejected");
    const validReqId = "r".repeat(200);
    expect(parseSchedulerInboundPayload({ type: "scheduler_get_snapshot", requestId: validReqId }).requestId).toBe(validReqId);
    const wireHugeReceipt = channel.encrypt({
      type: "scheduler_event",
      revision: 11,
      kind: "command_receipt",
      requestId: validReqId,
      workId: "w".repeat(160),
      ok: false,
      error: "e".repeat(500_000),
      snapshot: { ...base, works: manyActive },
    }) as Record<string, unknown>;
    expect(wireHugeReceipt.requestId).toBe(validReqId);
    expect(Buffer.byteLength(JSON.stringify(wireHugeReceipt), "utf8")).toBeLessThanOrEqual(1_500_000);

    // Hung first HTTP sync (still in-flight!) does not block a new connection's synchronize()
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/tmp/selfhost-scheduler-fixture");
    vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:test");
    const ks = createStore();
    let callNum = 0;
    const hungThenFastFetch = vi.fn((input: RequestInfo | URL) => {
      const n = ++callNum;
      if (n === 2) {
        // Deliberately ignores AbortSignal to simulate a wedged socket still in-flight!
        return new Promise<Response>(() => {});
      }
      const u = String(input);
      return Promise.resolve(new Response(JSON.stringify(
        u.endsWith("/policy") ? { enabled: true, revision: 1, accountScope: "selfhost:test" }
          : u.includes("/peer-keys") ? { revision: 2, peers: [] }
          : { ok: true },
      )));
    });
    const realKeys = createGrokE2EKeys({ url: "wss://example.test/scheduler-bridge/connect", token: "t", bridgeId: "bridge-scheduler", keyStore: ks, fetchImpl: hungThenFastFetch, selfHostedEngine: "scheduler" });
    const ch2 = new SelfHostedSchedulerChannel(realKeys, ks, "bridge-scheduler");
    const ac1 = new AbortController();
    const firstSync = ch2.synchronize(ac1.signal);
    await new Promise(r => setTimeout(r, 15));
    // While firstSync's second HTTP call is STILL hung in-flight, a new socket handshake completes!
    realKeys.handleCloudFrame({ type: "e2e_peer_keys_changed", revision: 2 });
    const ac2 = new AbortController();
    await ch2.synchronize(ac2.signal);
    expect(ch2.readyForRevision(2)).toBe(true);
    // Aborting ac1 immediately rejects firstSync even though fetchImpl ignored signal, without disturbing ch2!
    ac1.abort(new Error("socket_replaced"));
    await expect(firstSync).rejects.toThrow();
    expect(ch2.readyForRevision(2)).toBe(true);

    // Mixed good + bad quota windows preserve the valid sibling window on the same engine
    const mixedTideSnap = sanitizeSchedulerSnapshot({
      ...base,
      tide: [{
        ...base.tide[0]!,
        provider: "DeepSeek API",
        balances: [{ currency: "CNY", amount: "0.00" }, { currency: "USD", amount: "unknown" }],
        windows: [
          base.tide[0]!.windows[0]!,
          { id: 42, bad: true },
        ],
      }],
    });
    expect(mixedTideSnap.tide).toHaveLength(1);
    expect(mixedTideSnap.tide[0]!.windows.map(w => w.id)).toEqual(["five_hour"]);
    expect(mixedTideSnap.tide[0]!.balances).toEqual([{ currency: "CNY", amount: "0.00" }]);
    expect(compactSchedulerSnapshot(mixedTideSnap, 4).tide[0]?.provider).toBe("DeepSeek API");

    // Level 3 and Level 4 compaction preserve early active approval gates, 200-char IDs, outside paths, brief, cwd, and order.scope
    const longWorkId = `w_${"a".repeat(198)}`;
    const longGateId = `g_${"b".repeat(198)}`;
    const deepOutside = Array.from({ length: 40 }, (_, idx) => `packages/${"deep_segment/".repeat(20)}file_${idx}.config.ts`);
    const earlyGateWork = {
      ...base.works[0]!,
      id: longWorkId,
      status: "waiting_you" as const,
      cwd: "/Volumes/Dev/project",
      workdir: "/Volumes/Dev/project",
      steps: [
        {
          id: longGateId, i: 0, act: "扩大范围确认", kind: "gate" as const, size: "S" as const,
          brief: "步骤试图修改范围外文件：secrets/prod.env、deploy/release.sh",
          inputs: [], acceptance: "", status: "you" as const,
          reason: "scope" as const, outside: deepOutside,
        },
        ...Array.from({ length: 17 }, (_, idx) => ({
          ...base.works[0]!.steps[0]!,
          id: `s_tail_${idx}`,
          i: idx + 1,
          status: "wait" as const,
        })),
      ],
    };
    const lvl0Gate = compactSchedulerSnapshot({ ...base, works: [earlyGateWork] }, 0);
    expect(lvl0Gate.works[0]!.steps[0]!.outside).toEqual(deepOutside);

    const digest = lvl0Gate.works[0]!.steps[0]!.acceptanceDigest!;
    const lvl3 = compactSchedulerSnapshot({ ...base, works: [earlyGateWork] }, 3);
    expect(lvl3.works[0]!.steps).toHaveLength(12);
    expect(lvl3.works[0]!.steps[0]!.id).toBe(longGateId);
    expect(lvl3.works[0]!.steps[0]!.outside).toEqual(deepOutside);

    const lvl4 = compactSchedulerSnapshot({ ...base, works: [earlyGateWork] }, 4);
    expect(lvl4.works[0]!.id).toBe(longWorkId);
    expect(lvl4.works[0]!.cwd).toBe("/Volumes/Dev/project");
    expect(lvl4.works[0]!.order?.scope).toEqual(["src/**"]);
    expect(lvl4.works[0]!.steps[0]).toMatchObject({
      id: longGateId,
      status: "you",
      reason: "scope", acceptanceDigest: digest,
      outside: deepOutside,
    });
    expect(lvl4.works[0]!.steps[0]!.brief).toContain("secrets/prod.env");

    // Extreme maxWorksCap prioritizes waiting_you ahead of running works so active approval gates are not evicted first
    const cappedGateFirst = compactSchedulerSnapshot({ ...base, works: [manyActive[0]!, earlyGateWork] }, 4, 1);
    expect(cappedGateFirst.works).toHaveLength(1);
    expect(cappedGateFirst.works[0]!.id).toBe(longWorkId);
    expect(cappedGateFirst.works[0]!.status).toBe("waiting_you");

    // Gate delivery verification binds flushed expectedRevision + client-seen gate state + live kernel state
    const prepared12 = channel.prepareOutbound({
      type: "scheduler_snapshot",
      revision: 12,
      snapshot: { ...base, works: [manyActive[0]!, earlyGateWork] },
    });
    // Before commitSent() (socket flush), approval is rejected!
    expect(channel.canApproveGate({
      workId: longWorkId,
      stepId: longGateId,
      expectedRevision: 12, expectedAcceptanceDigest: digest,
      expectedReason: "scope",
      expectedOutside: deepOutside,
      expectedScope: earlyGateWork.order?.scope,
    }, {
      reason: "scope", acceptanceDigest: digest,
      outside: deepOutside,
      scope: earlyGateWork.order?.scope,
    })).toBe(false);

    prepared12.commitSent();
    expect(channel.canApproveGate({
      workId: longWorkId,
      stepId: longGateId,
      expectedRevision: 12, expectedAcceptanceDigest: digest,
      expectedReason: "scope",
      expectedOutside: deepOutside,
      expectedScope: earlyGateWork.order?.scope,
    }, {
      reason: "scope", acceptanceDigest: digest,
      outside: deepOutside,
      scope: earlyGateWork.order?.scope,
    })).toBe(true);

    const longStep = { ...earlyGateWork.steps[0]!, act: "发送" + "正文".repeat(10000) + "收件人" };
    const longWork = { ...earlyGateWork, steps: [longStep] };
    const snapshot = { ...base, works: [longWork] };
    const doc = gateDocument(longStep, longWork);
    const preview = compactSchedulerSnapshot(snapshot).works[0]!.steps[0]!;
    expect(preview.truncated).toBe(true);
    const canApprove = (revision: number) => channel.canApproveGate({
      workId: longWorkId, stepId: longGateId, expectedRevision: revision, expectedAcceptanceDigest: preview.acceptanceDigest,
      expectedReason: "scope", expectedOutside: deepOutside, expectedScope: longWork.order?.scope,
    }, { reason: "scope", acceptanceDigest: preview.acceptanceDigest, outside: deepOutside, scope: longWork.order?.scope });
    const page = (offset: number, revision: number) => channel.prepareOutbound({
      type: "scheduler_event", kind: "command_receipt", ok: true, revision, snapshot, workId: longWorkId,
      page: { stepId: longGateId, digest: preview.acceptanceDigest, fullLength: doc.length, offset, text: doc.slice(offset, offset + 16384) },
    });
    page(16384, 20).commitSent();
    const deny = { workId: longWorkId, stepId: longGateId, expectedRevision: 20,
      expectedAcceptanceDigest: preview.acceptanceDigest, decision: "deny" as const };
    expect(channel.canApproveGate(deny, { acceptanceDigest: preview.acceptanceDigest })).toBe(true);
    expect(channel.canApproveGate(deny, { acceptanceDigest: "stale" })).toBe(false);
    expect(canApprove(20)).toBe(false);
    page(0, 21).commitSent();
    expect(canApprove(21)).toBe(false);
    const last = page(16384, 22);
    expect(canApprove(22)).toBe(false);
    last.commitSent();
    expect(canApprove(22)).toBe(true);

    // If a newer snapshot (revision 13) widens outside to ["**"], a client still viewing revision 12 is rejected!
    const widenedGateWork = {
      ...earlyGateWork,
      steps: [{ ...earlyGateWork.steps[0]!, outside: ["**"] }, ...earlyGateWork.steps.slice(1)],
    };
    const prepared13 = channel.prepareOutbound({
      type: "scheduler_snapshot",
      revision: 13,
      snapshot: { ...base, works: [widenedGateWork] },
    });
    prepared13.commitSent();
    const widened = compactSchedulerSnapshot({ ...base, works: [widenedGateWork] }).works[0]!.steps[0]!.acceptanceDigest!;
    expect(channel.canApproveGate({
      workId: longWorkId,
      stepId: longGateId,
      expectedRevision: 12, expectedAcceptanceDigest: digest,
      expectedReason: "scope",
      expectedOutside: deepOutside,
      expectedScope: earlyGateWork.order?.scope,
    }, {
      reason: "scope", acceptanceDigest: widened,
      outside: ["**"],
      scope: earlyGateWork.order?.scope,
    })).toBe(false);
    expect(channel.canApproveGate({
      workId: longWorkId,
      stepId: longGateId,
      expectedRevision: 13, expectedAcceptanceDigest: widened,
      expectedReason: "scope",
      expectedOutside: ["**"],
      expectedScope: earlyGateWork.order?.scope,
    }, {
      reason: "scope", acceptanceDigest: widened,
      outside: ["**"],
      scope: earlyGateWork.order?.scope,
    })).toBe(true);
  });
});

it("invalidates tool approvals on abort, cancellation and timeout", async () => {
  vi.useFakeTimers();
  try {
    const broker = new SchedulerToolApprovals(() => {});
    const source = sampleSnapshot().works;
    const tool = { engine: "cc" as const, cwd: "/project", tool: "Write", input: '{"path":"notes.txt","content":"sample"}' };
    for (const action of ["abort", "cancel", "timeout"]) {
      const lifetime = new AbortController();
      const answer = broker.request("w1", "w1s1", tool, lifetime.signal);
      const gate = broker.project(source)[0]!.steps.at(-1)!;
      expect(gate.id).toMatch(/^tool-/);
      expect(source[0]!.steps).toHaveLength(1);
      expect(broker.get("someone-else", gate.id)).toBeUndefined();
      const handle = broker.get("w1", gate.id)!;
      if (action === "abort") lifetime.abort();
      if (action === "cancel") broker.cancel("w1");
      if (action === "timeout") await vi.advanceTimersByTimeAsync(120_000);
      handle.finish(true);
      expect(await answer).toBe(false);
      expect(broker.project(source)).toBe(source);
    }
  } finally { vi.useRealTimers(); }
});

it("mobile approval requires an explicit decision", () => {
  for (const decision of [undefined, null, "yes", true]) {
    expect(() => parseSchedulerInboundPayload({ type: "scheduler_work_approve", requestId: "r", workId: "w",
      stepId: "tool", expectedRevision: 1, decision })).toThrow("selfhost_scheduler_frame_rejected");
  }
});

it("indexes every omitted completed task", () => {
  const base = sampleSnapshot();
  const works = Array.from({ length: 100 }, (_, i) => ({ ...base.works[0], status: "done" as const, id: "history-" + i }));
  const snapshot = compactSchedulerSnapshot({ ...base, works });
  expect(snapshot.works).toHaveLength(50);
  expect(snapshot).toMatchObject({ omittedWorks: 50, omittedHistoryWorks: 50, omittedActiveWorks: 0 });
  expect(snapshot.workIndex?.ids).toEqual(works.map(w => w.id));
});

it("keeps waiting_you confirmation works ahead of saturated pendingBudgetRequest failures under page limits", () => {
  const base = sampleSnapshot();
  const seed = base.works[0]!;
  const failed = Array.from({ length: 101 }, (_, i) => ({
    ...seed,
    id: `budget-${i}`,
    status: "failed" as const,
    createdAt: seed.createdAt + i,
    pendingBudgetRequest: {
      planId: `plan-${i}`,
      matterRevision: 1,
      challengeDigest: "d",
      oldMaxTokens: 100,
      suggestedNewMaxTokens: 10100,
      budgetGeneration: 1,
    },
  }));
  const waiting = {
    ...seed,
    id: "waiting-unread",
    status: "waiting_you" as const,
    createdAt: seed.createdAt + 200,
    steps: [{ ...seed.steps[0]!, status: "you" as const, reason: "scope" as const }],
  };
  const snapshot = compactSchedulerSnapshot({ ...base, works: [...failed, waiting] }, 0, 80);
  expect(snapshot.works).toHaveLength(80);
  expect(snapshot.works.some(w => w.id === waiting.id)).toBe(true);
});
