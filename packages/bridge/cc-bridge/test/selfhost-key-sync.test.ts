import { expect, it, onTestFinished, vi } from "vitest";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import type { BridgeHandle, BridgeOptions } from "../src/bridge.js";
import type { SessionInfo } from "../src/types.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence, type SessionKeyPersistence } from "../src/e2e/key-store.js";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { controlledSecurity } from "./helpers/controlled-security.js";
import { createNetworkResourceBudget } from "../src/network-resource-budget.js";
import { BrowserSequenceRecovery } from "../../../../apps/web/src/sequence-recovery.js";
import { createIdentity } from "../../../../apps/web/src/crypto.js";
import { SEQUENCE_RECOVERY } from "../src/selfhost/sequence-protocol.js";

type GateWireMessage = Record<string, unknown> & { type?: string; e2ePeerRevision?: number; sessions?: unknown[] };
function gateMessageJournal() {
  const messages: GateWireMessage[] = [];
  const events = new EventEmitter();
  return {
    messages,
    record(message: GateWireMessage) { messages.push(message); if (message.type) events.emit(message.type); },
    async waitForMessage(type: string, signal: AbortSignal): Promise<void> {
      signal.throwIfAborted();
      if (messages.some(message => message.type === type)) return;
      try { await once(events, type, { signal }); }
      catch (error) { if (signal.aborted) throw signal.reason; throw error; }
    },
    pendingListeners: () => events.eventNames().reduce((sum, type) => sum + events.listenerCount(type), 0),
  };
}
function closeStartedFixture(startup: Promise<{ cleanup(): Promise<void> }>) {
  let closing: Promise<void> | undefined;
  return () => closing ??= startup.then(fixture => fixture.cleanup());
}
function requireReceiptBatch(persistence: SessionKeyPersistence): asserts persistence is SessionKeyPersistence & Required<Pick<SessionKeyPersistence, "recordPeerSyncWrap" | "recordPeerSyncWraps" | "commitPeerSyncGeneration">> {
  if (typeof persistence.recordPeerSyncWrap !== "function" || typeof persistence.recordPeerSyncWraps !== "function" || typeof persistence.commitPeerSyncGeneration !== "function")
    throw new Error("fixture requires atomic receipt persistence");
}
function waitForFixtureAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function observationBudget(label: string, timeoutMs: number) {
  const controller = new AbortController();
  let phase = "fixture setup";
  const timer = setTimeout(() => controller.abort(new Error(`${label}: ${timeoutMs}ms budget expired during ${phase}`)), timeoutMs);
  const close = () => { clearTimeout(timer); controller.abort(new Error(`${label} fixture ended during ${phase}`)); };
  onTestFinished(close);
  return { signal: controller.signal, phase: (value: string) => { phase = value; }, close };
}

function fixtureCleanup(startup: Promise<{ cleanup(): Promise<void> }>, budget: ReturnType<typeof observationBudget>, release = () => {}) {
  const closeStarted = closeStartedFixture(startup);
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    budget.close(); release(); await closeStarted();
  })();
  onTestFinished(close);
  return close;
}

it.each(["before", "during"] as const)("cold-sync held upload observes abort %s listener registration", async timing => {
  const controller = new AbortController(), reason = new Error("synthetic upload cancelled");
  if (timing === "before") controller.abort(reason);
  let rejected = false;
  const pending = waitForFixtureAbort(controller.signal).catch(error => { expect(error).toBe(reason); rejected = true; });
  if (timing === "during") controller.abort(reason);
  await Promise.resolve();
  expect(rejected).toBe(true);
  await pending;
});

it("cold-sync ACK observation survives a wall-clock step after the ACK arrives", async () => {
  const journal = gateMessageJournal(), budget = new AbortController();
  let now = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const acknowledged = journal.waitForMessage("e2e_policy_ack", budget.signal);
    // Deterministically cross the old polling deadline without sleeping or
    // pretending this identifies the slow phase on the original CI runner.
    now = 5_001;
    journal.record({ type: "e2e_policy_ack" });
    await acknowledged;
    expect(journal.pendingListeners()).toBe(0);
    // Initial hello may arrive before startBridge returns to the test.
    await journal.waitForMessage("e2e_policy_ack", budget.signal);
  } finally { budget.abort(); clock.mockRestore(); }
});

it("cold-sync event waits reject on the shared budget and remove listeners", async () => {
  const journal = gateMessageJournal(), budget = new AbortController();
  let acknowledged = false;
  const pending = journal.waitForMessage("e2e_policy_ack", budget.signal).then(() => { acknowledged = true; });
  const rejected = expect(pending).rejects.toThrow("fixture budget expired");
  journal.record({ type: "cc_snapshot" });
  await Promise.resolve();
  expect(acknowledged).toBe(false);
  expect(journal.pendingListeners()).toBeGreaterThan(0);
  budget.abort(new Error("cold key sync fixture budget expired"));
  await rejected;
  expect(journal.pendingListeners()).toBe(0);
  journal.record({ type: "e2e_policy_ack" });
  expect(acknowledged).toBe(false);
  await expect(journal.waitForMessage("e2e_policy_ack", budget.signal)).rejects.toThrow("fixture budget expired");
});

it("cold-sync cleanup closes a late-starting fixture exactly once", async () => {
  let ready!: (fixture: { cleanup(): Promise<void> }) => void;
  const startup = new Promise<{ cleanup(): Promise<void> }>(resolve => { ready = resolve; });
  const close = closeStartedFixture(startup);
  const cleanup = vi.fn(async () => {});
  const first = close(), second = close();
  expect(second).toBe(first);
  await Promise.resolve();
  expect(cleanup).not.toHaveBeenCalled();
  ready({ cleanup });
  await first;
  await close();
  expect(cleanup).toHaveBeenCalledTimes(1);
});

/** Real shared bridge and loopback WebSocket with synthetic HTTP, identity and
 * catalog. Native executables point to inert fixtures; no host account,
 * Keychain, user sessions, external HTTP or model process is used. */
async function startPolicyGateHarness(
  engine: "claude" | "codex",
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>,
  options: Pick<BridgeOptions, "e2eEnabled" | "e2eReadinessTimeoutMs" | "e2eReadinessRetryDelayMs" | "e2eDiscoverSessions" | "onE2EPeerGenerationChanged" | "e2eSessionKeyPersistence" | "networkResourceBudget"> & { selfHosted?: boolean; signal?: AbortSignal },
) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-key-sync-"));
  fs.mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
  const homeSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
  const inert = path.join(home, "inert-cli");
  fs.writeFileSync(inert, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) vi.stubEnv(name, inert);
  const server = new WebSocketServer({ port: 0 });
  const sockets: WebSocket[] = [];
  const journal = gateMessageJournal(), messages = journal.messages;
  server.on("connection", socket => {
    sockets.push(socket);
    socket.on("message", raw => journal.record(JSON.parse(raw.toString())));
  });
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    expect(new URL(request.url).origin, "fixture attempted external HTTP").toBe(origin);
    return fetchImpl(request.url, { method: request.method, headers: request.headers,
      signal: request.signal, body: request.body ? await request.text() : undefined });
  });
  if (options.selfHosted) {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(home, "isolated-bridge-state"));
    vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", origin);
    vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "account-test");
  }
  let handle: BridgeHandle | undefined, cleanupPromise: Promise<void> | undefined;
  const cleanup = () => cleanupPromise ??= (async () => {
    handle?.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    homeSpy.mockRestore(); vi.unstubAllEnvs(); vi.unstubAllGlobals();
    fs.rmSync(home, { recursive: true, force: true });
  })();
  try {
    const { startBridge } = await import("../src/bridge.js");
    options.signal?.throwIfAborted();
    const identity = generateDeviceKeyPair();
    handle = startBridge({ url: origin.replace("http:", "ws:"), token: "synthetic-token", engine,
      bridgeId: `bridge-${engine}`, accountDeviceId: `bridge-${engine}`, home, snapshotIntervalMs: 60_000,
      e2eEnabled: options.e2eEnabled, e2ePolicyMigrated: true,
      e2eReadinessTimeoutMs: options.e2eReadinessTimeoutMs,
      e2eReadinessRetryDelayMs: options.e2eReadinessRetryDelayMs,
      e2eDiscoverSessions: options.e2eDiscoverSessions,
      onE2EPeerGenerationChanged: options.onE2EPeerGenerationChanged,
      e2eIdentityStore: { load: () => identity, save() {} },
      e2eSessionKeyPersistence: options.e2eSessionKeyPersistence ?? memorySessionKeyPersistence(),
      controlPlaneEnv: { NEXTING_CC_PROXY: "" },
      networkResourceBudget: options.networkResourceBudget ?? { tryAcquire: () => ({ release() {} }), close() {} },
      harnessSessionsDir: path.join(home, "synthetic-harness"), onLog() {},
      resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown",
        evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }),
    });
    return { handle, sockets, messages: () => messages,
      waitForMessage: journal.waitForMessage,
      helloCount: () => messages.filter(message => message.type === "cc_hello").length,
      cleanup,
    };
  } catch (error) { await cleanup(); throw error; }
}
const readinessSessions: SessionInfo[] = [{ sessionId: "synthetic", projectPath: "synthetic", cwd: "/synthetic",
  status: "idle", source: "claude_code", title: "synthetic title", summary: null,
  lastActiveAt: null, firstMessageAt: null, lastAgentMessageAt: null, recentMessages: [], totalMessages: 0 }];

it.each(["claude", "codex"] as const)("%s actual shared bridge receives a non-business sequence recovery after the key barrier", async engine => {
  const peer = await createIdentity();
  const harness = await startPolicyGateHarness(engine, async url => {
    if (url.endsWith("/e2e/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.endsWith("/device-keys") || url.endsWith("/session-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision: 2, peers: [{ deviceId: "web-peer", publicKey: peer.publicKey }] });
    throw new Error("unexpected synthetic HTTP");
  }, { selfHosted: true, e2eEnabled: true, e2eDiscoverSessions: async () => [] });
  const deadline = AbortSignal.timeout(8_000);
  try {
    await harness.waitForMessage("cc_hello", deadline);
    const hello = harness.messages().find(frame => frame.type === "cc_hello")!;
    expect(hello.sequenceRecovery).toBe(SEQUENCE_RECOVERY);
    expect(typeof hello.e2ePublicKey).toBe("string"); expect(typeof hello.e2eBridgeEpoch).toBe("string");
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    await harness.waitForMessage("e2e_policy_ack", deadline);
    let floor = 0;
    const browser = new BrowserSequenceRecovery({ accountScope: "account-test", engine: engine === "claude" ? "cc" : "codex",
      bridgeId: `bridge-${engine}`, sourceDeviceId: `bridge-${engine}`, senderDeviceId: "web-peer", bridgeEpoch: String(hello.e2eBridgeEpoch),
      peerRevision: 2, requestId: "synthetic-sequence-request" }, peer, String(hello.e2ePublicKey), () => true, async value => { floor = value; });
    harness.sockets[0]!.send(JSON.stringify(await browser.begin()));
    await harness.waitForMessage("selfhost_sequence_challenge", deadline);
    const confirm = await browser.receive(harness.messages().find(frame => frame.type === "selfhost_sequence_challenge"));
    harness.sockets[0]!.send(JSON.stringify(confirm));
    await harness.waitForMessage("selfhost_sequence_floor", deadline);
    await browser.receive(harness.messages().find(frame => frame.type === "selfhost_sequence_floor"));
    expect(browser.complete).toBe(true); expect(floor).toBe(1);
  } finally { await harness.cleanup(); }
}, 15_000);

it("selfhost cold catalog makes durable progress across the real four-dials-per-second readiness deadline", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-sync-real-budget-"));
  const network = createNetworkResourceBudget({ directory: root });
  const persistence = memorySessionKeyPersistence();
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const sessions = Array.from({ length: 80 }, (_, index) => ({ ...readinessSessions[0]!, sessionId: `paced-${String(index).padStart(3, "0")}` }));
  const uploads: string[] = [];
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error("bounded cold-sync regression deadline")), 40_000);
  let retries = 0;
  const milestones = gateMessageJournal();
  const harness = await startPolicyGateHarness("claude", async (url, init) => {
    if (url.endsWith("/e2e/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.endsWith("/device-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision: 2, peers: [peer] });
    if (url.endsWith("/session-keys")) {
      uploads.push(JSON.parse(String(init?.body)).sessionId);
      return Response.json({ ok: true });
    }
    throw new Error("unexpected synthetic HTTP");
  }, {
    selfHosted: true, e2eEnabled: true, networkResourceBudget: network,
    e2eSessionKeyPersistence: persistence, e2eDiscoverSessions: async () => sessions,
    // Observe the production 15s deadline and preserve its production retry delay.
    e2eReadinessRetryDelayMs: delay => { retries++; milestones.record({ type: "retry_scheduled" }); return delay; },
  });
  try {
    await harness.waitForMessage("cc_hello", deadline.signal);
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    await milestones.waitForMessage("retry_scheduled", deadline.signal);
    const pending = persistence.loadPeerSyncMetadata!("account-test", "cc")!.pending!;
    expect(uploads.length).toBeGreaterThan(0);
    expect(uploads.length).toBeLessThan(80);
    expect(pending.wrapReceipts.length, "a deadline must not discard every confirmed upload").toBeGreaterThan(0);
    const durablePrefix = pending.wrapReceipts.map(receipt => receipt.sessionId);
    expect(harness.messages().some(message => message.type === "e2e_policy_ack" || message.type === "cc_snapshot")).toBe(false);
    await harness.waitForMessage("e2e_policy_ack", deadline.signal);
    expect(new Set(uploads).size).toBe(80);
    for (const sessionId of durablePrefix) expect(uploads.filter(id => id === sessionId)).toHaveLength(1);
    expect(retries).toBeGreaterThanOrEqual(1);
    expect(persistence.loadPeerSyncMetadata!("account-test", "cc")!.pending).toBeNull();
  } finally {
    clearTimeout(timer); deadline.abort(); await harness.cleanup(); network.close(); fs.rmSync(root, { recursive: true, force: true });
  }
}, 45_000);

it("selfhost readiness cancellation retains a sub-checkpoint prefix but never the unconfirmed upload", async () => {
  const budget = observationBudget("readiness cancellation", 5_000), milestones = gateMessageJournal();
  const persistence = memorySessionKeyPersistence(), uploads: string[] = [];
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const ids = ["small-a", "small-b", "small-c"];
  let hold = true, retries = 0;
  const startup = startPolicyGateHarness("claude", async (url, init) => {
    if (url.endsWith("/e2e/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.endsWith("/device-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision: 2, peers: [peer] });
    if (url.endsWith("/session-keys")) {
      const id = JSON.parse(String(init?.body)).sessionId; uploads.push(id);
      if (hold && id === "small-c") await waitForFixtureAbort(init!.signal!);
      return Response.json({ ok: true });
    }
    throw new Error("unexpected synthetic HTTP");
  }, { selfHosted: true, signal: budget.signal, e2eEnabled: true, e2eSessionKeyPersistence: persistence,
    e2eReadinessTimeoutMs: 300, e2eReadinessRetryDelayMs: () => { retries++; milestones.record({ type: "retry_scheduled" }); return 60_000; },
    e2eDiscoverSessions: async () => ids.map(sessionId => ({ ...readinessSessions[0]!, sessionId })),
  });
  const cleanup = fixtureCleanup(startup, budget);
  try {
    const harness = await startup;
    budget.phase("hello");
    await harness.waitForMessage("cc_hello", budget.signal);
    expect(harness.helloCount()).toBe(1);
    const enable = () => harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    budget.phase("readiness cancellation retry");
    enable(); await milestones.waitForMessage("retry_scheduled", budget.signal);
    expect(retries).toBe(1);
    budget.phase("cancelled upload durability assertions");
    expect(uploads).toEqual(ids);
    const pending = persistence.loadPeerSyncMetadata!("account-test", "cc")!.pending!;
    expect(pending.wrapReceipts.map(receipt => receipt.sessionId)).toEqual(["small-a", "small-b"]);
    expect(Object.values(pending.sessions).some(session => session.complete)).toBe(false);
    expect(harness.messages().some(message => message.type === "e2e_policy_ack" || message.type === "cc_snapshot")).toBe(false);
    budget.phase("recovered policy ACK");
    hold = false; enable(); await harness.waitForMessage("e2e_policy_ack", budget.signal);
    expect(uploads).toEqual([...ids, "small-c"]);
  } finally { await cleanup(); }
});

it("selfhost recipient removal cannot adopt an old checkpoint tail or open the old generation", async () => {
  const budget = observationBudget("recipient removal", 5_000), milestones = gateMessageJournal();
  const persistence = memorySessionKeyPersistence();
  requireReceiptBatch(persistence);
  const record = vi.spyOn(persistence, "recordPeerSyncWraps");
  const oldPeer = { deviceId: "old-phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const newPeer = { deviceId: "new-phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const ids = Array.from({ length: 17 }, (_, index) => `revoked-${String(index).padStart(2, "0")}`);
  const uploads: Array<{ sessionId: string; peerRevision: number; keyRevision: number; keys: Array<{ deviceId: string }> }> = [];
  let revision = 2, generation = 0, generationThreshold: number | undefined, release!: () => void;
  const pendingUpload = new Promise<void>(resolve => { release = resolve; });
  const startup = startPolicyGateHarness("claude", async (url, init) => {
    if (url.endsWith("/e2e/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.endsWith("/device-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision, peers: [revision === 2 ? oldPeer : newPeer] });
    if (url.endsWith("/session-keys")) {
      const upload = JSON.parse(String(init?.body)); uploads.push(upload);
      if (upload.peerRevision === 2 && upload.sessionId === ids.at(-1)) { milestones.record({ type: "last_upload_started" }); await pendingUpload; }
      return Response.json({ ok: true });
    }
    throw new Error("unexpected synthetic HTTP");
  }, { selfHosted: true, signal: budget.signal, e2eEnabled: true, e2eSessionKeyPersistence: persistence,
    e2eDiscoverSessions: async () => ids.map(sessionId => ({ ...readinessSessions[0]!, sessionId })),
    onE2EPeerGenerationChanged: value => {
      generation = value;
      if (generationThreshold !== undefined && value > generationThreshold) milestones.record({ type: "generation_advanced" });
    },
  });
  const cleanup = fixtureCleanup(startup, budget, release);
  onTestFinished(() => record.mockRestore());
  try {
    const harness = await startup;
    budget.phase("hello");
    await harness.waitForMessage("cc_hello", budget.signal);
    expect(harness.helloCount()).toBe(1);
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    budget.phase("old generation last upload");
    await milestones.waitForMessage("last_upload_started", budget.signal);
    expect(persistence.loadPeerSyncMetadata!("account-test", "cc")!.pending!.wrapReceipts).toHaveLength(16);
    const previousGeneration = generation;
    generationThreshold = previousGeneration;
    revision = 3;
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_peer_keys_changed", revision: 3 }));
    budget.phase("replacement generation");
    await milestones.waitForMessage("generation_advanced", budget.signal);
    expect(generation).toBeGreaterThan(previousGeneration);
    release();
    budget.phase("replacement policy ACK");
    await harness.waitForMessage("e2e_policy_ack", budget.signal);
    const oldCheckpoints = record.mock.calls.filter(call => call[2] === 2);
    expect(oldCheckpoints).toHaveLength(1);
    expect(oldCheckpoints[0]![3]).toHaveLength(16);
    const latest = persistence.loadPeerSyncMetadata!("account-test", "cc")!;
    expect(latest.highWaterRevision).toBe(3);
    expect(latest.pending).toBeNull();
    expect(latest.wrapReceipts.every(receipt => receipt.deviceId === newPeer.deviceId)).toBe(true);
    for (const id of ids) expect(persistence.currentRevision("account-test", "cc", id)).toBe(2);
    expect(uploads.filter(upload => upload.peerRevision === 3).every(upload => upload.keys.every(key => key.deviceId === newPeer.deviceId))).toBe(true);
    expect(harness.messages().filter(message => message.type === "cc_snapshot").every(message => message.e2ePeerRevision === 3)).toBe(true);
  } finally { await cleanup(); record.mockRestore(); }
});

it("cold-sync startup aborted during module loading cleans up before starting the bridge", async () => {
  const previousHome = os.homedir(), budget = new AbortController();
  const directories = vi.spyOn(fs, "mkdtempSync");
  const fetch = vi.fn(async () => Response.json({}));
  const expired = new Error("synthetic fixture expired during startup");
  try {
    const startup = startPolicyGateHarness("codex", fetch, { signal: budget.signal });
    budget.abort(expired);
    await expect(startup).rejects.toBe(expired);
    expect(fetch).not.toHaveBeenCalled();
    expect(os.homedir()).toBe(previousHome);
    const roots = directories.mock.results.filter(result => result.type === "return").map(result => String(result.value));
    expect(roots).toHaveLength(1);
    expect(roots.every(root => !fs.existsSync(root))).toBe(true);
  } finally { directories.mockRestore(); }
});

it.each([3, 193])("selfhost cold %i uploads persist bounded trusted checkpoints before readiness", async count => {
  const budget = new AbortController();
  let phase = "fixture setup";
  // This case verifies transaction counts and the readiness barrier, not a
  // five-second latency contract. All phases share its existing 15s budget.
  const deadline = setTimeout(() => budget.abort(new Error(`cold ${count} key sync: 15s budget expired during ${phase}`)), 15_000);
  onTestFinished(() => { clearTimeout(deadline); budget.abort(new Error(`cold ${count} key sync test ended during ${phase}`)); });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-wrap-bridge-"));
  const profile = path.join(directory, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
  const security = controlledSecurity(directory);
  const p = createSelfHostedE2EStores("ai.nexting.selfhost.0123456789abcdef01234567.codex", profile, {
    platform: "darwin", securityCommand: security.command, securityCommandArgs: security.commandArgs,
  }).persistence;
  requireReceiptBatch(p);
  const sessions = Array.from({ length: count }, (_, i) => ({ ...readinessSessions[0]!, sessionId: `cold-${String(i).padStart(3, "0")}` }));
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const single = vi.spyOn(p, "recordPeerSyncWrap");
  const recordBatch = p.recordPeerSyncWraps!;
  const transactions: Array<{ locks: number; commits: number; security: number; writes: number }> = [];
  const batch = vi.spyOn(p, "recordPeerSyncWraps").mockImplementation((...args) => {
    const before = security.invocations().length;
    const rename = vi.spyOn(fs, "renameSync"), lock = vi.spyOn(fs, "openSync");
    try { recordBatch(...args); }
    finally {
      const calls = security.invocations().slice(before);
      transactions.push({ locks: lock.mock.calls.filter(([file]) => String(file).endsWith(".lock")).length,
        commits: rename.mock.calls.filter(([, target]) => target === path.join(profile, "e2e-session-catalog.sealed")).length,
        security: calls.length, writes: calls.filter(call => call.command[0] === "add-generic-password").length });
      rename.mockRestore(); lock.mockRestore();
    }
  });
  const uploads: string[] = [];
  const uploadMilestones = gateMessageJournal();
  let release!: () => void;
  const last = new Promise<void>(resolve => { release = resolve; });
  const startup = startPolicyGateHarness("codex", async (url, init) => {
    if (url.endsWith("/e2e/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.endsWith("/device-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision: 2, peers: [peer] });
    if (url.endsWith("/session-keys")) {
      const body = JSON.parse(String(init?.body)); uploads.push(body.sessionId);
      if (uploads.length === count) { uploadMilestones.record({ type: "last_upload_started" }); await last; }
      return Response.json({ ok: true });
    }
    throw new Error("unexpected synthetic HTTP");
  }, { selfHosted: true, signal: budget.signal, e2eEnabled: true, e2eSessionKeyPersistence: p, e2eDiscoverSessions: async () => sessions });
  const closeHarness = closeStartedFixture(startup);
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => cleanupPromise ??= (async () => {
    clearTimeout(deadline); budget.abort(new Error("cold key sync fixture closed")); release();
    try { await closeHarness(); }
    finally { single.mockRestore(); batch.mockRestore(); fs.rmSync(directory, { recursive: true, force: true }); }
  })();
  // A Vitest timeout does not cancel an awaited promise. Abort the wait and
  // dispose the fixture even when the runner, rather than an assertion, ends it.
  onTestFinished(cleanup);
  try {
    const harness = await startup;
    phase = "hello";
    await harness.waitForMessage("cc_hello", budget.signal);
    expect(harness.helloCount()).toBe(1);
    phase = "last upload";
    const lastUploadStarted = uploadMilestones.waitForMessage("last_upload_started", budget.signal);
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    await lastUploadStarted;
    expect(uploads).toEqual(sessions.map(s => s.sessionId));
    expect(harness.messages().some(m => m.type === "cc_snapshot" || m.type === "e2e_policy_ack")).toBe(false);
    const checkpointed = Math.floor((count - 1) / 16) * 16;
    expect(batch).toHaveBeenCalledTimes(checkpointed / 16);
    expect(p.loadPeerSyncMetadata!("account-test", "codex")!.pending!.wrapReceipts).toHaveLength(checkpointed);
    phase = "durable receipts and policy ACK";
    const acknowledged = harness.waitForMessage("e2e_policy_ack", budget.signal);
    release();
    await acknowledged;
    phase = "transaction assertions";
    expect(single).not.toHaveBeenCalled();
    expect(batch).toHaveBeenCalledTimes(Math.ceil(count / 16));
    expect(batch.mock.calls.flatMap(call => call[3].map(entry => entry.sessionId))).toEqual(sessions.map(session => session.sessionId));
    for (const call of batch.mock.calls) expect(call[3].length).toBeLessThanOrEqual(16);
    for (const transaction of transactions) {
      expect(transaction).toEqual({ locks: 1, commits: 1, security: expect.any(Number), writes: 2 });
      expect(transaction.security).toBeLessThanOrEqual(12);
    }
    expect(p.loadPeerSyncMetadata!("account-test", "codex")!.wrapReceipts).toHaveLength(count);
  } finally { await cleanup(); }
}, 15_000);

it.each(["http", "before-receipts", "after-receipts", "generation-commit"] as const)("selfhost %s failure keeps the gate shut and retries only uploads without durable receipts", async fault => {
  const budget = new AbortController();
  let phase = "fixture setup";
  const deadline = setTimeout(() => budget.abort(new Error(`selfhost ${fault}: 10s budget expired during ${phase}`)), 10_000);
  onTestFinished(() => { clearTimeout(deadline); budget.abort(new Error(`selfhost ${fault} test ended during ${phase}`)); });
  const p = memorySessionKeyPersistence(), scope = "account-test", peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  requireReceiptBatch(p);
  const ids = ["durable", "pending-a", "pending-b"];
  p.prepareSessions!(scope, "codex", ids.map(sessionId => ({ sessionId, minRevision: 1 })));
  p.beginPeerSyncGeneration!(scope, "codex", { revision: 2, peers: [peer] }, ids);
  p.recordPeerSyncWrap!(scope, "codex", 2, "durable", 1, [peer]);
  let first = true, retries = 0;
  const realBatch = p.recordPeerSyncWraps!, realCommit = p.commitPeerSyncGeneration!;
  const batch = vi.spyOn(p, "recordPeerSyncWraps").mockImplementation((...args) => {
    if (first && fault === "before-receipts") { first = false; throw new Error("synthetic receipt save failure"); }
    realBatch(...args);
    if (first && fault === "after-receipts") { first = false; throw new Error("synthetic durable receipt confirmation failure"); }
  });
  const commit = vi.spyOn(p, "commitPeerSyncGeneration").mockImplementation((...args) => {
    if (first && fault === "generation-commit") { first = false; throw new Error("synthetic generation commit failure"); }
    realCommit(...args);
  });
  const uploads: string[] = [];
  const milestones = gateMessageJournal();
  const startup = startPolicyGateHarness("codex", async (url, init) => {
    if (url.endsWith("/e2e/policy")) return Response.json({ accountScope: scope, enabled: true, revision: 1 });
    if (url.endsWith("/device-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision: 2, peers: [peer] });
    if (url.endsWith("/session-keys")) {
      const id = JSON.parse(String(init?.body)).sessionId; uploads.push(id);
      if (first && fault === "http" && id === "pending-b") { first = false; return new Response(null, { status: 503 }); }
      return Response.json({ ok: true });
    }
    throw new Error("unexpected synthetic HTTP");
  }, { selfHosted: true, signal: budget.signal, e2eEnabled: true, e2eSessionKeyPersistence: p,
    e2eDiscoverSessions: async () => ids.map(sessionId => ({ ...readinessSessions[0]!, sessionId })),
    e2eReadinessRetryDelayMs: () => { retries++; milestones.record({ type: "retry_scheduled" }); return 60_000; } });
  const closeHarness = closeStartedFixture(startup);
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => cleanupPromise ??= (async () => {
    clearTimeout(deadline); budget.abort(new Error(`selfhost ${fault} fixture closed during ${phase}`));
    try { await closeHarness(); }
    finally { batch.mockRestore(); commit.mockRestore(); }
  })();
  onTestFinished(cleanup);
  try {
    const harness = await startup;
    phase = "hello";
    await harness.waitForMessage("cc_hello", budget.signal);
    expect(harness.helloCount()).toBe(1);
    const enable = () => harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    phase = "failed synchronization retry";
    enable(); await milestones.waitForMessage("retry_scheduled", budget.signal);
    expect(retries).toBe(1);
    phase = "failure durability assertions";
    expect(uploads).toEqual(["pending-a", "pending-b"]);
    expect(harness.messages().some(m => m.type === "cc_snapshot" || m.type === "e2e_policy_ack")).toBe(false);
    const receiptsDurable = fault === "after-receipts" || fault === "generation-commit";
    const pending = p.loadPeerSyncMetadata!(scope, "codex")!.pending!;
    expect(pending.wrapReceipts).toHaveLength(receiptsDurable ? 3 : fault === "http" ? 2 : 1);
    if (fault !== "generation-commit") expect(Object.values(pending.sessions).every(s => !s.complete)).toBe(true);
    if (fault === "http") expect(batch.mock.calls[0]![3].map(entry => entry.sessionId)).toEqual(["pending-a"]);
    phase = "recovered policy ACK";
    enable(); await harness.waitForMessage("e2e_policy_ack", budget.signal);
    phase = "recovery durability assertions";
    expect(uploads).toEqual(receiptsDurable ? ["pending-a", "pending-b"] : fault === "http" ? ["pending-a", "pending-b", "pending-b"] : ["pending-a", "pending-b", "pending-a", "pending-b"]);
    expect(p.loadPeerSyncMetadata!(scope, "codex")!.pending).toBeNull();
  } finally { await cleanup(); }
}, 10_000);

it.each(["claude", "codex"] as const)("%s cold catalog waits for every new-peer key before snapshot and queued events", async engine => {
  const budget = observationBudget(`${engine} cold catalog`, 15_000), milestones = gateMessageJournal();
  const peer = generateDeviceKeyPair();
  const sessions = Array.from({ length: 192 }, (_, index) => ({ ...readinessSessions[0]!,
    sessionId: `batch-${String(index).padStart(3, "0")}` }));
  let releaseDiscovery!: () => void;
  const discoveryHeld = new Promise<void>(resolve => { releaseDiscovery = resolve; });
  let releaseLastWrap!: () => void;
  const lastWrapHeld = new Promise<void>(resolve => { releaseLastWrap = resolve; });
  let discoveries = 0, directoryRevision = 1, observedGeneration = 0, generationThreshold: number | undefined;
  const completed = new Set<string>();
  const enginePath = engine === "codex" ? "codex" : "cc";
  const startup = startPolicyGateHarness(engine, async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/v1/e2e/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.endsWith(`/api/v1/${enginePath}/device-keys`)) return Response.json({ ok: true });
    if (url.includes(`/api/v1/${enginePath}/peer-keys`)) return Response.json({ revision: directoryRevision,
      peers: directoryRevision === 1 ? [] : [{ deviceId: "new-phone", publicKey: peer.publicKeyB64 }] });
    if (url.endsWith(`/api/v1/${enginePath}/session-keys`)) {
      const body = JSON.parse(String(init?.body)) as { sessionId: string; peerRevision: number };
      expect(body.peerRevision).toBe(2);
      if (body.sessionId === sessions.at(-1)!.sessionId) { milestones.record({ type: "last_wrap_started" }); await lastWrapHeld; }
      completed.add(body.sessionId);
      return Response.json({ ok: true });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }, {
    selfHosted: true, signal: budget.signal, e2eEnabled: true, e2eReadinessTimeoutMs: 10_000,
    e2eDiscoverSessions: async () => { discoveries++; milestones.record({ type: "discovery_started" }); await discoveryHeld; return sessions; },
    onE2EPeerGenerationChanged: generation => {
      observedGeneration = generation;
      if (generationThreshold !== undefined && generation > generationThreshold) milestones.record({ type: "generation_advanced" });
    },
  });
  const cleanup = fixtureCleanup(startup, budget, () => { releaseDiscovery(); releaseLastWrap(); });
  try {
    const harness = await startup;
    budget.phase("hello");
    await harness.waitForMessage("cc_hello", budget.signal);
    expect(harness.helloCount()).toBe(1);
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    budget.phase("discovery");
    await milestones.waitForMessage("discovery_started", budget.signal);
    expect(discoveries).toBe(1);
    harness.handle.send({ type: "cc_event", kind: "term_turn", sessionId: sessions[0]!.sessionId, payload: { running: true } });
    const previousGeneration = observedGeneration;
    generationThreshold = previousGeneration;
    directoryRevision = 2;
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_peer_keys_changed", revision: 2 }));
    budget.phase("replacement generation");
    await milestones.waitForMessage("generation_advanced", budget.signal);
    expect(observedGeneration).toBeGreaterThan(previousGeneration);
    releaseDiscovery();
    budget.phase("last key wrap");
    await milestones.waitForMessage("last_wrap_started", budget.signal);
    expect(completed.size).toBe(191);
    expect(harness.messages().some(message => ["cc_snapshot", "cc_event", "e2e_policy_ack"].includes(message.type ?? ""))).toBe(false);
    releaseLastWrap();
    budget.phase("queued business event");
    await harness.waitForMessage("cc_event", budget.signal);
    expect(completed.size).toBe(192);
    const delivered = harness.messages().filter(message => ["cc_snapshot", "cc_event", "e2e_policy_ack"].includes(message.type ?? ""));
    expect(delivered.map(message => message.type)).toEqual(["cc_snapshot", "e2e_policy_ack", "cc_event"]);
    expect(delivered[0]!.sessions).toHaveLength(192);
    expect(delivered[0]!.e2ePeerRevision).toBe(2);
    expect(delivered[2]!.e2ePeerRevision).toBe(2);
  } finally { await cleanup(); }
}, 15_000);

it.each(["official", "batch", "fallback"] as const)("one canonical session preserves completion and receipt behavior for %s", async mode => {
  const budget = observationBudget(`${mode} canonical session`, 10_000);
  const selfHosted = mode !== "official";
  const persistence = memorySessionKeyPersistence();
  if (mode === "fallback") delete persistence.recordPeerSyncWraps;
  const peer = { deviceId: "phone", publicKey: generateDeviceKeyPair().publicKeyB64 };
  const oldIds = Array.from({ length: 192 }, (_, index) => `existing-${index}`);
  const scope = "account-test";
  persistence.prepareSessions!(scope, "codex", oldIds.map(sessionId => ({ sessionId, minRevision: 1 })));
  persistence.beginPeerSyncGeneration!(scope, "codex", { revision: 2, peers: [peer] }, oldIds);
  for (const sessionId of oldIds) {
    persistence.recordPeerSyncWrap!(scope, "codex", 2, sessionId, 1, [peer]);
    persistence.completePeerSyncSession!(scope, "codex", 2, sessionId);
  }
  persistence.commitPeerSyncGeneration!(scope, "codex", 2);
  const completeOne = vi.spyOn(persistence, "completePeerSyncSession");
  const completeBatch = vi.spyOn(persistence, "completePeerSyncSessions");
  const recordOne = vi.spyOn(persistence, "recordPeerSyncWrap");
  const recordBatch = persistence.recordPeerSyncWraps ? vi.spyOn(persistence, "recordPeerSyncWraps") : null;
  const uploads: string[] = [];
  const startup = startPolicyGateHarness("codex", async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/v1/e2e/policy")) return Response.json({ accountScope: scope, enabled: true, revision: 1 });
    if (url.endsWith("/device-keys")) return Response.json({ ok: true });
    if (url.includes("/peer-keys")) return Response.json({ revision: 2, peers: [peer] });
    if (url.endsWith("/session-keys")) { uploads.push(JSON.parse(String(init?.body)).sessionId); return Response.json({ ok: true }); }
    throw new Error(`unexpected fetch: ${url}`);
  }, { selfHosted, signal: budget.signal, e2eEnabled: true, e2eSessionKeyPersistence: persistence,
    e2eDiscoverSessions: async () => [{ ...readinessSessions[0]!, sessionId: "canonical-new" }] });
  const cleanup = fixtureCleanup(startup, budget);
  try {
    const harness = await startup;
    budget.phase("hello");
    await harness.waitForMessage("cc_hello", budget.signal);
    expect(harness.helloCount()).toBe(1);
    harness.sockets[0]!.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 }));
    budget.phase("policy ACK");
    await harness.waitForMessage("e2e_policy_ack", budget.signal);
    expect(uploads).toEqual(["canonical-new"]);
    expect(completeOne).toHaveBeenCalledTimes(selfHosted ? 0 : 193);
    expect(completeBatch).toHaveBeenCalledTimes(selfHosted ? 1 : 0);
    expect(recordOne).toHaveBeenCalledTimes(mode === "batch" ? 0 : 1);
    if (recordBatch) expect(recordBatch).toHaveBeenCalledTimes(mode === "batch" ? 1 : 0);
    if (selfHosted) expect(completeBatch).toHaveBeenCalledWith(scope, "codex", 2, [...oldIds, "canonical-new"].sort());
    expect(persistence.loadPeerSyncMetadata!(scope, "codex")?.pending).toBeNull();
  } finally { await cleanup(); }
}, 10_000);
