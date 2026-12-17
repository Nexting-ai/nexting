import { readFile } from "node:fs/promises";
import { codexCounts, validCount, emptyUsage, finishReport, inWindow, jsonLines, parseTimestamp, type NativeUsageReport, type UsageWindowFilter } from "./types.js";
import type { Usage } from "../scheduler/types.js";

type Counters = { reported?: Partial<Usage>; input: number; cached: number; cacheWrite: number; output: number; complete: boolean; total: number };

const obj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

function counters(raw: unknown, prior: Counters | null = null): Counters | null {
  if (!obj(raw)) return null;
  const parsed = codexCounts(raw) ?? (validCount(raw.cache_write_input_tokens) ? {
    complete: false, hasInput: false, input: 0, hasOutput: false, output: 0, hasCached: false, cached: 0,
  } : null);
  if (!parsed) return null;
  const complete = parsed.complete && (raw.cache_write_input_tokens === undefined || validCount(raw.cache_write_input_tokens));
  const cached = parsed.hasCached ? parsed.cached : prior?.cached ?? 0;
  const input = parsed.hasInput ? parsed.input : Math.max(cached, prior?.input ?? 0);
  const output = parsed.hasOutput ? parsed.output : prior?.output ?? 0;
  const cacheWrite = validCount(raw.cache_write_input_tokens) ? raw.cache_write_input_tokens : prior?.cacheWrite ?? 0;
  const reported = { ...prior?.reported };
  if (parsed.hasInput) reported.input = input;
  if (parsed.hasOutput) reported.output = output;
  if (parsed.hasCached) reported.cacheRead = cached;
  if (validCount(raw.cache_write_input_tokens)) reported.cacheWrite = cacheWrite;
  return { input, cached, complete, cacheWrite, output, total: input + output, reported };
}

const diff = (a: Counters, b: Counters): Counters => ({
  complete: a.complete && b.complete, input: Math.max(0, a.input - b.input), cached: Math.max(0, a.cached - b.cached), cacheWrite: Math.max(0, a.cacheWrite - b.cacheWrite),
  output: Math.max(0, a.output - b.output), total: Math.max(0, a.total - b.total),
});

/** Codex `input_tokens` already include `cached_input_tokens`; `output_tokens` include reasoning. */
function addCounters(into: Usage, c: Counters): void {
  // A later cumulative record can classify earlier input as cached.
  const cached = Math.min(c.cached, into.input + c.input);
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
  let incomplete = false, rollbackCount = 0, unverifiedRollbackCount = 0;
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
    const at = parseTimestamp(rec.timestamp);
    if (filter?.until !== undefined && at !== null && at > filter.until) break;
    let total: Counters | null = counters(payload.info.total_token_usage, prev);
    if (!total) {
      if (inWindow(at, filter) && (obj(payload.info.total_token_usage) || obj(payload.info.last_token_usage)))
        incomplete = true;
      continue;
    }
    let increment: Counters | null;
    if (prev === null) increment = total;
    else if (total.input < prev.input || total.output < prev.output ||
        total.cached < prev.cached || total.cacheWrite < prev.cacheWrite) {
      // A new lineage cannot inherit omitted counters from the old one.
      // Only a complete aggregate decrease can substantiate last_token_usage.
      total = counters(payload.info.total_token_usage)!;
      const last = total.complete && total.total < prev.total ? counters(payload.info.last_token_usage) : null;
      increment = last?.complete ? last : null;
      if (increment) rollbackCount++;
      else unverifiedRollbackCount++;
    } else {
      increment = diff(total, prev);
      if (!increment.input && !increment.output && !increment.cached && !increment.cacheWrite) {
        duplicatesSkipped++;
        continue;
      }
    }
    prev = total;
    if (!inWindow(at, filter)) continue;
    if (!increment) { incomplete = true; continue; }
    incomplete ||= !increment.complete;
    addCounters(usage, increment);
    turns++;
    if (at !== null) { firstAt ??= at; lastAt = at; }
  }
  const currentThreadUsage = emptyUsage();
  if (prev) addCounters(currentThreadUsage, prev);
  return finishReport({ engine: "codex", source: "codex_rollout", sessionId, usage, turns, duplicatesSkipped, firstAt, lastAt,
    ...(rollbackCount ? { rollbackCount } : {}), ...(unverifiedRollbackCount ? { unverifiedRollbackCount } : {}),
    ...(prev && !prev.complete ? { currentThreadUsageIncomplete: true } : {}),
    ...(prev ? { currentThreadUsage, reportedCounters: prev.reported } : {}), ...(incomplete ? { usageIncomplete: true } : {}) });
}

/** Reads one rollout file read-only. */
export async function readCodexRolloutUsage(file: string, filter?: UsageWindowFilter): Promise<NativeUsageReport> {
  return parseCodexRolloutUsage(await readFile(file, "utf8"), filter);
}
