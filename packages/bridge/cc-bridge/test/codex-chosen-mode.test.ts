import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAttachManager } from "../src/attach-manager.js";
import { createCodexAdapter } from "../src/engine/codex-adapter.js";
import { sanitizeLocalCommand } from "../src/local-channel/allowlist.js";
import { sessionOwnership } from "../src/session-ownership.js";
import type { ChildLike } from "../src/session-runner.js";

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
type Bridge = ReturnType<typeof bridge>;

let root: string;
const stops: Array<() => void> = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "chosen-mode-")); });
afterEach(() => { for (const stop of stops.splice(0)) stop(); fs.rmSync(root, { recursive: true, force: true }); });

/** The real send path, Codex adapter and creation records. Only the Codex process is a stand-in. */
function bridge() {
  const children: Array<{ requests: Request[]; stdout: EventEmitter; process: EventEmitter }> = [];
  const manager = createAttachManager({
    engine: "codex",
    allowRemoteAttach: true,
    ownership: sessionOwnership("codex", "user", "device", root),
    send: () => {},
    adapterFactory: (approvalMode) => createCodexAdapter({ approvalMode }),
    spawn: () => {
      const child = { requests: [] as Request[], stdout: new EventEmitter(), process: new EventEmitter() };
      children.push(child);
      return {
        stdin: { write: (line: string) => { child.requests.push(JSON.parse(line) as Request); } },
        stdout: child.stdout, kill() {},
        on: (name: string, listener: (...args: unknown[]) => void) => { child.process.on(name, listener); },
      } as unknown as ChildLike;
    },
  });
  stops.push(() => manager.stopAll());
  const answer = async (method: string, result: unknown) => {
    const child = children.at(-1)!;
    const request = child.requests.findLast((r) => r.method === method);
    expect(request, method).toBeDefined();
    child.stdout.emit("data", Buffer.from(JSON.stringify({ id: request!.id, result }) + "\n"));
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };
  return {
    children, manager,
    create: async (approvalMode?: string) => {
      manager.handle({ type: "cc_create_turn", provisionalSessionId: "new:phone", intentId: "create", cwd, content: "start",
        ...(approvalMode ? { approvalMode } : {}) } as never);
      await answer("initialize", { userAgent: "codex/fixture" });
      await answer("thread/start", { thread: { id: sessionId, cwd } });
    },
    exit: () => { for (const name of ["exit", "close"]) children.at(-1)!.process.emit(name, 0, null); },
    /** The permissions of the newest process, which has to resume the session. */
    resumed: async () => {
      await answer("initialize", { userAgent: "codex/fixture" });
      return children.at(-1)!.requests.findLast((r) => r.method === "thread/resume")?.params;
    },
  };
}
const phoneSends = (f: Bridge) => f.manager.handle({ type: "cc_send", sessionId, requestId: "phone", content: "hello", cwd } as never);
const phoneOpens = (f: Bridge) => f.manager.handle({ type: "cc_attach", sessionId, cwd } as never);

describe("the mode a Codex session was created with", () => {
  it.each([
    ["on-request", asks], ["on-failure", asksMore], ["never", fullAccess], [undefined, fullAccess], ["something-new", fullAccess],
  ])("%s applies again when Codex ended and the phone goes on", async (mode, expected) => {
    for (const goesOn of [phoneSends, phoneOpens]) {
      fs.rmSync(root, { recursive: true, force: true });
      const f = bridge();
      await f.create(mode);
      f.exit();
      goesOn(f);
      expect(f.children).toHaveLength(2);
      expect(await f.resumed()).toMatchObject({ threadId: sessionId, ...expected });
    }
  });

  it.each([
    ["the phone left", (f: Bridge) => { f.manager.handle({ type: "cc_detach", sessionId } as never); return f; }],
    ["the connection was lost", (f: Bridge) => { f.manager.stopRemote(); return f; }],
    ["the bridge restarted", (f: Bridge) => { f.manager.stopAll(); return bridge(); }],
  ])("applies again after %s", async (_, leave) => {
    for (const goesOn of [phoneSends, phoneOpens]) {
      fs.rmSync(root, { recursive: true, force: true });
      const before = bridge();
      await before.create("on-request");
      const f = leave(before);
      goesOn(f);
      expect(await f.resumed()).toMatchObject({ threadId: sessionId, ...asks });
    }
  });

  it.each([["on-failure", asksMore], ["on-request", asks], ["never", asks]])("%s and a local message: the stricter one counts", async (mode, expected) => {
    const f = bridge();
    await f.create(mode);
    f.exit();
    const local = sanitizeLocalCommand({ type: "cc_send", sessionId, requestId: "local", content: "hello", cwd });
    if (!local.ok) throw new Error(local.error);
    f.manager.handle(local.msg);
    expect(await f.resumed()).toMatchObject({ threadId: sessionId, ...expected });
  });

  it("lives in the creation record, and a changed record is none", () => {
    const store = (account = "user") => sessionOwnership("codex", account, "device", root);
    store().created("asks", "on-request");
    store().created("plain");
    store().created("asks", "never"); // the first answer stays
    expect([store().chosenMode!("asks"), store().chosenMode!("plain"), store().chosenMode!("unknown")]).toEqual(["on-request", undefined, undefined]);
    expect(store("other").chosenMode!("asks")).toBeUndefined();
    const dir = path.join(root, "cli-creation-v1", fs.readdirSync(path.join(root, "cli-creation-v1"))[0]!);
    const file = fs.readdirSync(dir).map(name => path.join(dir, name)).find(name => fs.readFileSync(name, "utf8").endsWith("on-request"))!;
    for (const change of [(text: string) => text.replace("on-request", "never "), (text: string) => text + "\n", (text: string) => text.slice(0, 70)]) {
      const text = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, change(text));
      expect([store().owns("asks"), store().chosenMode!("asks")]).toEqual([false, undefined]);
      fs.writeFileSync(file, text);
      expect(store().owns("asks")).toBe(true);
    }
  });
});
