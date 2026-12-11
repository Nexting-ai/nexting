// Hosted relay, real CC bridge protocol stack, launcher identity code and a
// phone using only its saved grant. A computer restart (bridge stops, the
// launcher proves the same identity again, the bridge reconnects with the same
// credential and key) and a relay restart must both bring the phone back to
// "ready" within 10 seconds without a new pairing code. No installed runtime,
// credential store, model process or external network is touched.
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
import { createIdentity } from "../../apps/web/src/crypto.js";
// @ts-expect-error plain ESM launcher module without type declarations
import { connectHosted } from "../../deploy/hosted.mjs";
const require = createRequire(new URL("../../packages/relay/package.json", import.meta.url));
const { WebSocket } = require("ws") as typeof import("../../packages/relay/node_modules/@types/ws/index.js");

test("hosted: computer and relay restarts reconnect a paired phone within 10 s without a new code", { timeout: 60_000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "agent-control-hosted-reconnect-"));
  const home = path.join(root, "home"); await mkdir(path.join(home, ".claude", "projects"), { recursive: true });
  const computerHome = path.join(root, "computer");
  const savedEnv = { ...process.env };
  t.mock.method(os, "homedir", () => home); syncBuiltinESMExports();
  const bin = path.join(root, "bin"); await mkdir(bin);
  await writeFile(path.join(bin, "ps"), "#!/bin/sh\nprintf '  PID PPID COMMAND\\n'\n", { mode: 0o700 });
  const inertCli = path.join(bin, "inert-cli"); await writeFile(inertCli, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inertCli;

  // The relay's state outlives the relay process (Postgres in production).
  const backend = new MemoryBackend();
  let service = await createHostedRelayService({ publicUrl: "http://127.0.0.1:0", backend, log: () => undefined });
  let origin = await service.listen(0);
  const port = Number(new URL(origin).port);
  let handle: { stop(): void } | undefined;
  const sockets: InstanceType<typeof WebSocket>[] = [];
  // The phone fixture reconnects on every close; teardown must stop that loop
  // first or a failed run never lets the process exit.
  let stopped = false;
  t.after(async () => {
    stopped = true;
    handle?.stop(); for (const socket of sockets) socket.terminate(); await service.close();
    for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
    Object.assign(process.env, savedEnv); t.mock.restoreAll(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  });
  const originalFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.origin, origin, "fixture attempted external HTTP");
    return originalFetch(input, { ...init, redirect: "error" });
  });

  // First start of the computer: identity key created, computer registered.
  const first = await connectHosted({ origin, home: computerHome, identity });
  assert.equal(first.fresh, true);
  const owner = first.owner;
  const { configureSelfHostedEnvironment } = await import("../../packages/bridge/cc-bridge/src/selfhost/config.js");
  const profile = path.join(root, "profile"); await mkdir(profile, { mode: 0o700 });
  configureSelfHostedEnvironment({ ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope }, profile, process.env);
  const { generateDeviceKeyPair } = await import("../../packages/bridge/cc-bridge/src/e2e/crypto.js");
  const { memorySessionKeyPersistence } = await import("../../packages/bridge/cc-bridge/src/e2e/key-store.js");
  const { startBridge } = await import("../../packages/bridge/cc-bridge/src/bridge.js");
  // The bridge identity and its session keys persist across computer restarts
  // (Keychain in production); in-memory here.
  const bridgeIdentity = generateDeviceKeyPair();
  const persistence = memorySessionKeyPersistence();
  const logs: string[] = [];
  const start = () => startBridge({ url: origin.replace("http:", "ws:") + BRIDGE_PATHS.cc, token: owner.bridges.cc.token,
    bridgeId: owner.bridges.cc.bridgeId, accountDeviceId: owner.bridges.cc.accountDeviceId, home, engine: "claude",
    endpoints: [origin.replace("http:", "ws:") + BRIDGE_PATHS.cc], fallbackIps: [],
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2eIdentityStore: { load: () => bridgeIdentity, save() {} }, e2eSessionKeyPersistence: persistence,
    onLog: line => logs.push(line), timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
    resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
  });
  handle = start();

  // Pair once: the only invitation of this test.
  const invitation = await (await fetch(origin + "/selfhost/invitations", { method: "POST",
    headers: { authorization: `Bearer ${owner.adminToken}`, "content-type": "application/json", "x-nexting-computer-id": owner.computerId },
    body: JSON.stringify({ label: "Phone", engines: ["cc"] }) })).json() as { url: string };
  const grant = await (await fetch(origin + "/selfhost/invitations/redeem", { method: "POST", headers: { authorization: `Bearer ${invitation.url.split("#invite=")[1]}` } })).json() as
    { token: string; deviceId: string; computerId: string; bridges: { cc: string } };
  assert.equal(grant.computerId, owner.computerId);
  const phoneIdentity = await createIdentity();
  assert.equal((await fetch(`${origin}/api/v1/cc/device-keys`, { method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: grant.deviceId, deviceKind: "phone", publicKey: phoneIdentity.publicKey }) })).status, 200);

  // The phone: saved grant only; reconnects with backoff like the app does.
  const statuses: Array<{ at: number; status: string }> = [];
  let phone: InstanceType<typeof WebSocket> | undefined;
  const connectPhone = () => {
    if (stopped) return;
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(ws); phone = ws;
    ws.on("open", () => ws.send(JSON.stringify({ type: "selfhost_auth", token: grant.token, engine: "cc", bridgeId: grant.bridges.cc, computerId: grant.computerId, snapshotAcks: 1 })));
    ws.on("message", raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "selfhost_ready" || frame.type === "selfhost_status") statuses.push({ at: Date.now(), status: frame.status });
      if (frame.type === "cc_snapshot") ws.send(JSON.stringify({ type: "selfhost_snapshot_ack" }));
    });
    ws.on("error", () => undefined);
    ws.on("close", () => { statuses.push({ at: Date.now(), status: "socket_closed" }); setTimeout(connectPhone, 500); });
  };
  connectPhone();
  const readyAfter = async (since: number, label: string, ms = 10_000) => {
    const deadline = since + ms;
    while (!statuses.some(entry => entry.at >= since && entry.status === "ready")) {
      if (Date.now() >= deadline) assert.fail(`${label}: ${JSON.stringify(statuses.slice(-6))} ${logs.filter(line => /fail|error/i.test(line)).slice(-4).join(" | ")}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return statuses.find(entry => entry.at >= since && entry.status === "ready")!.at - since;
  };
  await readyAfter(Date.now() - 1, "first readiness", 15_000);

  // 1. The computer restarts: bridge gone, launcher proves the same identity
  //    (no new registration), bridge reconnects with the same credential.
  handle.stop(); handle = undefined;
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(statuses.some(entry => entry.status === "offline"), "phone saw the computer go offline");
  const computerBack = Date.now();
  const resumed = await connectHosted({ origin, home: computerHome, identity });
  assert.equal(resumed.fresh, false);
  assert.equal(resumed.owner.adminToken, owner.adminToken);
  handle = start();
  const computerMs = await readyAfter(computerBack, "phone ready after computer restart");
  assert.ok(computerMs < 10_000, `computer restart took ${computerMs} ms`);

  // 2. The relay restarts (stable origin, persistent store): the phone's
  //    socket drops and reconnects with its saved grant; the bridge too.
  const relayDown = Date.now();
  await service.close();
  service = await createHostedRelayService({ publicUrl: origin, backend, log: () => undefined });
  origin = await service.listen(port);
  const relayMs = await readyAfter(relayDown, "phone ready after relay restart");
  assert.ok(relayMs < 10_000, `relay restart took ${relayMs} ms`);
  t.diagnostic(`phone ready again: ${computerMs} ms after computer restart, ${relayMs} ms after relay restart`);
  stopped = true; phone?.close();
});
