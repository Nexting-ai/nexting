import { authorizedDispatchReader, DispatchDecisionEngine } from "../src/scheduler/index.js";
import { pickCodexSessionList } from "../src/codex-list-refresh.js";
import { mergeManagedThreads } from "../src/codex-managed-thread-ledger.js";
import { overlayManagedRunning } from "../src/codex-thread-source.js";
import { indexClaudeSessionFiles, SessionFileLookupError } from "../src/scanner.js";
import { indexCodexSessionFiles, rememberCodexSessionPath, resetCodexSessionPathCacheForTests } from "../src/codex-transcript.js";
import type { SessionInfo } from "../src/types.js";
import fsp from "node:fs/promises";

import { afterAll, beforeAll, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionSnapshotService, updateSidebarObservation } from "../src/session-snapshot/index.js";

const __ciCliEnvKeys = [
  "NEXTING_CC_CLAUDE_BIN",
  "NEXTING_CODEX_BIN",
  "NEXTING_CODEX_QUERY_BIN",
  "NEXTING_CODEX_STANDALONE_BIN",
] as const;
let __ciStubDir: string | undefined;
const __ciPriorEnv = new Map<string, string | undefined>();
beforeAll(() => {
  __ciStubDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-bridge-ci-cli-"));
  const inert = path.join(__ciStubDir, "inert-cli");
  fs.writeFileSync(inert, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  for (const key of __ciCliEnvKeys) {
    __ciPriorEnv.set(key, process.env[key]);
    if (!process.env[key]) process.env[key] = inert;
  }
});
afterAll(() => {
  for (const [key, prior] of __ciPriorEnv) {
    if (prior === undefined) delete process.env[key];
    else process.env[key] = prior;
  }
  __ciPriorEnv.clear();
  if (__ciStubDir) fs.rmSync(__ciStubDir, { recursive: true, force: true });
});

test("live reconciliation, local costs, scope change and process exit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-bridge-"));
  const file = path.join(dir, "native.jsonl");
  let scope = "alice";
  const ref = { accountScope: scope, computerId: "mac", engine: "cc" as const, sessionId: "native" };
  const auth = { accountScope: scope, authorizedComputerIds: ["mac"], authorizedEngines: ["cc"] as const,
    userId: "user", currentAuthorizationRevision: 1 };
  const service = new SessionSnapshotService({ ...ref, dbPath: path.join(dir, "snapshots.sqlite"),
    accountScope: () => scope, findFile: async () => file, registryPath: path.join(dir, "registry") });
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
  try {
    fs.writeFileSync(file, JSON.stringify({ type: "assistant", cwd: "/private/work", timestamp: Date.now(),
      message: { model: "demo", usage: { input_tokens: 48000 }, stop_reason: "end_turn" } }) + "\n");
    await service.triggerSnapshotLiveReconcile([{ sessionId: ref.sessionId, cwd: "/private/work", projectPath: "project",
      title: "sensitive", source: "claude_code", status: "running", summary: null, lastActiveAt: null,
      firstMessageAt: null, lastAgentMessageAt: null, recentMessages: [], totalMessages: 1 }]);
    expect(service.get(ref)).toMatchObject({ lifecycle: "working", contextTokens: 48000 });
    await service.notifySnapshotProcessExited(ref.sessionId);
    expect(service.get(ref)?.lifecycle).toBe("closed_recoverable");
    const result = await service.getDispatchSessionCosts(auth, "secret request");
    expect(result).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/sensitive|private|secret request|recordPath|workspaceDir/);
    expect(await service.getDispatchSessionCosts({ ...auth, authorizedEngines: [] }, "")).toEqual([]);
    scope = "bob";
    expect(await service.getDispatchSessionCosts(auth, "")).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  } finally {
    network.mockRestore();
    await service.shutdown();
    fs.rmSync(dir, { recursive: true });
  }
});

const row = (sessionId: string): SessionInfo => ({
  sessionId, cwd: "/work", projectPath: "project", title: null, source: "claude_code", status: "idle",
  summary: null, lastActiveAt: null, firstMessageAt: null, lastAgentMessageAt: null, recentMessages: [], totalMessages: 0,
});
const identity = { accountScope: "alice", computerId: "mac", engine: "cc" as const };
const auth = { accountScope: "alice", authorizedComputerIds: ["mac"], authorizedEngines: ["cc", "codex"] as const,
  userId: "user", currentAuthorizationRevision: 1 };
function setup(onTestFinished: (cleanup: () => Promise<void>) => void,
    options: Partial<ConstructorParameters<typeof SessionSnapshotService>[0]>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-reconcile-"));
  const service = new SessionSnapshotService({ computerId: identity.computerId, engine: "cc",
    accountScope: () => identity.accountScope, dbPath: path.join(dir, "snapshots.sqlite"),
    registryPath: path.join(dir, "registry"), ...options });
  onTestFinished(async () => {
    vi.restoreAllMocks();
    resetCodexSessionPathCacheForTests();
    await service.shutdown();
    fs.rmSync(dir, { recursive: true });
  });
  return { service, dir };
}

function claudeRecord(ttl = "5m") {
  return JSON.stringify({ type: "assistant", cwd: "/work", timestamp: Date.now() - 420000,
    message: { usage: { input_tokens: 47000, cache_creation: { ["ephemeral_" + ttl + "_input_tokens"]: 1 } }, stop_reason: "end_turn" } }) + "\n";
}

test("managed running overlay takes priority, cached observations cannot renew idle sessions", async ({ onTestFinished }) => {
  const { dir, service } = setup(onTestFinished, { engine: "codex", indexFiles: ids => indexCodexSessionFiles(ids, dir) });
  const managed = ["active", "unlisted"];
  const cached = ["active", "idle"].map(row);
  const projected = overlayManagedRunning(cached, managed, row);
  const observed = Date.now() - 70000;
  for (const r of projected) {
    const file = path.join(dir, "rollout-" + r.sessionId + ".jsonl");
    fs.writeFileSync(file, [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: observed })).join("\n"));
    rememberCodexSessionPath(r.sessionId, file, dir);
  }
  await service.triggerSnapshotLiveReconcile(projected, observed, managed);
  await service.triggerSnapshotLiveReconcile(projected, observed, managed);
  const get = (sessionId: string) => service.get({ ...identity, engine: "codex", sessionId });
  for (const id of managed) expect(get(id)).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  expect(get("idle")?.readStatus).toBe("stale");
});

test.for(["missing", "ambiguous_session", "EACCES"])("lookup failure %s invalidates the old path and cursor", async (failure, { onTestFinished }) => {
  const findFile = vi.fn<() => Promise<string | null>>();
  const { dir, service } = setup(onTestFinished, { findFile });
  const file = path.join(dir, "previous.jsonl");
  fs.writeFileSync(file, claudeRecord());
  const ref = { ...identity, sessionId: "native" };
  findFile.mockResolvedValueOnce(file);
  await service.triggerSnapshotLiveReconcile([row("native")]);
  expect(service.get(ref)?.readStatus).toBe("fresh");
  if (failure === "missing") findFile.mockResolvedValueOnce(null);
  else findFile.mockRejectedValueOnce(Object.assign(new Error(failure), { code: failure }));
  await service.triggerSnapshotLiveReconcile([row("native")]);
  fs.appendFileSync(file, claudeRecord());
  await service.notifySnapshotProcessExited("native");
  expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", contextTokens: null, readError: failure === "missing" ? "record_not_found" : failure });
  expect(await service.getDispatchSessionCosts(auth, "continue")).toEqual([]);
});

test("one safe project index per batch, ambiguous records refused and native TTL controls cost", async ({ onTestFinished }) => {
  const indexFiles = vi.fn((ids: ReadonlySet<string>) => indexClaudeSessionFiles(ids, dir));
  const { dir, service } = setup(onTestFinished, { indexFiles });
  const projects = path.join(dir, "one");
  fs.mkdirSync(projects);
  for (const id of ["short","long"]) fs.writeFileSync(path.join(projects, id + ".jsonl"), claudeRecord(id === "short" ? "5m" : "1h"));
  fs.symlinkSync(path.join(projects, "short.jsonl"), path.join(projects, "link.jsonl"));
  const read = vi.spyOn(fsp, "readdir");
  const rows = ["short","long","link"].map(row);
  await service.triggerSnapshotLiveReconcile(rows);
  expect(indexFiles).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(2);
  expect(service.get({ ...identity, sessionId: "link" })?.readStatus).toBe("unreadable");
  const costs = await service.getDispatchSessionCosts(auth, "continue");
  expect(costs.find(c => c.sessionId === "short")?.cost).toMatchObject({ cacheZone: "cold", chosenAction: "open_new" });
  expect(costs.find(c => c.sessionId === "long")?.cost).toMatchObject({ cacheZone: "hot", chosenAction: "resume_hot" });
  fs.mkdirSync(path.join(dir, "two"));
  fs.writeFileSync(path.join(dir, "two", "long.jsonl"), claudeRecord());
  await service.triggerSnapshotLiveReconcile(rows);
  expect(service.get({ ...identity, sessionId: "long" })).toMatchObject({ readStatus: "unreadable", readError: "ambiguous_session" });
  expect((await indexClaudeSessionFiles(new Set(["long"]), dir)).get("long")).toBeInstanceOf(SessionFileLookupError);
});

test("cold Codex cache resolves active and archived rollouts once per batch and follows moves", async ({ onTestFinished }) => {
  const { dir, service } = setup(onTestFinished, { engine: "codex", indexFiles: ids => indexCodexSessionFiles(ids, root) });
  const root = path.join(dir, "sessions"), day = path.join(root, "day"), archived = path.join(dir, "archived_sessions");
  fs.mkdirSync(day, { recursive: true });
  fs.mkdirSync(archived);
  const rows = ["phone-one", "phone-two", "past"].map(row);
  for (const r of rows) {
    const target = path.join(r.sessionId === "past" ? archived : day, "rollout-" + r.sessionId.toUpperCase() + ".jsonl");
    fs.writeFileSync(target, [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1234 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: Date.now() })).join("\n") + "\n");
  }
  const read = vi.spyOn(fsp, "readdir");
  await service.triggerSnapshotLiveReconcile(rows);
  expect(read).toHaveBeenCalledTimes(3);
  for (const r of rows) expect(service.get({ ...identity, engine: "codex", sessionId: r.sessionId }))
    .toMatchObject({ readStatus: "fresh", contextTokens: 1234 });
  await service.triggerSnapshotLiveReconcile(rows);
  expect(read).toHaveBeenCalledTimes(3);
  const name = "rollout-PHONE-ONE.jsonl";
  fs.renameSync(path.join(day, name), path.join(archived, name));
  const moved = await indexCodexSessionFiles(new Set(["phone-one"]), root);
  expect(moved.get("phone-one")).toBe(fs.realpathSync(path.join(archived, name)));
});

test("Codex fallback rejects external links and preserves directory failures for unresolved ids", async ({ onTestFinished }) => {
  const { dir } = setup(onTestFinished, { engine: "codex" });
  const root = path.join(dir, "sessions"), archived = path.join(dir, "archived_sessions");
  fs.mkdirSync(root);
  fs.mkdirSync(archived);
  const external = path.join(dir, "rollout-external.jsonl");
  fs.writeFileSync(external, "");
  fs.symlinkSync(external, path.join(root, path.basename(external)));
  rememberCodexSessionPath("external", external, root);
  expect((await indexCodexSessionFiles(new Set(["external"]), root)).has("external")).toBe(false);
  const valid = path.join(archived, "rollout-valid.jsonl");
  fs.writeFileSync(valid, "");
  vi.spyOn(fsp, "readdir").mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
  const index = await indexCodexSessionFiles(new Set(["valid", "missing"]), root);
  expect(index.get("valid")).toBe(fs.realpathSync(valid));
  expect(index.get("missing")).toMatchObject({ code: "EACCES" });
});

test.for(["cc", "codex"] as const)("managed %s transitions supersede cached times only for the affected session", async (engine, { onTestFinished }) => {
  const instant = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(instant);
  const cachedAt = instant - 70000;
  const { dir, service } = setup(onTestFinished, { engine, findFile: async id => path.join(dir, id + ".jsonl") });
  const rows = ["managed", "other"].map(id => ({ ...row(id), controllable: true }));
  for (const r of rows) {
    fs.writeFileSync(path.join(dir, r.sessionId + ".jsonl"), engine === "cc" ? claudeRecord() : [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: instant })).join("\n") + "\n");
  }
  const get = (sessionId: string) => service.get({ ...identity, engine, sessionId });
  await service.triggerSnapshotLiveReconcile(rows, cachedAt);
  expect(get("managed")).toMatchObject({ lifecycle: "idle_open", readStatus: "stale" });
  const running = [{ ...rows[0], status: "running" as const }, rows[1]];
  await service.triggerSnapshotLiveReconcile(running, cachedAt, ["MANAGED"]);
  expect(get("managed")).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  await service.triggerSnapshotLiveReconcile(rows, cachedAt);
  expect(get("managed")).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
  expect(get("other")?.readStatus).toBe("stale");
  expect((await service.getDispatchSessionCosts(auth, "next")).map(c => c.sessionId)).toEqual(["managed"]);
  await service.triggerSnapshotLiveReconcile(running, cachedAt);
  expect(get("managed")?.lifecycle).toBe("idle_open");
  clock.mockReturnValue(instant + 10);
  await service.triggerSnapshotLiveReconcile(running, instant + 10);
  expect(get("managed")?.lifecycle).toBe("working");
  await service.notifySnapshotProcessExited("managed");
  expect(get("managed")?.lifecycle).toBe("closed_recoverable");
  clock.mockReturnValue(instant + 70000);
  await service.triggerSnapshotLiveReconcile([{ ...rows[0], controllable: false }, rows[1]], cachedAt);
  expect(get("managed")?.readStatus).toBe("stale");
  expect(get("other")?.readStatus).toBe("stale");
});

test("replaying a cached Codex directory cannot undo a newer process exit", async ({ onTestFinished }) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async () => file });
  const file = path.join(dir, "rollout-native.jsonl");
  const ref = { ...identity, engine: "codex" as const, sessionId: "native" };
  const running = [{ ...row(ref.sessionId), status: "running" as const }];
  fs.writeFileSync(file, [
    { type: "session_meta", payload: { id: ref.sessionId, cwd: "/work" } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 500 } } } },
  ].map(record => JSON.stringify({ ...record, timestamp: now })).join("\n") + "\n");
  await service.triggerSnapshotLiveReconcile(running, now - 70000);
  expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "stale" });
  await service.notifySnapshotProcessExited(ref.sessionId);
  expect(service.get(ref)).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
  await service.triggerSnapshotLiveReconcile(running, now - 70000);
  expect(service.get(ref)).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
  clock.mockReturnValue(now + 500);
  await service.triggerSnapshotLiveReconcile(running, now + 500);
  expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
});

test("only a newer Desktop sidebar event refreshes a cached Codex session", async ({ onTestFinished }) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const cached = now - 70000;
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async id => path.join(dir, id + ".jsonl") });
  const rows = ["desktop", "other"].map(id => ({ ...row(id), controllable: true }));
  for (const r of rows) {
    fs.writeFileSync(path.join(dir, r.sessionId + ".jsonl"), [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: cached })).join("\n") + "\n");
  }
  const get = (sessionId: string) => service.get({ ...identity, engine: "codex", sessionId });
  await service.triggerSnapshotLiveReconcile(rows, cached);
  expect(get("desktop")?.readStatus).toBe("stale");
  const running = [{ ...rows[0], status: "running" as const }, rows[1]];
  const changed = new Map<string, number>();
  updateSidebarObservation(changed, "DESKTOP", { status: "running" });
  await service.triggerSnapshotLiveReconcile(running, cached, [], changed);
  expect(get("desktop")).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  expect(get("other")?.readStatus).toBe("stale");
  clock.mockReturnValue(now + 100);
  await service.notifySnapshotProcessExited("desktop");
  await service.triggerSnapshotLiveReconcile(running, cached, [], changed);
  expect(get("desktop")).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
  clock.mockReturnValue(now + 150);
  updateSidebarObservation(changed, "desktop", undefined);
  expect(changed.has("desktop")).toBe(false);
  await service.triggerSnapshotLiveReconcile(rows, cached, [], changed);
  expect(get("desktop")).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
  clock.mockReturnValue(now + 200);
  updateSidebarObservation(changed, "desktop", { status: "idle" });
  await service.triggerSnapshotLiveReconcile(rows, cached, [], changed);
  expect(get("desktop")).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
  expect(get("other")?.readStatus).toBe("stale");
  clock.mockReturnValue(now + 70000);
  await service.triggerSnapshotLiveReconcile(rows, cached, [], changed);
  expect(get("desktop")?.readStatus).toBe("stale");
});

test("an empty official catalog does not renew managed ledger rows without live evidence", async ({ onTestFinished }) => {
  const now = Date.now();
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async id => path.join(dir, id + ".jsonl") });
  const catalog = { rpc: null, lastGood: null, lastGoodAtMs: null, nowMs: now };
  const picked = pickCodexSessionList<SessionInfo>(catalog);
  expect(picked.source).toBe("empty");
  const entry = { cwd: "/work", createdAt: new Date(now - 90000).toISOString() };
  const rows = mergeManagedThreads(picked.sessions, { historical: entry, desktop: entry, active: entry },
    id => ({ ...row(id), controllable: true }));
  for (const r of rows) {
    fs.writeFileSync(path.join(dir, r.sessionId + ".jsonl"), [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: now })).join("\n") + "\n");
  }
  const observedAt = catalog.lastGoodAtMs ?? 0;
  const get = (sessionId: string) => service.get({ ...identity, engine: "codex", sessionId });
  await service.triggerSnapshotLiveReconcile(rows, observedAt);
  for (const r of rows) expect(get(r.sessionId)?.readStatus).toBe("stale");
  expect(await service.getDispatchSessionCosts(auth, "next")).toEqual([]);
  const running = overlayManagedRunning(rows, ["active"], row);
  await service.triggerSnapshotLiveReconcile(running, observedAt, ["active"], new Map([["desktop", now]]));
  expect(get("active")).toMatchObject({ readStatus: "fresh", lifecycle: "working" });
  expect(get("desktop")?.readStatus).toBe("fresh");
  expect(get("historical")?.readStatus).toBe("stale");
});

test("official and cached catalog timestamps never refresh unrelated ledger-only threads", async ({ onTestFinished }) => {
  const now = Date.now();
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async id => path.join(dir, id + ".jsonl") });
  const listed = [{ ...row("listed"), controllable: true }];
  const entry = { cwd: "/work", createdAt: new Date(now - 120000).toISOString() };
  const ledger = { historical: entry, desktop: entry, active: entry };
  const history = mergeManagedThreads<SessionInfo>([], ledger, id => ({ ...row(id), controllable: true }));
  for (const r of [...listed, ...history]) {
    fs.writeFileSync(path.join(dir, r.sessionId + ".jsonl"), [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: now })).join("\n") + "\n");
  }
  await service.triggerSnapshotLiveReconcile(history, now - 120000);
  const get = (sessionId: string) => service.get({ ...identity, engine: "codex", sessionId });
  for (const rpc of [listed, null]) {
    const picked = pickCodexSessionList({ rpc, lastGood: listed, lastGoodAtMs: now, nowMs: now });
    expect(picked.source).toBe(rpc ? "rpc" : "cache");
    const rows = mergeManagedThreads(picked.sessions, ledger, id => ({ ...row(id), controllable: true }));
    const catalogIds = new Set(picked.sessions.map(r => r.sessionId));
    await service.triggerSnapshotLiveReconcile(rows, now, [], undefined, catalogIds);
    expect(get("listed")?.readStatus).toBe("fresh");
    for (const r of history) expect(get(r.sessionId)?.readStatus).toBe("stale");
    expect((await service.getDispatchSessionCosts(auth, "next")).map(c => c.sessionId)).toEqual(["listed"]);
  }
  const running = overlayManagedRunning([...listed, ...history], ["active"], row);
  await service.triggerSnapshotLiveReconcile(running, now, ["active"], new Map([["desktop", now]]), new Set(["listed"]));
  expect(get("active")).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  expect(get("desktop")?.readStatus).toBe("fresh");
  expect(get("historical")?.readStatus).toBe("stale");
});

test("a managed Codex turn ends before catalog discovery without renewing idle history", async ({ onTestFinished }) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async id => path.join(dir, id + ".jsonl") });
  const entry = { cwd: "/work", createdAt: new Date(now - 120000).toISOString() };
  const rows = mergeManagedThreads<SessionInfo>([], { mobile: entry, history: entry }, id => ({ ...row(id), controllable: true }));
  for (const r of rows) {
    fs.writeFileSync(path.join(dir, r.sessionId + ".jsonl"), [
      { type: "session_meta", payload: { id: r.sessionId, cwd: "/work" } },
      { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
    ].map(record => JSON.stringify({ ...record, timestamp: now })).join("\n") + "\n");
  }
  const get = (sessionId: string) => service.get({ ...identity, engine: "codex", sessionId });
  const catalog = new Set<string>();
  await service.triggerSnapshotLiveReconcile(overlayManagedRunning(rows, ["mobile"], row), now, ["mobile"], undefined, catalog);
  expect(get("mobile")).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  expect(get("history")?.readStatus).toBe("stale");
  for (const delta of [30000, 70000]) {
    clock.mockReturnValue(now + delta);
    await service.triggerSnapshotLiveReconcile(rows, now + delta, [], undefined, catalog);
    expect(get("mobile")).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
    expect(get("history")?.readStatus).toBe("stale");
    expect((await service.getDispatchSessionCosts(auth, "next")).map(c => c.sessionId)).toEqual(["mobile"]);
  }
  clock.mockReturnValue(now + 91000);
  await service.triggerSnapshotLiveReconcile(rows, now + 91000, [], undefined, catalog);
  expect(get("mobile")).toMatchObject({ lifecycle: "idle_open", readStatus: "stale" });
  expect(get("history")?.readStatus).toBe("stale");
});

test.for(["index", "lookup"])("managed %s waits for first transcript but invalidates a lost one", async (mode, { onTestFinished }) => {
  const ref = { ...identity, sessionId: "new-session" };
  let file: string | null = null;
  const { service, dir } = setup(onTestFinished, mode === "index" ?
    { indexFiles: async () => new Map(file ? [[ref.sessionId, file]] : []) } : { findFile: async () => file });
  const reconcile = () => service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), status: "running" }], Date.now(), [ref.sessionId]);
  await reconcile();
  await reconcile();
  expect(service.get(ref)).toMatchObject({ readStatus: "partial", degradedReason: "no_native_transcript", lifecycle: "working",
    hasReliableRuntimeLifecycle: true, contextTokens: null, turnCount: null });
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const request = { taskId: "wait", prompt: "continue", workspaceDir: "/work", targetSessionId: ref.sessionId };
  expect(engine.decide(request)).toMatchObject({ status: "queued", record: { estimatedTokens: null } });
  file = path.join(dir, "new-session.jsonl");
  fs.writeFileSync(file, claudeRecord());
  await reconcile();
  expect(service.get(ref)).toMatchObject({ readStatus: "fresh", contextTokens: 47000 });
  file = null;
  await reconcile();
  expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", readError: "record_not_found",
    hasReliableRuntimeLifecycle: false, contextTokens: null, lastKnown: { contextTokens: 47000 } });
  const deliver = vi.fn();
  expect(engine.decide({ ...request, dispatchId: "lost", deliver }).status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
});

test.for(["EACCES", "ENOENT", "ambiguous_session"])("first managed lookup error %s stays unreadable", async (code, { onTestFinished }) => {
  const ref = { ...identity, sessionId: "first" };
  const { service } = setup(onTestFinished, { findFile: async () => { throw Object.assign(new Error(code), { code }); } });
  await service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), status: "running" }], Date.now(), [ref.sessionId]);
  expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", readError: code, hasReliableRuntimeLifecycle: false });
});

for (const engine of ["cc", "codex"] as const) {
  test.for(["exit", "closed-scan", "last-write", "access-error"])("first " + engine + " transcript at %s", async (mode, { onTestFinished }) => {
    const ref = { ...identity, engine, sessionId: "managed" };
    let file: string | undefined, denied = false;
    const indexFiles = vi.fn(async (ids: ReadonlySet<string>) => {
      if (denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return new Map(file && ids.has(ref.sessionId) ? [[ref.sessionId, file]] : []);
    });
    const { service, dir } = setup(onTestFinished, { engine, indexFiles });
    await service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), status: "running" }], Date.now(), [ref.sessionId]);
    expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "partial" });
    const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const req = { taskId: "waiting", workspaceDir: "/work", targetSessionId: ref.sessionId, prompt: "continue", deliver };
    expect(dispatcher.decide(req).status).toBe("queued");
    if (mode === "last-write") {
      file = path.join(dir, "managed.jsonl");
      fs.writeFileSync(file, engine === "cc" ? claudeRecord() : [
        { type: "session_meta", payload: { id: ref.sessionId, cwd: "/work" } },
        { type: "event_msg", payload: { type: "user_message", message: "ready" } },
        { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1234 } } } },
      ].map(record => JSON.stringify({ ...record, timestamp: Date.now() })).join("\n") + "\n");
    }
    denied = mode === "access-error";
    if (mode === "closed-scan") await service.triggerSnapshotLiveReconcile([row(ref.sessionId)]);
    else await service.notifySnapshotProcessExited(ref.sessionId);
    expect(indexFiles).toHaveBeenCalledTimes(2);
    if (file) {
      expect(service.get(ref)).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
      expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
      expect(deliver).toHaveBeenCalledTimes(1);
    } else {
      expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", readError: denied ? "EACCES" : "record_not_found" });
      expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("target_unavailable");
      expect(dispatcher.decide(req).status).toBe("target_unavailable");
      expect(deliver).not.toHaveBeenCalled();
      expect(await service.getDispatchSessionCosts(auth, "continue")).toEqual([]);
    }
  });
}

test("Claude bridge projects managed term turns through first transcript and runner exit", async ({ onTestFinished }) => {
  const { createHash } = await import("node:crypto");
  const managerModule = await import("../src/attach-manager.js");
  const runnerModule = await import("../src/session-runner.js");
  const { startBridge } = await import("../src/bridge.js");
  const createManager = vi.spyOn(managerModule, "createAttachManager");
  const createRunner = vi.spyOn(runnerModule, "createSessionRunner").mockImplementation(() =>
    ({ stop: vi.fn() } as unknown as ReturnType<typeof runnerModule.createSessionRunner>));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-main-"));
  vi.stubEnv("HOME", home);
  const bucket = path.join(home, ".claude", "projects", "project");
  const token = "synthetic-snapshot";
  const accountScope = createHash("sha256").update(token).digest("hex");
  const scope = { ...auth, accountScope };
  let handle: ReturnType<typeof startBridge>;
  onTestFinished(async () => {
    await handle?.stop();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true });
  });
  handle = startBridge({ home, controlPlaneEnv: { NEXTING_CC_PROXY: "" }, token, url: "ws://localhost", engine: "claude", accountDeviceId: "mac",
    hardwareDeviceId: null, machineFingerprint: null, onLog: () => {},
    identityRefused: { storedDeviceId: "fixture", hardwareDeviceId: "offline" } });
  fs.mkdirSync(bucket, { recursive: true });
  const created = createManager.mock.results[0];
  if (created.type !== "return") throw new Error("missing attach manager");
  const manager = created.value;
  const card = (id: string) => handle.sessionSnapshotService!.enumerateAuthorizedSnapshots(scope).cards.find(c => c.ref.sessionId === id);
  const id = "managed";
  createManager.mock.calls[0][0].ownership!.created(id);
  manager.attachLocal({ sessionId: id, cwd: "/work" });
  const runner = createRunner.mock.calls[0][0];
  const turn = (running: boolean) => runner.onFrame({ type: "event", kind: "term_turn", payload: { running } });
  const pending = { ...row("pending-123"), status: "pending" as const };
  const external = { ...row("external"), status: "running" as const };
  fs.writeFileSync(path.join(bucket, "external.jsonl"), claudeRecord());
  turn(true);
  await handle.triggerSnapshotLiveReconcile!([pending, external]);
  expect(card(id)).toMatchObject({ lifecycle: "working", readStatus: "partial", workspaceDir: "/work" });
  expect(card(pending.sessionId)).toBeUndefined();
  expect(card("external")).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  fs.writeFileSync(path.join(bucket, id + ".jsonl"), claudeRecord());
  await handle.triggerSnapshotLiveReconcile!([row(id), external]);
  expect(card(id)).toMatchObject({ lifecycle: "working", readStatus: "fresh", contextTokens: 47000 });
  turn(false);
  const stale = { ...row(id), status: "running" as const };
  await handle.triggerSnapshotLiveReconcile!([stale, external]);
  expect(card(id)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
  expect(card("external")?.lifecycle).toBe("working");
  expect(stale.status).toBe("running");
  turn(true);
  await handle.triggerSnapshotLiveReconcile!([]);
  runner.onExit?.(0);
  await handle.getDispatchSessionCosts!(scope, "continue");
  expect(manager.runningIds()).toEqual([]);
  expect(card(id)).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });

  createManager.mock.calls[0][0].ownership!.created("no-record");
  manager.attachLocal({ sessionId: "no-record", cwd: "/work" });
  const early = createRunner.mock.calls[1][0];
  early.onFrame({ type: "event", kind: "term_turn", payload: { running: true } });
  await handle.triggerSnapshotLiveReconcile!([pending]);
  expect(card("no-record")).toMatchObject({ lifecycle: "working", readStatus: "partial" });
  early.onExit?.(1);
  await handle.getDispatchSessionCosts!(scope, "continue");
  expect(card("no-record")).toMatchObject({ readStatus: "unreadable", readError: "record_not_found" });
}, 30000);

test.for(["sidebar", "catalog"])("Codex completion defeats stale running until newer %s data", async (source, { onTestFinished }) => {
  const now = Date.now(), cached = now - 70000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const ref = { ...identity, engine: "codex" as const, sessionId: "managed" };
  const { dir, service } = setup(onTestFinished, { engine: ref.engine, findFile: async () => file });
  const file = path.join(dir, "managed.jsonl");
  fs.writeFileSync(file, [
    { type: "session_meta", payload: { id: ref.sessionId, cwd: "/work" } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } },
  ].map(record => JSON.stringify({ ...record, timestamp: cached })).join("\n") + "\n");
  const rows = [{ ...row(ref.sessionId), status: "running" as const, controllable: true }];
  const observe = (at: number) => service.triggerSnapshotLiveReconcile(rows, source === "catalog" ? at : cached, [],
    source === "sidebar" ? new Map([[ref.sessionId, at]]) : undefined);
  await service.triggerSnapshotLiveReconcile(rows, cached, ["MANAGED"]);
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(engine.decide({ taskId: "waiting", prompt: "continue", workspaceDir: "/work", targetSessionId: ref.sessionId, deliver }).status).toBe("queued");
  clock.mockReturnValue(now + 1);
  await observe(cached);
  expect(service.get(ref)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
  expect(engine.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
  clock.mockReturnValue(now + 70000);
  await observe(now + 1);
  expect(service.get(ref)).toMatchObject({ lifecycle: "idle_open", readStatus: "stale" });
  await observe(now + 70000);
  expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  await service.triggerSnapshotLiveReconcile(rows, cached, ["managed"]);
  await observe(cached);
  expect(service.get(ref)?.lifecycle).toBe("idle_open");
  await service.triggerSnapshotLiveReconcile(rows, cached, ["managed"]);
  expect(service.get(ref)?.lifecycle).toBe("working");
});

test.for(["lstat", "realpath", "readdir"] as const)("Claude root %s denial is not a missing transcript", async (op, { onTestFinished }) => {
  const { dir, service } = setup(onTestFinished, { indexFiles: ids => indexClaudeSessionFiles(ids, root) });
  const root = path.join(dir, "projects");
  const ref = { ...identity, sessionId: "managed" };
  const scan = () => service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), status: "running" }], Date.now(), [ref.sessionId]);
  await scan();
  expect(service.get(ref)).toMatchObject({ readStatus: "partial", degradedReason: "no_native_transcript" });
  fs.mkdirSync(root);
  const code = op === "realpath" ? "EPERM" : "EACCES";
  vi.spyOn(fsp, op).mockRejectedValueOnce(Object.assign(new Error("denied"), { code }));
  await scan();
  expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", readError: code, hasReliableRuntimeLifecycle: false });
  expect(await service.getDispatchSessionCosts(auth, "continue")).toEqual([]);
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  expect(engine.decide({ taskId: "deny", prompt: "continue", workspaceDir: "/work", targetSessionId: ref.sessionId }).status).toBe("target_unavailable");
});

test("Claude index reports unsafe roots and preserves readable sessions across bucket errors", async ({ onTestFinished }) => {
  const { dir } = setup(onTestFinished, {});
  const root = path.join(dir, "projects"), ids = new Set(["ready", "missing"]);
  const index = () => indexClaudeSessionFiles(ids, root);
  fs.writeFileSync(root, "");
  expect((await index()).get("missing")).toMatchObject({ code: "ENOTDIR" });
  fs.unlinkSync(root);
  fs.symlinkSync(dir, root);
  expect((await index()).get("missing")).toMatchObject({ code: "ELOOP" });
  fs.unlinkSync(root);
  fs.mkdirSync(root);
  const denied = path.join(fs.realpathSync(root), "denied"), ok = path.join(root, "ok");
  fs.mkdirSync(denied);
  fs.mkdirSync(ok);
  const file = path.join(ok, "ready.jsonl");
  fs.writeFileSync(file, claudeRecord());
  const read = fsp.readdir;
  vi.spyOn(fsp, "readdir").mockImplementation(async (folder, options) => {
    if (folder === denied) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return read(folder, options);
  });
  const entries = await index();
  expect(entries.get("ready")).toBe(fs.realpathSync(file));
  expect(entries.get("missing")).toMatchObject({ code: "EACCES" });
});

test.for(["cc", "codex"] as const)("empty %s transcript cannot resume on process exit", async (engine, { onTestFinished }) => {
  const { dir, service } = setup(onTestFinished, { engine, findFile: async () => file });
  const file = path.join(dir, "empty.jsonl");
  fs.writeFileSync(file, "");
  const ref = { ...identity, engine, sessionId: "empty" };
  await service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), status: "running" }], Date.now(), [ref.sessionId]);
  expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "partial" });
  await service.notifySnapshotProcessExited(ref.sessionId);
  expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", readError: "empty_transcript", hasReliableRuntimeLifecycle: false });
  expect(await service.getDispatchSessionCosts(auth, "continue")).toEqual([]);
});

function codexRecord(id: string) {
  return [
    { type: "session_meta", payload: { id, cwd: "/work" } },
    { type: "event_msg", payload: { type: "user_message", message: "ready" } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1234 } } } },
  ].map(record => JSON.stringify({ ...record, timestamp: Date.now() })).join("\n") + "\n";
}

for (const engine of ["cc", "codex"] as const) {
  test.for(["listed", "gone"])("coalesced " + engine + " completion wakes a held queue once when %s", async (mode, { onTestFinished }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const ref = { ...identity, engine, sessionId: "short" };
    const indexFiles = vi.fn(async () => new Map([[ref.sessionId, file]]));
    const { dir, service } = setup(onTestFinished, { engine, indexFiles });
    const file = path.join(dir, "short.jsonl");
    fs.writeFileSync(file, engine === "cc" ? claudeRecord() : codexRecord(ref.sessionId));
    const idle = [{ ...row(ref.sessionId), controllable: true }];
    await service.triggerSnapshotLiveReconcile(idle, now);
    const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const req = { taskId: "wait", workspaceDir: "/work", targetSessionId: ref.sessionId, prompt: "continue", deliver };
    expect(dispatcher.decide(req).status).toBe("dispatched");
    expect(dispatcher.decide({ ...req, dispatchId: "second" }).status).toBe("queued");
    clock.mockReturnValue(now + 70000);
    expect(service.get(ref)?.readStatus).toBe("stale");
    const running = overlayManagedRunning(idle, ["SHORT"]);
    const end = mode === "listed" ? idle : [];
    const start = service.triggerSnapshotLiveReconcile(running, now, ["SHORT"]);
    const finish = service.triggerSnapshotLiveReconcile(end, now, []);
    await Promise.all([start, finish, service.triggerSnapshotLiveReconcile(end, now, [])]);
    expect(indexFiles).toHaveBeenCalledTimes(2);
    expect(service.get(ref)).toMatchObject({ lifecycle: mode === "listed" ? "idle_open" : "closed_recoverable", readStatus: "fresh" });
    expect(service.getActivityVersion(ref)).toBe(2);
    expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("second");
    await service.triggerSnapshotLiveReconcile(end, now, []);
    expect(service.getActivityVersion(ref)).toBe(2);
    expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  test.for(["missing", "last-write", "denied"])("absent " + engine + " managed session checks %s on completion", async (mode, { onTestFinished }) => {
    const ref = { ...identity, engine, sessionId: "temporary" };
    const files = new Map<string, string | Error>();
    const { dir, service } = setup(onTestFinished, { engine, indexFiles: async () => files });
    const rows = overlayManagedRunning<SessionInfo>([], [ref.sessionId], row);
    await service.triggerSnapshotLiveReconcile(rows, Date.now(), [ref.sessionId]);
    expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "partial" });
    const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    expect(dispatcher.decide({ taskId: "wait", workspaceDir: "/work", targetSessionId: ref.sessionId, prompt: "continue", deliver }).status).toBe("queued");
    if (mode === "last-write") {
      const file = path.join(dir, "last.jsonl");
      fs.writeFileSync(file, engine === "cc" ? claudeRecord() : codexRecord(ref.sessionId));
      files.set(ref.sessionId, file);
    }
    if (mode === "denied") files.set(ref.sessionId, Object.assign(new Error("denied"), { code: "EACCES" }));
    await service.triggerSnapshotLiveReconcile([row("other")], Date.now(), []);
    if (mode === "last-write") {
      expect(service.get(ref)).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
      expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
      expect(deliver).toHaveBeenCalledTimes(1);
    } else {
      expect(service.get(ref)).toMatchObject({ readStatus: "unreadable", readError: mode === "missing" ? "record_not_found" : "EACCES" });
      expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("target_unavailable");
      expect(deliver).not.toHaveBeenCalled();
    }
  });
}

test("Codex bridge forwards an empty catalog after a temporary managed turn", async ({ onTestFinished }) => {
  const { createHash } = await import("node:crypto");
  const { startBridge } = await import("../src/bridge.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-codex-"));
  vi.stubEnv("HOME", home);
  const token = "synthetic-codex";
  const scope = { ...auth, accountScope: createHash("sha256").update(token).digest("hex") };
  let handle: ReturnType<typeof startBridge>;
  onTestFinished(async () => {
    await handle?.stop();
    resetCodexSessionPathCacheForTests();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true });
  });
  handle = startBridge({ home, controlPlaneEnv: { NEXTING_CC_PROXY: "" }, token, url: "ws://localhost", engine: "codex",
    accountDeviceId: "mac", hardwareDeviceId: null, machineFingerprint: null, onLog: () => {},
    identityRefused: { storedDeviceId: "fixture", hardwareDeviceId: "offline" } });
  const root = path.join(home, ".codex", "sessions");
  fs.mkdirSync(root, { recursive: true });
  const id = "temporary";
  const file = path.join(root, "rollout-" + id + ".jsonl");
  fs.writeFileSync(file, codexRecord(id));
  rememberCodexSessionPath(id, file, root);
  const card = () => handle.sessionSnapshotService!.enumerateAuthorizedSnapshots(scope).cards.find(c => c.ref.sessionId === id);
  await handle.triggerSnapshotLiveReconcile!(overlayManagedRunning<SessionInfo>([], [id], row), Date.now(), [id]);
  expect(card()).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(handle.sessionSnapshotService!, () => scope) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher.decide({ taskId: "wait", workspaceDir: "/work", targetSessionId: id, prompt: "continue", deliver }).status).toBe("queued");
  await handle.triggerSnapshotLiveReconcile!([], Date.now(), []);
  expect(card()).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
  expect(dispatcher.drainNextIfIdle(id, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
});

test("coalesced Claude turn completion on an attached runner is consumed once", async ({ onTestFinished }) => {
  const ref = { ...identity, sessionId: "attached" };
  const { service, dir } = setup(onTestFinished, { findFile: async () => file });
  const file = path.join(dir, "attached.jsonl");
  fs.writeFileSync(file, claudeRecord());
  const scan = (status: "idle" | "running") => service.triggerSnapshotLiveReconcile(
    [{ ...row(ref.sessionId), controllable: true, status }], Date.now(), [ref.sessionId]);
  await scan("idle");
  expect(service.getActivityVersion(ref)).toBe(1);
  await Promise.all([scan("running"), scan("idle"), scan("idle")]);
  expect(service.get(ref)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
  expect(service.getActivityVersion(ref)).toBe(2);
  await scan("idle");
  expect(service.getActivityVersion(ref)).toBe(2);
});

test.for(["waitingOnApproval", "waitingOnUserInput"])("post-completion %s blocks delivery before delayed reconciliation", async (flag, { onTestFinished }) => {
  const now = Date.now(), cached = now - 70000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { service, dir } = setup(onTestFinished, { engine: "codex", findFile: async () => file });
  const file = path.join(dir, "managed.jsonl");
  const ref = { ...identity, engine: "codex" as const, sessionId: "managed" };
  fs.writeFileSync(file, codexRecord(ref.sessionId));
  const active = { ...row(ref.sessionId), controllable: true, status: "running" as const };
  const changes = new Map<string, number>();
  const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const start = service.triggerSnapshotLiveReconcile([active], cached, [ref.sessionId]);
  clock.mockReturnValue(now + 100);
  service.notifyManagedTurnCompleted("MANAGED");
  await start;
  expect(dispatcher.decide({ taskId: "wait", workspaceDir: "/work", targetSessionId: ref.sessionId, prompt: "continue", deliver }).status).toBe("queued");
  clock.mockReturnValue(now + 105);
  const waiting = { ...active, activeFlags: [flag] };
  updateSidebarObservation(changes, ref.sessionId, waiting);
  clock.mockReturnValue(now + 120);
  service.notifyManagedTurnCompleted(ref.sessionId);
  for (let i = 0; i < 2; i++) {
    await service.triggerSnapshotLiveReconcile([waiting], cached, [], changes);
    expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", readStatus: "fresh" });
    expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
  }
  clock.mockReturnValue(now + 125);
  updateSidebarObservation(changes, ref.sessionId, { status: "idle" });
  await service.triggerSnapshotLiveReconcile([{ ...active, status: "idle" }], cached, [], changes);
  expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.for([-1, 0, 1])("catalog waiting timestamp offset %i is compared with actual completion", async (delta, { onTestFinished }) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const { service, dir } = setup(onTestFinished, { engine: "codex", findFile: async () => file });
  const file = path.join(dir, "managed.jsonl");
  const ref = { ...identity, engine: "codex" as const, sessionId: "managed" };
  fs.writeFileSync(file, codexRecord(ref.sessionId));
  const active = { ...row(ref.sessionId), controllable: true, status: "running" as const };
  await service.triggerSnapshotLiveReconcile([active], now, [ref.sessionId]);
  service.notifyManagedTurnCompleted(ref.sessionId, now + 100);
  clock.mockReturnValue(now + 120);
  await service.triggerSnapshotLiveReconcile([{ ...active, activeFlags: ["waitingOnApproval"] }], now + 100 + delta, []);
  expect(service.get(ref)?.lifecycle).toBe(delta > 0 ? "waiting_user" : "idle_open");
});

for (const engine of ["cc", "codex"] as const) {
  test.for(["running", "coalesced", "in-flight", "consumed"])("exit transfers a " + engine + " %s completion exactly once", async (mode, { onTestFinished }) => {
    const ref = { ...identity, engine, sessionId: "managed" };
    const { service, dir } = setup(onTestFinished, { engine, findFile: async () => file });
    const file = path.join(dir, "managed.jsonl");
    fs.writeFileSync(file, engine === "cc" ? claudeRecord() : codexRecord(ref.sessionId));
    const idle = [{ ...row(ref.sessionId), controllable: true }];
    const cached = Date.now() - 100;
    await service.triggerSnapshotLiveReconcile(idle, cached);
    const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const req = { taskId: "wait", workspaceDir: "/work", targetSessionId: ref.sessionId, prompt: "continue", deliver };
    expect(dispatcher.decide(req).status).toBe("dispatched");
    expect(dispatcher.decide({ ...req, dispatchId: "next" }).status).toBe("queued");
    expect(service.getActivityVersion(ref)).toBe(1);
    const started = service.triggerSnapshotLiveReconcile(overlayManagedRunning(idle, [ref.sessionId]), cached, [ref.sessionId]);
    let exit: Promise<void> | undefined;
    if (mode === "in-flight") {
      const ingest = service.ingest.bind(service);
      vi.spyOn(service, "ingest").mockImplementationOnce((target, source, registry) => {
        expect(source.managedTurnCompleted).toBe(true);
        exit = service.notifySnapshotProcessExited(ref.sessionId);
        return ingest(target, source, registry);
      });
    }
    if (mode !== "running") service.notifyManagedTurnCompleted(ref.sessionId);
    const finished = mode === "running" ? undefined : service.triggerSnapshotLiveReconcile(idle, cached, []);
    if (mode === "consumed" || mode === "in-flight") await finished;
    if (mode === "in-flight") expect(exit).toBeDefined();
    await Promise.all([started, finished, exit ?? service.notifySnapshotProcessExited(ref.sessionId)]);
    expect(service.get(ref)).toMatchObject({ lifecycle: "closed_recoverable", readStatus: "fresh" });
    expect(service.getActivityVersion(ref)).toBe(2);
    expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)?.item.dispatchId).toBe("next");
    expect(dispatcher.decide({ ...req, dispatchId: "third" }).status).toBe("queued");
    service.notifyManagedTurnCompleted(ref.sessionId);
    await service.notifySnapshotProcessExited(ref.sessionId);
    await service.triggerSnapshotLiveReconcile(idle, cached, []);
    expect(service.getActivityVersion(ref)).toBe(2);
    expect(dispatcher.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(2);
  });
}

test("Codex runner completion reaches the bridge before a newer Desktop approval event", async ({ onTestFinished }) => {
  const { createHash } = await import("node:crypto");
  const managerModule = await import("../src/attach-manager.js");
  const runnerModule = await import("../src/session-runner.js");
  const { startBridge } = await import("../src/bridge.js");
  const createManager = vi.spyOn(managerModule, "createAttachManager");
  const createRunner = vi.spyOn(runnerModule, "createSessionRunner").mockImplementation(() =>
    ({ stop: vi.fn() } as unknown as ReturnType<typeof runnerModule.createSessionRunner>));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-completion-"));
  vi.stubEnv("HOME", home);
  const token = "synthetic-completion";
  const scope = { ...auth, accountScope: createHash("sha256").update(token).digest("hex") };
  let handle: ReturnType<typeof startBridge>;
  onTestFinished(async () => {
    await handle?.stop();
    vi.restoreAllMocks();
    resetCodexSessionPathCacheForTests();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true });
  });
  handle = startBridge({ home, controlPlaneEnv: { NEXTING_CC_PROXY: "" }, token, url: "ws://localhost", engine: "codex",
    accountDeviceId: "mac", hardwareDeviceId: null, machineFingerprint: null, onLog: () => {},
    identityRefused: { storedDeviceId: "fixture", hardwareDeviceId: "offline" } });
  const root = path.join(home, ".codex", "sessions");
  fs.mkdirSync(root, { recursive: true });
  const id = "managed";
  const file = path.join(root, "rollout-" + id + ".jsonl");
  fs.writeFileSync(file, codexRecord(id));
  rememberCodexSessionPath(id, file, root);
  const created = createManager.mock.results[0];
  if (created.type !== "return") throw new Error("missing attach manager");
  const manager = created.value;
  createManager.mock.calls[0][0].ownership!.created(id);
  manager.attachLocal({ sessionId: id, cwd: "/work" });
  const runner = createRunner.mock.calls[0][0];
  const turn = (running: boolean) => runner.onFrame({ type: "event", kind: "term_turn", payload: { running } });
  const card = () => handle.sessionSnapshotService!.enumerateAuthorizedSnapshots(scope).cards.find(c => c.ref.sessionId === id);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const active = { ...row(id), controllable: true, status: "running" as const };
  turn(true);
  await handle.triggerSnapshotLiveReconcile!([active], now);
  expect(card()?.lifecycle).toBe("working");
  clock.mockReturnValue(now + 100);
  turn(false);
  expect(manager.runningIds()).toEqual([]);
  clock.mockReturnValue(now + 105);
  const waiting = { ...active, activeFlags: ["waitingOnApproval"] };
  const times = new Map<string, number>();
  updateSidebarObservation(times, id, waiting);
  clock.mockReturnValue(now + 120);
  await handle.triggerSnapshotLiveReconcile!([waiting], now, undefined, times);
  expect(card()?.lifecycle).toBe("waiting_user");
  const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(handle.sessionSnapshotService!, () => scope) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher.decide({ taskId: "wait", workspaceDir: "/work", targetSessionId: id, prompt: "continue", deliver }).status).toBe("queued");
  expect(deliver).not.toHaveBeenCalled();
  updateSidebarObservation(times, id, { status: "idle" });
  await handle.triggerSnapshotLiveReconcile!([{ ...active, status: "idle" }], now, undefined, times);
  expect(dispatcher.drainNextIfIdle(id, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.for([false, true, "waitingOnApproval", "waitingOnUserInput", "running"] as const)(
  "currentSnapshot separates RPC and sidebar clocks for %s", async (scenario, { onTestFinished }) => {
  const codexManagedLedger = scenario === true;
  const tie = typeof scenario === "string";
  const { EventEmitter } = await import("node:events");
  const network = await import("../src/bridge-network-admission.js");
  const source = await import("../src/codex-thread-source.js");
  const desktop = await import("../src/engine/codex-engine-select.js");
  const daemon = await import("../src/codex-daemon-transport.js");
  const ledger = await import("../src/codex-managed-thread-ledger.js");
  const { memorySessionKeyPersistence } = await import("../src/e2e/key-store.js");
  const { startBridge } = await import("../src/bridge.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-clocks-"));
  let handle: ReturnType<typeof startBridge>;
  onTestFinished(async () => {
    await handle?.stop();
    resetCodexSessionPathCacheForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true });
  });
  vi.stubEnv("HOME", home);
  vi.spyOn(os, "homedir").mockReturnValue(home);
  // Only simulated RPC and sidebar events should drive this reconciliation.
  vi.spyOn(fs, "watch").mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  let policyScope = auth.accountScope;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accountScope: policyScope, enabled: false, revision: 1 })));
  vi.spyOn(daemon, "startCodexDaemonWatchdog").mockReturnValue({ ensureLive() {}, stop() {} } as ReturnType<typeof daemon.startCodexDaemonWatchdog>);
  vi.spyOn(ledger, "readManagedStateDbThreads").mockResolvedValue([]);
  const id = "managed";
  const ref = { ...identity, engine: "codex" as const, sessionId: id };
  const root = path.join(home, ".codex", "sessions");
  fs.mkdirSync(root, { recursive: true });
  const file = path.join(root, "rollout-" + id + ".jsonl");
  fs.writeFileSync(file, codexRecord(id));
  rememberCodexSessionPath(id, file, root);
  const rpc: SessionInfo = { ...row(id), source: "codex", openIn: "desktop-app", activeFlags: [] };
  let cachedAt: number | undefined = tie ? Date.now() : undefined;
  const listSessions = vi.fn(async () => [rpc]);
  let unloaded = false;
  let idleAt: number | undefined;
  const rolloutObservedAtFor = () => idleAt === undefined ? undefined : new Map([[id, idleAt]]);
  let runningAt: number | undefined;
  const rolloutRunningFor = () => runningAt === undefined ? undefined : new Map([[id, runningAt]]);
  const catalogOnlyFor = () => new Set(unloaded && runningAt === undefined ? [id] : []);
  const observationsFor = () => cachedAt === undefined ? undefined : new Map([[id, cachedAt]]);
  vi.spyOn(source, "createCodexThreadSource").mockReturnValue({ listSessions, observationsFor, catalogOnlyFor, rolloutRunningFor, rolloutObservedAtFor, readTitle: async () => null, stop() {} } as ReturnType<typeof source.createCodexThreadSource>);
  const sidebar = { status: "running" as "running" | "idle", activeFlags: ["waitingOnApproval"], hasUnreadTurn: false };
  let changed: (entry: { conversationId: string; state: typeof sidebar }) => void;
  vi.spyOn(desktop, "createCodexDesktopRuntime").mockReturnValue({
    isAvailable: () => false, isReady: () => false, isThreadHosted: () => false, sidebarStateFor: () => sidebar,
    onSidebarStateChange: (listener: typeof changed) => { changed = listener; return () => {}; },
  } as ReturnType<typeof desktop.createCodexDesktopRuntime>);
  const frames: string[] = [];
  const makeSocket = () => Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0, terminate: vi.fn(), close: vi.fn(),
    send: (wire: string, done?: () => void) => {
      const frame = JSON.parse(wire);
      if (frame.type === "cc_hello") queueMicrotask(() => receive({ type: "e2e_policy", enabled: false, revision: 1 }));
      if (frame.type === "cc_snapshot") frames.push(frame.sessions[0]?.status);
      done?.();
    },
  });
  let socket = makeSocket();
  const receive = (message: object) => socket.emit("message", Buffer.from(JSON.stringify(message)));
  vi.spyOn(network, "createBudgetedControlSocket").mockImplementation(() => {
    queueMicrotask(() => socket.emit("open"));
    return socket as unknown as ReturnType<typeof network.createBudgetedControlSocket>;
  });
  const logs: string[] = [];
  const realNow = Date.now;
  let shift = 0;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
  handle = startBridge({ home, engine: "codex", codexManagedLedger, accountDeviceId: "mac",
    url: "ws://localhost", token: "synthetic-snapshot", hardwareDeviceId: null, machineFingerprint: null,
    controlPlaneEnv: { NEXTING_CC_PROXY: "" }, e2eEnabled: false, e2ePolicyMigrated: true,
    e2eSessionKeyPersistence: memorySessionKeyPersistence(), onLog: message => logs.push(message) });
  const service = handle.sessionSnapshotService as SessionSnapshotService;
  const wait = (state: string) => vi.waitFor(() => expect(service.get(ref)?.lifecycle, logs.slice(-3).join("\n")).toBe(state), { timeout: 3000, interval: 15 });
  await wait("idle_open");
  await vi.waitFor(() => expect(frames).toContain("running"));
  expect(listSessions).toHaveBeenCalledTimes(1);
  if (tie) {
    const reconcile = vi.spyOn(service, "triggerSnapshotLiveReconcile");
    sidebar.activeFlags = scenario === "running" ? [] : [scenario];
    clock.mockReturnValueOnce(cachedAt!);
    changed!({ conversationId: id, state: sidebar });
    await wait(scenario === "running" ? "working" : "waiting_user");
    const args = reconcile.mock.calls.at(-1)!;
    expect(args[3]?.get(id)).toBe(cachedAt);
    expect(args[5]?.get(id)).toBe(cachedAt);
    const dispatch = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
    const deliver = vi.fn();
    expect(dispatch.decide({ taskId: "tie", workspaceDir: "/work", targetSessionId: id, prompt: "continue", deliver }).status).toBe("queued");
    expect(deliver).not.toHaveBeenCalled();
    // In the opposite ordering an idle sidebar must not erase a busy RPC at the same time.
    cachedAt = Date.now() + 100;
    sidebar.status = "idle";
    sidebar.activeFlags = [];
    rpc.status = "running";
    rpc.activeFlags = scenario === "running" ? [] : [scenario];
    reconcile.mockClear();
    clock.mockReturnValueOnce(cachedAt);
    changed!({ conversationId: id, state: sidebar });
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalled());
    await reconcile.mock.results.at(-1)!.value;
    expect(service.get(ref)?.lifecycle).toBe(scenario === "running" ? "working" : "waiting_user");
    expect(dispatch.drainNextIfIdle(id, deliver)).toBeNull();
    expect(deliver).not.toHaveBeenCalled();
    return;
  }
  shift = 100;
  changed!({ conversationId: id, state: sidebar });
  await wait("waiting_user");
  expect(listSessions).toHaveBeenCalledTimes(1);
  shift += 100;
  await handle.triggerSnapshotLiveReconcile!([{ ...rpc, status: "running" }], Date.now(), [id]);
  const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatcher.decide({ taskId: "wait", workspaceDir: "/work", targetSessionId: id, prompt: "continue", deliver }).status).toBe("queued");
  shift += 100;
  service.notifyManagedTurnCompleted(id);
  shift += 100;
  receive({ type: "cc_refresh_sessions", requestId: "fresh" });
  await wait("idle_open");
  expect(listSessions).toHaveBeenCalledTimes(2);
  expect(dispatcher.drainNextIfIdle(id, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
  shift += 100;
  sidebar.activeFlags = [];
  changed!({ conversationId: id, state: sidebar });
  await wait("working");
  shift += 100;
  sidebar.activeFlags = ["waitingOnUserInput"];
  changed!({ conversationId: id, state: sidebar });
  await wait("waiting_user");
  expect(listSessions).toHaveBeenCalledTimes(2);
  expect(rpc).toMatchObject({ status: "idle", activeFlags: [] });
  cachedAt = Date.now() - 70000;
  shift += 100;
  const reconcile = vi.spyOn(service, "triggerSnapshotLiveReconcile");
  receive({ type: "cc_refresh_sessions", requestId: "deep-cache" });
  await vi.waitFor(() => expect(reconcile).toHaveBeenCalled());
  await reconcile.mock.results.at(-1)!.value;
  expect(listSessions).toHaveBeenCalledTimes(3);
  expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", readStatus: "fresh" });
  shift += 70000;
  reconcile.mockClear();
  receive({ type: "cc_refresh_sessions", requestId: "expired-cache" });
  await vi.waitFor(() => expect(reconcile).toHaveBeenCalled());
  await reconcile.mock.results.at(-1)!.value;
  expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", readStatus: "stale" });
  const refresh = async (catalogAt?: number) => {
    shift += 100;
    cachedAt = catalogAt ?? Date.now();
    reconcile.mockClear();
    receive({ type: "cc_refresh_sessions", requestId: String(cachedAt) });
    await vi.waitFor(() => expect(reconcile).toHaveBeenCalled());
    await reconcile.mock.results.at(-1)!.value;
  };
  unloaded = true;
  await refresh();
  expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", readStatus: "stale" });
  shift += 100;
  sidebar.activeFlags = ["waitingOnApproval"];
  changed!({ conversationId: id, state: sidebar });
  await vi.waitFor(() => expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", readStatus: "fresh" }));
  for (const status of ["idle", "running"] as const) {
    rpc.status = status;
    await refresh();
    expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", readStatus: "fresh" });
    expect(reconcile.mock.calls.at(-1)![3]?.has(id)).toBe(true);
  }
  const beforeArchive = cachedAt!;
  rpc.archived = true;
  rpc.title = "Archived title";
  await refresh();
  expect(reconcile.mock.calls.at(-1)![4]?.has(id)).toBe(false);
  expect(service.get(ref)).toMatchObject({ lifecycle: "archived", title: "Archived title" });
  rpc.archived = false;
  rpc.title = "Replayed title";
  await refresh(beforeArchive);
  expect(service.get(ref)).toMatchObject({ lifecycle: "archived", title: "Archived title" });
  const archived = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const blocked = vi.fn();
  expect(archived.decide({ taskId: "archived", targetSessionId: id, workspaceDir: "/work", prompt: "continue", deliver: blocked }).status)
    .toBe("target_unavailable");
  expect(blocked).not.toHaveBeenCalled();
  rpc.title = "Restored title";
  await refresh();
  expect(service.get(ref)).toMatchObject({ lifecycle: "waiting_user", title: "Restored title" });
  runningAt = Date.now();
  await refresh();
  expect(service.get(ref)?.lifecycle).toBe("waiting_user");
  shift += 100;
  sidebar.status = "idle";
  sidebar.activeFlags = [];
  changed!({ conversationId: id, state: sidebar });
  await wait("idle_open");
  shift += 400;
  runningAt = Date.now();
  await refresh();
  await wait("working");
  const busy = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const send = vi.fn();
  expect(busy.decide({ taskId: "disk", workspaceDir: "/work", targetSessionId: id, prompt: "continue", deliver: send }).status).toBe("queued");
  expect(send).not.toHaveBeenCalled();
  const oldListing = runningAt - 100;
  shift += 100;
  runningAt = undefined;
  rpc.status = "idle";
  idleAt = Date.now();
  await refresh(oldListing);
  expect(reconcile.mock.calls.at(-1)![3]?.get(id)).toBe(idleAt);
  expect(service.get(ref)?.lifecycle).toBe("idle_open");
  const deliverDisk = vi.fn(() => ({ status: "delivered" as const }));
  expect(busy.drainNextIfIdle(id, deliverDisk)?.status).toBe("dispatched");
  expect(deliverDisk).toHaveBeenCalledTimes(1);
  // A new Desktop turn outranks the old task_complete even after a fresh catalog RPC.
  shift += 100;
  sidebar.status = "running";
  changed!({ conversationId: id, state: sidebar });
  await wait("working");
  await refresh();
  expect(service.get(ref)?.lifecycle).toBe("working");
  const pending = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  expect(pending.decide({ taskId: "desktop", workspaceDir: "/work", targetSessionId: id,
    prompt: "continue", deliver: deliverDisk }).status).toBe("queued");
  await refresh();
  expect(pending.drainNextIfIdle(id, deliverDisk)).toBeNull();
  expect(deliverDisk).toHaveBeenCalledTimes(1);
  idleAt = Date.now();
  await refresh();
  await wait("idle_open");
  expect(pending.drainNextIfIdle(id, deliverDisk)?.item.taskId).toBe("desktop");
  expect(deliverDisk).toHaveBeenCalledTimes(2);
  sidebar.status = "idle";
  idleAt = undefined;
  rpc.status = "running";
  runningAt = Date.now();
  await refresh(oldListing);
  await wait("working");
  shift += 100;
  changed!({ conversationId: id, state: sidebar });
  await wait("idle_open");
  shift += 100;
  sidebar.status = "running";
  sidebar.activeFlags = ["waitingOnUserInput"];
  changed!({ conversationId: id, state: sidebar });
  await wait("waiting_user");
  runningAt = Date.now();
  await refresh();
  expect(service.get(ref)?.lifecycle).toBe("waiting_user");
  runningAt = undefined;
  rpc.status = "idle";
  idleAt = Date.now();
  await refresh(beforeArchive);
  expect(service.get(ref)?.lifecycle).toBe("waiting_user");
  idleAt = undefined;
  unloaded = false;
  rpc.status = "idle";
  await refresh();
  expect(service.get(ref)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });

  // Desktop retains the approval and does not re-emit it on transport reconnect.
  unloaded = true;
  sidebar.activeFlags = ["waitingOnApproval"];
  shift += 100;
  changed!({ conversationId: id, state: sidebar });
  await wait("waiting_user");
  shift += 100;
  cachedAt = Date.now();
  const published = frames.length;
  if (codexManagedLedger) policyScope = "other";
  socket.readyState = 3;
  socket.emit("close", 1006, Buffer.alloc(0));
  socket = makeSocket();
  await vi.waitFor(() => expect(frames.length, logs.slice(-4).join("\n")).toBeGreaterThan(published), { timeout: 5000 });
  await refresh();
  expect(service.get({ ...ref, accountScope: policyScope })?.lifecycle).toBe(codexManagedLedger ? "idle_open" : "waiting_user");
  expect(reconcile.mock.calls.at(-1)![3]?.has(id)).toBe(!codexManagedLedger);
}, 15000);

test("Codex page expansion and by-id cache preserve individual observation times", async ({ onTestFinished }) => {
  const { createCodexThreadSource, CODEX_SIDEBAR_DEEP_PAGE_TTL_MS } = await import("../src/codex-thread-source.js");
  const start = Date.now();
  let at = start;
  vi.spyOn(Date, "now").mockImplementation(() => at);
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async id => path.join(dir, id + ".jsonl") });
  fs.mkdirSync(path.join(dir, ".codex"));
  fs.writeFileSync(path.join(dir, ".codex", ".codex-global-state.json"), "{}");
  let emit: (chunk: string) => void;
  const ids = ["first", "deep", "extra"];
  const thread = (id: string) => ({ id, cwd: "/work", name: id, recencyAt: 100,
    status: { type: id === "deep" || id === "outside" ? "notLoaded" : "idle" } });
  const reads: string[] = [];
  const child: import("../src/session-runner.js").ChildLike = {
    stdin: { write: (wire: string) => {
      const { id, method, params } = JSON.parse(wire);
      if (method === "initialized") return;
      const page = Number(params?.cursor ?? 0);
      let result: object = {};
      if (method === "thread/list" && !params.archived) {
        reads.push(ids[page]);
        result = { data: [thread(ids[page])], nextCursor: page < 2 ? String(page + 1) : null };
      } else if (method === "thread/read") {
        reads.push(params.threadId);
        result = { thread: thread(params.threadId) };
      }
      queueMicrotask(() => emit(JSON.stringify({ id, result }) + "\n"));
    } },
    stdout: { on: (_event, cb) => { emit = cb as typeof emit; } },
    on() {}, kill() {},
  };
  const source = createCodexThreadSource({ spawn: () => child, homedir: dir, exec: async () => ({ stdout: "" }), now: () => at });
  onTestFinished(() => source.stop());
  source.requestWindow({ pages: 2, includeIds: ["outside"] });
  const initial = (await source.listSessions())!;
  expect(reads).toEqual(["first", "deep", "outside"]);
  at += 70000;
  source.requestWindow({ pages: 3 });
  const rows = (await source.listSessions())!;
  expect(reads).toEqual(["first", "deep", "outside", "first", "extra"]);
  expect(source.catalogOnlyFor!(rows)).toEqual(new Set(["deep", "outside"]));
  expect(source.catalogOnlyFor!(initial)).toEqual(new Set(["deep", "outside"]));
  expect(rows.some(r => "catalogOnly" in r)).toBe(false);
  const times = source.observationsFor!(rows)!;
  expect(Object.fromEntries(times)).toEqual({ first: at, deep: start, outside: start, extra: at });
  expect(source.observationsFor!(initial)?.get("first")).toBe(start);
  const catalog = rows.map(r => ({ ...r, status: "idle" as const, controllable: true }));
  expect(catalog).toHaveLength(4);
  for (const r of catalog) fs.writeFileSync(path.join(dir, r.sessionId + ".jsonl"), codexRecord(r.sessionId));
  const card = (sessionId: string) => service.get({ ...identity, engine: "codex", sessionId });
  await service.triggerSnapshotLiveReconcile(catalog, at, [], undefined, undefined, times);
  for (const id of ["first", "extra"]) expect(card(id)?.readStatus).toBe("fresh");
  for (const id of ["deep", "outside"]) expect(card(id)?.readStatus).toBe("stale");
  const sidebar = new Map([["deep", at - 100], ["outside", at - 100]]);
  const waiting = catalog.map(r => sidebar.has(r.sessionId) ? { ...r, activeFlags: ["waitingOnApproval"] } : r);
  await service.triggerSnapshotLiveReconcile(waiting, at, [], sidebar, undefined, times);
  await service.triggerSnapshotLiveReconcile(catalog, at, [], undefined, undefined, times);
  for (const id of sidebar.keys()) expect(card(id)).toMatchObject({ lifecycle: "waiting_user", readStatus: "fresh" });
  at += CODEX_SIDEBAR_DEEP_PAGE_TTL_MS;
  const refreshed = (await source.listSessions())!;
  const newTimes = source.observationsFor!(refreshed)!;
  for (const id of [...ids, "outside"]) expect(newTimes.get(id)).toBe(at);
  await service.triggerSnapshotLiveReconcile(catalog, at, [], undefined, undefined, newTimes);
  for (const id of sidebar.keys()) expect(card(id)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
});

for (const engine of ["cc", "codex"] as const) {
  test.for(["idle", "rekey", "exit", ...(engine === "codex" ? ["abnormal"] : [])])("short " + engine + " runner turn before a running scan is consumed once by %s", async (mode, { onTestFinished }) => {
    const { createHash } = await import("node:crypto");
    const managerModule = await import("../src/attach-manager.js");
    const runnerModule = await import("../src/session-runner.js");
    const { startBridge } = await import("../src/bridge.js");
    const createManager = vi.spyOn(managerModule, "createAttachManager");
    const createRunner = vi.spyOn(runnerModule, "createSessionRunner").mockImplementation(() =>
      ({ stop: vi.fn() } as unknown as ReturnType<typeof runnerModule.createSessionRunner>));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-short-"));
    vi.stubEnv("HOME", home);
    const token = "short-turn";
    const scope = { ...auth, accountScope: createHash("sha256").update(token).digest("hex") };
    const id = "short";
    const ref = { ...identity, engine, accountScope: scope.accountScope, sessionId: id };
    let handle: ReturnType<typeof startBridge>;
    onTestFinished(async () => {
      await handle?.stop();
      vi.restoreAllMocks();
      resetCodexSessionPathCacheForTests();
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true });
    });
    handle = startBridge({ home, controlPlaneEnv: { NEXTING_CC_PROXY: "" }, token, url: "ws://localhost",
      engine: engine === "cc" ? "claude" : engine, accountDeviceId: "mac", hardwareDeviceId: null, machineFingerprint: null, onLog: () => {},
      identityRefused: { storedDeviceId: "fixture", hardwareDeviceId: "offline" } });
    const root = engine === "cc" ? path.join(home, ".claude", "projects", "project") : path.join(home, ".codex", "sessions");
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, (engine === "cc" ? "" : "rollout-") + id + ".jsonl");
    fs.writeFileSync(file, engine === "cc" ? claudeRecord() : codexRecord(id));
    if (engine === "codex") rememberCodexSessionPath(id, file, root);
    const service = handle.sessionSnapshotService as SessionSnapshotService;
    const scan = () => handle.triggerSnapshotLiveReconcile!([{ ...row(id), controllable: true }]);
    await scan();
    const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => scope) });
    const deliver = vi.fn(() => ({ status: "delivered" as const }));
    const send = (taskId: string) => dispatcher.decide({ taskId, workspaceDir: "/work", targetSessionId: id, prompt: "continue", deliver });
    expect(send("first").status).toBe("dispatched");
    expect(send("second").status).toBe("queued");
    const manager = createManager.mock.results[0].value;
    createManager.mock.calls[0][0].ownership!.created(id);
    const provisional = mode === "rekey" ? "new" : id;
    manager.attachLocal({ sessionId: provisional, cwd: "/work" });
    const runner = createRunner.mock.calls[0][0];
    const turn = (running: boolean) => runner.onFrame({ type: "event", kind: "term_turn", payload: { running } });
    turn(true);
    if (mode === "rekey") manager.rekey(provisional, id);
    if (mode === "abnormal") {
      const exit = vi.spyOn(service, "notifySnapshotProcessExited");
      const reader = authorizedDispatchReader(service, () => scope);
      expect(reader.get(id)?.lifecycle).toBe("working");
      runner.onExit?.(1);
      expect(exit).toHaveBeenCalledWith(id);
      await exit.mock.results[0].value;
      expect(reader.get(id)?.lifecycle).toBe("closed_recoverable");
      expect(dispatcher.drainNextIfIdle(id, deliver)?.item.taskId).toBe("second");
      expect(deliver).toHaveBeenCalledTimes(2);
      manager.attachLocal({ sessionId: id, cwd: "/work" });
      createRunner.mock.calls[1][0].onExit?.(1);
      expect(exit).toHaveBeenCalledTimes(1);
      return;
    }
    turn(false);
    expect(service.getActivityVersion(ref)).toBe(1);
    if (mode === "exit") await handle.notifySnapshotProcessExited!(id);
    else await Promise.all([scan(), scan()]);
    expect(service.getActivityVersion(ref)).toBe(2);
    expect(dispatcher.drainNextIfIdle(id, deliver)?.status).toBe("dispatched");
    expect(send("third").status).toBe("queued");
    turn(false);
    await scan();
    expect(service.getActivityVersion(ref)).toBe(2);
    expect(dispatcher.drainNextIfIdle(id, deliver)).toBeNull();
    expect(deliver).toHaveBeenCalledTimes(2);
    if (mode === "rekey") expect(service.get({ ...ref, sessionId: provisional })).toBeUndefined();
  }, 15000);
}

test.for(["", "   "])("Codex placeholder cwd %j preserves managed identity and fixture exclusion", async (cwd, { onTestFinished }) => {
  const { service } = setup(onTestFinished, { engine: "codex" });
  const ids = ["fixture", "ordinary"];
  const ref = (sessionId: string) => ({ ...identity, engine: "codex" as const, sessionId });
  service.notifyManagedTurnStarted("new:fixture", "/work/test-harness-fixtures/session");
  service.notifySessionRekey("new:fixture", ids[0]);
  service.notifyManagedTurnStarted(ids[1], "/work/ordinary");
  const placeholders = overlayManagedRunning<SessionInfo>([], ids, id => ({ ...row(id), source: "codex", cwd }));
  const scan = () => service.triggerSnapshotLiveReconcile(placeholders, Date.now(), ids, undefined, new Set());
  await scan();
  expect(service.get(ref(ids[0]))).toBeUndefined();
  expect(service.enumerateAuthorizedSnapshots(auth)).toMatchObject({ excludedTestCount: 1, modelCallsUsed: 0,
    cards: [{ ref: ref(ids[1]), workspaceDir: "/work/ordinary", readStatus: "partial", lifecycle: "working" }] });
  const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn();
  expect(dispatcher.decide({ taskId: "fixture", workspaceDir: "/work", targetSessionId: ids[0], prompt: "continue", deliver }).status)
    .toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
  await service.triggerSnapshotLiveReconcile([{ ...row(ids[1]), cwd: "/work/catalog", title: "Managed title", origin: "desktop", status: "running" }],
    Date.now(), ids);
  await scan();
  expect(service.get(ref(ids[1]))).toMatchObject({ workspaceDir: "/work/catalog", title: "Managed title", origin: "desktop" });
  expect(service.enumerateAuthorizedSnapshots(auth).excludedTestCount).toBe(1);
  expect(placeholders.every(item => item.cwd === cwd && item.title === null)).toBe(true);
});

for (const engine of ["cc", "codex"] as const) {
  test.for([true, false])(engine + " exit before first scan retains launch directory with transcript=%s", async (present, { onTestFinished }) => {
    const { service, dir } = setup(onTestFinished, { engine, findFile: async id => present ? path.join(dir, id + ".jsonl") : null });
    for (const sessionId of ["fixture", "ordinary"]) {
      const cwd = sessionId === "fixture" ? "/work/test-harness-fixtures/session" : "/work/ordinary";
      service.notifyManagedTurnStarted(sessionId, cwd);
      if (present) fs.writeFileSync(path.join(dir, sessionId + ".jsonl"), JSON.stringify(engine === "cc"
        ? { type: "assistant", timestamp: Date.now(), message: { usage: { input_tokens: 1000 }, stop_reason: "end_turn" } }
        : { type: "event_msg", timestamp: Date.now(), payload: { type: "token_count", info: { last_token_usage: { input_tokens: 1000 } } } }) + "\n");
      await service.notifySnapshotProcessExited(sessionId);
    }
    expect(service.get({ ...identity, engine, sessionId: "fixture" })).toBeUndefined();
    expect(service.enumerateAuthorizedSnapshots(auth)).toMatchObject({ excludedTestCount: 1, modelCallsUsed: 0,
      cards: [{ ref: { ...identity, engine, sessionId: "ordinary" }, workspaceDir: "/work/ordinary",
        ...(present ? { readStatus: "fresh", lifecycle: "closed_recoverable" } : { readStatus: "unreadable" }) }] });
  });
}

test.for(["new", "new:intent"])("Codex provisional %s stays out of the index through rekey and exit", async (id, { onTestFinished }) => {
  const indexFiles = vi.fn(async (_ids: ReadonlySet<string>) => new Map<string, string>());
  const { service } = setup(onTestFinished, { engine: "codex", indexFiles });
  const running = (sessionId: string): SessionInfo => ({ ...row(sessionId), cwd: "", source: "codex", status: "running" });
  service.notifyManagedTurnStarted(id, "/work/canonical");
  await service.triggerSnapshotLiveReconcile([running(id)], Date.now(), [id]);
  expect(indexFiles).not.toHaveBeenCalled();
  expect(service.enumerateAuthorizedSnapshots(auth).cards).toEqual([]);
  service.notifySessionRekey(id, "canonical");
  await service.triggerSnapshotLiveReconcile([running(id), running("canonical")], Date.now(), [id, "canonical"]);
  await service.notifySnapshotProcessExited(id);
  expect(indexFiles.mock.calls.map(([ids]) => [...ids])).toEqual([["canonical"]]);
  expect(service.get({ ...identity, engine: "codex", sessionId: id })).toBeUndefined();
  expect(service.enumerateAuthorizedSnapshots(auth).cards).toMatchObject([
    { ref: { sessionId: "canonical" }, workspaceDir: "/work/canonical", lifecycle: "working" },
  ]);
});

test("old catalog metadata cannot unarchive a Codex session", async ({ onTestFinished }) => {
  const id = "archived";
  const ref = { ...identity, engine: "codex" as const, sessionId: id };
  const { service, dir } = setup(onTestFinished, { engine: "codex", findFile: async () => path.join(dir, "archive.jsonl") });
  fs.writeFileSync(path.join(dir, "archive.jsonl"), codexRecord(id).replace(',"cwd":"/work"', ""));
  const latest = { ...row(id), archived: true, cwd: "/new", title: "latest", origin: "desktop" as const, controllable: true };
  const now = Date.now();
  await service.triggerSnapshotLiveReconcile([latest], now);
  const older = { ...latest, archived: false, title: "old", cwd: "/older", origin: null };
  await service.triggerSnapshotLiveReconcile([older], now - 80000);
  expect(service.get(ref)).toMatchObject({ lifecycle: "archived", readStatus: "fresh", workspaceDir: "/new", title: "latest", origin: "desktop" });
  await service.triggerSnapshotLiveReconcile([{ ...latest, archived: undefined }], now + 1);
  expect(service.get(ref)?.lifecycle).toBe("archived");
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const req = { taskId: "archive", targetSessionId: id, workspaceDir: "/new", prompt: "continue", deliver };
  expect(engine.decide(req).status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
  await service.triggerSnapshotLiveReconcile([{ ...latest, archived: false }], now + 2);
  expect(service.get(ref)?.lifecycle).toBe("idle_open");
  expect(engine.decide(req).status).toBe("dispatched");
});

test("a notLoaded thread reports a separate on-disk running observation", async ({ onTestFinished }) => {
  const { createCodexThreadSource } = await import("../src/codex-thread-source.js");
  const { dir } = setup(onTestFinished, { engine: "codex" });
  const threadId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const root = path.join(dir, ".codex", "sessions");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(dir, ".codex", ".codex-global-state.json"), "{}");
  const file = path.join(root, "rollout-" + threadId + ".jsonl");
  const boundary = (type: string) => JSON.stringify({ type: "event_msg", payload: { type } }) + "\n";
  fs.writeFileSync(file, boundary("task_started"));
  const thread = { id: threadId, path: file, name: "test", cwd: "/work", status: { type: "notLoaded" } };
  let emit: (chunk: string) => void;
  const child: import("../src/session-runner.js").ChildLike = {
    stdin: { write: (wire: string) => {
      const { id, method, params } = JSON.parse(wire);
      if (method === "initialized") return;
      const result = { data: method === "thread/list" && !params.archived ? [thread] : [], nextCursor: null };
      queueMicrotask(() => emit(JSON.stringify({ id, result }) + "\n"));
    } },
    stdout: { on: (_event, cb) => { emit = cb as typeof emit; } },
    on() {}, kill() {},
  };
  let sampleAt = 500;
  const source = createCodexThreadSource({ spawn: () => child, homedir: dir, now: () => sampleAt,
    exec: async cmd => ({ stdout: cmd === "ps" ? "PID PPID COMMAND\n123 1 /Applications/Codex.app/Contents/Resources/codex app-server --analytics-default-enabled" : "n" + file }) });
  onTestFinished(() => source.stop());
  const running = (await source.listSessions())!;
  expect(running).toMatchObject([{ sessionId: threadId, status: "running" }]);
  expect(source.rolloutRunningFor!(running)?.get(threadId)).toBe(500);
  expect(source.catalogOnlyFor!(running)?.has(threadId)).toBe(false);
  expect(source.rolloutObservedAtFor!(running)?.get(threadId)).toBe(500);
  sampleAt = 600;
  fs.appendFileSync(file, boundary("task_complete"));
  const idle = (await source.listSessions())!;
  expect(idle).toMatchObject([{ sessionId: threadId, status: "idle" }]);
  expect(source.rolloutRunningFor!(idle)?.has(threadId)).toBe(false);
  expect(source.catalogOnlyFor!(idle)?.has(threadId)).toBe(true);
  expect(source.rolloutObservedAtFor!(idle)?.get(threadId)).toBe(600);
  sampleAt = 900;
  const unchanged = (await source.listSessions())!;
  expect(source.rolloutObservedAtFor!(unchanged)?.get(threadId)).toBe(600);
  fs.appendFileSync(file, boundary("task_started"));
  const next = (await source.listSessions())!;
  expect(source.rolloutRunningFor!(next)?.get(threadId)).toBe(900);
  sampleAt = 1100;
  expect(source.rolloutRunningFor!((await source.listSessions())!)?.get(threadId)).toBe(900);
  fs.appendFileSync(file, boundary("task_complete"));
  fs.utimesSync(file, new Date(1000), new Date(1000));
  expect(source.rolloutObservedAtFor!((await source.listSessions())!)?.get(threadId)).toBe(1000);
});

test("suppressed runtime rows retain independent metadata clocks across restart", async ({ onTestFinished }) => {
  const id = "sidebar";
  const ref = { ...identity, engine: "codex" as const, sessionId: id };
  const { service, dir } = setup(onTestFinished, { engine: "codex", findFile: async () => path.join(dir, "sidebar.jsonl") });
  const file = path.join(dir, "sidebar.jsonl");
  fs.writeFileSync(file, codexRecord(id).replace(',"cwd":"/work"', ""));
  const now = Date.now();
  const sidebar = new Map([[id, now]]);
  const waiting = { ...row(id), openIn: "desktop-app" as const, activeFlags: ["waitingOnApproval"] };
  await service.triggerSnapshotLiveReconcile([waiting], now, [], sidebar, new Set());
  expect(service.get(ref)?.lifecycle).toBe("waiting_user");
  const latest = { ...waiting, archived: true, title: "current", origin: "desktop" as const, cwd: "/current" };
  await service.triggerSnapshotLiveReconcile([latest], now + 200, [], sidebar, new Set());
  const expected = { lifecycle: "archived", title: "current", origin: "desktop", workspaceDir: "/current" };
  expect(service.get(ref)).toMatchObject(expected);
  const reopened = new SessionSnapshotService({ computerId: identity.computerId, engine: "codex",
    accountScope: () => identity.accountScope, dbPath: path.join(dir, "snapshots.sqlite"),
    registryPath: path.join(dir, "registry"), findFile: async () => file });
  try {
    const stale = { ...waiting, archived: false, title: "old", origin: null, cwd: "/old" };
    await reopened.triggerSnapshotLiveReconcile([stale], now + 300, [], sidebar, new Set(), new Map([[id, now + 100]]));
    expect(reopened.get(ref)).toMatchObject(expected);
    await reopened.triggerSnapshotLiveReconcile([{ ...latest, archived: false }], now + 400, [], sidebar, new Set());
    expect(reopened.get(ref)).toMatchObject({ lifecycle: "waiting_user", workspaceDir: "/current" });
  } finally {
    await reopened.shutdown();
  }
});

test("Claude exit during discovery supersedes the earlier process sample", async ({ onTestFinished }) => {
  const { EventEmitter } = await import("node:events");
  const network = await import("../src/bridge-network-admission.js");
  const scanner = await import("../src/scanner.js");
  const managers = await import("../src/attach-manager.js");
  const runners = await import("../src/session-runner.js");
  const { memorySessionKeyPersistence } = await import("../src/e2e/key-store.js");
  const { startBridge } = await import("../src/bridge.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-sample-"));
  const id = "sampled", bucket = path.join(home, ".claude", "projects", "project");
  let handle: ReturnType<typeof startBridge>;
  const pending = Promise.withResolvers<void>();
  onTestFinished(async () => {
    pending.resolve();
    await handle?.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true });
  });
  vi.stubEnv("HOME", home);
  vi.spyOn(os, "homedir").mockReturnValue(home);
  vi.spyOn(fs, "watch").mockImplementation(() => Object.assign(new EventEmitter(), { close() {} }) as fs.FSWatcher);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ accountScope: auth.accountScope, enabled: false, revision: 1 })));
  fs.mkdirSync(bucket, { recursive: true });
  fs.writeFileSync(path.join(bucket, id + ".jsonl"), claudeRecord());
  const manager = vi.spyOn(managers, "createAttachManager");
  const runner = vi.spyOn(runners, "createSessionRunner").mockImplementation(() =>
    ({ stop: vi.fn() } as unknown as ReturnType<typeof runners.createSessionRunner>));
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1, bufferedAmount: 0, terminate: vi.fn(), close: vi.fn(),
    send: (wire: string, done?: () => void) => {
      if (JSON.parse(wire).type === "cc_hello") queueMicrotask(() => receive({ type: "e2e_policy", enabled: false, revision: 1 }));
      done?.();
    },
  });
  const receive = (message: object) => socket.emit("message", Buffer.from(JSON.stringify(message)));
  vi.spyOn(network, "createBudgetedControlSocket").mockImplementation(() => {
    queueMicrotask(() => socket.emit("open"));
    return socket as unknown as ReturnType<typeof network.createBudgetedControlSocket>;
  });
  const realNow = Date.now;
  let shift = 0;
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + shift);
  const sample = vi.spyOn(scanner, "discoverSessions").mockImplementation(async (_, options) => {
    options!.onProcessSample!(Date.now());
    await pending.promise;
    return [{ ...row(id), status: "running" }];
  });
  handle = startBridge({ home, engine: "claude", accountDeviceId: "mac", token: "synthetic-snapshot",
    url: "ws://localhost", hardwareDeviceId: null, machineFingerprint: null, controlPlaneEnv: { NEXTING_CC_PROXY: "" },
    e2eEnabled: false, e2ePolicyMigrated: true, e2eSessionKeyPersistence: memorySessionKeyPersistence(), onLog: () => {} });
  const service = handle.sessionSnapshotService as SessionSnapshotService;
  const reconcile = vi.spyOn(service, "triggerSnapshotLiveReconcile");
  manager.mock.calls[0][0].ownership!.created(id);
  manager.mock.results[0].value.attachLocal({ sessionId: id, cwd: "/work" });
  runner.mock.calls[0][0].onFrame({ type: "event", kind: "term_turn", payload: { running: true } });
  await vi.waitFor(() => expect(sample).toHaveBeenCalled());
  shift += 1000;
  runner.mock.calls[0][0].onExit?.(0);
  const state = () => service.get({ ...identity, sessionId: id })?.lifecycle;
  await vi.waitFor(() => expect(state()).toBe("closed_recoverable"));
  shift += 1000;
  pending.resolve();
  await vi.waitFor(() => expect(reconcile).toHaveBeenCalled());
  await reconcile.mock.results.at(-1)!.value;
  expect(state()).toBe("closed_recoverable");
  receive({ type: "cc_refresh_sessions", requestId: "resampled" });
  await vi.waitFor(() => expect(state()).toBe("working"));
}, 15000);

test.for(["placeholder", "direct", "catalog"])("Codex launch exclusion survives a cwd change before transcript (%s)", async (mode, { onTestFinished }) => {
  const { service, dir } = setup(onTestFinished, { engine: "codex", findFile: async () => null });
  const ref = { ...identity, engine: "codex" as const, sessionId: "launch" };
  const launch = "/work/test-harness-fixtures/session";
  if (mode !== "catalog") service.notifyManagedTurnStarted(ref.sessionId, launch);
  const scan = (cwd: string) => service.triggerSnapshotLiveReconcile([
    { ...row(ref.sessionId), cwd, status: "running", source: "codex" },
  ], Date.now(), [ref.sessionId]);
  if (mode !== "direct") {
    await scan(mode === "catalog" ? launch : "");
    expect(service.enumerateAuthorizedSnapshots(auth)).toMatchObject({ excludedTestCount: 1, cards: [] });
  }
  await scan("/work/main");
  expect(service.get(ref)).toBeUndefined();
  expect(service.enumerateAuthorizedSnapshots(auth)).toMatchObject({ excludedTestCount: 1, cards: [], modelCallsUsed: 0 });
  const engine = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn();
  expect(engine.decide({ taskId: "launch", workspaceDir: "/work/main", targetSessionId: ref.sessionId, prompt: "continue", deliver }).status)
    .toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
  const reopened = new SessionSnapshotService({ computerId: identity.computerId, engine: "codex", accountScope: () => auth.accountScope,
    dbPath: path.join(dir, "snapshots.sqlite"), registryPath: path.join(dir, "registry"), findFile: async () => null });
  try {
    await reopened.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), cwd: "/work/main", status: "running" }], Date.now(), [ref.sessionId]);
    expect(reopened.enumerateAuthorizedSnapshots(auth)).toMatchObject({ cards: [], excludedTestCount: 1 });
  } finally { await reopened.shutdown(); }
});

test.for(["direct", "rekey"])("managed start blocks immediate Claude dispatch before discovery (%s)", async (mode, { onTestFinished }) => {
  const id = "runner";
  const { service, dir } = setup(onTestFinished, { findFile: async () => file });
  const file = path.join(dir, "runner.jsonl");
  fs.writeFileSync(file, claudeRecord());
  const idle = [{ ...row(id), controllable: true }];
  await service.triggerSnapshotLiveReconcile(idle);
  const reader = authorizedDispatchReader(service, () => auth);
  const dispatch = new DispatchDecisionEngine({ snapshots: reader });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(reader.get(id)?.lifecycle).toBe("idle_open");
  service.notifyManagedTurnStarted(mode === "rekey" ? "new:runner" : id, "/work");
  if (mode === "rekey") service.notifySessionRekey("new:runner", id);
  expect(reader.get(id)?.lifecycle).toBe("working");
  if (mode === "rekey") {
    await service.triggerSnapshotLiveReconcile(idle, Date.now() - 10000);
    expect(reader.get(id)?.lifecycle).toBe("working");
  }
  expect(dispatch.decide({ taskId: "busy", targetSessionId: id, workspaceDir: "/work", prompt: "continue", deliver }).status).toBe("queued");
  expect(deliver).not.toHaveBeenCalled();
  service.notifyManagedTurnCompleted(id);
  await service.triggerSnapshotLiveReconcile(idle);
  expect(reader.get(id)?.lifecycle).toBe("idle_open");
  expect(dispatch.drainNextIfIdle(id, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(1);
});

test.for(["running", "waiting"])("coalesced unmanaged %s edge releases an idle queue once", async (status, { onTestFinished }) => {
  const ref = { ...identity, sessionId: "desktop" };
  const indexFiles = vi.fn(async () => new Map([[ref.sessionId, file]]));
  const { service, dir } = setup(onTestFinished, { indexFiles });
  const file = path.join(dir, "desktop.jsonl");
  fs.writeFileSync(file, claudeRecord());
  const idle = { ...row(ref.sessionId), controllable: true };
  const active: SessionInfo = status === "running" ? { ...idle, status: "running" } : { ...idle, activeFlags: ["waitingOnApproval"] };
  const now = Date.now();
  await service.triggerSnapshotLiveReconcile([idle], now);
  const reader = authorizedDispatchReader(service, () => auth);
  const dispatch = new DispatchDecisionEngine({ snapshots: reader });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const req = { taskId: "held", targetSessionId: ref.sessionId, workspaceDir: "/work", prompt: "continue", deliver };
  expect(dispatch.decide(req).status).toBe("dispatched");
  expect(dispatch.decide(req).status).toBe("queued");
  await Promise.all([service.triggerSnapshotLiveReconcile([active], now - 1), service.triggerSnapshotLiveReconcile([idle], now)]);
  expect(service.getActivityVersion(ref)).toBe(1);
  expect(dispatch.drainNextIfIdle(ref.sessionId, deliver)).toBeNull();
  const start = service.triggerSnapshotLiveReconcile([active], now + 1);
  expect(reader.get(ref.sessionId)?.lifecycle).toBe(status === "running" ? "working" : "waiting_user");
  await Promise.all([start, service.triggerSnapshotLiveReconcile([idle], now + 2)]);
  expect(indexFiles).toHaveBeenCalledTimes(3);
  expect(service.getActivityVersion(ref)).toBe(3);
  expect(dispatch.drainNextIfIdle(ref.sessionId, deliver)?.status).toBe("dispatched");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test("legacy Claude viewers resolve a linked projects root while snapshot indexing refuses it", async ({ onTestFinished }) => {
  const { findSessionFile, readFullTranscript } = await import("../src/scanner.js");
  const { dir, service } = setup(onTestFinished, { indexFiles: ids => indexClaudeSessionFiles(ids, root) });
  const root = path.join(dir, "projects"), real = path.join(dir, "volume"), bucket = path.join(real, "project");
  fs.mkdirSync(bucket, { recursive: true });
  fs.symlinkSync(real, root);
  const file = path.join(bucket, "linked.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: "viewer message" } }) + "\n");
  expect(await findSessionFile("linked", root)).toBe(fs.realpathSync(file));
  expect(await readFullTranscript("linked", root)).toMatchObject([{ text: "viewer message" }]);
  expect(await findSessionFile("../linked", root)).toBeNull();
  fs.symlinkSync(file, path.join(bucket, "alias.jsonl"));
  await expect(findSessionFile("alias", root)).rejects.toMatchObject({ code: "ELOOP" });
  await service.triggerSnapshotLiveReconcile([row("linked")]);
  expect(service.get({ ...identity, sessionId: "linked" })).toMatchObject({ readStatus: "unreadable", readError: "ELOOP" });
});

test.for(["scan", "exit"])("fast managed completion keeps the dispatch block until the %s writer commits", async (mode, { onTestFinished }) => {
  const id = "fast";
  const { service, dir } = setup(onTestFinished, { findFile: async () => file });
  const file = path.join(dir, id + ".jsonl");
  fs.writeFileSync(file, claudeRecord());
  const idle = [{ ...row(id), controllable: true }];
  await service.triggerSnapshotLiveReconcile(idle);
  const reader = authorizedDispatchReader(service, () => auth);
  const dispatcher = new DispatchDecisionEngine({ snapshots: reader });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const dispatch = (taskId: string) => dispatcher.decide({ taskId, targetSessionId: id, workspaceDir: "/work", prompt: taskId, deliver });
  service.notifyManagedTurnStarted(id, "/work");
  service.notifyManagedTurnCompleted(id);
  expect(reader.get(id)).toMatchObject({ lifecycle: "working", activityVersion: 1 });
  expect(dispatch("first").status).toBe("queued");
  const write = mode === "exit" ? service.notifySnapshotProcessExited(id) : service.triggerSnapshotLiveReconcile(idle);
  expect(reader.get(id)?.lifecycle).toBe("working");
  expect(dispatch("second").status).toBe("queued");
  expect(deliver).not.toHaveBeenCalled();
  await write;
  expect(reader.get(id)?.activityVersion).toBe(2);
  expect(dispatcher.drainNextIfIdle(id, deliver)?.item.taskId).toBe("first");
  expect(dispatcher.drainNextIfIdle(id, deliver)).toBeNull();
  expect(deliver).toHaveBeenCalledTimes(1);
  service.notifyManagedTurnStarted(id, "/work");
  service.notifyManagedTurnCompleted(id);
  await service.triggerSnapshotLiveReconcile(idle);
  expect(dispatcher.drainNextIfIdle(id, deliver)?.item.taskId).toBe("second");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.for([false, true])("catalog archives advance independently of runtime clocks with managed=%s", async (managed, { onTestFinished }) => {
  const ref = { ...identity, engine: "codex" as const, sessionId: "catalog" };
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async () => file });
  const file = path.join(dir, "catalog.jsonl");
  fs.writeFileSync(file, codexRecord(ref.sessionId).replace(',"cwd":"/work"', ""));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now");
  const scan = async (catalog: number, runtime: number, archived: boolean, title: string) => {
    clock.mockReturnValue(now + runtime);
    await service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), controllable: true, archived, title, cwd: "/" + title }],
      now + catalog, managed ? [ref.sessionId] : [], new Map([[ref.sessionId, now + runtime]]));
    return service.get(ref);
  };
  expect(await scan(100, 300, false, "first")).toMatchObject({ lifecycle: managed ? "working" : "idle_open" });
  const expected = { lifecycle: "archived", title: "latest", workspaceDir: "/latest" };
  expect(await scan(200, 400, true, "latest")).toMatchObject(expected);
  expect(await scan(150, 500, false, "old")).toMatchObject(expected);
  const dispatcher = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn();
  expect(dispatcher.decide({ taskId: "archived", targetSessionId: ref.sessionId, workspaceDir: "/latest", prompt: "continue", deliver }).status)
    .toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
});

test.for(["queued", "lookup"])("account switch during %s cancels only the pending exit override", async (phase, { onTestFinished }) => {
  let scope = identity.accountScope, cancel = false;
  const { dir, service } = setup(onTestFinished, {
    accountScope: () => scope,
    findFile: async () => {
      if (cancel) scope = "bob";
      return file;
    },
  });
  const id = "cancel-exit";
  const file = path.join(dir, id + ".jsonl");
  fs.writeFileSync(file, claudeRecord());
  await service.triggerSnapshotLiveReconcile([{ ...row(id), controllable: true }]);
  const reader = authorizedDispatchReader(service, () => auth);
  expect(reader.get(id)?.lifecycle).toBe("idle_open");
  service.notifyManagedTurnStarted(id, "/work");
  cancel = phase === "lookup";
  const write = service.notifySnapshotProcessExited(id);
  expect(reader.get(id)?.lifecycle).toBe("working");
  if (!cancel) scope = "bob";
  await write;
  expect(scope).toBe("bob");
  scope = identity.accountScope;
  expect(reader.get(id)?.lifecycle).toBe("idle_open");
});

test("same-ms Desktop transitions are ordered and cached running probes expire", async ({ onTestFinished }) => {
  const time = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  const ref = { ...identity, engine: "codex" as const, sessionId: "clock" };
  const { dir, service } = setup(onTestFinished, { engine: "codex", findFile: async () => file });
  const file = path.join(dir, "clock.jsonl");
  fs.writeFileSync(file, codexRecord(ref.sessionId));
  const times = new Map<string, number>();
  const scan = (status: "idle" | "running") => {
    updateSidebarObservation(times, ref.sessionId, { status });
    return service.triggerSnapshotLiveReconcile([{ ...row(ref.sessionId), controllable: true, status }], time - 80000, [], times);
  };
  await scan("idle");
  expect(service.get(ref)?.lifecycle).toBe("idle_open");
  await scan("running");
  const runningAt = times.get(ref.sessionId)!;
  expect(runningAt).toBeGreaterThan(time);
  expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "fresh" });
  const dispatch = new DispatchDecisionEngine({ snapshots: authorizedDispatchReader(service, () => auth) });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  expect(dispatch.decide({ taskId: "same-ms", targetSessionId: ref.sessionId, workspaceDir: "/work", prompt: "continue", deliver }).status).toBe("queued");
  clock.mockReturnValue(time + 70000);
  await scan("running");
  expect(times.get(ref.sessionId)).toBe(runningAt);
  expect(service.get(ref)).toMatchObject({ lifecycle: "working", readStatus: "stale" });
  expect(deliver).not.toHaveBeenCalled();
  await scan("idle");
  expect(dispatch.drainNextIfIdle(ref.sessionId, deliver)?.item.taskId).toBe("same-ms");
});

test("rollout metadata appends cannot redetermine a boundary observation", async () => {
  const { createRolloutTurnReader } = await import("../src/engine/codex-rollout-turn.js");
  let now = 1000;
  const boundary = JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }) + "\n";
  let bytes = Buffer.from("unrelated\n" + boundary);
  const read = createRolloutTurnReader({
    stat: async () => ({ size: bytes.length, mtimeMs: now, isFile: () => true }),
    read: async (_, start, length) => bytes.subarray(start, start + length),
  }, { chunkBytes: 37, now: () => now });
  expect((await read("file"))?.observedAt).toBe(1000);
  now = 2000;
  bytes = Buffer.concat([bytes, Buffer.from(JSON.stringify({ type: "metadata", text: "文件".repeat(40) }) + "\n")]);
  expect((await read("file"))?.observedAt).toBe(1000);
  now = 3000;
  bytes = Buffer.concat([bytes, Buffer.from(boundary)]);
  expect((await read("file"))?.observedAt).toBe(3000);
  bytes = Buffer.from(JSON.stringify({ type: "event_msg", timestamp: new Date(1500).toISOString(), payload: { type: "task_complete" } }) + "\n");
  expect((await read("cold"))?.observedAt).toBe(1500);
});

test.for(["batch", "split", "exit", "active-scan"])("back-to-back managed completions pair once on %s flush", async (mode, { onTestFinished }) => {
  const id = "consecutive";
  const { service, dir } = setup(onTestFinished, { findFile: async () => file });
  const file = path.join(dir, id + ".jsonl");
  fs.writeFileSync(file, claudeRecord());
  const idle = [{ ...row(id), controllable: true }];
  const scan = () => service.triggerSnapshotLiveReconcile(idle);
  await scan();
  const reader = authorizedDispatchReader(service, () => auth);
  const engine = new DispatchDecisionEngine({ snapshots: reader });
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const dispatch = (taskId: string) => engine.decide({ taskId, targetSessionId: id, workspaceDir: "/work", prompt: taskId, deliver });
  const stamp = Date.now();
  service.notifyManagedTurnStarted(id);
  service.notifyManagedTurnCompleted(id, stamp);
  service.notifyManagedTurnStarted(id);
  if (mode === "active-scan") await service.triggerSnapshotLiveReconcile([{ ...row(id), status: "running" }], stamp, [id]);
  service.notifyManagedTurnCompleted(id, stamp);
  expect(dispatch("B").status).toBe("queued");
  expect(dispatch("C").status).toBe("queued");
  await (mode === "exit" ? service.notifySnapshotProcessExited(id) : scan());
  expect(engine.drainNextIfIdle(id, deliver)?.item.taskId).toBe("B");
  const held = reader.get(id)?.activityVersion;
  const append = (content: string) => fs.appendFileSync(file,
    JSON.stringify({ type: "user", timestamp: stamp, message: { content } }) + "\n" + claudeRecord());
  append("first");
  if (mode === "split") await scan();
  append("second");
  await scan();
  expect(reader.get(id)?.activityVersion).toBe(held);
  expect(engine.drainNextIfIdle(id, deliver)).toBeNull();
  append("B");
  await scan();
  expect(engine.drainNextIfIdle(id, deliver)?.item.taskId).toBe("C");
  expect(deliver).toHaveBeenCalledTimes(2);
});

test.for(["waitingOnApproval", "waitingOnUserInput", "running"])("managed end cannot expose idle before the %s index commits", async (signal, { onTestFinished }) => {
  const id = "between-indexes";
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const entered = gates.map(() => Promise.withResolvers<void>());
  let index = -1;
  const { service, dir } = setup(onTestFinished, { engine: "codex", indexFiles: async () => {
    const slot = index++;
    if (slot >= 0) {
      entered[slot].resolve();
      await gates[slot].promise;
    }
    return new Map([[id, file]]);
  } });
  const file = path.join(dir, id + ".jsonl");
  fs.writeFileSync(file, codexRecord(id));
  const idle = { ...row(id), controllable: true };
  const now = Date.now();
  await service.triggerSnapshotLiveReconcile([idle], now);
  service.notifyManagedTurnStarted(id);
  service.notifyManagedTurnCompleted(id, now + 10);
  const ending = service.triggerSnapshotLiveReconcile([idle], now);
  await entered[0].promise;
  const active = { ...idle, status: "running" as const, activeFlags: signal === "running" ? [] : [signal] };
  const next = service.triggerSnapshotLiveReconcile([active], now, [], new Map([[id, now + 20]]));
  gates[0].resolve();
  await ending;
  await entered[1].promise;
  const reader = authorizedDispatchReader(service, () => auth);
  const deliver = vi.fn(() => ({ status: "delivered" as const }));
  const lifecycle = signal === "running" ? "working" : "waiting_user";
  try {
    expect(service.get({ ...identity, engine: "codex", sessionId: id })?.lifecycle).toBe("idle_open");
    expect(reader.get(id)?.lifecycle).toBe(lifecycle);
    const engine = new DispatchDecisionEngine({ snapshots: reader });
    expect(engine.decide({ taskId: "hold", targetSessionId: id, workspaceDir: "/work", prompt: "continue", deliver }).status).toBe("queued");
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    gates[1].resolve();
    await next;
  }
  expect(reader.get(id)?.lifecycle).toBe(lifecycle);
});

test.for(["waitingOnApproval", "waitingOnUserInput", "running"])("same-ms Desktop %s outranks disk idle without renewing TTL", async (signal, { onTestFinished }) => {
  const time = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(time);
  const ref = { ...identity, engine: "codex" as const, sessionId: "disk-tie" };
  const { service, dir } = setup(onTestFinished, { engine: ref.engine, findFile: async () => file });
  const file = path.join(dir, "disk-tie.jsonl");
  fs.writeFileSync(file, codexRecord(ref.sessionId));
  const idle = { ...row(ref.sessionId), controllable: true };
  const desktop = { ...idle, status: "running" as const, activeFlags: signal === "running" ? [] : [signal] };
  const scan = (item: SessionInfo, at: number) => service.triggerSnapshotLiveReconcile(
    [item], time - 100, [], new Map([[ref.sessionId, at]]), new Set(), new Map([[ref.sessionId, time - 100]]));
  await scan(idle, time);
  expect(service.get(ref)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
  const lifecycle = signal === "running" ? "working" : "waiting_user";
  const reader = authorizedDispatchReader(service, () => auth);
  const pending = scan(desktop, time);
  expect(reader.get(ref.sessionId)?.lifecycle).toBe(lifecycle);
  await pending;
  expect(service.get(ref)).toMatchObject({ lifecycle, readStatus: "fresh" });
  await scan(idle, time);
  expect(service.get(ref)?.lifecycle).toBe(lifecycle);
  const deliver = vi.fn();
  const engine = new DispatchDecisionEngine({ snapshots: reader });
  expect(engine.decide({ taskId: "blocked", targetSessionId: ref.sessionId, workspaceDir: "/work", prompt: "continue", deliver }).status).toBe("queued");
  expect(deliver).not.toHaveBeenCalled();
  clock.mockReturnValue(time + 70000);
  await scan(desktop, time);
  expect(service.get(ref)).toMatchObject({ lifecycle, readStatus: "stale" });
  await scan(idle, time + 70001);
  expect(service.get(ref)).toMatchObject({ lifecycle: "idle_open", readStatus: "fresh" });
});

test.for(["running", "idle"] as const)("coalesced Codex archive survives an empty scan from %s", async (status, { onTestFinished }) => {
  const ref = { ...identity, engine: "codex" as const, sessionId: "coalesced-archive" };
  const findFile = vi.fn(async (): Promise<string> => file);
  const { service, dir } = setup(onTestFinished, { engine: ref.engine, findFile });
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, codexRecord(ref.sessionId));
  const time = Date.now();
  const idle = { ...row(ref.sessionId), controllable: true };
  await service.triggerSnapshotLiveReconcile([{ ...idle, status, archived: false }], time - 80000);
  expect(service.get(ref)?.readStatus).toBe("stale");
  await Promise.all([
    service.triggerSnapshotLiveReconcile([{ ...idle, archived: true, title: "archived" }], time),
    service.triggerSnapshotLiveReconcile([], time + 1),
  ]);
  expect(findFile).toHaveBeenCalledTimes(1);
  expect(service.get(ref)).toMatchObject({ lifecycle: "archived", title: "archived" });
  const reader = authorizedDispatchReader(service, () => auth);
  const deliver = vi.fn();
  expect(new DispatchDecisionEngine({ snapshots: reader }).decide({
    taskId: "blocked", targetSessionId: ref.sessionId, workspaceDir: "/work", prompt: "continue", deliver,
  }).status).toBe("target_unavailable");
  expect(deliver).not.toHaveBeenCalled();
  await service.triggerSnapshotLiveReconcile([{ ...idle, archived: false }], time - 1);
  expect(service.get(ref)?.lifecycle).toBe("archived");
});

test("a coalesced fixture workspace excludes the session even without a runtime change", async ({ onTestFinished }) => {
  const id = "coalesced-workspace";
  const { service, dir } = setup(onTestFinished, { engine: "codex", findFile: async () => file });
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, codexRecord(id));
  const idle = { ...row(id), controllable: true };
  const reader = authorizedDispatchReader(service, () => auth);
  await service.triggerSnapshotLiveReconcile([idle]);
  expect(reader.get(id)?.lifecycle).toBe("idle_open");
  await Promise.all([
    service.triggerSnapshotLiveReconcile([{ ...idle, cwd: "/work/test-harness-fixtures/session" }]),
    service.triggerSnapshotLiveReconcile([]),
  ]);
  expect(reader.get(id)).toBeUndefined();
});

test("first coalesced archive remains excluded when a later scan omits archived", async ({ onTestFinished }) => {
  const id = "first-archive";
  const ref = { ...identity, engine: "codex" as const, sessionId: id };
  const { service, dir } = setup(onTestFinished, { engine: ref.engine, findFile: async () => file });
  const file = path.join(dir, "rollout.jsonl");
  fs.writeFileSync(file, codexRecord(id));
  const idle = { ...row(id), controllable: true };
  await Promise.all([
    service.triggerSnapshotLiveReconcile([{ ...idle, archived: true }]),
    service.triggerSnapshotLiveReconcile([]),
  ]);
  await service.triggerSnapshotLiveReconcile([idle]);
  expect(service.get(ref)?.lifecycle).toBe("archived");
});
