import { afterEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { createCursorAcpClient, type CursorAcpClient } from "../src/cursor/acp-client.js";
import { listActiveCursorSessions, probeCursorAcp, startCursorBridge } from "../src/cursor/cursor-bridge-runtime.js";
import type { CursorDesktopRuntime } from "../src/cursor/cursor-desktop-runtime.js";
import { CursorOperationStore } from "../src/cursor/cursor-operation-store.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence } from "../src/e2e/key-store.js";
import { BrowserCodec, createIdentity, wrap } from "../../../../apps/web/src/crypto.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });
function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-isolation-fixture-"));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
async function until(check: () => boolean, diagnostic: () => string = () => "") {
  const deadline = Date.now() + 2000;
  while (!check()) { if (Date.now() > deadline) throw new Error(`fixture_timeout:${diagnostic()}`); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test.each(["global", "overlay"])("%s selfhost profile launches the user's own Cursor ACP", async source => {
  const dir = directory(); const spawn = vi.fn((): never => { throw new Error("fixture launch reached"); });
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", source === "global" ? dir : "");
  const env = { NEXTING_SELF_HOSTED_STATE_DIR: source === "overlay" ? dir : "" };
  const client = createCursorAcpClient({ cwd: dir, env, commandForTesting: "/synthetic/cursor", spawn });
  cleanups.push(() => client.stop("fixture cleanup"));
  await expect(client.initialize()).rejects.toThrow("fixture launch reached");
  expect(spawn).toHaveBeenCalledOnce();
});

test("official profile retains its existing launch route", async () => {
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
  const spawn = vi.fn((): never => { throw new Error("fixture launch reached"); });
  const client = createCursorAcpClient({ cwd: directory(), commandForTesting: "/synthetic/cursor", spawn });
  await expect(client.initialize()).rejects.toThrow("fixture launch reached");
  expect(spawn).toHaveBeenCalledOnce();
});

test.each([
  { profile: "selfhost", signedIn: false, expectedAuth: "login_required", desktopReads: 0 },
  { profile: "overlay", signedIn: false, expectedAuth: "login_required", desktopReads: 0 },
  { profile: "selfhost", signedIn: true, expectedAuth: "authenticated", desktopReads: 0 },
  { profile: "official", signedIn: false, expectedAuth: "authenticated", desktopReads: 1 },
])("$profile signedIn=$signedIn keeps login recovery within its profile", async ({ profile, signedIn, expectedAuth, desktopReads }) => {
  const root = directory(); const identity = generateDeviceKeyPair();
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", profile === "selfhost" ? path.join(root, "private") : "");
  const desktopLogin = vi.fn(async () => ({ email: "fixture@example.invalid", accessToken: "fixture-desktop-token" }));
  const clientEnvs: Array<Record<string, string> | undefined> = [];
  const noMutation = async (): Promise<never> => { throw new Error("fixture_unexpected_native_mutation"); };
  const desktop = { refresh: async () => [], capabilitySnapshot: () => ({ configured: false, connected: false, supported: false,
    canList: true, canSend: false, canCreate: false, capabilityRevision: "fixture-desktop" }) } as unknown as CursorDesktopRuntime;
  const bridge = startCursorBridge({
    url: "ws://127.0.0.1:1", token: "fixture", bridgeId: "fixture", accountDeviceId: "fixture-device",
    home: root, cursorRuntimeKind: "desktop", cursorDesktopRuntimeFactory: () => desktop,
    cursorDesktopLoginReader: desktopLogin, cursorCliConfigPath: path.join(root, "absent-cli-config.json"),
    engineEnv: { NEXTING_SELF_HOSTED_STATE_DIR: profile === "overlay" ? path.join(root, "private") : "" },
    cursorOperationStorePath: path.join(root, "operations.sqlite"),
    cursorAcpReadinessRetryMs: [60_000], e2eIdentityStore: { load: () => identity, save: () => {} },
    e2eSessionKeyPersistence: memorySessionKeyPersistence(),
    cursorAcpClientFactory: env => {
      clientEnvs.push(env);
      return {
        initialize: async () => ({ protocolVersion: 1, agentName: "Cursor", authMethodIds: ["cursor_login"], modeIds: [], modelIds: [],
          supports: { list: true, load: false, resume: false, close: false, cancel: false, images: false, sessionInfoUpdate: false, worktree: false }, revision: "fixture-cli" }),
        listSessions: async () => { if (!signedIn && env?.CURSOR_AUTH_TOKEN !== "fixture-desktop-token") throw new Error("Authentication required"); return { sessions: [] }; },
        authenticate: noMutation, newSession: noMutation, loadSession: noMutation, resumeSession: noMutation,
        closeSession: noMutation, prompt: noMutation, cancel: () => { throw new Error("fixture_unexpected_cancel"); },
        respond: () => { throw new Error("fixture_unexpected_response"); }, onEvent: () => () => {}, stop: async () => {}, isAvailable: () => true,
      } satisfies CursorAcpClient;
    },
  });
  cleanups.push(() => bridge.stop());
  const probe = await probeCursorAcp();
  expect(probe.authState).toBe(expectedAuth);
  expect(desktopLogin).toHaveBeenCalledTimes(desktopReads);
  expect(clientEnvs).toEqual(desktopReads === 0 ? [undefined] : [undefined, { CURSOR_AUTH_TOKEN: "fixture-desktop-token" }]);
  expect(fs.existsSync(path.join(root, "absent-cli-config.json"))).toBe(false);
});

test.each(["desktop"] as const)("%s selfhost advertises no blanket restriction, keeps retained history and never writes the Cursor sidebar", async runtimeKind => {
  const root = directory(); const identity = generateDeviceKeyPair();
  const journal = path.join(root, "journal.sqlite");
  // Seed a completed *synthetic* native event stream from a prior execution.
  const seed = new CursorOperationStore(journal, identity.privateKeyB64, true);
  seed.prepare("old", "draft", {}); seed.bind("old", { sessionId: "retained", originSessionId: null, cwd: root, capabilityRevision: "native-r1" });
  seed.transition("old", "queued"); seed.beginPromptDispatch("old");
  for (const [kind, payload] of [["content", { v: 1, kind: "content", sessionId: "retained", intentId: "old", block: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "retained fixture reply" } } }], ["delivery", { intentId: "old", state: "completed" }]] as const) {
    const frame = seed.stampEvent({ type: "cursor_event", sessionId: "retained", kind, payload });
    seed.enqueueEvent(frame, frame, kind === "delivery" ? { intentId: "old", phase: "completed" } : undefined);
    seed.acknowledge(String(frame.eventId), "retained");
  }
  seed.close();
  const config = path.join(root, "user-config.json"); const configBytes = '{"syntheticPrivateMcp":"unchanged"}'; fs.writeFileSync(config, configBytes);
  const forbidden = vi.fn(async (): Promise<never> => { throw new Error("native call forbidden"); });
  const client: CursorAcpClient = { initialize: forbidden, authenticate: forbidden, listSessions: forbidden, newSession: forbidden,
    loadSession: forbidden, resumeSession: forbidden, closeSession: forbidden, prompt: forbidden, cancel: () => { void forbidden(); }, respond: () => { void forbidden(); return false; },
    onEvent: () => () => {}, stop: async () => {}, isAvailable: () => true };
  const login = vi.fn(async () => { throw new Error("must not borrow Desktop login"); });
  const desktop = { refresh: async () => [], capabilitySnapshot: () => ({ configured: false, connected: false, supported: false,
    canList: true, canSend: true, canCreate: true, capabilityRevision: "desktop-r1" }), sidebarSnapshot: () => ({ authority: "unavailable" }) } as unknown as CursorDesktopRuntime;
  const frames: Record<string, unknown>[] = []; const wires: Record<string, unknown>[] = []; let peer: WebSocket | undefined; let epoch = "";
  const persistence = memorySessionKeyPersistence(); const browserIdentity = await createIdentity(); let sequence = 0;
  const draftKey = crypto.getRandomValues(new Uint8Array(32));
  const browser = new BrowserCodec(async (id, revision) => {
    if (id === "new-draft") return draftKey;
    const key = persistence.load("selfhost:fixture", "cursor", id, revision);
    if (!key) throw new Error(`fixture_key_missing:${id}:${revision}`); return key;
  }, "fixture-browser", async () => ++sequence);
  let receiving = Promise.resolve(); const receiveErrors: unknown[] = []; const logs: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === "/api/v1/e2e/policy") response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ enabled: false, revision: 1, accountScope: "selfhost:fixture" }));
    else response.writeHead(404).end();
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", socket => { peer = socket; socket.on("message", data => { receiving = receiving.then(async () => {
    const raw = JSON.parse(data.toString()); wires.push(raw);
    if (raw.type === "cursor_hello") epoch = String(raw.e2eBridgeEpoch);
    const frame = await browser.decrypt(raw, "bridge", epoch); frames.push(frame);
    if (frame.type === "cursor_hello") { socket.send(JSON.stringify({ type: "e2e_policy", enabled: true, revision: 1, accountScope: "selfhost:fixture", selfhostRecovery: "cursor-local-v1" })); }
    if (frame.eventId) socket.send(JSON.stringify({ type: "cursor_event_ack", eventId: frame.eventId, sessionId: frame.sessionId, sourceDeviceId: "device", e2eBridgeEpoch: epoch, selfhostRecovery: "cursor-local-v1" }));
    if (frame.type === "heartbeat") socket.send(JSON.stringify({ type: "heartbeat_ack" }));
  }).catch(error => { receiveErrors.push(error); }); }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(root, "state")); vi.stubEnv("NEXTING_SELF_HOSTED_ACCOUNT_SCOPE", "selfhost:fixture"); vi.stubEnv("NEXTING_SELF_HOSTED_MEDIA_ORIGIN", origin);
  const bridge = startCursorBridge({ url: origin.replace("http:", "ws:"), token: "synthetic", bridgeId: "bridge", accountDeviceId: "device",
    onLog: line => logs.push(line),
    home: root, cursorRuntimeKind: runtimeKind, engineEnv: { NEXTING_SELF_HOSTED_STATE_DIR: "" }, cursorAcpClientFactory: () => client,
    cursorDesktopRuntimeFactory: () => desktop, cursorDesktopLoginReader: login, cursorCliConfigPath: config, cursorOperationStorePath: journal,
    e2eIdentityStore: { load: () => identity, save: () => {} }, e2eSessionKeyPersistence: persistence,
    cursorFetch: async input => {
      const url = new URL(String(input)); expect(url.origin).toBe(origin);
      if (url.pathname.endsWith("/e2e/policy")) return Response.json({ enabled: true, revision: 1, accountScope: "selfhost:fixture" });
      if (url.pathname.endsWith("/peer-keys")) return Response.json({ revision: 1, peers: [{ deviceId: "fixture-browser", publicKey: browserIdentity.publicKey }] });
      if (url.pathname.endsWith("/device-keys") || url.pathname.endsWith("/session-keys")) return Response.json({ ok: true });
      throw new Error("unexpected fixture HTTP");
    } });
  cleanups.push(async () => { await bridge.stop(); for (const socket of ws.clients) socket.terminate(); await new Promise<void>(resolve => ws.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); });
  await until(() => frames.some(frame => frame.type === "cursor_snapshot"));
  const hello = frames.find(frame => frame.type === "cursor_hello")!;
  const snapshot = frames.find(frame => frame.type === "cursor_snapshot")!;
  expect(hello).not.toHaveProperty("executionAvailable");
  expect(snapshot).not.toHaveProperty("executionAvailable");
  expect((snapshot.sessions as Record<string, unknown>[])[0]).toMatchObject({ sessionId: "retained" });
  expect((snapshot.sessions as Record<string, unknown>[])[0]).not.toHaveProperty("controlDisabledReason");
  const send = async (frame: Record<string, unknown>) => peer!.send(JSON.stringify(await browser.encrypt({ ...(frame.type === "cursor_create_turn" ? {} : { sourceDeviceId: "device", sessionId: "retained" }), ...frame }, epoch, 1, 1)));
  await send({ type: "cursor_load_history", requestId: "read" });
  await until(() => frames.some(frame => frame.type === "cursor_event" && frame.kind === "history_reconcile"));
  expect(JSON.stringify(frames.find(frame => frame.kind === "history_reconcile"))).toContain("retained fixture reply");
  // The existing E2E contract already rejects these unsupported mutations
  // before the business handler; preserve that stricter boundary as well.
  for (const type of ["cursor_set_pin", "cursor_set_archive"]) {
    await send({ type, requestId: type });
    await until(() => frames.some(frame => frame.kind === "request_error" &&
      (frame.payload as Record<string, unknown>)?.requestId === type &&
      (frame.payload as Record<string, unknown>)?.error === "E2E unclassified sensitive frame"));
  }
  expect(receiveErrors).toEqual([]); expect(login).not.toHaveBeenCalled(); expect(fs.readFileSync(config, "utf8")).toBe(configBytes);
});
