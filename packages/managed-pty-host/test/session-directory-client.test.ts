import test from "node:test";
import assert from "node:assert/strict";
import { AGENT_BOARD_LIMITS, measureSessionDirectoryPersistedBytes } from "@nexting/managed-pty";
import { projectSessionDirectory, sessionDirectoryScope, SessionDirectoryPublisher } from "../src/session-directory-client.js";

const scope = sessionDirectoryScope("Example", "device-a");
const first = { engine: "cc", sessionId: "one", displayTitle: "Plan" };
const second = { engine: "codex", sessionId: "two", displayTitle: "Test" };

test("account and device partition local directories, including after a change of account", () => {
  assert.equal(scope, sessionDirectoryScope(" example ", "device-a "));
  assert.notEqual(scope, sessionDirectoryScope("example", "device-b"));
  assert.notEqual(scope, sessionDirectoryScope("other", "device-a"));
  assert.throws(() => sessionDirectoryScope("", "device-a"));
});

test("visible order wins, with no provisional native IDs or relative workspace paths", () => {
  const { entries } = projectSessionDirectory(scope, [
    first, { ...first, engine: "claude", displayTitle: "Duplicate" },
    { ...second, workspaceRoot: "relative" }, { ...second, resumeBlocked: true },
    { ...second, sessionId: "new:123" },
    { ...second, sessionId: "pty_0000000000000001", archived: true },
  ]);
  assert.deepEqual(entries.map((e) => [e.engine, e.nativeSessionId, e.sidebarOrder, e.resumable]),
    [["claude", "one", 0, true], ["codex", "two", 1, false], ["codex", undefined, undefined, false]]);
  assert.equal(entries[2]?.ptyId, "pty_0000000000000001");
});

test("Unicode titles and long paths stay inside the persisted byte budget", () => {
  const rows = Array.from({length: 650}, (_, i) => ({...first, sessionId: String(i),
    displayTitle: "文".repeat(200), workspaceRoot: "/" + "名".repeat(500)}));
  const { entries } = projectSessionDirectory(scope, rows);
  assert.ok(entries.length > 0 && entries.length < AGENT_BOARD_LIMITS.maxSessionDirectoryEntries);
  assert.ok(measureSessionDirectoryPersistedBytes(scope, entries) <= AGENT_BOARD_LIMITS.maxSessionDirectoryBytes);
});

test("serializes updates, retries failed sends, replays on reconnect and forgets on logout", async () => {
  const pub = new SessionDirectoryPublisher(scope);
  const titles: string[] = [];
  let fail = true;
  const client = { async boardSyncSessionDirectory({entries}: {entries: {displayTitle?:string}[]}) {
    if (fail) { fail = false; throw new Error("offline"); }
    titles.push(entries[0]?.displayTitle ?? "");
    if (titles.length === 1) pub.update([second]);
    return { scopeId: scope, count: entries.length, updatedAt: Date.now() };
  }};
  pub.update([first]);
  assert.equal(await pub.flush(null), false);
  assert.equal(await pub.flush(client), false);
  assert.deepEqual(await Promise.all([pub.flush(client), pub.flush(client)]), [true, true]);
  pub.update([second]);
  await pub.flush(client);
  await pub.flush({...client});
  pub.clear();
  assert.equal(await pub.flush({...client}), false);
  assert.deepEqual(titles, ["Plan", "Test", "Test"]);
});
