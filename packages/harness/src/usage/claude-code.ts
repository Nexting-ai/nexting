import { readFile } from "node:fs/promises";
import { claudeCounts, emptyUsage, finishReport, inWindow, jsonLines, parseTimestamp, type NativeUsageReport, type UsageWindowFilter } from "./types.js";
import type { Usage } from "../scheduler/types.js";

type Reply = { usage: Usage; at: number | null };

const obj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/**
 * Sums the `message.usage` Claude Code writes on each assistant record of its transcript JSONL
 * (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`).
 *
 * One API reply is written as several records (one per content block, and during streaming the
 * same reply can be re-written with growing `output_tokens`). Records are grouped by `message.id`
 * (falling back to `requestId`, then `uuid`) and each counter keeps its largest value, so a reply
 * is counted once. Local `<synthetic>` replies carry no vendor usage and are skipped. Passing several
 * texts (main transcript plus `subagents/*.jsonl`, or a forked copy) dedupes across them too.
 */
export function parseClaudeTranscriptUsage(texts: string | readonly string[], filter?: UsageWindowFilter): NativeUsageReport {
  const replies = new Map<string, Reply>();
  const incomplete = new Set<string>();
  let sessionId: string | null = null, duplicatesSkipped = 0;
  for (const text of typeof texts === "string" ? [texts] : texts) {
    for (const rec of jsonLines(text)) {
      if (rec.type !== "assistant" || !obj(rec.message)) continue;
      const msg = rec.message;
      if (msg.model === "<synthetic>") continue;
      const at = parseTimestamp(rec.timestamp);
      if (!inWindow(at, filter)) continue;
      const key = [msg.id, rec.requestId, rec.uuid].find((v): v is string => typeof v === "string" && v.length > 0);
      if (!key) continue;
      if (sessionId === null && typeof rec.sessionId === "string" && rec.sessionId) sessionId = rec.sessionId;
      const parsed = claudeCounts(msg.usage);
      const prior = replies.get(key);
      if (parsed?.complete) incomplete.delete(key);
      else if (!prior) incomplete.add(key);
      if (!parsed) continue;
      const next = parsed.usage;
      if (!prior) { replies.set(key, { usage: next, at }); continue; }
      duplicatesSkipped++;
      prior.usage = {
        input: Math.max(prior.usage.input, next.input), cacheRead: Math.max(prior.usage.cacheRead, next.cacheRead),
        cacheWrite: Math.max(prior.usage.cacheWrite, next.cacheWrite), output: Math.max(prior.usage.output, next.output),
      };
      if (prior.at === null) prior.at = at;
    }
  }
  const usage = emptyUsage();
  let firstAt: number | null = null, lastAt: number | null = null;
  for (const r of replies.values()) {
    usage.input += r.usage.input; usage.cacheRead += r.usage.cacheRead; usage.cacheWrite += r.usage.cacheWrite; usage.output += r.usage.output;
    if (r.at !== null) { firstAt = firstAt === null ? r.at : Math.min(firstAt, r.at); lastAt = lastAt === null ? r.at : Math.max(lastAt, r.at); }
  }
  return finishReport({ engine: "cc", source: "claude_code_transcript", sessionId, usage, turns: replies.size, duplicatesSkipped, firstAt, lastAt,
    ...(incomplete.size ? { usageIncomplete: true } : {}) });
}

/** Reads transcript files read-only and reports their combined, deduplicated usage. */
export async function readClaudeTranscriptUsage(files: readonly string[], filter?: UsageWindowFilter): Promise<NativeUsageReport> {
  const texts = await Promise.all(files.map(f => readFile(f, "utf8")));
  return parseClaudeTranscriptUsage(texts, filter);
}
