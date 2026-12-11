import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import { createAttachManager } from "../src/attach-manager.js";
import { SELF_HOSTED_STATE_ENV } from "../src/bridge-profile.js";
import { createCodexDesktopAdapter, createCodexEngineSelect } from "../src/engine/codex-engine-select.js";
import {
  CODEX_DESKTOP_CONTROL_DISABLED, CODEX_DESKTOP_CONTROL_DISABLED_MESSAGE,
  CodexDesktopControlDisabledError, createDesktopDriver,
  type DriverClient, type ThreadUpdate,
} from "../src/engine/codex-desktop-driver.js";

const ID = "019f6e5d-0bec-7f63-8720-25effacf396d";
const isolated = { [SELF_HOSTED_STATE_ENV]: "/fixture/isolated-state" };
afterEach(() => vi.unstubAllEnvs());

function selector(hosted = true) {
  const managed = vi.fn(() => ({ stdin: { write() {} }, stdout: { on() {} }, on() {}, kill() {} }));
  const desktop = vi.fn(() => managed());
  const appOwned = vi.fn(() => managed());
  const select = createCodexEngineSelect({
    isAvailable: () => true, isThreadHosted: () => hosted,
    canUseManagedAccount: () => true,
    makeDesktopAdapter: () => createCodexDesktopAdapter(), makeDesktopChild: desktop,
    appOwnedProtocol: { isAvailable: () => true, spawn: appOwned },
    fallbackAdapter: () => createCodexDesktopAdapter(), fallbackSpawn: managed,
  });
  return { select, managed, desktop, appOwned };
}

function driverFixture(env: NodeJS.ProcessEnv = isolated, ensureReady = vi.fn(async () => {})) {
  let callback: Parameters<DriverClient["onBroadcast"]>[0] = () => {};
  const request = vi.fn<DriverClient["request"]>(async () => ({ resultType: "success" }));
  const broadcast = vi.fn();
  const run = vi.fn();
  const runCtl = vi.fn(() => "");
  const client: DriverClient = {
    isReady: () => true, connectionEpoch: () => 1,
    ownerOf: id => id === ID ? "owner" : undefined,
    request, broadcast, onBroadcast: cb => { callback = cb; },
  };
  const driver = createDesktopDriver({ client, run, runCtl, env, ensureReady, existsSync: () => true });
  const updates: ThreadUpdate[] = [];
  driver.onThreadUpdate(update => updates.push(update));
  const snapshot = () => callback("thread-stream-state-changed", {
    conversationId: ID, version: 8, change: { type: "snapshot", revision: 1,
      conversationState: { latestModel: "fixture-model", turns: [{ turnId: "turn", status: "inProgress",
        items: [{ type: "agentMessage", id: "answer", text: "Visible history" }] }] } },
  }, { sourceClientId: "owner" });
  return { driver, request, broadcast, run, runCtl, ensureReady, snapshot, updates };
}

describe("selfhost Codex Desktop ownership boundary", () => {
  it("refuses a hosted thread without silently resuming it in a managed process", () => {
    vi.stubEnv(SELF_HOSTED_STATE_ENV, isolated[SELF_HOSTED_STATE_ENV]);
    const f = selector();
    expect(() => f.select.adapterFactory(undefined, undefined, undefined, ID, ID)).toThrow(CodexDesktopControlDisabledError);
    expect(() => f.select.spawn("fixture", [], { cwd: "/project", resumeSessionId: ID })).toThrow(CodexDesktopControlDisabledError);
    expect(() => f.select.forceManaged(ID)).toThrow(CodexDesktopControlDisabledError);
    expect(() => f.select.assertAccountAdmission(ID)).toThrow(CodexDesktopControlDisabledError);
    expect(f.select.orchestrator.getLease(ID)).toBeUndefined();
    expect(f.managed).not.toHaveBeenCalled();
    expect(f.desktop).not.toHaveBeenCalled();
  });

  it("uses its own managed path for new and unhosted sessions, never the external App protocol", () => {
    vi.stubEnv(SELF_HOSTED_STATE_ENV, isolated[SELF_HOSTED_STATE_ENV]);
    const f = selector(false);
    for (const resumeSessionId of [undefined, ID]) {
      f.select.adapterFactory(undefined, undefined, undefined, resumeSessionId);
      f.select.spawn("fixture", [], { cwd: "/project", resumeSessionId });
    }
    expect(f.managed).toHaveBeenCalledTimes(2);
    expect(f.appOwned).not.toHaveBeenCalled();
    const register = vi.fn(() => true);
    expect(f.select.handoffToDesktop(ID, register)).toMatchObject({ handedOff: false, decision: { route: "reject" } });
    expect(register).not.toHaveBeenCalled();
  });

  it("rechecks a Desktop reservation when the live profile changes before spawn", () => {
    vi.stubEnv(SELF_HOSTED_STATE_ENV, "");
    const f = selector();
    f.select.adapterFactory(undefined, undefined, undefined, ID);
    vi.stubEnv(SELF_HOSTED_STATE_ENV, isolated[SELF_HOSTED_STATE_ENV]);
    expect(() => f.select.spawn("fixture", [], { cwd: "/project", resumeSessionId: ID, preferStdio: true })).toThrow(CodexDesktopControlDisabledError);
    expect(f.managed).not.toHaveBeenCalled();
    expect(f.desktop).not.toHaveBeenCalled();
  });

  it("blocks direct send, steer, stop, approval, async skip, navigation and creation before side effects", async () => {
    const f = driverFixture();
    const control = { conversationId: ID, ownerId: "owner", method: "item/tool/requestUserInput" as const,
      requestId: "request", response: { answers: {} } };
    for (const action of [
      () => f.driver.submitTurn(ID, "hello"), () => f.driver.steerTurn(ID, "steer"),
      () => f.driver.interruptTurn(ID, "turn"), () => f.driver.respondToControl(control),
      () => f.driver.respondToControl({ ...control, controlRequestId: "codex-async:fixture", params: {
        asyncSource: "agentMessage", isBlocking: false, asyncMessageId: "message",
        threadId: ID, turnId: "turn", itemId: "item", questions: [],
      } }),
      () => f.driver.openThread(ID), () => f.driver.createThread("/project"),
    ]) await expect(action()).rejects.toMatchObject({ code: CODEX_DESKTOP_CONTROL_DISABLED });
    f.driver.registerInSidebar(ID);
    expect(await f.driver.sessionSettingsRequest({ sessionId: ID, requestId: "settings", action: "update", intent: "{}" }))
      .toMatchObject({ status: "unavailable" });
    for (const spy of [f.request, f.broadcast, f.run, f.runCtl, f.ensureReady]) expect(spy).not.toHaveBeenCalled();
  });

  it("keeps live observation and history readable while settings advertise read-only", async () => {
    const f = driverFixture();
    f.snapshot();
    expect(f.driver.isThreadHosted(ID)).toBe(true);
    expect(f.driver.currentObservation(ID)).toMatchObject({ observationState: "observing", activeTurnId: "turn" });
    expect(JSON.stringify(f.updates)).toContain("Visible history");
    const settings = await f.driver.sessionSettingsRequest({ sessionId: ID, requestId: "read", action: "read", intent: "" });
    expect(settings).toMatchObject({ status: "current", settings: { model: "fixture-model", writable: false } });
    expect(f.request).not.toHaveBeenCalled();
    expect(f.run).not.toHaveBeenCalled();
    await f.driver.unfollowThread(ID);
  });

  it("cannot bypass the process profile with an empty injected environment", async () => {
    vi.stubEnv(SELF_HOSTED_STATE_ENV, isolated[SELF_HOSTED_STATE_ENV]);
    const f = driverFixture({});
    await expect(f.driver.submitTurn(ID, "hello")).rejects.toMatchObject({ code: CODEX_DESKTOP_CONTROL_DISABLED });
    expect(f.request).not.toHaveBeenCalled();
  });

  it("rechecks after asynchronous readiness before dispatching a turn", async () => {
    const env: NodeJS.ProcessEnv = {};
    const ensureReady = vi.fn(async () => { env[SELF_HOSTED_STATE_ENV] = isolated[SELF_HOSTED_STATE_ENV]; });
    const f = driverFixture(env, ensureReady);
    await expect(f.driver.submitTurn(ID, "hello")).rejects.toMatchObject({ code: CODEX_DESKTOP_CONTROL_DISABLED });
    expect(f.request.mock.calls.some(([method]) => method === "thread-follower-start-turn")).toBe(false);
    expect(f.run).not.toHaveBeenCalled();
  });

  it("preserves the official Desktop route outside selfhost", async () => {
    vi.stubEnv(SELF_HOSTED_STATE_ENV, "");
    const f = driverFixture({});
    await f.driver.submitTurn(ID, "hello");
    expect(f.request.mock.calls.map(([method]) => method)).toContain("thread-follower-start-turn");
    const route = selector();
    route.select.adapterFactory(undefined, undefined, undefined, ID);
    route.select.spawn("fixture", [], { cwd: "/project", resumeSessionId: ID });
    expect(route.desktop).toHaveBeenCalledTimes(1);
  });

  it("returns a correlated refusal and native-app guidance without spawn or replay", async () => {
    vi.stubEnv(SELF_HOSTED_STATE_ENV, isolated[SELF_HOSTED_STATE_ENV]);
    const f = selector();
    const sent: unknown[] = [];
    const manager = createAttachManager({ engine: "codex", send: frame => sent.push(frame),
      adapterFactory: f.select.adapterFactory, spawn: f.select.spawn });
    manager.handle({ type: "cc_send", sessionId: ID, requestId: "send-1", cwd: os.tmpdir(), content: "keep my draft" });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(sent).toContainEqual(expect.objectContaining({ kind: "send_receipt", payload: expect.objectContaining({
      requestId: "send-1", ok: false, error: CODEX_DESKTOP_CONTROL_DISABLED,
    }) }));
    expect(sent).toContainEqual(expect.objectContaining({ kind: "result_error", payload: { errors: [CODEX_DESKTOP_CONTROL_DISABLED_MESSAGE] } }));
    expect(f.managed).not.toHaveBeenCalled();
    expect(f.desktop).not.toHaveBeenCalled();
    manager.stopAll();
  });
});
