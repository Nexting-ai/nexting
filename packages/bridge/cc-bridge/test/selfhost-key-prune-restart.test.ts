import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { startBridge } from "../src/bridge.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { keychainSessionKeyPersistence } from "../src/e2e/keychain-identity.js";
import { configureSelfHostedEnvironment } from "../src/selfhost/config.js";
import { initializeState } from "../../../relay/src/state.js";
import { createAgentControlService } from "../../../relay/src/server.js";
import { BrowserCodec, createIdentity, unwrap } from "../../../../apps/web/src/crypto.js";

// Exercise the production pruning branch with two synthetic rows instead of
// manufacturing 4,001 filesystem/Keychain records merely to cross its bound.
vi.mock("../src/e2e/session-key-pruning.js", async original => {
  const actual = await original<typeof import("../src/e2e/session-key-pruning.js")>();
  return { ...actual, selectDormantSessionKeys: (ids: readonly string[], keep: ReadonlySet<string>) => actual.selectDormantSessionKeys(ids, keep, 1) };
});

let directory = "";
let handle: ReturnType<typeof startBridge> | undefined;
let service: Awaited<ReturnType<typeof createAgentControlService>> | undefined;
const sockets: WebSocket[] = [];
const priorEnv = { ...process.env };
afterEach(async () => {
  handle?.stop(); handle = undefined;
  for (const socket of sockets.splice(0)) socket.terminate();
  await service?.close(); service = undefined;
  for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key];
  Object.assign(process.env, priorEnv); vi.restoreAllMocks();
  if (directory) fs.rmSync(directory, { recursive: true, force: true });
});

test("selfhost pruning survives a fresh bridge/store and restores above the old revision using the catalog floor API", async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-prune-restart-"));
  const home = path.join(directory, "home"); fs.mkdirSync(path.join(home, ".claude", "projects"), { recursive: true });
  vi.spyOn(os, "homedir").mockReturnValue(home);
  const inert = path.join(directory, "inert-cli"); fs.writeFileSync(inert, "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  for (const name of ["NEXTING_CC_CLAUDE_BIN", "NEXTING_CODEX_BIN", "NEXTING_CODEX_QUERY_BIN", "NEXTING_CODEX_STANDALONE_BIN", "NEXTING_CURSOR_AGENT_BIN", "NEXTING_GROK_BIN"]) process.env[name] = inert;
  const profile = path.join(directory, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
  const owner = await initializeState(path.join(directory, "service"), "http://127.0.0.1:0");
  service = await createAgentControlService({ dataDirectory: path.join(directory, "service"), publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  const actualFetch = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    expect(url.origin, "fixture attempted external HTTP").toBe(origin);
    return actualFetch(input, { ...init, redirect: "error" });
  });
  const connection = { ...owner.bridges.cc, serverUrl: origin, accountScope: owner.accountScope };
  configureSelfHostedEnvironment(connection, profile, process.env);
  const identity = generateDeviceKeyPair();
  const browserIdentity = await createIdentity();
  expect((await fetch(`${origin}/api/v1/cc/device-keys`, { method: "POST", headers: { authorization: `Bearer ${owner.web.token}`, "content-type": "application/json" }, body: JSON.stringify({ deviceId: owner.web.deviceId, deviceKind: "phone", publicKey: browserIdentity.publicKey }) })).status).toBe(200);
  // Exercise real durable files through the shared catalog implementation.
  // The macOS sealed transaction/Keychain anchor has separate controlled-
  // security tests; this runtime fixture never accesses the login Keychain.
  const persistence = () => keychainSessionKeyPersistence({ directory: path.join(profile, "catalog"), platform: "linux", preserveRevisionFloors: true });
  const first = persistence();
  const liveId = "30000000-0000-4000-8000-000000000001", dormantId = "30000000-0000-4000-8000-000000000002";
  const oldKey = Buffer.alloc(32, 7);
  first.save(owner.accountScope, "cc", dormantId, 7, oldKey);
  const row = (sessionId: string) => ({ sessionId, projectPath: "-synthetic", cwd: home, status: "idle" as const,
    source: "claude_code" as const, title: "synthetic", summary: null, lastActiveAt: null, firstMessageAt: null,
    lastAgentMessageAt: null, recentMessages: [], totalMessages: 0 });
  async function connect(store: ReturnType<typeof persistence>, sessionId: string) {
    const logs: string[] = [];
    handle = startBridge({ url: origin.replace("http:", "ws:") + "/cc-bridge/connect", token: connection.token,
      bridgeId: connection.bridgeId, accountDeviceId: connection.accountDeviceId, home, engine: "claude",
      hardwareDeviceId: null, machineFingerprint: null, endpoints: [origin.replace("http:", "ws:") + "/cc-bridge/connect"], fallbackIps: [],
      controlPlaneEnv: { NEXTING_CC_PROXY: "" }, networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
      harnessSessionsDir: path.join(profile, "harness"), snapshotIntervalMs: 60_000,
      e2eEnabled: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: store,
      e2eDiscoverSessions: async () => [row(sessionId)], timings: { heartbeatIntervalMs: 100, firstAckGraceMs: 5000 },
      onLog: line => logs.push(line),
      resolveEngineEgress: engine => ({ ok: false, engine, category: "unknown", code: "engine_egress_unknown", evidence: "agent-wrapper", reason: "dynamic", message: "fixture_no_engine_execution" }) as never,
    });
    const web = new WebSocket(origin.replace("http:", "ws:") + "/selfhost/connect", { origin }); sockets.push(web);
    const frames: Record<string, any>[] = [];
    web.on("message", raw => frames.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => { web.once("open", resolve); web.once("error", reject); });
    web.send(JSON.stringify({ type: "selfhost_auth", token: owner.web.token, engine: "cc", bridgeId: connection.bridgeId }));
    await vi.waitFor(() => expect(frames.some(frame => frame.type === "selfhost_status" && frame.status === "ready"), logs.filter(line => line.includes("failed")).join("\n")).toBe(true), { timeout: 3000, interval: 10 });
    return { web, frames, snapshot: frames.find(frame => frame.type === "cc_snapshot")!, hello: frames.find(frame => frame.type === "cc_hello")! };
  }
  const initial = await connect(first, liveId);
  expect(first.currentRevision(owner.accountScope, "cc", dormantId)).toBe(0);
  expect(first.load(owner.accountScope, "cc", dormantId, 7)).toBeNull();
  handle!.stop(); handle = undefined;
  await vi.waitFor(() => expect(initial.frames.some(frame => frame.type === "selfhost_status" && frame.status === "offline")).toBe(true), { timeout: 2000, interval: 10 });
  initial.web.terminate();
  const restarted = persistence();
  const prepare = vi.spyOn(restarted, "prepareSessions");
  const fresh = await connect(restarted, dormantId);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledWith(owner.accountScope, "cc", [{ sessionId: dormantId, minRevision: 1 }]);
  expect(fresh.snapshot.sessions[0].e2eKeyRevision).toBe(8);
  expect(restarted.load(owner.accountScope, "cc", dormantId, 8)).not.toEqual(oldKey);
  expect(restarted.load(owner.accountScope, "cc", dormantId, 7)).toBeNull();
  expect(fs.existsSync(path.join(profile, "e2e-session-revision-floors-cc.json"))).toBe(false);
  const browser = new BrowserCodec(async (id, revision) => {
    const response = await fetch(`${origin}/api/v1/cc/session-keys?sessionId=${id}&keyRevision=${revision}`, { headers: { authorization: `Bearer ${owner.web.token}` } });
    expect(response.status).toBe(200);
    return unwrap((await response.json() as { wrappedCek: string }).wrappedCek, browserIdentity, id);
  }, owner.web.deviceId, async () => 1);
  const opened = await browser.decrypt(fresh.snapshot, connection.bridgeId, String(fresh.hello.e2eBridgeEpoch));
  expect(opened.sessions[0]).toMatchObject({ sessionId: dormantId, title: "synthetic", e2eKeyRevision: 8 });
}, 10_000);
