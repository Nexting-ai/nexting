import { tokens } from "../scheduler/kernel.js";
import type { SchedulerEngineId, Usage } from "../scheduler/types.js";

export type NativeUsageSource = "claude_code_transcript" | "codex_rollout";

/** Usage the vendor itself wrote for one native session, read from local files without any request. */
export type NativeUsageReport = {
  engine: SchedulerEngineId;
  source: NativeUsageSource;
  sessionId: string | null;
  usage: Usage;
  /** Latest Codex thread counters, excluding usage retained from earlier lineages. */
  currentThreadUsage?: Usage;
  /** Explicit cumulative fields in this Codex lineage. Input includes cache reads. */
  reportedCounters?: Partial<Usage>;
  /** The latest cumulative sample itself lacks counters, independently of earlier gaps. */
  currentThreadUsageIncomplete?: true;
  /** Count of cumulative resets, even when later growth hides the decrease. */
  rollbackCount?: number;
  /** Counter decreases without a trustworthy per-turn increment. */
  unverifiedRollbackCount?: number;
  usageIncomplete?: true;
  /** Same weighting the task ledger uses (`tokens()`: cache reads at 0.1). */
  weightedTokens: number;
  /** Plain sum of the four counters. */
  rawTokens: number;
  /** Distinct model replies (Claude) or usage increments (Codex) counted. */
  turns: number;
  /** Repeated records ignored: Claude streaming chunks sharing a message id, Codex token_count repeats. */
  duplicatesSkipped: number;
  firstAt: number | null;
  lastAt: number | null;
};

/** Inclusive epoch-millisecond window; records outside it are ignored. */
export type UsageWindowFilter = { since?: number; until?: number };

export const emptyUsage = (): Usage => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
export const rawUsageTokens = (u: Usage): number => u.input + u.cacheRead + u.cacheWrite + u.output;

export const validCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

export function claudeCounts(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { input_tokens: input, output_tokens: output, cache_read_input_tokens: read,
    cache_creation_input_tokens: write } = raw as Record<string, unknown>;
  if (![input, output, read, write].some(validCount)) return null;
  const complete = validCount(input) && validCount(output) &&
    (read === undefined || validCount(read)) && (write === undefined || validCount(write));
  return { complete, usage: { input: validCount(input) ? input : 0, output: validCount(output) ? output : 0,
    cacheRead: validCount(read) ? read : 0, cacheWrite: validCount(write) ? write : 0 } };
}

export function codexCounts(raw: Record<string, unknown>) {
  const input = raw.input_tokens ?? raw.inputTokens, output = raw.output_tokens ?? raw.outputTokens;
  const cached = raw.cached_input_tokens ?? raw.cachedInputTokens;
  if (!validCount(input) && !validCount(output) && !validCount(cached)) return null;
  const complete = validCount(input) && validCount(output) && (cached === undefined || (validCount(cached) && cached <= input));
  return { hasInput: validCount(input), hasCached: validCount(cached), hasOutput: validCount(output),
    input: validCount(input) ? input : validCount(cached) ? cached : 0, cached: validCount(cached) ? cached : 0,
    output: validCount(output) ? output : 0, complete };
}

export function count(val: unknown): number {
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.round(val) : 0;
}

export function parseTimestamp(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val !== "string") return null;
  const ms = Date.parse(val);
  return Number.isFinite(ms) ? ms : null;
}

export function inWindow(at: number | null, filter: UsageWindowFilter | undefined): boolean {
  if (!filter || (filter.since === undefined && filter.until === undefined)) return true;
  if (at === null) return false;
  return (filter.since === undefined || at >= filter.since) && (filter.until === undefined || at <= filter.until);
}

export function* jsonLines(text: string): Generator<Record<string, unknown>> {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec: unknown;
    try { rec = JSON.parse(trimmed); } catch { continue; }
    if (rec && typeof rec === "object" && !Array.isArray(rec)) yield rec as Record<string, unknown>;
  }
}

export function finishReport(base: Omit<NativeUsageReport, "weightedTokens" | "rawTokens">): NativeUsageReport {
  return { ...base, weightedTokens: tokens(base.usage), rawTokens: rawUsageTokens(base.usage) };
}
