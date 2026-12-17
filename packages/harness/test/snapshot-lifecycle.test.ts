import childProcess from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import {
  createCodexRolloutMapper, createSessionSnapshotReader, DispatchDecisionEngine, mapClaudeCodeHookPayload, mapCodexRollout,
  SessionSnapshotStore, type SessionLifecycle, type SessionLifecycleEvent,
} from "../src/index.js";

const T0 = 1_780_000_000_000, DAY = 86_400_000, tmpDirs: string[] = [];
afterEach(() => { for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snap-lifecycle-")); tmpDirs.push(dir); return dir; };
const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");

function applyAll(store: SessionSnapshotStore, events: readonly SessionLifecycleEvent[], sessionId: string): SessionLifecycle[] {
  const seen: SessionLifecycle[] = [];
  for (const event of events) {
    store.apply(event);
    const lifecycle = store.get(sessionId)?.lifecycle;
    if (lifecycle && seen[seen.length - 1] !== lifecycle) seen.push(lifecycle);
  }
  return seen;
}

// Hook payload shapes as written by Claude Code to hook stdin; ids and paths are placeholders.
const CC = { session_id: "cc-session-1", transcript_path: "/home/dev/.claude/projects/-work-app/cc-session-1.jsonl", cwd: "/work/app" };
const CC_HOOKS = [
  { ...CC, hook_event_name: "SessionStart", source: "startup" },
  { ...CC, prompt_id: "p1", permission_mode: "default", hook_event_name: "UserPromptSubmit", prompt: "Create notes.txt" },
  { ...CC, prompt_id: "p1", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "touch notes.txt" } },
  { ...CC, prompt_id: "p1", permission_mode: "default", hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "touch notes.txt" } },
  { ...CC, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" },
  { ...CC, prompt_id: "p1", permission_mode: "default", hook_event_name: "Stop", stop_hook_active: false },
  { ...CC, hook_event_name: "Notification", notification_type: "idle_prompt", message: "Claude is waiting for your input" },
  { ...CC, prompt_id: "p1", hook_event_name: "SessionEnd", reason: "other" },
];

// Codex rollout rows (`~/.codex/sessions/.../rollout-*.jsonl` shape); the approval rows use the protocol event names.
const CX = "cx-thread-1";
const row = (ts: string, payload: Record<string, unknown>) => JSON.stringify({ timestamp: `2026-01-01T00:00:${ts}Z`, type: "event_msg", payload });
const CODEX_ROLLOUT = [
  JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", type: "session_meta", payload: { id: CX, cwd: "/work/svc" } }),
  row("01", { type: "task_started", turn_id: "t1" }),
  JSON.stringify({ timestamp: "2026-01-01T00:00:01Z", type: "turn_context", payload: { cwd: "/work/svc", turn_id: "t1" } }),
  row("02", { type: "item_completed", turn_id: "t1", item: { type: "UserMessage", content: [{ type: "text", text: "Run the migration" }] } }),
  row("03", { type: "exec_approval_request", turn_id: "t1", call_id: "c1", command: ["npm", "run", "migrate"], cwd: "/work/svc" }),
  row("04", { type: "token_count", info: { last_token_usage: { input_tokens: 18_000, output_tokens: 40 } } }),
  row("05", { type: "task_complete", turn_id: "t1" }),
  row("06", { type: "task_started", turn_id: "t2" }),
  row("07", { type: "apply_patch_approval_request", turn_id: "t2", call_id: "c2" }),
  row("08", { type: "turn_aborted", turn_id: "t2", reason: "interrupted" }),
];

test("A5 Claude Code hook payloads map to ordered lifecycle transitions", () => {
  const store = new SessionSnapshotStore({ now: () => T0 });
  const events = CC_HOOKS.map((p, i) => mapClaudeCodeHookPayload(p, { computerId: "mac-1", at: T0 + i })).filter(e => e !== null);
  expect(events.map(e => e.type)).toEqual(["turn_started", "waiting_user", "waiting_user", "turn_completed", "process_exited"]);
  expect(applyAll(store, events, CC.session_id)).toEqual(["working", "waiting_user", "idle_open", "closed_recoverable"]);
  expect(store.get(CC.session_id)).toMatchObject({ engine: "cc", workspaceDir: "/work/app", lastHumanMessage: "Create notes.txt", turnCount: 1 });
  // An approval notification without a type still counts; unrelated or malformed payloads are ignored.
  expect(mapClaudeCodeHookPayload({ ...CC, hook_event_name: "Notification", message: "Claude needs your approval" }, { computerId: "m" })?.type).toBe("waiting_user");
  expect([mapClaudeCodeHookPayload(null, { computerId: "m" }), mapClaudeCodeHookPayload({ hook_event_name: "Stop" }, { computerId: "m" })]).toEqual([null, null]);
});

test("A5 stale Claude Code Stop for an older prompt does not complete the newer turn", () => {
  const store = new SessionSnapshotStore({ now: () => T0 });
  const map = (p: Record<string, unknown>, at: number) => store.apply(mapClaudeCodeHookPayload({ ...CC, ...p }, { computerId: "mac-1", at })!);
  map({ hook_event_name: "UserPromptSubmit", prompt_id: "p1", prompt: "first" }, T0);
  map({ hook_event_name: "UserPromptSubmit", prompt_id: "p2", prompt: "second" }, T0 + 2);
  map({ hook_event_name: "Stop", prompt_id: "p1" }, T0 + 3);
  expect(store.get(CC.session_id)).toMatchObject({ lifecycle: "working", activeTurnId: "p2", turnCount: 2 });
});

test("A5 Codex rollout events map to ordered lifecycle transitions including process exit", () => {
  const store = new SessionSnapshotStore({ now: () => T0 });
  const events = mapCodexRollout(CODEX_ROLLOUT, { computerId: "mac-1", exitedAt: Date.parse("2026-01-01T00:00:09Z") });
  expect(events.map(e => e.type)).toEqual([
    "turn_started", "turn_started", "waiting_user", "turn_completed", "turn_started", "waiting_user", "turn_completed", "process_exited",
  ]);
  expect(applyAll(store, events, CX)).toEqual(["working", "waiting_user", "idle_open", "working", "waiting_user", "idle_open", "closed_recoverable"]);
  // The prompt row re-announces the running turn: message recorded, turn counted once.
  expect(store.get(CX)).toMatchObject({ engine: "codex", workspaceDir: "/work/svc", lastHumanMessage: "Run the migration", turnCount: 2, contextTokens: 18_000 });
  const mapper = createCodexRolloutMapper({ computerId: "m" });
  expect([mapper.map(row("01", { type: "task_started", turn_id: "x" })), mapper.map("{not json"), mapper.processExited(1)]).toEqual([null, null, null]);
});

test("A5 time passing alone never changes lifecycle", () => {
  let now = T0;
  const dir = tmp(), journalPath = path.join(dir, "snap.jsonl");
  const store = new SessionSnapshotStore({ now: () => now, journalPath });
  const start = (id: string) => store.apply({ type: "turn_started", sessionId: id, engine: "cc", computerId: "mac-1", workspaceDir: "/work/app", at: now });
  start("working"); start("waiting"); start("idle"); start("closed"); start("archived");
  store.apply({ type: "waiting_user", sessionId: "waiting", at: now });
  store.apply({ type: "turn_completed", sessionId: "idle", at: now });
  store.apply({ type: "process_exited", sessionId: "closed", at: now });
  store.apply({ type: "archived", sessionId: "archived", at: now });
  const before = store.list({ includeArchived: true }).map(c => [c.sessionId, c.lifecycle]);
  expect(before).toEqual([["working", "working"], ["waiting", "waiting_user"], ["idle", "idle_open"], ["closed", "closed_recoverable"], ["archived", "archived"]]);
  for (const days of [1, 7, 30, 400]) {
    now = T0 + days * DAY;
    expect(store.list({ includeArchived: true }).map(c => [c.sessionId, c.lifecycle])).toEqual(before);
    expect(new SessionSnapshotStore({ now: () => now, journalPath }).list({ includeArchived: true }).map(c => [c.sessionId, c.lifecycle])).toEqual(before);
  }
  // Only cache warmth is clock-derived; it is not a lifecycle state.
  expect(store.get("idle")?.cacheState).toBe("cold");
});

test("A5 snapshot and lifecycle sources have no timer-driven state changes", () => {
  const files = [path.join(SRC, "snapshot.ts"), ...fs.readdirSync(path.join(SRC, "lifecycle")).map(f => path.join(SRC, "lifecycle", f))];
  expect(files.length).toBeGreaterThanOrEqual(4);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    expect(text, file).not.toMatch(/\b(?:setTimeout|setInterval|setImmediate|queueMicrotask|requestAnimationFrame)\b|node:timers/);
    expect(text, file).not.toMatch(/\bfetch\s*\(|node:(?:https?|net|child_process|worker_threads)|\bspawn\w*\(|\bexec\w*\(/);
  }
});

test("Rule1 process exit with the native record present stays closed_recoverable forever", () => {
  let now = T0;
  const store = new SessionSnapshotStore({ now: () => now });
  store.apply({ type: "turn_started", sessionId: "s1", engine: "codex", computerId: "mac-1", workspaceDir: "/work/app", at: now });
  store.apply({ type: "turn_completed", sessionId: "s1", at: now + 1 });
  store.apply({ type: "process_exited", sessionId: "s1", at: now + 2 });
  store.apply({ type: "turn_started", sessionId: "s2", engine: "cc", computerId: "mac-1", workspaceDir: "/work/app", at: now });
  store.apply({ type: "window_closed", sessionId: "s2", at: now + 2 });
  now += 3_650 * DAY;
  expect(store.list().map(c => [c.sessionId, c.lifecycle, c.archiveReason])).toEqual([
    ["s1", "closed_recoverable", undefined], ["s2", "closed_recoverable", undefined],
  ]);
});

test("Rule1 only a user archive or a removed native record archives, and archived cards are retained", () => {
  const store = new SessionSnapshotStore({ now: () => T0 });
  for (const id of ["user", "removed", "both"]) {
    store.apply({ type: "turn_started", sessionId: id, engine: "cc", computerId: "mac-1", workspaceDir: "/work/app", at: T0 });
    store.apply({ type: "process_exited", sessionId: id, at: T0 + 1 });
  }
  store.apply({ type: "archived", sessionId: "user", at: T0 + 2 });
  store.apply({ type: "native_record_removed", sessionId: "removed", at: T0 + 2 });
  store.apply({ type: "native_record_removed", sessionId: "both", at: T0 + 2 });
  store.apply({ type: "archived", sessionId: "both", at: T0 + 3 });
  store.apply({ type: "process_exited", sessionId: "removed", at: T0 + 4 });
  expect(store.list()).toEqual([]);
  expect(store.list({ includeArchived: true }).map(c => [c.sessionId, c.lifecycle, c.archiveReason])).toEqual([
    ["user", "archived", "user_archived"], ["removed", "archived", "native_record_removed"], ["both", "archived", "native_record_removed"],
  ]);
});

test("A6 closed card is still there as closed_recoverable after process exit and store restart", () => {
  const journalPath = path.join(tmp(), "snapshots.jsonl");
  const first = new SessionSnapshotStore({ now: () => T0, journalPath });
  first.register({ sessionId: "s1", engine: "cc", computerId: "mac-1", workspaceDir: "/work/app", gitContext: { repoRoot: "/work/app", branch: "main" }, workItemId: "wi_1" }, T0);
  first.apply({ type: "turn_started", sessionId: "s1", turnId: "t1", humanMessage: "Fix the parser", contextTokens: 9_000 });
  first.apply({ type: "turn_completed", sessionId: "s1", turnId: "t1", toolEditedFiles: ["src/parser.ts"], contextTokens: 12_000 });
  first.apply({ type: "process_exited", sessionId: "s1" });
  expect(fs.statSync(journalPath).mode & 0o777).toBe(0o600);
  const card = first.get("s1");

  const second = new SessionSnapshotStore({ now: () => T0 + 30 * DAY, journalPath });
  expect(second.get("s1")).toEqual({ ...card, cacheState: "cold" });
  expect(second.list({ lifecycles: ["closed_recoverable"] }).map(c => c.sessionId)).toEqual(["s1"]);
  // A stale turn replayed after restart is still rejected, and the resumed session keeps appending.
  second.apply({ type: "turn_completed", sessionId: "s1", turnId: "t1", at: T0 + 30 * DAY });
  second.apply({ type: "turn_started", sessionId: "s1", turnId: "t2", at: T0 + 30 * DAY });
  expect(new SessionSnapshotStore({ journalPath }).get("s1")).toMatchObject({ lifecycle: "working", turnCount: 2, touchedFiles: ["src/parser.ts"] });
});

test("A6 journal replay tolerates a truncated final line and resumes on a fresh line", () => {
  const journalPath = path.join(tmp(), "snapshots.jsonl");
  const store = new SessionSnapshotStore({ journalPath, now: () => T0 });
  store.apply({ type: "turn_started", sessionId: "s1", engine: "codex", computerId: "mac-1", workspaceDir: "/work/app" });
  store.apply({ type: "process_exited", sessionId: "s1" });
  fs.appendFileSync(journalPath, '{"v":1,"kind":"event","event":{"type":"archi');
  const restarted = new SessionSnapshotStore({ journalPath, now: () => T0 });
  expect([restarted.replaySkippedLines, restarted.get("s1")?.lifecycle]).toEqual([1, "closed_recoverable"]);
  restarted.apply({ type: "native_record_removed", sessionId: "s1", at: T0 + 1 });
  const again = new SessionSnapshotStore({ journalPath });
  expect([again.replaySkippedLines, again.get("s1")?.archiveReason]).toEqual([1, "native_record_removed"]);
});

test("A7 a session started under a registered test root is excluded", () => {
  const root = tmp(), journalPath = path.join(tmp(), "snap.jsonl");
  const store = new SessionSnapshotStore({ testRoots: [root, "/work/e2e-root/"], journalPath });
  const start = (sessionId: string, workspaceDir: string) =>
    store.apply({ type: "turn_started", sessionId, engine: "cc", computerId: "mac-1", workspaceDir });
  expect(start("in-root", root)).toBeNull();
  expect(start("nested", path.join(root, "pkg", "a"))).toBeNull();
  // Native records report the resolved cwd (macOS temp dirs live behind a symlink).
  expect(start("resolved", fs.realpathSync.native(root))).toBeNull();
  expect(start("custom", "/work/e2e-root/run-3")).toBeNull();
  expect(store.apply({ type: "turn_completed", sessionId: "in-root" })).toBeNull();
  expect(start("real", "/work/app")?.sessionId).toBe("real");
  expect(new SessionSnapshotStore({ journalPath }).list().map(c => c.sessionId)).toEqual(["real"]);
});

test("A7 a session listed in the test registry file is excluded, including after it was first seen", () => {
  const dir = tmp(), testRegistryPath = path.join(dir, "test-sessions.txt");
  fs.writeFileSync(testRegistryPath, "# test sessions\nreg-1\n");
  const store = new SessionSnapshotStore({ testRegistryPath });
  const start = (sessionId: string) => store.apply({ type: "turn_started", sessionId, engine: "codex", computerId: "mac-1", workspaceDir: "/work/app" });
  expect(start("reg-1")).toBeNull();
  expect(start("later")?.sessionId).toBe("later");
  fs.writeFileSync(testRegistryPath, JSON.stringify(["reg-1", "later", "via-refresh"]));
  expect(store.apply({ type: "turn_completed", sessionId: "later" })).toBeNull();
  expect(store.get("later")).toBeUndefined();
  expect(start("via-refresh")).toBeNull();
  // A half-written registry keeps the previous ids instead of failing the event.
  fs.writeFileSync(testRegistryPath, '["reg-1", "la');
  expect([store.isTestSession({ sessionId: "via-refresh" }), store.isTestSession({ sessionId: "other" })]).toEqual([true, false]);
  expect(new SessionSnapshotStore({ testRegistryPath: path.join(dir, "missing.json") }).isTestSession({ sessionId: "reg-1" })).toBe(false);
});

test("A7 a normal directory with a similar name is not excluded, and either rule alone excludes", () => {
  const testRegistryPath = path.join(tmp(), "registry.json");
  fs.writeFileSync(testRegistryPath, JSON.stringify(["listed"]));
  const store = new SessionSnapshotStore({ testRoots: ["/work/test-harness-fixtures", "/work/e2e-root"], testRegistryPath });
  for (const dir of ["/work/test-harness-fixtures-notes", "/work/e2e-root-notes", "/work/e2e", "/work/test-harness-fixtures-notes/sub"]) {
    expect(store.isTestSession({ sessionId: "normal", workspaceDir: dir }), dir).toBe(false);
  }
  expect(store.isTestSession({ sessionId: "listed", workspaceDir: "/work/app" })).toBe(true);
  expect(store.isTestSession({ sessionId: "normal", workspaceDir: "/work/e2e-root" })).toBe(true);
  // Built-in synthetic markers still apply without configuration.
  expect(new SessionSnapshotStore().isTestSession({ sessionId: "test-harness-1", workspaceDir: "/work/app" })).toBe(true);
  expect(store.apply({ type: "turn_started", sessionId: "normal", engine: "cc", computerId: "m", workspaceDir: "/work/test-harness-fixtures-notes" })?.lifecycle).toBe("working");
});

test("A8 scheduler and UI read through one shared SessionSnapshotReader", () => {
  const store = new SessionSnapshotStore({ now: () => T0 });
  const reader = createSessionSnapshotReader(store);
  expect([Object.isFrozen(reader), Object.keys(reader).sort()]).toEqual([true, ["get", "getByRef", "list"]]);
  store.apply({ type: "turn_started", sessionId: "s1", engine: "cc", computerId: "mac-1", workspaceDir: "/work/app", at: T0, humanMessage: "Edit src/auth.ts" });
  store.apply({ type: "turn_completed", sessionId: "s1", at: T0, toolEditedFiles: ["src/auth.ts"] });
  const engine = new DispatchDecisionEngine({ snapshots: reader, now: () => T0 });
  const decision = engine.decide({ taskId: "t", prompt: "Update src/auth.ts", workspaceDir: "/work/app", targetFiles: ["src/auth.ts"] });
  const uiRows = reader.list({ workspaceDir: "/work/app" }).map(c => ({ id: c.sessionId, state: c.lifecycle }));
  expect([decision.selectedSession?.sessionId, uiRows]).toEqual(["s1", [{ id: "s1", state: "idle_open" }]]);
  // The view is live and read-only: changes show up, mutation of returned cards does not leak back.
  store.apply({ type: "process_exited", sessionId: "s1", at: T0 + 1 });
  reader.get("s1")!.touchedFiles.push("x");
  expect(reader.get("s1")).toMatchObject({ lifecycle: "closed_recoverable", touchedFiles: ["src/auth.ts"] });
});

test("A8 get/list and journal replay make zero network, process, or model calls", async () => {
  const journalPath = path.join(tmp(), "snap.jsonl");
  const seed = new SessionSnapshotStore({ journalPath, now: () => T0 });
  for (const event of mapCodexRollout(CODEX_ROLLOUT, { computerId: "mac-1", exitedAt: T0 })) seed.apply(event);

  const calls: string[] = [];
  const spies = [
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => { calls.push("fetch"); throw new Error("blocked"); }),
    ...([[http, "http"], [https, "https"]] as const).flatMap(([mod, name]) => (["request", "get"] as const).map(fn =>
      vi.spyOn(mod, fn).mockImplementation((() => { calls.push(`${name}.${fn}`); throw new Error("blocked"); }) as never))),
    ...(["connect", "createConnection"] as const).map(fn =>
      vi.spyOn(net, fn).mockImplementation((() => { calls.push(`net.${fn}`); throw new Error("blocked"); }) as never)),
    ...(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const).map(fn =>
      vi.spyOn(childProcess, fn).mockImplementation((() => { calls.push(`child_process.${fn}`); throw new Error("blocked"); }) as never)),
  ];
  syncBuiltinESMExports();
  try {
    // Control: the stubs do observe calls.
    await expect(fetch("http://127.0.0.1:9/")).rejects.toThrow("blocked");
    expect(() => childProcess.execFileSync("true")).toThrow("blocked");
    expect(calls.splice(0)).toEqual(["fetch", "child_process.execFileSync"]);

    const replayed = new SessionSnapshotStore({ journalPath, now: () => T0 });
    const reader = createSessionSnapshotReader(replayed);
    for (let i = 0; i < 50; i++) {
      reader.get(CX); reader.list(); reader.list({ includeArchived: true, engines: ["codex"], lifecycles: ["closed_recoverable"] });
    }
    expect(reader.get(CX)?.lifecycle).toBe("closed_recoverable");
    expect(calls).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
    syncBuiltinESMExports();
  }
});

test("legacy journal entries are read only in an unscoped store", () => {
  const journalPath = path.join(tmp(), "legacy.jsonl");
  const seed = { sessionId: "legacy", engine: "cc", computerId: "mac", workspaceDir: "/work" };
  const entries = [
    { kind: "register", seed, at: T0 },
    { kind: "event", event: { ...seed, type: "turn_started", humanMessage: "protected instruction", at: T0 + 1 } },
    { kind: "register", seed: { ...seed, sessionId: "bound", accountScope: "a" }, at: T0 },
    { kind: "event", event: { sessionId: "bound", type: "turn_started", humanMessage: "legacy content", at: T0 + 2 } },
  ];
  fs.writeFileSync(journalPath, entries.map(r => JSON.stringify({ v: 1, ...r })).join("\n"));
  expect(new SessionSnapshotStore({ journalPath }).get("legacy")?.lastHumanMessage).toBe("protected instruction");
  for (const accountScope of ["a", "b"]) {
    const store = new SessionSnapshotStore({ journalPath, accountScope });
    expect(store.get("legacy")).toBeUndefined();
    expect(store.get("bound")?.lastHumanMessage ?? null).toBeNull();
  }
});
