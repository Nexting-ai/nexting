import { readFile } from "node:fs/promises";
import { count, emptyUsage, finishReport, inWindow, jsonLines, parseTimestamp, type NativeUsageReport, type UsageWindowFilter } from "./types.js";
import type { Usage } from "../scheduler/types.js";

type Counters = { input: number; cached: number; cacheWrite: number; output: number; total: number };

const obj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function counters(raw: unknown): Counters | null {
  if (!obj(raw)) return null;
  const input = count(raw.input_tokens), output = count(raw.output_tokens);
  const total = raw.total_tokens === undefined ? input + output : count(raw.total_tokens);
  return { input, cached: count(raw.cached_input_tokens), cacheWrite: count(raw.cache_write_input_tokens), output, total };
}

const diff = (a: Counters, b: Counters): Counters => ({
  input: Math.max(0, a.input - b.input), cached: Math.max(0, a.cached - b.cached), cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
  output: Math.max(0, a.output - b.output), total: Math.max(0, a.total - b.total),
});

/** Codex `input_tokens` already include `cached_input_tokens`; `output_tokens` include reasoning. */
function addCounters(into: Usage, c: Counters): void {
  const cached = Math.min(c.cached, c.input);
  into.input += c.input - cached; into.cacheRead += cached; into.cacheWrite += c.cacheWrite; into.output += c.output;
}

/**
 * Reads the usage Codex records in its rollout JSONL `event_msg` / `token_count` events.
 *
 * `info.total_token_usage` is cumulative for the thread, so usage is the sum of increments
 * between consecutive totals. Repeated events with an unchanged total (Codex re-emits them on
 * rate-limit refreshes) add nothing, and `last_token_usage` is never summed blindly. If the total
 * ever goes down (history rewritten after a rollback or resume), the new lineage restarts from that
 * point and only that event's `last_token_usage` is added. With `filter.since`, events before it set
 * the baseline instead of counting, so a resumed thread can be reconciled for just one task.
 */
export function parseCodexRolloutUsage(text: string, filter?: UsageWindowFilter): NativeUsageReport {
  const usage = emptyUsage();
  let sessionId: string | null = null, prev: Counters | null = null, turns = 0, duplicatesSkipped = 0;
  let firstAt: number | null = null, lastAt: number | null = null;
  for (const rec of jsonLines(text)) {
    const payload = obj(rec.payload) ? rec.payload : null;
    if (!payload) continue;
    if (rec.type === "session_meta") {
      const id = payload.id ?? payload.session_id;
      if (sessionId === null && typeof id === "string" && id) sessionId = id;
      continue;
    }
    if (rec.type !== "event_msg" || payload.type !== "token_count" || !obj(payload.info)) continue;
    const total = counters(payload.info.total_token_usage);
    if (!total) continue;
    const at = parseTimestamp(rec.timestamp);
    if (filter?.until !== undefined && at !== null && at > filter.until) break;
    let increment: Counters | null;
    if (prev === null) increment = total;
    else if (total.total === prev.total) { duplicatesSkipped++; continue; }
    else if (total.total > prev.total) increment = diff(total, prev);
    else increment = counters(payload.info.last_token_usage);
    prev = total;
    if (!increment || !inWindow(at, filter)) continue;
    addCounters(usage, increment);
    turns++;
    if (at !== null) { firstAt ??= at; lastAt = at; }
  }
  return finishReport({ engine: "codex", source: "codex_rollout", sessionId, usage, turns, duplicatesSkipped, firstAt, lastAt });
}

/** Reads one rollout file read-only. */
export async function readCodexRolloutUsage(file: string, filter?: UsageWindowFilter): Promise<NativeUsageReport> {
  return parseCodexRolloutUsage(await readFile(file, "utf8"), filter);
}
