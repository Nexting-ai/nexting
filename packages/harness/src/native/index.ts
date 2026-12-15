import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CACHE_TTL_BY_ENGINE_MS, DEFAULT_CACHE_TTL_MS, estimateCacheRemainingMs, SessionSnapshotStore, type SessionCard } from "../snapshot.js";
import { defaultTestRegistryPath } from "../test-registry.js";
import { readClaudeCodeSession } from "./claude-code.js";
import { readCodexSession } from "./codex.js";
import { hasSpanActivity, type NativeReadOptions, type NativeSessionRead, type NativeSpan } from "./common.js";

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
  // The legacy reader retains its one-hour default and original card shape.
  const result = await readCard(file, { ...options, cacheTtlMs: options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS });
  if (!result) return null;
  // The legacy shape uses the epoch for missing activity and has no unknown cache state.
  return result.metadataOnly ? { ...result.card, lastActivityAt: 0, cacheState: "cold" } : result.card;
}

export async function readNativeSessionCardWithCache(file: string, options: NativeSessionCardOptions) {
  const result = await readCard(file, { ...options, confirmedWritesOnly: true });
  if (!result) return null;
  const { card, cacheTtlMs, observedAt, latestActivity, metadataOnly } = result;
  if (metadataOnly) {
    return { card: { ...card, lastActivityAt: null, cacheState: "unknown" as const, cacheRemainingMs: null }, cacheTtlMs };
  }
  // Legacy completion events also include empty windows. Only native activity can warm the cache.
  const lastActivityAt = latestActivity;
  const cacheRemainingMs = estimateCacheRemainingMs({ ...card, lastActivityAt, cacheTtlMs }, observedAt);
  const cacheState: SessionCard["cacheState"] = cacheRemainingMs > 0 ? "hot" : "cold";
  return { card: { ...card, lastActivityAt, cacheState, cacheRemainingMs }, cacheTtlMs };
}

async function readCard(file: string, options: NativeSessionCardOptions & Pick<NativeReadOptions, "confirmedWritesOnly">) {
  let latestActivity = -Infinity;
  let standalone: Set<string> | undefined;
  let openEdits: Set<string> | undefined;
  const capture = {
    ...options,
    onSpans(spans: NativeSpan[]) {
      // Both readers confirm writes before the enclosing turn emits a completion event.
      const open = options.confirmedWritesOnly && spans.at(-1)?.endedAt === null;
      let openStart = open ? spans.length - 1 : spans.length;
      while (open && openStart > 0 && !spans[openStart].human) openStart--;
      for (const [index, span] of spans.entries()) {
        if (index >= openStart) {
          openEdits ??= new Set();
          for (const target of span.editedFiles) openEdits.add(target);
          for (const target of span.shellFiles) openEdits.add(target);
          standalone ??= new Set();
          for (const url of span.pullRequests) standalone.add(url);
        }
        if (hasSpanActivity(span)) latestActivity = Math.max(latestActivity, span.lastModelAt ?? span.startedAt);
      }
    },
    onStandalonePullRequests(urls: ReadonlySet<string>) {
      standalone ??= new Set();
      for (const url of urls) standalone.add(url);
    },
  };
  const read = await readNativeSession(file, capture);
  const testRegistryPath = options.testRegistryPath === undefined ? defaultTestRegistryPath() : options.testRegistryPath;
  const cacheTtlMs = options.cacheTtlMs ?? read.cacheTtlMs ?? CACHE_TTL_BY_ENGINE_MS[read.seed.engine] ?? DEFAULT_CACHE_TTL_MS;
  const observedAt = (options.now ?? Date.now)();
  const store = new SessionSnapshotStore({
    now: () => observedAt, cacheTtlMs,
    ...(testRegistryPath ? { testRegistryPath } : {}), ...(options.testRoots ? { testRoots: options.testRoots } : {}),
  });
  if (!store.register(read.seed, read.firstAt)) return null;
  for (const event of read.events) store.apply(event);
  const card = store.get(read.seed.sessionId);
  if (!card) return null;
  if (openEdits) card.touchedFiles = [...new Set([...card.touchedFiles, ...openEdits])];
  if (standalone) card.linkedPullRequests = [...new Set([...standalone, ...card.linkedPullRequests])];
  return { card, cacheTtlMs, observedAt, latestActivity, metadataOnly: !Number.isFinite(latestActivity) };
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
