import type { Usage } from "../scheduler/types.js";
import { count } from "./types.js";

/** Engines whose headless output stream carries a native session id and vendor-reported usage. */
export type StreamUsageEngine = "cc" | "codex";

/** What one engine run reported about itself: the native session it ran in and the tokens the vendor counted. */
export type EngineRunUsage = { nativeSessionId: string | null; usage: Usage | null };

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
  if (!obj(u)) return null;
  return { input: count(u.input_tokens), cacheRead: count(u.cache_read_input_tokens), cacheWrite: count(u.cache_creation_input_tokens), output: count(u.output_tokens) };
}

/** Codex `usage`: `input_tokens` already include `cached_input_tokens`; snake_case (exec) or camelCase (app-server). */
export function codexUsage(u: unknown): Usage | null {
  if (!obj(u)) return null;
  const input = count(u.input_tokens ?? u.inputTokens), cached = Math.min(count(u.cached_input_tokens ?? u.cachedInputTokens), input);
  return { input: input - cached, cacheRead: cached, cacheWrite: 0, output: count(u.output_tokens ?? u.outputTokens) };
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
export function createEngineStreamUsage(engine: StreamUsageEngine): EngineStreamUsage {
  let nativeSessionId: string | null = null, usage: Usage | null = null, pending = "";
  const observe = (record: unknown) => {
    if (!obj(record)) return;
    if (engine === "cc") {
      nativeSessionId ??= id(record.session_id);
      if (record.type === "result") {
        const u = claudeUsage(record.usage);
        if (u) usage = addUsage(usage, u);
      }
      return;
    }
    if (record.type === "thread.started") nativeSessionId ??= id(record.thread_id);
    else if (record.type === "turn.completed") usage = codexUsage(record.usage) ?? usage;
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
      return { nativeSessionId, usage: usage ? { ...usage } : null };
    },
  };
}
