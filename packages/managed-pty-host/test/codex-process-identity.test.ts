import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as reconciler from "../src/session-reconciler.js";

const main = "018eaf29-1e82-74e4-b529-004400112233";
const child = "018eaf29-1e83-74e4-b529-004400112234";
const leaf = "018eaf29-1e84-74e4-b529-004400112235";
const other = "018eaf29-1e85-74e4-b529-004400112236";

function sandbox(t: import("node:test").TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), "open-threads-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "sessions");
  mkdirSync(dir);
  const file = (id: string, prefix = "test") => path.join(dir, `rollout-${prefix}-${id}.jsonl`);
  function save(id: string, extra: object = {}) {
    const payload = { id, ...extra };
    writeFileSync(file(id), JSON.stringify({ type: "session_meta", payload }) + "\n");
    return file(id);
  }
  const open = (...files: string[]) => ["p21", ...files.map(f => "n" + f)].join("\n");
  const resolve = (...files: string[]) =>
    reconciler.resolveSessionForPtyPid(21, reconciler.codexOpenSessions(open(...files)), () => null);
  return { root, file, save, resolve, open };
}

test("one holder with a complete Codex thread tree identifies only its root, regardless of order", t => {
  const { save, resolve, open } = sandbox(t);
  const parent = save(main, { source: "cli", session_id: main, parent_thread_id: null });
  const nested = save(child, { source: { subagent: { thread_spawn: { parent_thread_id: main } } } });
  const last = save(leaf, { parent_thread_id: child });
  const verified = { state: "verified", sessionId: main };
  assert.deepEqual(resolve(last, nested, parent, last), verified);
  assert.deepEqual(resolve(parent, nested, last), verified);
  assert.deepEqual(resolve(save(other, { session_id: main }), parent), verified);
  const separate = reconciler.codexOpenSessions(open(parent) + "\np22\nn" + nested);
  assert.deepEqual(separate.map(rec => rec.pid), [21, 22]);
  assert.deepEqual(resolve(parent, last), { state: "ambiguous" });
  assert.deepEqual(resolve(parent, nested, save(other)), { state: "ambiguous" });
  assert.deepEqual(resolve(parent, save(child, { source: { subagent: { other: "guardian" } },
    session_id: main, parent_thread_id: main })), verified);
});

test("a child without its live parent stays ambiguous, even when another process holds the parent", () => {
  const agent = { pid: 12, sessionId: child, parentSessionId: main };
  const resolve = (...live: reconciler.LiveSessionRecord[]) =>
    reconciler.resolveSessionForPtyPid(10, live, () => 10);
  assert.deepEqual(resolve(agent), { state: "ambiguous" });
  assert.deepEqual(resolve(agent, { pid: 11, sessionId: main }), { state: "ambiguous" });
  assert.deepEqual(resolve({ pid: 12, sessionId: "", parentMetadataInvalid: true }), { state: "ambiguous" });
});

test("a snapshot reads no single-file PID and inspects at most a bounded number of headers", t => {
  const { save, open, file } = sandbox(t);
  const single = save(main);
  let reads = 0;
  const inspect = () => { reads++; return { ok: true } as const; };
  assert.equal(reconciler.codexOpenSessions(open(single, single), inspect).length, 1);
  const oversized = Array.from({ length: 75 }, (_, index) => file(child, String(index)));
  const records = reconciler.codexOpenSessions(open(...oversized), inspect);
  assert.equal(reads, 0);
  assert.deepEqual(reconciler.resolveSessionForPtyPid(21, records, () => null), { state: "ambiguous" });
});

test("a different profile cannot supply parent metadata through an open-file listing", async t => {
  const home = sandbox(t);
  const separate = sandbox(t);
  const local = home.save(main);
  const outside = separate.save(child, { parent_thread_id: main });
  const seen: string[] = [];
  const live = await reconciler.loadCodexSessions("win32", {
    codexHomeDir: home.root,
    processes: [],
    readCodexRolloutParentId(file, id) {
      seen.push(path.basename(file));
      return reconciler.inspectCodexRolloutParent(file, id);
    },
    win32Exec: () => ({ status: 0, stderr: "", stdout: JSON.stringify({ ok: true,
      entries: [local, outside].map(file => ({ pid: 20, command: "codex", path: file })) }) }),
  });
  assert.deepEqual(seen, [path.basename(local)]);
  assert.deepEqual(reconciler.resolveSessionForPtyPid(20, live, () => null), { state: "ambiguous" });
});

test("unrelated, conflicting or incomplete evidence never turns multiple live IDs into one", t => {
  const { save, file, resolve } = sandbox(t);
  const parent = save(main);
  for (const extra of [
    { id: other, parent_thread_id: main }, { parent_thread_id: child }, { parent_thread_id: null, session_id: main },
    { parent_thread_id: other, source: { subagent: { thread_spawn: { parent_thread_id: main } } } },
    { source: { subagent: { thread_spawn: {} } }, session_id: main }, { parent_thread_id: main, session_id: other },
  ]) assert.deepEqual(resolve(parent, save(child, extra)), { state: "ambiguous" });
  assert.deepEqual(resolve(save(child, { parent_thread_id: leaf }), save(leaf, { parent_thread_id: child }), parent),
    { state: "ambiguous" });
  const valid = JSON.stringify({ type: "session_meta", payload: { id: child, parent_thread_id: main } });
  for (const body of ["{\n" + valid + "\n", " ".repeat(70_000) + valid + "\n", valid.slice(0, -1),
    valid.replace("session_meta", "event_msg") + "\n"]) {
    writeFileSync(file(child), body);
    assert.deepEqual(resolve(parent, file(child)), { state: "ambiguous" });
  }
  const childPath = save(child, { parent_thread_id: main });
  const twin = file(child, "second");
  writeFileSync(twin, valid + "\n");
  assert.deepEqual(resolve(parent, childPath, twin), { state: "ambiguous" });
  if (process.platform !== "win32") {
    rmSync(twin);
    symlinkSync(childPath, twin);
    assert.deepEqual(resolve(parent, twin), { state: "ambiguous" });
  }
});

test("Windows open files use the same parent proof and drop unrelated readers before grouping", async t => {
  const { save, root } = sandbox(t);
  const host = save(main);
  const sub = save(child, { parent_thread_id: main });
  const foreign = save(other);
  const live = await reconciler.loadCodexSessions("win32", {
    codexHomeDir: root, processes: [],
    win32Exec: () => ({ status: 0, stderr: "", stdout: JSON.stringify({ ok: true, entries: [
      { pid: 41, command: "codex.exe", path: sub },
      { pid: 41, command: "codex.exe", path: host },
      { pid: 65, command: "editor.exe", path: foreign },
    ] }) }),
  });
  assert.equal(live.length, 2);
  assert.deepEqual(live.find(item => item.sessionId === child),
    { pid: 41, sessionId: child, parentSessionId: main });
  assert.deepEqual(reconciler.resolveSessionForPtyPid(41, live, () => null),
    { state: "verified", sessionId: main });
});
