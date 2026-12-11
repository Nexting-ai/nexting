import { afterEach, expect, test } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCodexSidebarUnreadReader, projectCodexUnread } from "../src/codex-sidebar-unread.js";
import type { SessionInfo } from "../src/types.js";

// Native Desktop's default local execution-host key, independent of the parser.
const local = "local:092af2cb59bdd804c6f7f1cd1d85464b682974e43cd517397d25510024034d1c";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});
async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sidebar-unread-"));
  dirs.push(dir);
  const file = path.join(dir, "state.json");
  let identity: string | null = "alice";
  return {
    file,
    read: createCodexSidebarUnreadReader(file, () => identity),
    select: (id: string | null) => { identity = id; },
    save: async (state: unknown) => {
      await fs.writeFile(file + ".tmp", JSON.stringify(state));
      await fs.rename(file + ".tmp", file);
    },
  };
}
function state(ids: string[]) {
  return {
    "electron-thread-read-state-v1": {
      version: 1,
      unreadByIdentity: {
        alice: { [local]: ids, "ssh:other": ["one"] },
        bob: { [local]: ["one"] },
      },
    },
  };
}

test("Desktop read clears exactly its cached row and the next unread turn restores it", async () => {
  const f = await fixture();
  const rows = ["one", "two"].map(sessionId => ({
    sessionId, status: "idle", hasUnreadTurn: true,
  } as SessionInfo));
  const markers = async () => projectCodexUnread(rows, await f.read()).map(row => row.hasUnreadTurn);
  await f.save(state(["one", "TWO"]));
  expect(await markers()).toEqual([true, true]);
  await f.save(state(["two"]));
  expect(await markers()).toEqual([false, true]);
  f.select("bob");
  expect(await markers()).toEqual([true, false]);
  f.select("fresh-account");
  expect(await markers()).toEqual([false, false]);
  f.select("alice");
  await f.save(state(["one", "two"]));
  expect(await markers()).toEqual([true, true]);
});

test("keeps the same account's observation during a failed read and recovers on replacement", async () => {
  const f = await fixture();
  await f.save(state(["two"]));
  expect(await f.read()).toEqual(new Set(["two"]));
  await fs.writeFile(f.file, "{");
  expect(await f.read()).toEqual(new Set(["two"]));
  f.select("bob");
  expect(await f.read()).toBeUndefined();
  await f.save(state([]));
  f.select("alice");
  expect(await f.read()).toEqual(new Set());
});

test("uses the legacy local list only in the legacy layout", async () => {
  const f = await fixture();
  const legacy = { "electron-persisted-atom-state": { "unread-thread-ids-by-host-v1": { local: ["old"] } } };
  await f.save(legacy);
  expect(await f.read()).toEqual(new Set(["old"]));
  await f.save({ ...legacy, ...state([]) });
  expect(await f.read()).toEqual(new Set());
  f.select(null);
  expect(await f.read()).toBeUndefined();
});
