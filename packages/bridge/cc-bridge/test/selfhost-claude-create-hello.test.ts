import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import type { PtyLike } from "../src/pty-mirror.js";
import { BrowserCodec } from "../../../../apps/web/src/crypto.js";
import { wrap } from "../../../../apps/web/src/crypto-platform.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("../src/pty-spawn.js", async original => ({
  ...await original<typeof import("../src/pty-spawn.js")>(),
  realSpawnPty: mocks.spawn, realSpawnPtySelfHealing: mocks.spawn,
}));
vi.mock("../src/scanner.js", () => ({
  discoverSessions: async () => [], discoverCodexSessions: async () => [],
  readFullTranscript: async () => [], listDir: async () => ({ path: "", parent: "", entries: [] }),
  findSessionFile: async () => "",
}));
vi.mock("../src/engine/claude-adapter.js", async original => ({
  ...await original<typeof import("../src/engine/claude-adapter.js")>(),
  resolveClaudeBin: () => "synthetic-cli", createClaudeAdapter: () => ({ runningMarkers: [] }),
}));
vi.mock("../src/claude-harness-command.js", async original => ({
  ...await original<typeof import("../src/claude-harness-command.js")>(),
  providerLaunchForResume: () => ({ extraEnv: {}, settingsArgs: [], source: "session-store" }),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); mocks.spawn.mockReset(); });

async function until(test: () => boolean, timeout: number, label: string) {
  const deadline = performance.now() + timeout;
  while (!test()) {
    if (performance.now() >= deadline) throw new Error(`bounded synthetic bridge wait expired: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// A phone creating a Claude Code conversation waits for the new terminal's
// hello. The hello is protected by the conversation's new key, so it waits
// until that key is wrapped for every paired device. That wrap must not ride
// on a whole-catalog publication: with another conversation open on the phone
// the catalog is deferred for up to 15 s (and an unchanged or churn-limited
// catalog ends without releasing queued frames), which outlasted the phone's
// 20 s wait on a busy computer and left "电脑尚未确认".
it("a new conversation's terminal hello reaches the phone while an open conversation defers the catalog", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-cc-create-hello-"));
  vi.spyOn(os, "homedir").mockReturnValue(home);
  const server = new WebSocketServer({ port: 0 });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const state = path.join(home, "state");
  fs.mkdirSync(state, { mode: 0o700 });
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", state);
  vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", origin);
  vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "account-test");
  const identity = generateDeviceKeyPair(), phone = generateDeviceKeyPair(), otherPhone = generateDeviceKeyPair();
  const openId = "30000000-0000-4000-8000-000000000001";
  const newId = "30000000-0000-4000-8000-000000000002";
  const openKey = Buffer.alloc(32, 41), newKey = new Uint8Array(32).fill(42);
  const persistence = memorySessionKeyPersistence(); persistence.save("account-test", "cc", openId, 1, openKey);
  const wire: Array<Record<string, any>> = [];
  const uploads: string[] = [];
  let socket: WebSocket | undefined, epoch = "", sequence = 0;
  let onData: ((data: string) => void) | undefined;
  const pty: PtyLike = { pid: 987654, onData: fn => { onData = fn; }, onExit() {}, write() {}, resize() {}, kill() {} };
  mocks.spawn.mockReturnValue(pty);
  vi.stubGlobal("fetch", async (input: string | Request | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "object" && "url" in input ? input.url : String(input));
    expect(url.origin).toBe(origin);
    if (url.pathname.endsWith("/policy")) return Response.json({ accountScope: "account-test", enabled: true, revision: 1 });
    if (url.pathname.endsWith("/peer-keys")) return Response.json({ revision: 1, peers: [{ deviceId: "phone-test", publicKey: phone.publicKeyB64 },
      // A second paired phone: the creating phone's own bootstrap does not wrap the key for it.
      { deviceId: "phone-other", publicKey: otherPhone.publicKeyB64 }] });
    if (/\/session-keys(\/batch)?$/.test(url.pathname)) {
      uploads.push(typeof init?.body === "string" ? init.body : input instanceof Request ? await input.clone().text() : "");
      return Response.json({ ok: true });
    }
    if (url.pathname.endsWith("/device-keys")) return Response.json({ ok: true });
    throw new Error("unexpected synthetic endpoint");
  });
  server.on("connection", peer => {
    socket = peer;
    peer.on("message", raw => {
      const frame = JSON.parse(raw.toString()); wire.push(frame);
      if (frame.type === "cc_hello") { epoch = frame.e2eBridgeEpoch; peer.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1 })); }
    });
  });
  const keys = new Map<string, Uint8Array>([[openId, openKey], [newId, newKey]]);
  const webCodec = new BrowserCodec(async sessionId => keys.get(sessionId)!, "phone-test", async () => ++sequence);
  const send = async (frame: Record<string, any>) => socket!.send(JSON.stringify(await webCodec.encrypt(frame, epoch, 1, 1)));
  const logs: string[] = [];
  const { startBridge } = await import("../src/bridge.js");
  const handle = startBridge({ url: origin.replace("http:", "ws:"), token: "synthetic-token", bridgeId: "synthetic-cc",
    accountDeviceId: "synthetic-device", engine: "claude", home, snapshotIntervalMs: 60_000,
    e2eEnabled: true, e2ePolicyMigrated: true, e2eIdentityStore: { load: () => identity, save() {} }, e2eSessionKeyPersistence: persistence,
    e2eDiscoverSessions: async () => [], controlPlaneEnv: { NEXTING_CC_PROXY: "" },
    networkResourceBudget: { tryAcquire: () => ({ release() {} }), close() {} },
    harnessSessionsDir: path.join(home, "harness"),
    resolveEngineEgress: engine => ({ ok: true, engine, category: "direct", source: "direct-default", env: {} }), onLog: line => logs.push(line),
  });
  try {
    await until(() => wire.some(frame => frame.type === "e2e_policy_ack") && wire.some(frame => frame.type === "cc_snapshot"), 4_000, "catalog");
    // The phone has a conversation open: anonymous catalogs are now deferred.
    await send({ type: "cc_watch", sessionId: openId });
    await new Promise(resolve => setTimeout(resolve, 100));
    const termId = `native-${newId}`;
    await send({ type: "cc_term_start", sessionId: newId, termId, cwd: home, cols: 100, rows: 30, announceAsNew: true,
      permissionMode: "default", preferredMachineId: "synthetic-cc", e2eBootstrapVersion: 1, keyEpoch: 1, wrappedCek: await wrap(newKey, identity.publicKeyB64, newId) });
    await until(() => !!onData, 4_000, "terminal spawn");
    await until(() => wire.some(frame => frame.type === "cc_term_hello" && frame.termId === termId), 4_000,
      `terminal hello (uploads=${uploads.length}; ${logs.filter(line => /e2e|snapshot/.test(line)).slice(-4).join(" | ")})`);
    expect(uploads.some(body => body.includes(newId))).toBe(true);
    expect(logs.some(line => line.includes("targeted key sync failed"))).toBe(false);
    // Opening a conversation sends nothing the end-to-end codec must refuse
    // (the official route's local harness command line stayed blocked here).
    expect(logs.filter(line => line.includes("e2e outbound blocked"))).toEqual([]);
  } finally {
    handle.stop(); for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 15_000);
