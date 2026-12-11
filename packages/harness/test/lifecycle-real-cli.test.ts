import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  createCodexRolloutMapper, defaultTestRegistryPath, mapClaudeCodeHookPayload, registerTestSessions, SessionSnapshotStore,
  type SessionLifecycle, type SessionLifecycleEvent,
} from "../src/index.js";

// Opt-in only: these run brand-new real Claude Code / Codex sessions and spend a small number of model tokens.
//   HARNESS_REAL_CLI=1 [HARNESS_CLAUDE_BIN=claude] [HARNESS_CODEX_BIN=codex] [HARNESS_CODEX_PROXY=http://host:port] npm test
// Each session runs in a fresh temp directory; nothing existing is resumed or written to. The CLIs still record the
// sessions in the user's own stores (Codex writes ~/.codex/sessions), so every temp root and every session id is added
// to the machine test registry (defaultTestRegistryPath(), $NEXTING_HARNESS_TEST_REGISTRY) before or as it is created,
// and the snapshot readers keep excluding them after the temp dirs are gone.
const REAL = process.env.HARNESS_REAL_CLI === "1";
const CLAUDE_BIN = process.env.HARNESS_CLAUDE_BIN || "claude";
const CODEX_BIN = process.env.HARNESS_CODEX_BIN || "codex";
const REGISTRY = defaultTestRegistryPath();
const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
    removeEmptyClaudeProjectDirs(dir);
  }
});
const freshRoot = (label: string) => {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), `harness-real-${label}-`));
  const dir = fs.realpathSync.native(created);
  tmpDirs.push(dir);
  registerTestSessions(REGISTRY, { roots: [...new Set([created, dir])] });
  return dir;
};

/** Claude Code names its per-project folder after the cwd with every non-alphanumeric character replaced by "-". */
const claudeProjectSlug = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, "-");

/** Removes only the exact ~/.claude/projects/<slug> folders this run caused, and only when they are empty. */
function removeEmptyClaudeProjectDirs(root: string): void {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  const spellings = new Set([root, path.join(os.tmpdir(), path.basename(root))]);
  for (const spelling of spellings) {
    const dir = path.join(projects, claudeProjectSlug(spelling));
    try { fs.rmdirSync(dir); } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
    }
  }
}

function transitions(store: SessionSnapshotStore, events: readonly SessionLifecycleEvent[], sessionId: string): SessionLifecycle[] {
  const seen: SessionLifecycle[] = [];
  for (const event of events) {
    store.apply(event);
    const lifecycle = store.get(sessionId)?.lifecycle;
    if (lifecycle && seen[seen.length - 1] !== lifecycle) seen.push(lifecycle);
  }
  return seen;
}

test.skipIf(!REAL)("A5 real Claude Code session: hook payloads drive working -> waiting_user -> idle_open -> closed_recoverable", () => {
  const root = freshRoot("cc"), hooksFile = path.join(root, "hooks.jsonl"), settingsFile = path.join(root, "settings.json");
  const capture = { type: "command", command: `cat >> '${hooksFile}'; echo >> '${hooksFile}'` };
  const hooks = Object.fromEntries(["SessionStart", "UserPromptSubmit", "PermissionRequest", "Notification", "Stop", "StopFailure", "SessionEnd"]
    .map(name => [name, [{ hooks: [capture] }]]));
  fs.writeFileSync(settingsFile, JSON.stringify({ hooks }));
  // A write in default permission mode needs approval; headless mode raises PermissionRequest and then denies it.
  const run = spawnSync(CLAUDE_BIN, [
    "-p", "Use the Bash tool to run: touch probe.txt . Then reply OK.",
    "--settings", settingsFile, "--setting-sources", "project", "--no-session-persistence",
    "--model", process.env.HARNESS_CLAUDE_MODEL || "haiku", "--output-format", "json",
  ], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
  const exitedAt = Date.now();
  expect(run.status, run.stderr).toBe(0);
  const result = JSON.parse(run.stdout) as { is_error?: boolean; usage?: Record<string, number>; total_cost_usd?: number };
  console.log("[real-cli] claude usage", JSON.stringify({ usage: result.usage, cost: result.total_cost_usd }));

  const payloads = fs.readFileSync(hooksFile, "utf8").split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as Record<string, unknown>);
  console.log("[real-cli] claude hooks", payloads.map(p => p.hook_event_name).join(" "));
  const events = payloads.map((p, i) => mapClaudeCodeHookPayload(p, { computerId: "local", at: exitedAt - payloads.length + i })).filter(e => e !== null);
  const sessionId = String(payloads[0]?.session_id);
  registerTestSessions(REGISTRY, { sessionIds: [...new Set(payloads.map(p => String(p.session_id ?? "")).filter(Boolean))] });

  expect(transitions(new SessionSnapshotStore(), events, sessionId)).toEqual(["working", "waiting_user", "idle_open", "closed_recoverable"]);
  // The same real session is excluded once its directory is a registered test root.
  const guarded = new SessionSnapshotStore({ testRoots: [root] });
  for (const event of events) guarded.apply(event);
  expect(guarded.list({ includeArchived: true })).toEqual([]);
}, 240_000);

function findRollout(threadId: string): string | null {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  // Only the dated folders around now are listed; the file is matched by the new thread id.
  for (const offset of [0, -1, 1]) {
    for (const d of [new Date(Date.now() + offset * 86_400_000)]) {
      for (const [y, m, day] of [[d.getFullYear(), d.getMonth() + 1, d.getDate()], [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]]) {
        const dir = path.join(home, "sessions", String(y), String(m).padStart(2, "0"), String(day).padStart(2, "0"));
        const hit = fs.existsSync(dir) ? fs.readdirSync(dir).find(name => name.endsWith(`-${threadId}.jsonl`)) : undefined;
        if (hit) return path.join(dir, hit);
      }
    }
  }
  return null;
}

test.skipIf(!REAL)("A5 real Codex session: rollout events drive working -> idle_open -> closed_recoverable", () => {
  const root = freshRoot("codex"), proxy = process.env.HARNESS_CODEX_PROXY;
  const env = proxy
    ? { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NODE_USE_ENV_PROXY: "1" }
    : process.env;
  const run = spawnSync(CODEX_BIN, [
    "exec", "--skip-git-repo-check", "--ignore-user-config", "-C", root, "--json", "-c", 'model_reasoning_effort="low"', "Reply with OK only.",
  ], { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
  const exitedAt = Date.now();
  expect(run.status, run.stderr.slice(-2_000)).toBe(0);
  const stream = run.stdout.split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as Record<string, unknown>);
  const threadId = String(stream.find(e => e.type === "thread.started")?.thread_id ?? "");
  if (threadId) registerTestSessions(REGISTRY, { sessionIds: [threadId] });
  console.log("[real-cli] codex usage", JSON.stringify(stream.find(e => e.type === "turn.completed")?.usage));
  const rollout = threadId ? findRollout(threadId) : null;
  expect(rollout, `rollout for ${threadId}`).not.toBeNull();

  const mapper = createCodexRolloutMapper({ computerId: "local" });
  const events = fs.readFileSync(rollout!, "utf8").split("\n").map(line => mapper.map(line)).filter(e => e !== null);
  const exit = mapper.processExited(exitedAt);
  if (exit) events.push(exit);
  console.log("[real-cli] codex events", events.map(e => e.type).join(" "));

  const store = new SessionSnapshotStore();
  expect(transitions(store, events, threadId)).toEqual(["working", "idle_open", "closed_recoverable"]);
  expect(store.get(threadId)).toMatchObject({ engine: "codex", workspaceDir: root, turnCount: 1, lastHumanMessage: "Reply with OK only." });
  const guarded = new SessionSnapshotStore({ testRoots: [root] });
  for (const event of events) guarded.apply(event);
  expect(guarded.list({ includeArchived: true })).toEqual([]);
}, 240_000);
