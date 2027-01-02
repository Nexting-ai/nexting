import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import {
  defaultTestRegistryPath, readNativeSessionCard, readTestRegistry, registerTestSessions, runHarnessCli, SessionSnapshotStore,
  type SessionCard,
} from "../src/index.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "native");
const CC_ID = "4b1f0c2e-7d3a-4e5b-9c6d-1a2b3c4d5e6f"; // /work/demo-repo
const CODEX_API_ID = "019a3c5e-2b4d-7e6f-8a9b-0c1d2e3f4a5b"; // /work/demo-api
const CODEX_WEB_ID = "019a3d6f-3c5e-7f70-9bac-1d2e3f4a5b6c"; // /work/demo-web
const ALL_IDS = [CC_ID, CODEX_API_ID, CODEX_WEB_ID].sort();

const tmpDirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-registry-")); tmpDirs.push(dir); return dir; };

async function snapshot(extraArgs: readonly string[], env: NodeJS.ProcessEnv) {
  const out: string[] = [], err: string[] = [];
  const code = await runHarnessCli([
    "snapshot", "--json", "--limit", "10", "--computer-id", "demo-mac", "--claude-root", FIXTURES, "--codex-root", path.join(FIXTURES, "codex"), ...extraArgs,
  ], env, l => out.push(l), l => err.push(l));
  return { code, ids: (JSON.parse(out.join("\n")) as SessionCard[]).map(c => c.sessionId).sort(), stderr: err.join("\n") };
}

test("Rule2 default registry location is ~/.nexting-harness/test-sessions.json, overridable by NEXTING_HARNESS_TEST_REGISTRY", () => {
  expect(defaultTestRegistryPath({})).toBe(path.join(os.homedir(), ".nexting-harness", "test-sessions.json"));
  expect(defaultTestRegistryPath({ NEXTING_HARNESS_TEST_REGISTRY: "/srv/reg.json" })).toBe("/srv/reg.json");
});

test("Rule2 snapshot CLI excludes sessions listed in the default registry and under registered roots, and keeps a normal session", async () => {
  const registry = path.join(tmp(), "test-sessions.json");
  registerTestSessions(registry, { sessionIds: [CC_ID], roots: ["/work/demo-api"] });
  const env = { NEXTING_HARNESS_TEST_REGISTRY: registry };
  const guarded = await snapshot([], env);
  expect(guarded).toMatchObject({ code: 0, ids: [CODEX_WEB_ID], stderr: "" });
  // The explicit flag reads the same file; the debug flag shows everything and says so.
  expect((await snapshot(["--test-registry", registry], {})).ids).toEqual([CODEX_WEB_ID]);
  const unguarded = await snapshot(["--no-test-registry"], env);
  expect(unguarded.ids).toEqual(ALL_IDS);
  expect(unguarded.stderr).toMatch(/disabled/);
  // Excluded sessions do not use up the limit.
  expect((await snapshot(["--limit", "1"], env)).ids).toEqual([CODEX_WEB_ID]);
});

test("Rule2 the native card reader applies the default registry unless disabled", async () => {
  const registry = path.join(tmp(), "test-sessions.json");
  registerTestSessions(registry, { roots: ["/work/demo-repo"] });
  vi.stubEnv("NEXTING_HARNESS_TEST_REGISTRY", registry);
  const file = path.join(FIXTURES, "claude-code", `${CC_ID}.jsonl`);
  expect(await readNativeSessionCard(file, { computerId: "demo-mac" })).toBeNull();
  expect((await readNativeSessionCard(file, { computerId: "demo-mac", testRegistryPath: null }))?.sessionId).toBe(CC_ID);
});

test("Rule2 registry merge preserves existing entries from every format and never duplicates", () => {
  const dir = tmp(), registry = path.join(dir, "test-sessions.json");
  fs.writeFileSync(registry, JSON.stringify(["legacy-id"]));
  registerTestSessions(registry, { sessionIds: ["a", "legacy-id"], roots: ["/tmp/run-1"] });
  registerTestSessions(registry, { sessionIds: ["b"], roots: ["/tmp/run-2", "/tmp/run-1"] });
  expect(readTestRegistry(registry)).toEqual({ status: "ok", registry: { roots: ["/tmp/run-1", "/tmp/run-2"], sessionIds: ["legacy-id", "a", "b"] } });
  const lines = path.join(dir, "lines.txt");
  fs.writeFileSync(lines, "# old\nline-id\n");
  expect(registerTestSessions(lines, { sessionIds: ["new"] })).toEqual({ roots: [], sessionIds: ["line-id", "new"] });
  // A brand-new file in a missing folder is created; no temp or lock files are left behind.
  const nested = path.join(dir, "nested", "test-sessions.json");
  registerTestSessions(nested, { sessionIds: ["x"] });
  expect(fs.readdirSync(path.dirname(nested))).toEqual(["test-sessions.json"]);
  expect(fs.readdirSync(dir).sort()).toEqual(["lines.txt", "nested", "test-sessions.json"]);
});

test("Rule2 a missing or corrupt registry does not crash: the CLI treats it as empty and says so, writers refuse to overwrite", async () => {
  const dir = tmp(), missing = path.join(dir, "missing.json"), corrupt = path.join(dir, "corrupt.json");
  const absent = await snapshot([], { NEXTING_HARNESS_TEST_REGISTRY: missing });
  expect([absent.code, absent.ids]).toEqual([0, ALL_IDS]);
  expect(absent.stderr).toMatch(/No test registry at .*missing\.json/);

  fs.writeFileSync(corrupt, '{"sessionIds": ["4b1f');
  const broken = await snapshot([], { NEXTING_HARNESS_TEST_REGISTRY: corrupt });
  expect([broken.code, broken.ids]).toEqual([0, ALL_IDS]);
  expect(broken.stderr).toMatch(/unreadable .*treated as empty/);
  expect(readTestRegistry(corrupt).status).toBe("corrupt");
  expect(() => registerTestSessions(corrupt, { sessionIds: ["y"] })).toThrow(/refusing to overwrite/);
  expect(fs.readFileSync(corrupt, "utf8")).toBe('{"sessionIds": ["4b1f');
  // A directory where the file should be is unreadable too; reads still succeed.
  expect((await snapshot(["--test-registry", dir], {})).ids).toEqual(ALL_IDS);
});

test("Rule2 a long-lived store applies registry roots, drops already-seen cards, and keeps the last good registry when it turns corrupt", () => {
  const testRegistryPath = path.join(tmp(), "test-sessions.json");
  const store = new SessionSnapshotStore({ testRegistryPath });
  const start = (sessionId: string, workspaceDir: string) =>
    store.apply({ type: "turn_started", sessionId, engine: "codex", computerId: "mac-1", workspaceDir });
  expect(start("seen", "/tmp/run-9/sub")?.lifecycle).toBe("working");
  expect(start("normal", "/tmp/run-9-notes")?.lifecycle).toBe("working");
  registerTestSessions(testRegistryPath, { roots: ["/tmp/run-9"] });
  store.refreshTestRegistry();
  expect(store.list().map(c => c.sessionId)).toEqual(["normal"]);
  expect(start("later", "/tmp/run-9")).toBeNull();
  fs.writeFileSync(testRegistryPath, '{"roots": [');
  expect([store.isTestSession({ sessionId: "x", workspaceDir: "/tmp/run-9/a" }), store.isTestSession({ sessionId: "x", workspaceDir: "/tmp/other" })]).toEqual([true, false]);
});

test("a caller can select a separate home without overriding an explicit registry", () => {
  const home = tmp();
  const override = path.join(home, "custom.json");
  expect(defaultTestRegistryPath({}, home)).toBe(path.join(home, ".nexting-harness", "test-sessions.json"));
  expect(defaultTestRegistryPath({ NEXTING_HARNESS_TEST_REGISTRY: "   " }, home))
    .toBe(defaultTestRegistryPath({}, home));
  expect(defaultTestRegistryPath({ NEXTING_HARNESS_TEST_REGISTRY: " " + override + " " }, home)).toBe(override);
});

test("blank test roots never register the caller's working directory", () => {
  const file = path.join(tmp(), "registry.json");
  const child = path.resolve("synthetic-project");
  const expected = { roots: [child], sessionIds: ["case-a"] };
  expect(registerTestSessions(file, {
    roots: ["", "  ", "\t", " synthetic-project ", child],
    sessionIds: ["case-a"],
  })).toEqual(expected);
  expect(registerTestSessions(file, { roots: ["  "] })).toEqual(expected);
  expect(readTestRegistry(file)).toEqual({ status: "ok", registry: expected });
  expect(registerTestSessions(file, { roots: ["."] }).roots).toEqual([child, process.cwd()]);
});
