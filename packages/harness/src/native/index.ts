import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SessionSnapshotStore, type SessionCard } from "../snapshot.js";
import { defaultTestRegistryPath } from "../test-registry.js";
import { readClaudeCodeSession } from "./claude-code.js";
import { readCodexSession } from "./codex.js";
import type { NativeSessionRead } from "./common.js";

export { attributeShellChanges, extractApplyPatchFiles, extractShellWriteTargets } from "./attribution.js";
export type { ConcurrentSessionWindow, ShellAttributionInput } from "./attribution.js";
export { readClaudeCodeSession } from "./claude-code.js";
export { readCodexSession } from "./codex.js";
export type { NativeSessionRead, NativeTurnWindow } from "./common.js";

export type NativeEngine = "cc" | "codex";
export type NativeRecordFile = { engine: NativeEngine; file: string; modifiedAt: number };

/** Codex rollouts are named `rollout-*.jsonl`; every other `.jsonl` record file is treated as Claude Code. */
export const detectNativeEngine = (file: string): NativeEngine => (path.basename(file).startsWith("rollout-") ? "codex" : "cc");

export function readNativeSession(file: string, options: { computerId: string; engine?: NativeEngine }): Promise<NativeSessionRead> {
  return (options.engine ?? detectNativeEngine(file)) === "codex" ? readCodexSession(file, options) : readClaudeCodeSession(file, options);
}

export type NativeSessionCardOptions = {
  computerId: string; engine?: NativeEngine; now?: () => number; cacheTtlMs?: number;
  /** Test registry to exclude; defaults to the machine-wide `defaultTestRegistryPath()`, `null` disables it. */
  testRegistryPath?: string | null;
  testRoots?: readonly string[];
};

/**
 * Reads one native record file and replays it through a fresh `SessionSnapshotStore`; read-only.
 * Returns null for a test session (registered root or id, or built-in synthetic markers).
 */
export async function readNativeSessionCard(file: string, options: NativeSessionCardOptions): Promise<SessionCard | null> {
  const read = await readNativeSession(file, options);
  const testRegistryPath = options.testRegistryPath === undefined ? defaultTestRegistryPath() : options.testRegistryPath;
  const store = new SessionSnapshotStore({
    ...(options.now ? { now: options.now } : {}), ...(options.cacheTtlMs !== undefined ? { cacheTtlMs: options.cacheTtlMs } : {}),
    ...(testRegistryPath ? { testRegistryPath } : {}), ...(options.testRoots ? { testRoots: options.testRoots } : {}),
  });
  if (!store.register(read.seed, read.firstAt)) return null;
  for (const event of read.events) store.apply(event);
  return store.get(read.seed.sessionId) ?? null;
}

async function walk(dir: string, depth: number, match: (name: string) => boolean, out: string[]): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) await walk(full, depth - 1, match, out);
    else if (e.isFile() && match(e.name)) out.push(full);
  }
}

/** Lists native record files, newest first, from the default Claude Code and Codex locations (or the given roots). */
export async function listNativeRecordFiles(options: { claudeRoot?: string; codexRoot?: string; limit?: number } = {}): Promise<NativeRecordFile[]> {
  const claudeRoot = options.claudeRoot ?? path.join(os.homedir(), ".claude", "projects");
  const codexRoot = options.codexRoot ?? path.join(os.homedir(), ".codex", "sessions");
  const claude: string[] = [], codex: string[] = [];
  await walk(claudeRoot, 1, n => n.endsWith(".jsonl") && !n.startsWith("rollout-"), claude);
  await walk(codexRoot, 4, n => n.startsWith("rollout-") && n.endsWith(".jsonl"), codex);
  const files: NativeRecordFile[] = [];
  for (const [engine, list] of [["cc", claude], ["codex", codex]] as const) {
    for (const file of list) {
      const stat = await fs.stat(file).catch(() => null);
      if (stat) files.push({ engine, file, modifiedAt: stat.mtimeMs });
    }
  }
  files.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return options.limit !== undefined ? files.slice(0, options.limit) : files;
}
