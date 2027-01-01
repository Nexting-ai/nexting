import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { termInputToSessionSend } from "../src/adopt-harness.js";
import { createAttachManager } from "../src/attach-manager.js";
import { createCodexAdapter } from "../src/engine/codex-adapter.js";
import { sanitizeLocalCommand } from "../src/local-channel/allowlist.js";
import type { ChildLike, FrameSink } from "../src/session-runner.js";

// The adapter resolves the installed CLI; CI machines have none.
vi.mock("../src/cli-paths.js", async original => ({
  ...await original<typeof import("../src/cli-paths.js")>(),
  resolveCliForLaunch: () => "/synthetic/codex",
}));

const cwd = process.cwd();
const sessionId = "10000000-0000-4000-8000-000000000001";
const asks = { approvalPolicy: "on-request", sandbox: "workspace-write" };
const asksMore = { approvalPolicy: "untrusted", sandbox: "workspace-write" };
const fullAccess = { approvalPolicy: "never", sandbox: "danger-full-access" };
type Request = { id?: number; method?: string; params?: Record<string, unknown> };

const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

const sanitized = (msg: Record<string, unknown>) => {
  const result = sanitizeLocalCommand(msg);
  if (!result.ok) throw new Error(result.error);
  return result.msg;
};

/** The real send path and Codex adapter. Only the Codex process is a stand-in. */
function bridge() {
  const sent: unknown[] = [];
  const children: Array<{ requests: Request[]; stdout: EventEmitter }> = [];
  const sinks: FrameSink[] = [];
  let desktopClosed = false;
  const manager = createAttachManager({
    engine: "codex",
    allowRemoteAttach: true,
    ownership: { owns: () => true, created: () => {} },
    send: (frame) => { sent.push(frame); },
    desktopOwnerLost: () => desktopClosed,
    adapterFactory: (approvalMode) => {
      const adapter = createCodexAdapter({ approvalMode });
      return { ...adapter, setEventSink: (sink) => { sinks.push(sink); adapter.setEventSink?.(sink); } };
    },
    spawn: () => {
      const child = { requests: [] as Request[], stdout: new EventEmitter() };
      children.push(child);
      return {
        stdin: { write: (line: string) => { child.requests.push(JSON.parse(line) as Request); } },
        stdout: child.stdout, on() {}, kill() {},
      } as unknown as ChildLike;
    },
  });
  stops.push(() => manager.stopAll());
  const answer = async (method: string, result: unknown) => {
    const child = children.at(-1)!;
    const request = child.requests.findLast((r) => r.method === method);
    expect(request, method).toBeDefined();
    child.stdout.emit("data", Buffer.from(JSON.stringify({ id: request!.id, result }) + "\n"));
    await Promise.resolve();
    await Promise.resolve();
  };
  const params = (method: string) => children.at(-1)!.requests.findLast((r) => r.method === method)?.params;
  return {
    children, manager, params, sent,
    local: (msg: Record<string, unknown>) => manager.handle(sanitized(msg)),
    /** Codex Desktop had this conversation open and was closed. */
    closeDesktop: () => { desktopClosed = true; },
    /** Codex Desktop answers that it does not have this conversation open. */
    desktopMiss: (requestId: string) => sinks.at(-1)!({
      type: "event", kind: "send_receipt", payload: { requestId, ok: false, error: "desktop_thread_not_open" },
    }),
    ready: async () => {
      await answer("initialize", { userAgent: "codex/fixture" });
      await answer("thread/resume", { thread: { id: sessionId, cwd } });
    },
  };
}

describe("a local message to Codex", () => {
  it("asks for approval when it has to start Codex", async () => {
    const f = bridge();
    f.local({ type: "cc_send", sessionId, requestId: "local", content: "hello", cwd, approvalMode: "never" });
    await f.ready();
    expect(f.params("thread/resume")).toMatchObject(asks);
    expect(f.params("turn/start")).toMatchObject({ approvalPolicy: "on-request" });
    expect(f.params("turn/start")).not.toMatchObject({ sandboxPolicy: { type: "dangerFullAccess" } });
  });

  it("keeps the mode of a session that already runs", async () => {
    const f = bridge();
    f.manager.handle({ type: "cc_attach", sessionId, cwd, approvalMode: "never" });
    await f.ready();
    f.local({ type: "cc_send", sessionId, requestId: "local", content: "hello", cwd });
    expect(f.children).toHaveLength(1);
    expect(f.params("thread/resume")).toMatchObject(fullAccess);
  });

  it("starts no second Codex when Codex Desktop does not have the conversation open", () => {
    const f = bridge();
    f.manager.handle({ type: "cc_attach", sessionId, cwd });
    f.local({ type: "cc_send", sessionId, requestId: "local", content: "hello", cwd });
    f.desktopMiss("local");
    expect(f.children).toHaveLength(1);
    expect(f.sent).toContainEqual(expect.objectContaining({ sessionId, kind: "send_receipt",
      payload: { requestId: "local", ok: false, error: "desktop_thread_not_open" } }));
  });

  it.each([
    ["on-failure", "local", asksMore], ["never", "local", asks],
    ["on-failure", "phone", asksMore], ["on-request", "phone", asks], ["never", "phone", fullAccess],
  ])("never asks less than the session's mode %s for a %s message after Codex Desktop closed", async (mode, from, expected) => {
    const f = bridge();
    f.manager.handle({ type: "cc_attach", sessionId, cwd, approvalMode: mode });
    f.closeDesktop();
    const message = { type: "cc_send", sessionId, requestId: from, content: "hello", cwd };
    if (from === "local") f.local(message); else f.manager.handle(message);
    expect(f.children).toHaveLength(2);
    await f.ready();
    expect(f.params("thread/resume")).toMatchObject(expected);
  });

  it("asks when a terminal message is turned into a send", async () => {
    const f = bridge();
    const input = sanitized({ type: "cc_term_input", termId: "harness-1", sessionId, requestId: "local", data: "hello\r" });
    f.manager.handle(termInputToSessionSend({ ...input, cwd } as Parameters<typeof termInputToSessionSend>[0])!);
    await f.ready();
    expect(f.params("thread/resume")).toMatchObject(asks);
  });

  it("leaves a phone message as it was", async () => {
    const f = bridge();
    f.manager.handle({ type: "cc_send", sessionId, requestId: "phone", content: "hello", cwd, approvalMode: "on-request" });
    await f.ready();
    expect(f.params("thread/resume")).toMatchObject(fullAccess);
  });
});
