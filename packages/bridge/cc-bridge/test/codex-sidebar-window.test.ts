import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { SELF_HOSTED_STATE_ENV } from "../src/bridge-profile.js";
import {
  CODEX_SIDEBAR_DEEP_PAGE_TTL_MS,
  CODEX_SIDEBAR_MAX_PAGES,
  createCodexThreadSource,
  mergeCodexSidebarRecency,
  parseCodexSidebarWindowRequest,
  threadPathIsArchived,
  type CodexThread,
} from "../src/codex-thread-source.js";
import {
  parseManagedRecencyRows,
  queryManagedStateDb,
  readManagedRecency,
  sqliteImmutableUri,
  type ManagedRecency,
} from "../src/codex-managed-thread-ledger.js";
import {
  buildBridgeCapabilities,
  buildCodexSidebarWindowFrame,
  makeBridgeHandler,
} from "../src/bridge.js";
import type { ChildLike } from "../src/session-runner.js";

const thread = (id: string, recencyAt: number, extra: Partial<CodexThread> = {}): CodexThread => ({
  id, cwd: "/p", name: id, recencyAt, ...extra,
});
const ids = (rows: Array<{ id?: string; sessionId?: string }>) => rows.map(r => r.id ?? r.sessionId);
const managed = (entries: Array<[string, number, string?]>): ManagedRecency =>
  new Map(entries.map(([id, recencyAt, cwd]) => [id, { recencyAt, cwd: cwd ?? "/p" }]));

describe("mergeCodexSidebarRecency", () => {
  test("keeps the exact official order when the phone did nothing newer", () => {
    const active = [thread("a", 50), thread("b", 40), thread("c", 30)];
    expect(ids(mergeCodexSidebarRecency({ active, managed: managed([["b", 10]]) }))).toEqual(["a", "b", "c"]);
  });

  test("phone activity lifts a sunk row above older Desktop activity", () => {
    const active = [thread("a", 50), thread("b", 40), thread("c", 30)];
    const merged = mergeCodexSidebarRecency({ active, managed: managed([["c", 45]]) });
    expect(ids(merged)).toEqual(["a", "c", "b"]);
    expect(merged[1].recencyAt).toBe(45);
  });

  test("extras resolved outside the page enter at their effective recency", () => {
    const active = [thread("a", 50), thread("b", 40)];
    const merged = mergeCodexSidebarRecency({
      active,
      extras: [thread("deep-phone", 5), thread("deep-old", 3)],
      managed: managed([["deep-phone", 60]]),
    });
    expect(ids(merged)).toEqual(["deep-phone", "a", "b", "deep-old"]);
  });

  test("ids are matched case-insensitively and ms timestamps are tolerated", () => {
    const active = [thread("A", 1_793_000_000_000), thread("B", 1_792_000_000)];
    expect(ids(mergeCodexSidebarRecency({ active, managed: managed([["b", 1_793_500_000]]) }))).toEqual(["B", "A"]);
  });
});

describe("parseCodexSidebarWindowRequest", () => {
  test("accepts bounded pages and canonical ids", () => {
    expect(parseCodexSidebarWindowRequest({ pages: 3, includeIds: ["01A1-x", "01a1-x"] }))
      .toEqual({ pages: 3, includeIds: ["01a1-x"] });
    expect(parseCodexSidebarWindowRequest({})).toEqual({});
  });
  test.each([
    { pages: 0 }, { pages: CODEX_SIDEBAR_MAX_PAGES + 1 }, { pages: 1.5 }, { pages: "2" },
    { includeIds: "x" }, { includeIds: ["../x"] }, { includeIds: Array.from({ length: 11 }, (_, i) => `id${i}`) },
    null, [], "pages",
  ])("rejects %j", (value) => {
    expect(parseCodexSidebarWindowRequest(value)).toBeNull();
  });
});

test("archived rollouts are recognised from thread/read paths", () => {
  expect(threadPathIsArchived("/Users/e/.codex/archived_sessions/rollout-x.jsonl")).toBe(true);
  expect(threadPathIsArchived("C:\\Users\\example\\.codex\\archived_sessions\\rollout-x.jsonl")).toBe(true);
  expect(threadPathIsArchived("/Users/e/.codex/sessions/2026/10/rollout-x.jsonl")).toBe(false);
  expect(threadPathIsArchived(undefined)).toBe(false);
});

describe("managed state DB recency (read-only)", () => {
  const ok = (stdout: string) => ({ ok: true as const, stdout });
  const fail = (stderr: string) => ({ ok: false as const, stderr });

  test("immutable open only when the WAL -shm is absent (nobody holds the DB)", async () => {
    const calls: string[][] = [];
    const out = await queryManagedStateDb("/h/my home#1/state_5.sqlite", "SELECT 1", async (args) => {
      calls.push(args);
      return calls.length === 1 ? fail("unable to open database file (14)") : ok("[]");
    }, () => false);
    expect(out).toBe("[]");
    expect(calls[0]).toEqual(["-readonly", "-json", "-cmd", ".timeout 2000", "/h/my home#1/state_5.sqlite", "SELECT 1"]);
    expect(calls[1]).toEqual(["-readonly", "-json", "file:/h/my%20home%231/state_5.sqlite?immutable=1", "SELECT 1"]);
    expect(sqliteImmutableUri("/a/b")).toBe("file:/a/b?immutable=1");
  });

  test("a live -shm never falls back to immutable; busy retries with backoff", async () => {
    const calls: string[][] = [];
    expect(await queryManagedStateDb("/h/state_5.sqlite", "SELECT 1", async (args) => {
      calls.push(args); return fail("unable to open database file");
    }, () => true)).toBeNull();
    expect(calls).toHaveLength(1);

    const busy: string[][] = [];
    const sleeps: number[] = [];
    const result = await queryManagedStateDb("/h/state_5.sqlite", "SELECT 1", async (args) => {
      busy.push(args);
      return busy.length < 3 ? fail("Error: database is locked (5)") : ok("[1]");
    }, () => true, async (ms) => { sleeps.push(ms); });
    expect(result).toBe("[1]");
    expect(sleeps).toEqual([250, 500]);
    expect(busy.every(args => !args.some(a => a.includes("immutable")))).toBe(true);
  });

  test("never writes: every sqlite invocation is -readonly", async () => {
    const calls: string[][] = [];
    await readManagedRecency("/h/state_5.sqlite", async (args) => { calls.push(args); return fail("no"); }, () => false);
    expect(calls.length).toBe(4); // recency_at query + updated_at fallback, each with immutable retry
    for (const args of calls) expect(args[0]).toBe("-readonly");
  });

  test("parses rows, lowercases ids, keeps the newest per id", () => {
    const parsed = parseManagedRecencyRows(JSON.stringify([
      { id: "AB", cwd: "/p", recency: 10 },
      { id: "ab", cwd: "/p", recency: 20 },
      { id: "ms", cwd: "/q", recency: 1_793_695_105_000 },
      { id: "", recency: 5 }, { id: "z", recency: "x" },
    ]));
    expect([...parsed.keys()]).toEqual(["ab", "ms"]);
    expect(parsed.get("ab")?.recencyAt).toBe(20);
    expect(parsed.get("ms")?.recencyAt).toBe(1_793_695_105);
    expect(parseManagedRecencyRows("not json").size).toBe(0);
  });
});

// --- full official read through a scripted app-server ----------------------

function fakeServer(
  active: CodexThread[],
  archived: CodexThread[],
  extra: CodexThread[] = [],
  readError: (id: string) => string | null = () => null,
) {
  let dataCb: ((chunk: string) => void) | null = null;
  const exitCbs: Array<(...a: any[]) => void> = [];
  const methods: Array<{ method: string; params: any }> = [];
  const respond = (payload: unknown) => setImmediate(() => dataCb?.(JSON.stringify(payload) + "\n"));
  const child: ChildLike = {
    stdin: {
      write: (s: string) => {
        const o = JSON.parse(s);
        methods.push({ method: o.method, params: o.params });
        if (o.method === "initialize") respond({ id: o.id, result: {} });
        else if (o.method === "thread/list") {
          const source = o.params.archived ? archived : active;
          const offset = Number(o.params.cursor ?? 0);
          const data = source.slice(offset, offset + o.params.limit);
          const next = offset + data.length < source.length ? String(offset + data.length) : null;
          respond({ id: o.id, result: { data, nextCursor: next } });
        } else if (o.method === "thread/read" && readError(o.params.threadId)) {
          respond({ id: o.id, error: { code: -32603, message: readError(o.params.threadId) } });
        } else if (o.method === "thread/read") {
          const hit = [...active, ...archived, ...extra].find(t => t.id === o.params.threadId);
          respond(hit
            ? { id: o.id, result: { thread: hit } }
            : { id: o.id, error: { code: -32600, message: `thread not loaded: ${o.params.threadId}` } });
        }
      },
    },
    stdout: { on: (_ev, cb) => { dataCb = cb as (chunk: string) => void; } },
    on: (ev, cb) => { if (ev === "exit") exitCbs.push(cb); },
    kill: () => exitCbs.forEach(cb => cb(null, "SIGTERM")),
  };
  return { child, methods };
}

function home(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-window-"));
  fs.mkdirSync(path.join(dir, ".codex"));
  fs.writeFileSync(path.join(dir, ".codex", ".codex-global-state.json"), "{}");
  return dir;
}

const catalog = (n: number, prefix = "t") =>
  Array.from({ length: n }, (_, i) => thread(`${prefix}${String(i).padStart(4, "0")}`, 10_000 - i));

describe("createCodexThreadSource window", () => {
  test.each([0, 2])("a fresh CLI-only profile lists %i threads without Desktop preferences", async count => {
    const dir = home();
    const statePath = path.join(dir, ".codex", ".codex-global-state.json");
    fs.unlinkSync(statePath);
    vi.stubEnv(SELF_HOSTED_STATE_ENV, path.join(dir, "bridge-state"));
    const fake = fakeServer(catalog(count), []);
    const src = createCodexThreadSource({ homedir: dir, spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try {
      const rows = await src.listSessions();
      expect(rows).not.toBeNull();
      expect(ids(rows!)).toEqual(ids(catalog(count)));
      expect(fake.methods.some(m => m.method === "thread/list")).toBe(true);
      expect(fs.existsSync(statePath)).toBe(false);
      fs.writeFileSync(statePath, "{");
      expect(await src.listSessions()).toBeNull();
      fs.writeFileSync(statePath, JSON.stringify({ "pinned-thread-ids": count ? ["t0000"] : [] }));
      const fresh = await src.listSessions();
      expect(fresh).toHaveLength(count);
      if (count) expect(fresh![0].pinned).toBe(true);
      fs.unlinkSync(statePath);
      expect(await src.listSessions()).toBeNull();
    } finally { src.stop(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("Desktop profiles still require the real sidebar state", async () => {
    const dir = home();
    fs.unlinkSync(path.join(dir, ".codex", ".codex-global-state.json"));
    vi.stubEnv(SELF_HOSTED_STATE_ENV, undefined);
    const fake = fakeServer(catalog(1), []);
    const src = createCodexThreadSource({ homedir: dir, spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try { expect(await src.listSessions()).toBeNull(); }
    finally { src.stop(); vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("a stale pin for an explicitly absent thread cannot block the official catalog", async () => {
    const dir = home();
    const statePath = path.join(dir, ".codex", ".codex-global-state.json");
    const state = JSON.stringify({ "pinned-thread-ids": ["deleted", "outside"] });
    fs.writeFileSync(statePath, state);
    const fake = fakeServer(catalog(2), [], [thread("outside", 1)]);
    const src = createCodexThreadSource({ homedir: dir, spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try {
      const rows = await src.listSessions();
      expect(rows).not.toBeNull();
      expect(ids(rows!)).toEqual(expect.arrayContaining(["t0000", "t0001", "outside"]));
      expect(ids(rows!)).not.toContain("deleted");
      expect(rows!.find(row => row.sessionId === "outside")?.pinned).toBe(true);
      expect(fake.methods.every(m => ["initialize", "initialized", "thread/list", "thread/read"].includes(m.method))).toBe(true);
      expect(fs.readFileSync(statePath, "utf8")).toBe(state);
    } finally { src.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("an unavailable pinned thread still rejects the official snapshot", async () => {
    const dir = home();
    fs.writeFileSync(path.join(dir, ".codex", ".codex-global-state.json"), JSON.stringify({ "pinned-thread-ids": ["outside"] }));
    const fake = fakeServer(catalog(2), [], [], () => "catalog permission denied");
    const src = createCodexThreadSource({ homedir: dir, spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try { expect(await src.listSessions()).toBeNull(); }
    finally { src.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test("reads one page by default and reports older rows exist", async () => {
    const fake = fakeServer(catalog(250), catalog(3, "arch"));
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try {
      const rows = await src.listSessions();
      expect(rows?.filter(r => !r.archived)).toHaveLength(100);
      expect(src.window()).toMatchObject({ pages: 1, hasMore: true, hasMoreActive: true, hasMoreArchived: false, pageSize: 100, maxPages: 20 });
      expect(fake.methods.filter(m => m.method === "thread/list")).toHaveLength(2);
    } finally { src.stop(); }
  });

  test("pages on demand with the official cursor and stops at the catalog end", async () => {
    const fake = fakeServer(catalog(250), catalog(3, "arch"));
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try {
      src.requestWindow({ pages: 3 });
      const rows = await src.listSessions();
      expect(rows?.filter(r => !r.archived)).toHaveLength(250);
      expect(ids(rows!.filter(r => !r.archived)).slice(98, 102)).toEqual(["t0098", "t0099", "t0100", "t0101"]);
      expect(src.window()).toMatchObject({ pages: 3, hasMore: false, hasMoreActive: false });
      const cursors = fake.methods.filter(m => m.method === "thread/list" && !m.params.archived).map(m => m.params.cursor ?? null);
      expect(cursors).toEqual([null, "100", "200"]);
    } finally { src.stop(); }
  });

  test("a widened window decays back to one page after its TTL", async () => {
    let now = 1_000;
    const fake = fakeServer(catalog(250), []);
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }), now: () => now });
    try {
      src.requestWindow({ pages: 2 });
      await src.listSessions();
      expect(src.window()?.pages).toBe(2);
      now += 31 * 60_000;
      await src.listSessions();
      expect(src.window()?.pages).toBe(1);
    } finally { src.stop(); }
  });

  test("ids requested by id are read metadata-only and reported found or missing", async () => {
    const deep = thread("deep-1", 5);
    const deepArchived = thread("deep-arch", 4, { path: "/h/.codex/archived_sessions/rollout-deep-arch.jsonl" });
    const fake = fakeServer(catalog(150), [], [deep, deepArchived]);
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try {
      src.requestWindow({ includeIds: ["deep-1", "deep-arch", "t0003", "gone"] });
      const rows = await src.listSessions();
      const byId = new Map(rows!.map(r => [r.sessionId, r]));
      expect(byId.get("deep-1")?.archived).toBe(false);
      expect(byId.get("deep-arch")?.archived).toBe(true);
      expect(ids(rows!.filter(r => !r.archived)).at(-1)).toBe("deep-1");
      expect(src.window()).toMatchObject({ found: ["t0003", "deep-1", "deep-arch"], missing: ["gone"] });
      const reads = fake.methods.filter(m => m.method === "thread/read");
      expect(reads.every(m => m.params.includeTurns === false)).toBe(true);
      // A missing id leaves the reach set; found ids stay included on later reads.
      await src.listSessions();
      expect(src.window()?.missing).toEqual([]);
      expect(src.window()?.found).toContain("deep-1");
    } finally { src.stop(); }
  });

  test("phone activity on a thread below the page brings it back at its phone recency", async () => {
    const sunk = thread("sunk-phone", 3);
    const fake = fakeServer([...catalog(150)], [], [sunk, thread("canary", 2, { cwd: "/tmp/x" })]);
    const recency = managed([["sunk-phone", 20_000], ["t0050", 15_000], ["canary", 30_000, "/tmp/x"], ["managed-only", 25_000]]);
    const src = createCodexThreadSource({
      homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }),
      readManagedRecency: async () => recency,
      isPickerVisibleCwd: (cwd) => !cwd.startsWith("/tmp/"),
    });
    try {
      const rows = await src.listSessions();
      const active = ids(rows!.filter(r => !r.archived));
      expect(active.slice(0, 3)).toEqual(["sunk-phone", "t0050", "t0000"]);
      expect(active).not.toContain("canary");
      expect(active).not.toContain("managed-only");
      expect(rows!.find(r => r.sessionId === "sunk-phone")?.recencyAt).toBe(new Date(20_000 * 1000).toISOString());
      // Unchanged phone activity is not re-read; changed activity is.
      const readsBefore = fake.methods.filter(m => m.method === "thread/read").length;
      await src.listSessions();
      expect(fake.methods.filter(m => m.method === "thread/read").length).toBe(readsBefore);
      recency.set("sunk-phone", { recencyAt: 21_000, cwd: "/p" });
      await src.listSessions();
      const reread = fake.methods.filter(m => m.method === "thread/read").slice(readsBefore).map(m => m.params.threadId);
      expect(reread).toEqual(["sunk-phone"]);
    } finally { src.stop(); }
  });

  test("a managed recency read failure keeps the plain official order", async () => {
    const fake = fakeServer(catalog(5), []);
    const src = createCodexThreadSource({
      homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }),
      readManagedRecency: async () => { throw new Error("sqlite gone"); },
    });
    try {
      expect(ids((await src.listSessions())!)).toEqual(["t0000", "t0001", "t0002", "t0003", "t0004"]);
    } finally { src.stop(); }
  });
});

describe("bridge wiring", () => {
  test("Codex advertises the window capability; Claude Code does not", () => {
    expect(buildBridgeCapabilities({ isCodex: true, e2eEnabled: false } as any).codexSidebarWindow).toBe(1);
    expect(buildBridgeCapabilities({ isCodex: false, e2eEnabled: false } as any).codexSidebarWindow).toBeUndefined();
  });

  test("cc_refresh_sessions forwards a valid window and drops an invalid one", async () => {
    const calls: unknown[][] = [];
    const handler = makeBridgeHandler({
      send: () => {},
      readTranscript: async () => [],
      listDir: async () => ({ entries: [] }) as any,
      readFilePreview: async () => ({}) as any,
      streamFilePreview: async () => ({}) as any,
      listSkills: async () => ({}) as any,
      refreshSessions: async (...args: unknown[]) => { calls.push(args); },
    } as any);
    await handler({ type: "cc_refresh_sessions", requestId: "r1", codexWindow: { pages: 2, includeIds: ["abc"] } } as any);
    await handler({ type: "cc_refresh_sessions", requestId: "r2", codexWindow: { pages: 99 } } as any);
    await handler({ type: "cc_refresh_sessions", requestId: "r3" } as any);
    expect(calls).toEqual([["r1", { pages: 2, includeIds: ["abc"] }], ["r2", undefined], ["r3", undefined]]);
  });

  test("window frame carries ids and counts only", () => {
    const frame = buildCodexSidebarWindowFrame({
      version: 1, pages: 2, maxPages: 20, pageSize: 100, hasMore: true,
      hasMoreActive: true, hasMoreArchived: false, found: ["a"], missing: [],
    }, "req");
    expect(frame).toEqual({
      type: "codex_sidebar_window", requestId: "req",
      window: { version: 1, pages: 2, maxPages: 20, pageSize: 100, hasMore: true, hasMoreActive: true, hasMoreArchived: false, found: ["a"], missing: [] },
    });
  });
});

describe("window leases, page cache and failure semantics", () => {
  const listCalls = (fake: ReturnType<typeof fakeServer>, archived = false) =>
    fake.methods.filter(m => m.method === "thread/list" && !!m.params.archived === archived);

  test("one phone's pages:1 never shrinks another phone's widened window", async () => {
    let now = 1_000;
    const fake = fakeServer(catalog(450), []);
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }), now: () => now });
    try {
      src.requestWindow({ pages: 4, requester: "phone-a" });
      src.requestWindow({ pages: 1, requester: "phone-b" });
      await src.listSessions();
      expect(src.window()?.pages).toBe(4);
      src.requestWindow({ pages: 2, requester: "phone-a" });
      await src.listSessions();
      expect(src.window()?.pages).toBe(2);
      now += 31 * 60_000; // lease not renewed
      await src.listSessions();
      expect(src.window()?.pages).toBe(1);
    } finally { src.stop(); }
  });

  test("a widened window re-reads only page 1 until deep pages revalidate", async () => {
    let now = 1_000;
    const active = catalog(450);
    const fake = fakeServer(active, []);
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }), now: () => now });
    try {
      src.requestWindow({ pages: 4, requester: "a" });
      await src.listSessions();
      expect(listCalls(fake)).toHaveLength(4);
      // Two new Desktop threads push the old page-1 tail down; it must not vanish.
      active.unshift(thread("new-1", 20_002), thread("new-2", 20_001));
      const rows = (await src.listSessions())!;
      expect(listCalls(fake)).toHaveLength(5);
      const ids_ = ids(rows);
      expect(ids_.slice(0, 2)).toEqual(["new-1", "new-2"]);
      expect(ids_).toContain("t0098");
      expect(ids_).toContain("t0099");
      expect(new Set(ids_).size).toBe(ids_.length);
      const renamed = active[250];
      const previousName = renamed.name;
      renamed.name = "renamed after the deep cache was filled";
      // Growing the window fetches only the new page from the cached cursor.
      src.requestWindow({ pages: 5, requester: "a" });
      const grown = (await src.listSessions())!;
      expect(listCalls(fake).slice(-2).map(m => m.params.cursor ?? null)).toEqual([null, "400"]);
      expect(grown.find(r => r.sessionId === renamed.id)?.title).toBe(previousName);
      expect(ids(grown)).toContain("t0449");
      now += CODEX_SIDEBAR_DEEP_PAGE_TTL_MS - 1;
      const beforeExpiry = (await src.listSessions())!;
      expect(listCalls(fake)).toHaveLength(8);
      expect(beforeExpiry.find(r => r.sessionId === renamed.id)?.title).toBe(previousName);
      now += 1;
      const refreshed = (await src.listSessions())!;
      expect(listCalls(fake)).toHaveLength(8 + 5);
      expect(refreshed.find(r => r.sessionId === renamed.id)?.title).toBe(renamed.name);
      expect(new Set(ids(refreshed)).size).toBe(refreshed.length);
    } finally { src.stop(); }
  });

  test("a non-absence read error is unavailable, never 'missing'", async () => {
    const fake = fakeServer(catalog(150), [], [], (id) => (id === "flaky" ? "internal error" : null));
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }) });
    try {
      src.requestWindow({ includeIds: ["flaky", "gone"] });
      await src.listSessions();
      expect(src.window()).toMatchObject({ found: [], missing: ["gone"] });
      expect(src.isReached("flaky")).toBe(true);
      expect(src.isReached("gone")).toBe(false);
    } finally { src.stop(); }
  });

  test("a failed official read clears the window so stale found/missing is never re-sent", async () => {
    let fail = false;
    const fake = fakeServer(catalog(5), []);
    const src = createCodexThreadSource({
      homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }),
      readManagedRecency: async () => { if (fail) throw new Error("x"); return new Map(); },
    });
    try {
      src.requestWindow({ includeIds: ["gone"] });
      await src.listSessions();
      expect(src.window()?.missing).toEqual(["gone"]);
    } finally { src.stop(); }
    const broken = createCodexThreadSource({
      homedir: home(), spawn: () => { throw new Error("spawn failed"); }, exec: async () => ({ stdout: "" }),
    });
    try {
      expect(await broken.listSessions()).toBeNull();
      expect(broken.window()).toBeNull();
    } finally { broken.stop(); }
  });
});

describe("selectSnapshotSessions keeps every requested row deliverable", () => {
  test("Codex limit covers the deepest window and ids resolved by id are always kept", async () => {
    const { selectSnapshotSessions, CODEX_SNAPSHOT_SESSION_LIMIT } = await import("../src/bridge.js");
    const { CODEX_SIDEBAR_ARCHIVED_MAX_PAGES, CODEX_SIDEBAR_PAGE_SIZE, CODEX_SIDEBAR_REACH_LIMIT } =
      await import("../src/codex-thread-source.js");
    expect(CODEX_SNAPSHOT_SESSION_LIMIT).toBeGreaterThanOrEqual(
      (CODEX_SIDEBAR_MAX_PAGES + CODEX_SIDEBAR_ARCHIVED_MAX_PAGES) * CODEX_SIDEBAR_PAGE_SIZE +
        CODEX_SIDEBAR_REACH_LIMIT + 50 + 200,
    );
    expect(CODEX_SNAPSHOT_SESSION_LIMIT).toBeLessThanOrEqual(3000 - CODEX_SIDEBAR_REACH_LIMIT);
    const rows = Array.from({ length: CODEX_SNAPSHOT_SESSION_LIMIT + 2 }, (_, i) => ({ sessionId: `s${i}` }) as any);
    const kept = selectSnapshotSessions(rows, CODEX_SNAPSHOT_SESSION_LIMIT, (r: any) => r.sessionId === `s${CODEX_SNAPSHOT_SESSION_LIMIT + 1}`);
    expect(kept).toHaveLength(CODEX_SNAPSHOT_SESSION_LIMIT + 1);
    expect(kept.at(-1).sessionId).toBe(`s${CODEX_SNAPSHOT_SESSION_LIMIT + 1}`);
  });
});

describe("widened window never bounces mutated rows", () => {
  const setup = () => {
    const active = catalog(450);
    const archived: CodexThread[] = catalog(3, "arch");
    const fake = fakeServer(active, archived);
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }), now: () => 1_000 });
    return { active, archived, fake, src };
  };
  const byId = (rows: any[], id: string) => rows.find((r) => r.sessionId === id);

  test("archive of a page-1 row is archived on a same-millisecond cache read", async () => {
    const { active, archived, src } = setup();
    try {
      src.requestWindow({ pages: 4, requester: "a" });
      await src.listSessions();
      const [row] = active.splice(5, 1);
      archived.unshift({ ...row });
      const rows = (await src.listSessions())!;
      expect(byId(rows, row.id)?.archived).toBe(true);
      expect(rows.filter((r) => r.sessionId === row.id)).toHaveLength(1);
    } finally { src.stop(); }
  });

  test("growing a same-millisecond window keeps retained deep rows stale", async () => {
    const { active, archived, fake, src } = setup();
    try {
      src.requestWindow({ pages: 2, requester: "a" });
      await src.listSessions();
      const [row] = active.splice(5, 1);
      archived.unshift({ ...row });
      src.requestWindow({ pages: 4, requester: "a" });
      const rows = (await src.listSessions())!;
      expect(fake.methods.filter(m => m.method === "thread/list" && !m.params.archived)
        .map(m => m.params.cursor ?? null)).toEqual([null, "100", null, "200", "300"]);
      expect(byId(rows, row.id)?.archived).toBe(true);
      expect(rows.filter(r => r.sessionId === row.id)).toHaveLength(1);
      expect(byId(rows, "t0350")).toBeDefined();
    } finally { src.stop(); }
  });

  test("fully revalidated archived deep rows win over a younger active cache", async () => {
    let now = 1_000;
    const active = catalog(3);
    const archived = catalog(450, "arch");
    const fake = fakeServer(active, archived);
    const src = createCodexThreadSource({ homedir: home(), spawn: () => fake.child, exec: async () => ({ stdout: "" }), now: () => now });
    try {
      src.requestWindow({ pages: 4, requester: "a" });
      await src.listSessions();
      // The active deep cache starts one millisecond after the archived one.
      now += 1;
      active.push(...catalog(450).slice(3));
      await src.listSessions();
      const [row] = active.splice(250, 1);
      archived.splice(250, 0, { ...row });
      const before = fake.methods.length;
      now = 1_000 + CODEX_SIDEBAR_DEEP_PAGE_TTL_MS;
      const rows = (await src.listSessions())!;
      const lists = fake.methods.slice(before).filter(m => m.method === "thread/list");
      expect(lists.filter(m => !m.params.archived).map(m => m.params.cursor ?? null)).toEqual([null]);
      expect(lists.filter(m => m.params.archived).map(m => m.params.cursor ?? null)).toEqual([null, "100", "200", "300"]);
      expect(byId(rows, row.id)?.archived).toBe(true);
      expect(rows.filter(r => r.sessionId === row.id)).toHaveLength(1);
    } finally { src.stop(); }
  });

  test("archive / unarchive / rename of deep rows show after invalidation (phone mutation path)", async () => {
    const { active, archived, src } = setup();
    try {
      src.requestWindow({ pages: 4, requester: "a" });
      await src.listSessions();
      // Archive a deep row (it sorts below archived page 1 in real catalogs too).
      const [deep] = active.splice(250, 1);
      archived.push({ ...deep });
      // Rename another deep row; unarchive one archived row into the deep region.
      const renamed = active[300];
      renamed.name = "renamed on Desktop";
      const [restored] = archived.splice(1, 1);
      active.splice(320, 0, { ...restored, recencyAt: active[320].recencyAt });
      src.invalidate();
      const rows = (await src.listSessions())!;
      expect(byId(rows, deep.id)?.archived).toBe(true);
      expect(byId(rows, renamed.id)?.title).toBe("renamed on Desktop");
      expect(byId(rows, restored.id)?.archived).toBe(false);
      expect(new Set(rows.map((r) => r.sessionId)).size).toBe(rows.length);
    } finally { src.stop(); }
  });
});
