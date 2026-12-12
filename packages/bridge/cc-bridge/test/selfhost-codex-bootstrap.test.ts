import { afterEach, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAttachManager } from "../src/attach-manager.js";
import { createCodexAdapter } from "../src/engine/codex-adapter.js";
import type { ChildLike } from "../src/session-runner.js";
import { EnvelopeCodec, outboundProtectionSessionIds } from "../src/e2e/codec.js";
import { generateCEK, generateDeviceKeyPair, wrapCEK } from "../src/e2e/crypto.js";
import { SessionKeyStore, memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import { E2E_LIVE_SESSION_KEY_LIMIT, floorKey, memorySessionRevisionFloors, selectDormantSessionKeys } from "../src/e2e/session-key-pruning.js";
import { BrowserCodec, createIdentity, unwrap, wrap, type Frame } from "../../../../apps/web/src/crypto.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); vi.unstubAllEnvs(); });

function store() {
  const identity = generateDeviceKeyPair();
  const persistence = memorySessionKeyPersistence();
  const identityStore = { load: () => identity, save() {} };
  const open = () => new SessionKeyStore(identityStore, { persistence, accountScope: "bootstrap-fixture", engine: "codex" });
  return { identity, persistence, open, keys: open() };
}

/** Real Codex protocol translation and native creation routing. The injected
 * child is an EventEmitter; no CLI, account, model, network or Keychain is used. */
async function creation(retainSource: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-codex-bootstrap-"));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.join(root, process.platform === "win32" ? "codex.cmd" : "codex");
  if (process.platform === "win32") {
    // Mirror the npm shim layout accepted by the Windows launcher.
    const bin = path.join(root, "node_modules", "@openai", "codex", "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "codex.js"), "process.exit(93);\n");
    fs.writeFileSync(cli, '@echo off\r\nnode "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  } else fs.writeFileSync(cli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  vi.stubEnv("NEXTING_CODEX_BIN", cli);
  const state = store();
  const browserIdentity = await createIdentity();
  const provisional = "bootstrap-provisional", canonical = "10000000-0000-4000-8000-000000000001", intent = "bootstrap-intent";
  const initialKey = crypto.getRandomValues(new Uint8Array(32));
  let sequence = 0;
  // Match the creating Web client's cached revision-1 key: publication must
  // never replace its bytes while retaining the same (session, revision).
  const browser = new BrowserCodec(async (sessionId, revision) => {
    expect(sessionId).toBe(provisional); expect(revision).toBe(1); return initialKey;
  }, "web-fixture", async () => ++sequence);
  const native = new EnvelopeCodec(state.keys, () => true, "bridge-fixture", "epoch-fixture");
  const input = await browser.encrypt({ type: "cc_create_turn", provisionalSessionId: provisional, intentId: intent,
    cwd: root, content: "synthetic first turn", preferredMachineId: "bridge-fixture", e2eBootstrapVersion: 1, keyEpoch: 1,
    wrappedCek: await wrap(initialKey, state.identity.publicKeyB64, provisional),
  }, "epoch-fixture", 1, 1);
  state.keys.acceptWrapped(provisional, String(input.wrappedCek), 1);
  native.assertInboundBridgeEpoch(input);
  const request = native.decryptInbound(input);
  const stdout = new EventEmitter();
  const writes: Frame[] = [];
  let spawned = 0;
  const child = { stdin: { write: (line: string) => writes.push(JSON.parse(line)) }, stdout,
    on() {}, kill() {} } as unknown as ChildLike;
  const queued: Frame[] = [];
  const manager = createAttachManager({ engine: "codex", spawn: () => { spawned++; return child; },
    adapterFactory: () => createCodexAdapter(), send: frame => queued.push(frame as Frame),
    onSessionRekey: (from, to) => { state.keys.rekey(from, to, { retainSource }); },
    runtimeRouteEvidence: () => ({ runtimeKind: "managed", runtimeId: "synthetic-runtime", executionLeaseId: "synthetic-lease", connectionEpoch: 1 }),
    sessionCreationRequiresReadyAck: true,
  });
  cleanups.push(() => manager.stopAll());
  manager.handle(request);
  const reply = (frame: Frame) => stdout.emit("data", Buffer.from(JSON.stringify(frame) + "\n"));
  const initialize = writes.find(frame => frame.method === "initialize")!;
  expect(initialize).toBeDefined();
  // Codex records clientInfo.name as the thread's originator; it must not be the official bridge's name.
  expect((initialize.params as { clientInfo: { name: string } }).clientInfo.name).toBe("nexting-agent-control-codex");
  reply({ id: initialize.id, result: { userAgent: "codex/synthetic" } });
  const start = writes.find(frame => frame.method === "thread/start")!;
  expect(start).toBeDefined();
  reply({ id: start.id, result: { thread: { id: canonical, cwd: root } } });
  await Promise.resolve(); await Promise.resolve();
  reply({ method: "turn/started", params: { threadId: canonical, turn: { id: "native-turn" }, requestId: intent } });
  expect(spawned).toBe(1);
  expect(writes.filter(frame => frame.method === "turn/start")).toHaveLength(1);
  expect(queued.some(frame => frame.kind === "system_init" && frame.sessionId === provisional)).toBe(true);
  expect(queued.find(frame => frame.kind === "create_turn_receipt")).toMatchObject({ sessionId: provisional,
    payload: { ok: true, canonicalSessionId: canonical, intentId: intent } });
  // The HTTP publisher has deliberately not completed before native adoption
  // and receipt generation. This is the real peer-gate queue's delayed state.
  const published = new Map<string, string>();
  for (const sessionId of [provisional, canonical]) {
    state.keys.cekFor(sessionId);
    published.set(sessionId, wrapCEK(state.keys.cekForRevision(sessionId, 1)!, browserIdentity.publicKey, sessionId));
  }
  const wire = queued.filter(frame => frame.sessionId === provisional && ["system_init", "create_turn_receipt"].includes(String(frame.kind)))
    .map(frame => native.encryptOutbound({ ...frame, e2ePeerRevision: 1 }) as Frame);
  return { ...state, browser, browserIdentity, initialKey, provisional, canonical, wire, published, queued };
}

test("delayed key publication preserves the creator's CEK across native Codex adoption and receipt", async () => {
  const f = await creation(true);
  const opened = [];
  for (const frame of f.wire) opened.push(await f.browser.decrypt(frame, "bridge-fixture", "epoch-fixture"));
  expect(opened.find(frame => frame.kind === "create_turn_receipt")).toMatchObject({ payload: { ok: true, canonicalSessionId: f.canonical } });
  expect(f.open().cekForRevision(f.provisional, 1)).toEqual(Buffer.from(f.initialKey));
  expect(f.open().cekForRevision(f.canonical, 1)).toEqual(Buffer.from(f.initialKey));
  // A new reader has no bootstrap cache and can authenticate the same receipt
  // from the independently wrapped directory key after reconnect.
  const reader = new BrowserCodec(async sessionId => unwrap(f.published.get(sessionId)!, f.browserIdentity, sessionId), "fresh-web", async () => 1);
  for (const frame of f.wire) await expect(reader.decrypt(frame, "bridge-fixture", "epoch-fixture")).resolves.toHaveProperty("type", "cc_event");
});

test("legacy move semantics demonstrate why a regenerated revision cannot decrypt the queued bootstrap receipt", async () => {
  const f = await creation(false);
  expect(f.keys.cekForRevision(f.canonical, 1)).toEqual(Buffer.from(f.initialKey));
  expect(f.keys.cekForRevision(f.provisional, 1)).not.toEqual(Buffer.from(f.initialKey));
  await expect(f.browser.decrypt(f.wire[0], "bridge-fixture", "epoch-fixture")).rejects.toThrow();
});

test("retained provisional CEKs remain protected only while queued, then existing bounded pruning preserves their revision floor", async () => {
  const f = await creation(true);
  expect(E2E_LIVE_SESSION_KEY_LIMIT).toBe(4000);
  // Exercise the same configurable bound with a small catalog; no thousands
  // of setup writes compete with the full suite's event-loop timing checks.
  const limit = 3;
  for (let index = 0; index < limit; index++) f.keys.setCek(`dormant-${index}`, Buffer.alloc(32, 7), 1);
  const persisted = () => f.persistence.listSessionIds!("bootstrap-fixture", "codex");
  const pending = f.queued.filter(frame => frame.sessionId === f.provisional);
  const keep = new Set([f.canonical, ...pending.flatMap(outboundProtectionSessionIds)]);
  const dormant = selectDormantSessionKeys(persisted(), keep, limit);
  expect(dormant).not.toContain(f.provisional);
  expect(dormant).toHaveLength(limit);
  const floors = memorySessionRevisionFloors();
  const prune = (ids: string[]) => {
    floors.setMany(ids.map(sessionId => [floorKey("bootstrap-fixture", "codex", sessionId), f.keys.currentRevision(sessionId)]));
    f.keys.discardSessions(ids);
  };
  prune(dormant);
  expect(f.keys.cekForRevision(f.provisional, 1)).toEqual(Buffer.from(f.initialKey));
  // Once transport queues and the bounded retry window have drained, the old
  // id has no immortal alias exemption when the normal catalog limit is hit.
  pending.length = 0;
  for (let index = 0; index < limit; index++) f.keys.setCek(`later-${index}`, Buffer.alloc(32, 8), 1);
  const settledDormant = selectDormantSessionKeys(persisted(), new Set([f.canonical, ...pending.flatMap(outboundProtectionSessionIds)]), limit);
  expect(settledDormant).toContain(f.provisional);
  prune(settledDormant);
  expect(persisted()).toEqual([f.canonical]);
  const floor = floors.get(floorKey("bootstrap-fixture", "codex", f.provisional));
  expect(floor).toBe(1);
  f.keys.setCek(f.provisional, generateCEK(), floor + 1);
  expect(f.keys.currentRevision(f.provisional)).toBe(2);
  expect(f.keys.cekForRevision(f.provisional, 1)).toBeNull();
  expect(f.keys.cekForRevision(f.canonical, 1)).toEqual(Buffer.from(f.initialKey));
  expect(f.keys.publicKeyB64()).toBe(f.identity.publicKeyB64);
});

test("default rekey still moves the source and preserves existing canonical keys", () => {
  const f = store(); const original = Buffer.from(f.keys.cekFor("draft"));
  expect(f.keys.rekey("draft", "canonical")).toBe(true);
  expect(f.keys.currentRevision("draft")).toBe(0);
  expect(f.keys.cekForRevision("canonical", 1)).toEqual(original);
  const other = Buffer.from(f.keys.cekFor("other-draft"));
  expect(f.keys.rekey("other-draft", "canonical", { retainSource: true })).toBe(false);
  expect(f.keys.cekForRevision("canonical", 1)).toEqual(original);
  expect(f.keys.cekForRevision("other-draft", 1)).toEqual(other);
});

test.each([undefined, false, true])("system_init readiness metadata %s authenticates in both native and browser decoders", async ready => {
  const f = store(); const key = f.keys.cekFor("session");
  const codec = new EnvelopeCodec(f.keys, () => true, "bridge", "epoch");
  const frame = { type: "cc_event", kind: "system_init", sessionId: "session", e2ePeerRevision: 1,
    payload: { session_id: "native", cwd: "/synthetic", ...(ready === undefined ? {} : { e2eKeyReadyExpected: ready }) } };
  const wire = codec.encryptOutbound(frame) as Frame;
  expect(codec.decryptOutbound(wire)).toMatchObject(frame);
  const browser = new BrowserCodec(async () => key, "browser", async () => 1);
  expect(await browser.decrypt(wire, "bridge", "epoch")).toMatchObject(frame);
  await expect(new BrowserCodec(async () => key, "browser", async () => 1).decrypt({ ...wire,
    payload: { ...(wire.payload as object), e2eKeyReadyExpected: ready !== true },
  }, "bridge", "epoch")).rejects.toThrow();
});

test.each([null, "true", 1, {}, []])("system_init rejects nonboolean readiness metadata %j", invalid => {
  const f = store(); f.keys.cekFor("session");
  const codec = new EnvelopeCodec(f.keys, () => true, "bridge", "epoch");
  expect(() => codec.encryptOutbound({ type: "cc_event", kind: "system_init", sessionId: "session", e2ePeerRevision: 1,
    payload: { session_id: "native", e2eKeyReadyExpected: invalid } })).toThrow("metadata schema");
});

test("system_init still rejects additional unclassified payloads", () => {
  const f = store(); f.keys.cekFor("session");
  expect(() => new EnvelopeCodec(f.keys, () => true, "bridge", "epoch").encryptOutbound({ type: "cc_event", kind: "system_init", sessionId: "session", e2ePeerRevision: 1,
    payload: { session_id: "native", e2eKeyReadyExpected: true, arbitrarySensitiveData: "never publish" } })).toThrow("unclassified sensitive frame");
});

test.each([undefined, "desktop", "managed"])("create receipt runtime kind %s authenticates without relaxing its route schema", async runtimeKind => {
  const f = store(); const key = f.keys.cekFor("draft");
  const codec = new EnvelopeCodec(f.keys, () => true, "bridge", "epoch");
  const frame = { type: "cc_event", kind: "create_turn_receipt", sessionId: "draft", e2ePeerRevision: 1,
    payload: { intentId: "intent", ok: true, canonicalSessionId: "native", routeEvidence: {
      runtimeId: "runtime", executionLeaseId: "lease", connectionEpoch: 1, ...(runtimeKind === undefined ? {} : { runtimeKind }),
    } } };
  const wire = codec.encryptOutbound(frame) as Frame;
  expect(codec.decryptOutbound(wire)).toMatchObject(frame);
  expect(await new BrowserCodec(async () => key, "web", async () => 1).decrypt(wire, "bridge", "epoch")).toMatchObject(frame);
});

test.each([null, "hosted", "", true, 1, {}, []])("create receipt rejects invalid route runtime kind %j", runtimeKind => {
  const f = store(); f.keys.cekFor("draft");
  expect(() => new EnvelopeCodec(f.keys, () => true, "bridge", "epoch").encryptOutbound({ type: "cc_event", kind: "create_turn_receipt", sessionId: "draft", e2ePeerRevision: 1,
    payload: { intentId: "intent", ok: true, routeEvidence: { runtimeKind } } })).toThrow("metadata schema");
});

test("create receipt still rejects unknown route fields", () => {
  const f = store(); f.keys.cekFor("draft");
  expect(() => new EnvelopeCodec(f.keys, () => true, "bridge", "epoch").encryptOutbound({ type: "cc_event", kind: "create_turn_receipt", sessionId: "draft", e2ePeerRevision: 1,
    payload: { intentId: "intent", ok: true, routeEvidence: { runtimeKind: "managed", arbitrarySensitiveData: "never publish" } } })).toThrow("unclassified sensitive frame");
});
