import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * One machine-wide record of test sessions, shared by every reader on the machine.
 * A session is a test session when it started at or below one of `roots`, or its id is in `sessionIds`.
 *
 * Default location: `~/.nexting-harness/test-sessions.json`, overridable with `NEXTING_HARNESS_TEST_REGISTRY`.
 * Accepted formats (all read-compatible): `{ "roots": [...], "sessionIds": [...] }`, a JSON array of ids,
 * or one id per line (`#` starts a comment line). Writes always produce the object format.
 */
export type TestRegistry = { roots: string[]; sessionIds: string[] };
export type TestRegistryRead =
  | { status: "ok"; registry: TestRegistry }
  | { status: "missing"; registry: TestRegistry }
  | { status: "corrupt"; registry: TestRegistry; error: string };

export const TEST_REGISTRY_ENV = "NEXTING_HARNESS_TEST_REGISTRY";

/** Use the caller's home when inspecting an isolated workspace. An explicit registry still wins. */
export function defaultTestRegistryPath(env: NodeJS.ProcessEnv = process.env, home?: string): string {
  const override = env[TEST_REGISTRY_ENV]?.trim();
  return override ? path.resolve(override) : path.join(home ?? os.homedir(), ".nexting-harness", "test-sessions.json");
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string").map(v => v.trim()).filter(Boolean) : [];

/** Parses any accepted registry format; throws on malformed JSON (e.g. a file caught mid-write). */
export function parseTestRegistry(text: string): TestRegistry {
  const trimmed = text.trim();
  if (trimmed.startsWith("[")) return { roots: [], sessionIds: union([], strings(JSON.parse(trimmed))) };
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as { roots?: unknown; sessionIds?: unknown };
    return { roots: union([], strings(parsed.roots).map(r => r.replace(/\/+$/, "") || "/")), sessionIds: union([], strings(parsed.sessionIds)) };
  }
  return { roots: [], sessionIds: union([], trimmed.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("#"))) };
}

/** Reads the registry; a missing or corrupt file never throws and reads as empty with its status. */
export function readTestRegistry(file: string): TestRegistryRead {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing", registry: { roots: [], sessionIds: [] } };
    return { status: "corrupt", registry: { roots: [], sessionIds: [] }, error: err instanceof Error ? err.message : String(err) };
  }
  try { return { status: "ok", registry: parseTestRegistry(text) }; } catch (err) {
    return { status: "corrupt", registry: { roots: [], sessionIds: [] }, error: err instanceof Error ? err.message : String(err) };
  }
}

const LOCK_STALE_MS = 30_000, LOCK_WAIT_MS = 10_000;
const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function withLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`, deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, "wx", 0o600)); break; } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > LOCK_STALE_MS) { fs.rmSync(lock, { force: true }); continue; }
      if (Date.now() > deadline) throw new Error(`test registry is locked: ${lock}`);
      sleepSync(25);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { force: true }); }
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b].map(v => v.trim()).filter(Boolean))];

/**
 * Adds roots and session ids to the registry: locked read-merge-write with an atomic rename, so concurrent
 * writers never lose each other's entries. Existing entries are never removed; a corrupt file is left
 * untouched and the call throws instead of overwriting it.
 */
export function registerTestSessions(file: string, additions: Partial<TestRegistry>): TestRegistry {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  return withLock(file, () => {
    const current = readTestRegistry(file);
    if (current.status === "corrupt") throw new Error(`refusing to overwrite unreadable test registry ${file}: ${current.error}`);
    const next: TestRegistry = {
      // path.resolve("") points at cwd. Only an explicit "." should register it.
      roots: union(current.registry.roots, strings(additions.roots).map(root => path.resolve(root))),
      sessionIds: union(current.registry.sessionIds, additions.sessionIds ?? []),
    };
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return next;
  });
}
