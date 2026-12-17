import type { Usage } from "../scheduler/types.js";
import { claudeCounts, codexCounts, validCount } from "./types.js";

/** Engines whose headless output stream carries a native session id and vendor-reported usage. */
export type StreamUsageEngine = "cc" | "codex";

/** What one engine run reported about itself: the native session it ran in and the tokens the vendor counted. */
export type EngineRunUsage = {
  nativeSessionId: string | null;
  sessionConflict?: true;
  usage: Usage | null;
  usageIncomplete?: true;
  counterRollback?: true;
  partialRollback?: true;
  /** Explicit fields for partial or resumed Codex samples, with cache reads included in input. */
  reportedCounters?: Partial<Usage>;
};

export type EngineStreamUsage = {
  /** Feeds one parsed stream record (a JSON object from one stdout line). */
  observe(record: unknown): void;
  /** Feeds raw stdout text; complete lines are parsed, a trailing partial line waits for the next chunk. */
  write(chunk: string): void;
  /** Usage and session id observed so far. A buffered last line without newline is parsed first. */
  result(): EngineRunUsage;
};

const obj = (v: unknown): v is Record<string, any> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);

/** Claude Code `usage` (Anthropic counters): cache reads and cache writes are reported apart from input. */
export function claudeUsage(u: unknown): Usage | null {
  return claudeCounts(u)?.usage ?? null;
}

/** Codex `usage`: `input_tokens` already include `cached_input_tokens`; snake_case (exec) or camelCase (app-server). */
export function codexUsage(u: unknown): Usage | null {
  return parseCodexUsage(u).usage;
}

function parseCodexUsage(u: unknown) {
  if (!obj(u)) return { usage: null, complete: false };
  const counts = codexCounts(u);
  const write = u.cache_write_input_tokens ?? u.cacheWriteInputTokens;
  if (!counts && !validCount(write)) return { usage: null, complete: false };
  const input = counts?.input ?? 0, cached = Math.min(counts?.cached ?? 0, input);
  const reported = {
    input: counts?.hasInput ? input : undefined, output: counts?.hasOutput ? counts.output : undefined,
    cacheRead: counts?.hasCached ? counts.cached : undefined, cacheWrite: validCount(write) ? write : undefined,
  };
  return { usage: { input: input - cached, cacheRead: cached, cacheWrite: reported.cacheWrite ?? 0, output: reported.output ?? 0 },
    complete: !!counts?.complete && (write === undefined || validCount(write)), reported };
}

const addUsage = (a: Usage | null, b: Usage): Usage =>
  a ? { input: a.input + b.input, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite, output: a.output + b.output } : { ...b };

/**
 * Reads the native session id and the vendor-reported usage from a headless engine's output stream.
 *
 * Claude Code (`-p --output-format stream-json --verbose`): the id is `session_id` (first seen on the
 * `system`/`init` record). Usage is the `usage` on each `result` record, which Claude Code totals over every
 * model reply of that turn; several turns (stream-json input) add up.
 *
 * Codex (`exec --json`): the id is `thread.started.thread_id`. `turn.completed.usage` is the thread's
 * cumulative total at that point, so the latest one is the run's usage (never summed).
 */
export function createEngineStreamUsage(engine: StreamUsageEngine, priorCodex?: Usage): EngineStreamUsage {
  let nativeSessionId: string | null = null, usage: Usage | null = null, pending = "";
  let incomplete = false, counterRollback = false, partialRollback = false;
  // Compare only explicitly reported cumulative counters. Codex raw input
  // includes cache reads, so a cache reclassification is not a rollback.
  const counters = priorCodex ? { ...priorCodex, input: priorCodex.input + priorCodex.cacheRead } : null;
  let previous: Partial<Usage> = counters ?? {};
  let reported: Partial<Usage> = {};
  let sessionConflict = false;
  const observe = (record: unknown) => {
    if (!obj(record)) return;
    if (engine === "cc") {
      nativeSessionId ??= id(record.session_id);
      if (record.type === "result") {
        const parsed = claudeCounts(record.usage);
        incomplete ||= !parsed?.complete;
        if (parsed) usage = addUsage(usage, parsed.usage);
      }
      return;
    }
    if (sessionConflict) return;
    if (record.type === "thread.started") {
      const next = id(record.thread_id);
      if (next && nativeSessionId && nativeSessionId !== next) sessionConflict = true;
      nativeSessionId ??= next;
    } else if (record.type === "turn.completed") {
      const parsed = parseCodexUsage(record.usage);
      if (parsed.reported) {
        const fields = Object.entries(parsed.reported) as [keyof Usage, number | undefined][];
        if (fields.some(([key, value]) => value !== undefined && value < (previous[key] ?? 0))) {
          counterRollback = true;
          previous = {};
          reported = {};
        }
        for (const [key, value] of fields) if (value !== undefined) previous[key] = reported[key] = value;
        // A later partial sample advances just its own fields. Only a real
        // reset starts a new lineage and discards earlier observations.
        const raw = reported.input ?? reported.cacheRead ?? 0;
        const cacheRead = Math.min(raw, reported.cacheRead ?? 0);
        usage = { input: raw - cacheRead, cacheRead, output: reported.output ?? 0, cacheWrite: reported.cacheWrite ?? 0 };
      }
      partialRollback = counterRollback && !parsed.complete;
      incomplete = counterRollback || !parsed.complete;
    }
  };
  const parseLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try { observe(JSON.parse(trimmed)); } catch { /* non-JSON log line */ }
  };
  return {
    observe,
    write(chunk) {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) parseLine(line);
    },
    result() {
      if (pending) { parseLine(pending); pending = ""; }
      if (sessionConflict) return { nativeSessionId, sessionConflict: true, usage: null, usageIncomplete: true };
      return { nativeSessionId, usage: usage ? { ...usage } : null,
        ...((priorCodex || incomplete) && usage ? { reportedCounters: { ...reported } } : {}),
        ...(counterRollback ? { counterRollback: true as const } : {}),
        ...(partialRollback ? { partialRollback: true as const } : {}), ...(incomplete ? { usageIncomplete: true as const } : {}) };
    },
  };
}
