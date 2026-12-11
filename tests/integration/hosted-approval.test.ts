// Hosted relay: the computer, not the relay, decides which phones receive
// session keys and may open sessions. A relay operator that grants a phone of
// its own (and lists its key in peer-keys) gets nothing: the real CC bridge
// wraps only for the phone that proved the pairing code's secret, refuses a
// session key from the other phone, keeps that decision across a restart,
// and stops wrapping for a phone revoked on the computer even if the relay
// keeps listing it. No installed runtime, credential store, model process or
// external network is touched.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import * as identity from "../../packages/relay/src/identity.js";
import { createHostedRelayService } from "../../packages/relay/src/hosted/service.js";
import { MemoryBackend } from "../../packages/relay/src/hosted/store.js";
import { BRIDGE_PATHS } from "../../packages/relay/src/protocol.js";
import { createIdentity, pairingMac, wrap } from "../../apps/web/src/crypto.js";
import { PAIRING_ID_INFO, PHONE_APPROVAL_INFO, PHONE_BOOTSTRAP_INFO } from "../../apps/web/src/client.js";
// @ts-expect-error plain ESM launcher module without type declarations
import { connectHosted, hostedPaths, newPairingSecret, processApprovals, revokePhone } from "../../deploy/hosted.mjs";
const require = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = require("ws") as typeof import("../../packages/relay/node_modules/@types/ws/index.js");

test("hosted: bridges wrap and accept keys only for phones this computer approved", { timeout: 90_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-hosted-approval-"));
  const home = path.join(root, "home");
  const bucket = path.join(home, ".claude", "projects", "-synthetic-project"); await mkdir(bucket, { recursive: true });
  const cwd = path.join(root, "synthetic-project"); await mkdir(cwd);
  const session = async (sessionId: string) => writeFile(path.join(bucket, `${sessionId}.jsonl`), [
    { type: "user", sessionId, cwd, timestamp: "2026-11-30T00:00:00.000Z", message: { role: "user", content: "synthetic question" } },
    { type: "assistant", sessionId, cwd, timestamp: "2026-11-30T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "synthetic answer" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const first = "30000000-0000-4000-8000-000000000001", second = "30000000-0000-4000-8000-000000000002", third = "30000000-0000-4000-8000-000000000003";
  await session(first);
  const computerHome = path.join(root, "computer");
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const bin = path.join(root, "bin"); await mkdir(bin);
  await writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 });
  const inertCli = path.join(bin, "inert-cli"); await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;

  const service = await createHostedRelayService({ publicUrl: "http://127.0.0.1:0", backend: new MemoryBackend(), log: () => undefined });
  const origin = await service.listen(0);
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  t.after(async () => {
    handle?.stop(); for (const socket of sockets) socket.terminate(); await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const { owner } = await connectHosted({ origin, home: computerHome, identity });
  const computerId: string = owner.computerId;
  const admin = { authorization: `Bearer ${owner.adminToken}`, "content-type": "application/json" };
  const post = async (route: string, token: string, body: unknown) => (await fetch(origin + route, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) })).status;

  // The legitimate phone: scans a code (invite + secret) and proves its key.
  const secret: string = await newPairingSecret(computerHome);
  const invitation = await (await fetch(origin + "/selfhost/invitations", { method: "POST", headers: admin, body: JSON.stringify({ label: "Phone", engines: ["cc"] }) })).json() as { url: string };
  const phone = await (await fetch(origin + "/selfhost/invitations/redeem", { method: "POST", headers: { authorization: `Bearer ${invitation.url.split("#invite=")[1]}` } })).json() as { token: string; deviceId: string; bridges: { cc: string } };
  const phoneKey = await createIdentity();
  const pairingId = (await pairingMac(secret, PAIRING_ID_INFO, "")).slice(0, 22);
  assert.equal(await post("/api/v1/cc/device-approval", phone.token, { deviceId: phone.deviceId, publicKey: phoneKey.publicKey, pairingId,
    proof: await pairingMac(secret, PHONE_APPROVAL_INFO, JSON.stringify(["nac-phone-approval-v1", computerId, phone.deviceId, "cc", phoneKey.publicKey])) }), 202);
  assert.equal(await post("/api/v1/cc/device-keys", phone.token, { deviceId: phone.deviceId, deviceKind: "phone", publicKey: phoneKey.publicKey }), 200);

  // The relay operator adds a phone of its own (an ordinary grant) and lists
  // its key; it asks for approval without the secret.
  const intruder = await (await fetch(origin + "/selfhost/pair", { method: "POST", headers: admin, body: JSON.stringify({ label: "Not yours", engines: ["cc"] }) })).json() as { token: string; deviceId: string };
  const intruderKey = await createIdentity();
  assert.equal(await post("/api/v1/cc/device-keys", intruder.token, { deviceId: intruder.deviceId, deviceKind: "phone", publicKey: intruderKey.publicKey }), 200);
  const guessed = "A".repeat(43);
  assert.equal(await post("/api/v1/cc/device-approval", intruder.token, { deviceId: intruder.deviceId, publicKey: intruderKey.publicKey, pairingId,
    proof: await pairingMac(guessed, PHONE_APPROVAL_INFO, JSON.stringify(["nac-phone-approval-v1", computerId, intruder.deviceId, "cc", intruderKey.publicKey])) }), 202);

  const counts = await processApprovals({ origin, owner, home: computerHome });
  assert.deepEqual(counts, { approved: 1, rejected: 1 });
  process.env.NEXTING_SELF_HOSTED_APPROVED_PHONES = hostedPaths(computerHome).approved;

  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  configureSelfHostedEnvironment({ ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope }, profile, process.env);
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  const bridgeIdentity = generateDeviceKeyPair();
  const persistence = memorySessionKeyPersistence();
  const logs: string[] = [];
  const start = () => startBridge({ url: origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, token: owner.bridges.cc.token,
    bridgeId: owner.bridges.cc.bridgeId, accountDeviceId: owner.bridges.cc.accountDeviceId, home, engine: "claude",
    endpoints: [origin.replace("http:", "ws:") + BRIDGE_PATHS.cc], fallbackIps: [],
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 100,
    e2eEnabled: true, e2eIdentityStore: { load: () => bridgeIdentity, save() {} }, e2eSessionKeyPersistence: persistence,
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
  });
  handle = start();
  const tenant = (await service.tenant(computerId))!;
  const recipients = (sessionId: string): string[] => {
    const entry = tenant.store.value.sessionKeys.cc[sessionId];
    return entry ? [...new Set(Object.values(entry.revisions).flatMap(revision => Object.keys(revision.keys)))].sort() : [];
  };
  const until = async (condition: () => boolean, label: string, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!condition()) {
      if (Date.now() >= deadline) assert.fail(`${label}: ${logs.filter(line => /fail|error|unapproved/i.test(line)).slice(-5).join(" | ")}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  await until(() => recipients(first).length > 0, "first session wrapped");
  assert.deepEqual(recipients(first), [phone.deviceId], "only the approved phone receives the session key");
  assert.ok(logs.some(line => /selfhost_unapproved_phones_ignored engine=cc count=1/.test(line)), "the listed intruder is ignored and counted");
  assert.equal(logs.some(line => line.includes(intruder.deviceId)), false, "never named in logs");

  // A session key offered by the intruder (atomic create) is refused; the
  // same offer from the approved phone, with its MAC, is accepted.
  const watch = async (token: string) => {
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(ws);
    const frames: Record<string, any>[] = [];
    ws.on("message", raw => frames.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    ws.send(JSON.stringify({ type: "selfhost_auth", token, engine: "cc", bridgeId: owner.bridges.cc.bridgeId }));
    await until(() => frames.some(frame => frame.type === "cc_hello") && frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready" || frame.type === "selfhost_ready" && frame.status === "ready"), "phone sees the computer");
    return { ws, frames };
  };
  const bootstrap = async (who: { token: string; deviceId: string }, mac: (wrappedCek: string, sessionId: string) => Promise<string | undefined>) => {
    const { ws, frames } = await watch(who.token);
    const ready = frames.find(frame => frame.type === "selfhost_ready")!;
    const hello = frames.findLast(frame => frame.type === "cc_hello")!;
    const sessionId = crypto.randomUUID();
    const bridgeKey = tenant.store.value.deviceKeys.cc[owner.bridges.cc.bridgeId]!.publicKey;
    const wrappedCek = await wrap(crypto.getRandomValues(new Uint8Array(32)), bridgeKey, sessionId);
    const auth = await mac(wrappedCek, sessionId);
    ws.send(JSON.stringify({ type: "selfhost_send", epoch: ready.epoch, operationId: crypto.randomUUID(), frame: {
      type: "cc_create_turn", provisionalSessionId: sessionId, intentId: sessionId, cwd: "e2e:v1:opaque", content: "e2e:v1:opaque",
      preferredMachineId: owner.bridges.cc.bridgeId, e2eBootstrapVersion: 1, keyEpoch: 1, wrappedCek, ...(auth ? { e2eBootstrapAuth: auth } : {}),
      e2eAadVersion: 2, e2eKeyRevision: 1, e2ePeerRevision: tenant.store.value.peerRevisions.cc, e2eSenderDeviceId: who.deviceId,
      e2eFrameId: crypto.randomUUID(), e2eSequence: 1, e2eFrameProof: "e2e:v1:opaque", e2eBridgeEpoch: hello.e2eBridgeEpoch } }));
    await until(() => frames.some(frame => frame.type === "selfhost_forwarded" || frame.type === "selfhost_error"), "relay routed the bootstrap");
    assert.ok(frames.some(frame => frame.type === "selfhost_forwarded"), JSON.stringify(frames.filter(frame => frame.type === "selfhost_error")));
    await new Promise(resolve => setTimeout(resolve, 400));
    ws.close();
  };
  const refusals = () => logs.filter(line => line.includes("invalid atomic-create key bootstrap")).length;
  await bootstrap(intruder, async () => undefined);
  await until(() => refusals() === 1, "intruder bootstrap refused");
  await bootstrap(intruder, async (wrappedCek, sessionId) => pairingMac(guessed, PHONE_BOOTSTRAP_INFO, JSON.stringify(["nac-phone-bootstrap-v1", computerId, "cc", intruder.deviceId, sessionId, 1, wrappedCek])));
  await until(() => refusals() === 2, "intruder bootstrap with a guessed secret refused");
  // The intruder claiming the approved phone's identity still lacks the secret.
  await bootstrap({ token: intruder.token, deviceId: intruder.deviceId }, async () => "x".repeat(43));
  await until(() => refusals() === 3, "forged MAC refused");
  await bootstrap(phone, async (wrappedCek, sessionId) => pairingMac(secret, PHONE_BOOTSTRAP_INFO, JSON.stringify(["nac-phone-bootstrap-v1", computerId, "cc", phone.deviceId, sessionId, 1, wrappedCek])));
  assert.equal(refusals(), 3, "the approved phone's session key is accepted");

  // The computer restarts: approvals are local state and still apply.
  handle.stop(); handle = undefined;
  await new Promise(resolve => setTimeout(resolve, 300));
  handle = start();
  await session(second);
  await until(() => recipients(second).length > 0, "second session wrapped after restart");
  assert.deepEqual(recipients(second), [phone.deviceId]);

  // Revoked on the computer while the relay keeps listing the phone (the
  // relay ignores the revocation): new sessions are wrapped for nobody.
  const revoked = await revokePhone({ origin, owner, home: computerHome, deviceId: phone.deviceId, fetchImpl: async () => new Response(null, { status: 200 }) });
  assert.equal(revoked.local, true);
  assert.equal((await fetch(origin + "/selfhost/device-approvals/ack", { method: "POST", headers: admin, body: JSON.stringify({ handled: [], refresh: ["cc"] }) })).status, 200);
  assert.ok(Object.hasOwn(tenant.store.value.deviceKeys.cc, phone.deviceId), "the relay still lists the revoked phone");
  await session(third);
  await until(() => logs.some(line => /selfhost_unapproved_phones_ignored engine=cc count=2/.test(line)), "both phones ignored after revocation");
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(recipients(third), [], "a phone revoked on the computer receives no new session key");
});
