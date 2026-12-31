import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { allowCliResume, sessionOwnership, RELAY_UNAVAILABLE } from "../src/session-ownership.js";
import { createAcpSessions } from "../src/selfhost/acp-sessions.js";
import { ACP_ENGINES } from "../src/selfhost/agent-engines.js";
import { CursorDesktopRuntime } from "../src/cursor/cursor-desktop-runtime.js";
import type { CursorDesktopInstance, CursorDesktopThread } from "../src/cursor/cursor-desktop-bridge.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "cli-ownership-"));
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", root);
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

it("requires scoped creation on every resume, including another worker and restart", () => {
  const make = (engine = "codex", account = "user", device = "device") => sessionOwnership(engine, account, device, root);
  const owner = make();
  for (const id of ["new", "new:temporary", " ", ""]) expect(() => owner.created(id)).toThrow();
  expect(allowCliResume(undefined, "native")).toBe(false);
  expect(allowCliResume(owner, "native")).toBe(false);
  owner.created("native");
  make().created("native");
  expect(allowCliResume(make(), "native")).toBe(true);
  for (const other of [make("claude"), make("codex", "other"), make("codex", "user", "other")])
    expect(other.owns("native")).toBe(false);
  const base = path.join(root, "cli-creation-v1");
  const dir = path.join(base, fs.readdirSync(base)[0]!);
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  fs.renameSync(file, file + ".old");
  fs.symlinkSync(file + ".old", file);
  expect(owner.owns("native")).toBe(false);
  fs.unlinkSync(file);
  fs.writeFileSync(file, "x".repeat(64));
  expect(owner.owns("native")).toBe(false);
  expect(() => owner.created("native")).toThrow();
});

it.each(ACP_ENGINES)("%s never loads or prompts a discovered external session", async engine => {
  const frames: Record<string, unknown>[] = [];
  const sessions = createAcpSessions(engine, frame => frames.push(frame), undefined, {
    ownership: sessionOwnership(engine, "user", "device", root),
  });
  try {
    for (const type of ["gb_history", "gb_prompt"]) {
      await sessions.dispatch({ type, sessionId: "outside", requestId: type, content: "test" });
      expect(frames.at(-1)).toMatchObject({ sessionId: "outside",
        payload: { requestId: type, ok: false, error: RELAY_UNAVAILABLE } });
    }
    expect(sessions.owns("outside")).toBe(false);
  } finally { sessions.stop(); }
});

it("relays to the same Cursor thread once, never clones or launches on failure", async () => {
  const instance: CursorDesktopInstance = { protocolVersion: 1, pid: 1, socketPath: "synthetic",
    token: "", appName: "fixture", appVersion: "1", userDataDir: root, createdAt: 1, label: "test", requestTimeoutMs: 100 };
  const thread: CursorDesktopThread = { instance, id: "desktop-id", title: "fixture", source: "local",
    status: "idle", lastUpdatedAt: 1, windowId: 5 };
  const sendMessage = vi.fn(async () => ({ status: "submitted" as const, threadId: thread.id, windowId: 5, threadTitle: thread.title }));
  const createSession = vi.fn(), launchCursor = vi.fn();
  let live = true;
  const runtime = new CursorDesktopRuntime({ sourceDeviceId: "device", cursorCliPath: "fixture",
    writableTwinStorePath: path.join(root, "twins"), createdTerminalStorePath: path.join(root, "created"),
    dependencies: { discoverInstances: async () => live ? [instance] : [], listThreads: async () => [thread],
      discoverTranscripts: async () => [], readConfiguration: async () => undefined,
      readSidebarState: async () => ({ authority: "unavailable", reason: "query_failed" }),
      sendMessage, createSession, launchCursor } });
  const id = (await runtime.refresh())[0]!.sessionId;
  for (let i = 0; i < 2; i++) expect((await runtime.send(id, "hello", "one")).accepted).toBe(true);
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(sendMessage).toHaveBeenCalledWith(thread, "hello", false);
  sendMessage.mockResolvedValueOnce({ status: "submitted", threadId: thread.id, windowId: 8, threadTitle: thread.title });
  expect(await runtime.send(id, "test", "two")).toMatchObject({ accepted: false, safeToRetry: false });
  live = false;
  await runtime.refresh();
  expect((await runtime.send(id, "offline", "three")).accepted).toBe(false);
  expect(sendMessage).toHaveBeenCalledTimes(2);
  expect(createSession).not.toHaveBeenCalled();
  expect(launchCursor).not.toHaveBeenCalled();
});
