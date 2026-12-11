import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const boundary = vi.hoisted(() => ({
  exists: vi.fn(() => true), mkdir: vi.fn(), write: vi.fn(), chmod: vi.fn(),
  exec: vi.fn(() => "fixture-output"), execAsync: vi.fn(),
  worker: vi.fn(function () { throw new Error("unexpected_external_worker"); }),
}));
vi.mock("node:fs", async (original) => ({
  ...await original<typeof import("node:fs")>(), existsSync: boundary.exists,
  mkdirSync: boundary.mkdir, writeFileSync: boundary.write, chmodSync: boundary.chmod,
  readdirSync: vi.fn(() => []),
}));
vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFileSync: boundary.exec, execFile: boundary.execAsync,
}));
vi.mock("../src/cli-paths.js", async (original) => ({
  ...await original<typeof import("../src/cli-paths.js")>(),
  resolveCliForLaunch: () => "/fixture/cursor",
}));
vi.mock("node:worker_threads", async (original) => ({
  ...await original<typeof import("node:worker_threads")>(), Worker: boundary.worker,
}));

import { resolveGhosttyCtlPath, runGhosttyCtl, observeGhosttyTabs } from "../src/ghostty-ctl.js";
import { injectIntoHostTerminal, readHostTerminalScreen, liveTuiMissMessage } from "../src/host-terminal-inject.js";
import { defaultInjectCursorTui } from "../src/cursor/cursor-host-tui.js";
import { runOfficialTuiTask } from "../src/host-terminal-task.js";
import { createAttachManager } from "../src/attach-manager.js";
import { sendTrigger } from "../src/engine/codex-send-trigger.js";

const isolated = "/fixture/selfhost-state";
const helper = "/fixture/signed-helper";
const disabled = "host_terminal_automation_disabled_for_selfhost";
const isolate = () => vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", isolated);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
  vi.stubEnv("NEXTING_GHOSTTY_CTL", helper);
  boundary.execAsync.mockImplementation((_file, _args, _options, callback) => {
    queueMicrotask(() => callback(null, "fixture-output"));
    return { stdin: { on() {}, end() {} } };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("self-hosted host automation boundary", () => {
  it("refuses discovery before probing either an explicit helper or the installed App", () => {
    const exists = vi.fn(() => true);
    expect(resolveGhosttyCtlPath({ env: { NEXTING_SELF_HOSTED_STATE_DIR: isolated, NEXTING_GHOSTTY_CTL: helper }, exists })).toBeNull();
    expect(resolveGhosttyCtlPath({ env: { NEXTING_SELF_HOSTED_STATE_DIR: isolated }, exists })).toBeNull();
    expect(exists).not.toHaveBeenCalled();
  });

  it("refuses synchronous execution before even a supplied path resolver runs", () => {
    isolate();
    const resolvePath = vi.fn(() => helper);
    const exec = vi.fn(() => "must not send");
    expect(() => runGhosttyCtl("jxa", 'Application("Ghostty")', { resolvePath, exec })).toThrow(disabled);
    expect(resolvePath).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it("refuses asynchronous observation without a filesystem probe or child process", async () => {
    isolate();
    await expect(observeGhosttyTabs('Application("Ghostty")')).rejects.toThrow(disabled);
    expect(boundary.exists).not.toHaveBeenCalled();
    expect(boundary.execAsync).not.toHaveBeenCalled();
  });

  it("preserves the official helper selection and execution after a same-process profile change", () => {
    expect(runGhosttyCtl("jxa", 'Application("Ghostty")')).toBe("fixture-output");
    expect(boundary.exec).toHaveBeenCalledWith(helper, ["--ghostty-ctl", "jxa"], expect.objectContaining({ input: 'Application("Ghostty")' }));
    isolate();
    expect(() => runGhosttyCtl("jxa")).toThrow(disabled);
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
    expect(runGhosttyCtl("jxa")).toBe("fixture-output");
    expect(boundary.exec).toHaveBeenCalledTimes(2);
    expect(resolveGhosttyCtlPath({ env: {}, exists: () => true })).toBe("/Applications/Nexting.app/Contents/MacOS/Nexting");
  });

  it("refuses external Claude terminal reads and sends before process or tty discovery", () => {
    isolate();
    const ctl = vi.fn(() => ""); const probeSurface = vi.fn(() => "surface");
    const listTerminals = vi.fn(() => []); const prove = vi.fn();
    expect(() => readHostTerminalScreen({ sessionId: "fixture", pid: 123 }, ctl)).toThrow(disabled);
    const result = injectIntoHostTerminal({ text: "hello", sessionId: "fixture", pid: 123,
      hostApp: "Ghostty", runCtl: ctl, listTerminals, probeSurface, prove });
    expect(result).toEqual({ status: "miss", reason: "host-automation-disabled", typed: false });
    expect(liveTuiMissMessage("host-automation-disabled")).toContain("self-hosted");
    for (const action of [ctl, probeSurface, listTerminals, prove, boundary.exec]) expect(action).not.toHaveBeenCalled();
  });

  it("refuses external worker tasks before spawning or inheriting any host environment", async () => {
    isolate();
    await expect(runOfficialTuiTask({ kind: "inject", sessionId: "fixture", text: "hello" }))
      .resolves.toEqual({ result: { status: "miss", reason: "host-automation-disabled", typed: false } });
    await expect(runOfficialTuiTask({ kind: "screen", sessionId: "fixture" })).rejects.toThrow(disabled);
    expect(boundary.worker).not.toHaveBeenCalled();
  });

  it("delivers the external-terminal refusal through the real send route without spawning a replacement runner", async () => {
    isolate();
    const sent: Array<Record<string, any>> = []; const spawn = vi.fn();
    const manager = createAttachManager({ send: frame => sent.push(frame), spawn,
      liveHarness: () => ({ pid: 123, cwd: "/fixture/project" }) });
    try {
      manager.handle({ type: "cc_send", sessionId: "fixture", requestId: "request", content: "hello", cwd: "/fixture/project" });
      await vi.waitFor(() => expect(sent.some(frame => frame.kind === "send_receipt")).toBe(true));
      expect(sent.find(frame => frame.kind === "send_receipt")?.payload).toMatchObject({
        requestId: "request", ok: false, error: "tui_host-automation-disabled", safeToRetry: true,
      });
      expect(sent.find(frame => frame.kind === "result_error")?.payload.errors[0]).toContain("self-hosted");
      for (const action of [spawn, boundary.worker, boundary.exec, boundary.execAsync]) expect(action).not.toHaveBeenCalled();
    } finally { manager.stopAll(); }
  });

  it("cannot reach the signed helper through the Codex Desktop send trigger", () => {
    isolate();
    expect(() => sendTrigger()).toThrow(disabled);
    expect(boundary.exists).not.toHaveBeenCalled();
    expect(boundary.exec).not.toHaveBeenCalled();
  });

  it("refuses Cursor external TUI before cwd, launcher, open, injection or proof", async () => {
    isolate();
    const resolve = vi.fn(() => ({ ok: true as const, category: "direct" as const, env: {}, label: "fixture" }));
    const runScript = vi.fn(); const prove = vi.fn(() => ({ ok: true as const, proof: "screen" as const }));
    await expect(defaultInjectCursorTui({ threadId: "fixture-thread", text: "hello", egress: { resolve }, runScript, prove }))
      .resolves.toEqual({ ok: false, reason: "host-automation-disabled", typed: false,
        message: expect.stringContaining("self-hosted") });
    for (const action of [resolve, runScript, prove, boundary.mkdir, boundary.write, boundary.chmod, boundary.exec]) expect(action).not.toHaveBeenCalled();
  });

  it("does not return a cached or late official observation after entering the self-hosted profile", async () => {
    // The official cache exists only on macOS. Exercise it on every CI host
    // with the filesystem and helper process already replaced above.
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    try {
      vi.resetModules();
      let reply!: (error: Error | null, stdout: string) => void;
      boundary.execAsync.mockImplementation((_file, _args, _options, callback) => {
        reply = callback;
        return { stdin: { on() {}, end() {} } };
      });
      const { listGhosttyPinnedTabsAsync: read } = await import("../src/engine/ghostty-tab-pins.js");
      const isRunning = vi.fn(async () => true);
      const first = read(undefined, isRunning);
      await vi.waitFor(() => expect(boundary.execAsync).toHaveBeenCalledTimes(1));
      isolate();
      // This must resolve independently of the pending official read.
      expect(await Promise.race([read(undefined, isRunning), Promise.resolve("pending-official-read")])).toEqual([]);
      reply(null, "tab-1\tPinned\tOSC\tterm-1\n");
      expect(await first).toEqual([]);
      vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
      const next = read(undefined, isRunning);
      await vi.waitFor(() => expect(boundary.execAsync).toHaveBeenCalledTimes(2));
      reply(null, "tab-2\tCurrent\tOSC\tterm-2\n");
      expect((await next)[0]?.pinName).toBe("Current");
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it("does not discover a process or helper for default observation on a non-Darwin host", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    try {
      vi.resetModules();
      const { listGhosttyPinnedTabsAsync: read } = await import("../src/engine/ghostty-tab-pins.js");
      const isRunning = vi.fn(async () => true);
      expect(await read(undefined, isRunning)).toEqual([]);
      for (const action of [isRunning, boundary.exists, boundary.exec, boundary.execAsync]) expect(action).not.toHaveBeenCalled();
    } finally { Object.defineProperty(process, "platform", platform); }
  });
});
