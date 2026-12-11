import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "vitest";
import {
  createEngineStreamUsage, defaultTestRegistryPath, Ledger, readClaudeTranscriptUsage, readCodexRolloutUsage, reconcileTaskUsage,
  registerTestSessions, TaskBudgetController, type EngineRunUsage, type NativeUsageReport, type StreamUsageEngine,
} from "../src/index.js";

// Opt-in only: one tiny brand-new real Claude Code task and one tiny real Codex task, each in a fresh temp directory.
//   HARNESS_REAL_CLI=1 [HARNESS_CLAUDE_BIN=claude] [HARNESS_CODEX_BIN=codex] [HARNESS_CODEX_PROXY=http://host:port] npm test
// The run's stdout is read the way the scheduler runners read it (session id + vendor-reported usage), booked as one
// ledger receipt, and reconciled with the session record the CLI itself wrote (Claude transcript / Codex rollout).
// Nothing existing is resumed or modified. Each temp root is registered in the machine test registry before the CLI
// starts and each new session id as soon as the stream reveals it; the CLIs' own session files are left in place
// (only empty ~/.claude/projects/<temp-slug> folders are removed) and stay excluded through the registry.
const REAL = process.env.HARNESS_REAL_CLI === "1";
const CLAUDE_BIN = process.env.HARNESS_CLAUDE_BIN || "claude";
const CODEX_BIN = process.env.HARNESS_CODEX_BIN || "codex";
const REGISTRY = defaultTestRegistryPath();
const PROMPT = "Reply with OK only.";
const tmpDirs: string[] = [];
afterAll(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const slugDir of claudeProjectDirs(dir)) {
      try { fs.rmdirSync(slugDir); } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
      }
    }
  }
});

const freshRoot = (label: string) => {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), `harness-usage-${label}-`));
  const dir = fs.realpathSync.native(created);
  tmpDirs.push(dir);
  registerTestSessions(REGISTRY, { roots: [...new Set([created, dir])] });
  return dir;
};

/** Claude Code names its per-project folder after the cwd with every non-alphanumeric character replaced by "-". */
function claudeProjectDirs(root: string): string[] {
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  return [...new Set([root, path.join(os.tmpdir(), path.basename(root))])].map(p => path.join(projects, p.replace(/[^a-zA-Z0-9]/g, "-")));
}

/** Runs a CLI, feeding stdout to the stream usage reader and registering the session id the moment it appears. */
function runEngine(engine: StreamUsageEngine, bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<EngineRunUsage & { code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    const reader = createEngineStreamUsage(engine);
    let registered: string | null = null, stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), 180_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      reader.write(chunk);
      const sid = reader.result().nativeSessionId;
      if (sid && sid !== registered) { registered = sid; registerTestSessions(REGISTRY, { sessionIds: [sid] }); }
    });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr = (stderr + c).slice(-4_000); });
    child.on("error", err => { clearTimeout(timer); reject(err); });
    child.on("close", code => {
      clearTimeout(timer);
      const result = reader.result();
      if (result.nativeSessionId && result.nativeSessionId !== registered) registerTestSessions(REGISTRY, { sessionIds: [result.nativeSessionId] });
      resolve({ ...result, code, stderr });
    });
  });
}

function bookAndReconcile(taskId: string, engine: "cc" | "codex", run: EngineRunUsage, vendor: NativeUsageReport) {
  const ledger = new Ledger(null), budget = new TaskBudgetController({ ledger });
  budget.recordReceipt({ receiptId: `${taskId}:run:1`, taskId, engine, usage: run.usage, nativeSessionId: run.nativeSessionId ?? undefined });
  const rec = reconcileTaskUsage({ taskId, ledger, vendor: [vendor] });
  console.log(`[usage-real] ${engine}`, JSON.stringify({
    session: run.nativeSessionId, ledgerUsage: run.usage, vendorUsage: vendor.usage, vendorTurns: vendor.turns,
    ledgerTokens: rec.ledgerTokens, vendorTokens: rec.vendorTokens, diffTokens: rec.diffTokens, diffRatio: rec.diffRatio, status: rec.status,
  }));
  return rec;
}

test.skipIf(!REAL)("R1 real Claude Code run: ledger receipt from the stream reconciles with the session transcript within 5%", async () => {
  const root = freshRoot("cc");
  // Same headless read-only flags as the scheduler runner, except that the session is persisted so the vendor record exists.
  const run = await runEngine("cc", CLAUDE_BIN, [
    "-p", PROMPT, "--output-format", "stream-json", "--verbose", "--model", process.env.HARNESS_CLAUDE_MODEL || "haiku",
    "--permission-mode", "plan", "--tools", "Read,Glob,Grep", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
  ], root, process.env);
  expect(run.code, run.stderr).toBe(0);
  expect(run.nativeSessionId).toBeTruthy();
  expect(run.usage).not.toBeNull();

  const transcript = claudeProjectDirs(root).map(d => path.join(d, `${run.nativeSessionId}.jsonl`)).find(f => fs.existsSync(f));
  expect(transcript, `transcript for ${run.nativeSessionId}`).toBeTruthy();
  const subDir = path.join(path.dirname(transcript!), run.nativeSessionId!, "subagents");
  const subs = fs.existsSync(subDir) ? fs.readdirSync(subDir).filter(f => f.endsWith(".jsonl")).map(f => path.join(subDir, f)) : [];
  const vendor = await readClaudeTranscriptUsage([transcript!, ...subs]);
  expect(vendor.sessionId).toBe(run.nativeSessionId);

  const rec = bookAndReconcile("real-cc", "cc", run, vendor);
  expect(rec).toMatchObject({ status: "pass", coverage: "full" });
  expect(rec.diffRatio!).toBeLessThanOrEqual(0.05);
}, 240_000);

function findRollout(threadId: string): string | null {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  // Only the dated folders around now are listed; the file is matched by the new thread id.
  for (const offset of [0, -1, 1]) {
    const d = new Date(Date.now() + offset * 86_400_000);
    for (const [y, m, day] of [[d.getFullYear(), d.getMonth() + 1, d.getDate()], [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]]) {
      const dir = path.join(home, "sessions", String(y), String(m).padStart(2, "0"), String(day).padStart(2, "0"));
      const hit = fs.existsSync(dir) ? fs.readdirSync(dir).find(name => name.endsWith(`-${threadId}.jsonl`)) : undefined;
      if (hit) return path.join(dir, hit);
    }
  }
  return null;
}

test.skipIf(!REAL)("R1 real Codex run: ledger receipt from the exec stream reconciles with the rollout within 5%", async () => {
  const root = freshRoot("codex"), proxy = process.env.HARNESS_CODEX_PROXY;
  const env = proxy
    ? { ...process.env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, NODE_USE_ENV_PROXY: "1" }
    : process.env;
  // Same as the scheduler runner's read-only exec, except without --ephemeral so the rollout (vendor record) is written.
  const run = await runEngine("codex", CODEX_BIN, [
    "exec", "--json", "--skip-git-repo-check", "--ignore-user-config", "--disable", "shell_tool", "--disable", "unified_exec",
    "-C", root, "-s", "read-only", "-c", 'model_reasoning_effort="low"', PROMPT,
  ], root, env);
  expect(run.code, run.stderr).toBe(0);
  expect(run.nativeSessionId).toBeTruthy();
  expect(run.usage).not.toBeNull();

  const rollout = findRollout(run.nativeSessionId!);
  expect(rollout, `rollout for ${run.nativeSessionId}`).not.toBeNull();
  const vendor = await readCodexRolloutUsage(rollout!);
  expect(vendor.sessionId).toBe(run.nativeSessionId);

  const rec = bookAndReconcile("real-codex", "codex", run, vendor);
  expect(rec).toMatchObject({ status: "pass", coverage: "full" });
  expect(rec.diffRatio!).toBeLessThanOrEqual(0.05);
}, 240_000);
