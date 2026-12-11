import fs from "node:fs";
import path from "node:path";
import type { GrokDiskSession } from "./occupancy.js";

type SummaryJson = {
  info?: { id?: string; session_id?: string; cwd?: string };
  generated_title?: string;
  title?: string;
  title_is_manual?: boolean;
  session_summary?: string;
  updated_at?: number | string;
  last_active_at?: number | string;
  num_messages?: number;
  num_chat_messages?: number;
  current_model_id?: string;
  reasoning_effort?: string;
  head_branch?: string;
  last_turn_summary?: string;
};

function asIso(value: number | string | undefined): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const ms = value > 1e12 ? value : value * 1000;
  return new Date(ms).toISOString();
}

export function scanGrokSummaries(
  root: string,
  readFile: (p: string) => string = (p) => fs.readFileSync(p, "utf8"),
  listDir: (p: string) => string[] = (p) => fs.readdirSync(p),
  isDir: (p: string) => boolean = (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
): GrokDiskSession[] {
  const out: GrokDiskSession[] = [];
  if (!isDir(root)) return out;
  for (const cwdEntry of listDir(root)) {
    const cwdDir = path.join(root, cwdEntry);
    if (!isDir(cwdDir)) continue;
    for (const sessionEntry of listDir(cwdDir)) {
      const summaryPath = path.join(cwdDir, sessionEntry, "summary.json");
      try {
        const raw = JSON.parse(readFile(summaryPath)) as SummaryJson;
        const sessionId = raw.info?.id ?? raw.info?.session_id ?? sessionEntry;
        if (!sessionId) continue;
        const updatedAt = asIso(raw.updated_at) ?? asIso(raw.last_active_at);
        const lastActiveAt = asIso(raw.last_active_at);
        // Grok's counters include reasoning, tool results and system records.
        // Neither is a count of user-visible messages. Omit the unknown count;
        // catalog refresh must not scan every transcript to manufacture one.
        const model = raw.current_model_id?.trim() || undefined;
        const effort = raw.reasoning_effort?.trim() || undefined;
        const gitBranch = raw.head_branch?.trim() || undefined;
        const lastTurnSummary = raw.last_turn_summary?.trim() || undefined;
        const manual = raw.title_is_manual === true;
        const manualTitle = typeof raw.title === "string" ? raw.title.trim() : "";
        const generated = raw.generated_title?.trim() || "";
        const title = (manual && (manualTitle || generated))
          || generated
          || raw.session_summary
          || sessionId;
        out.push({
          sessionId,
          title,
          ...(manual ? { nameSource: "custom-title" } : {}),
          cwd: raw.info?.cwd ?? cwdEntry,
          ...(updatedAt ? { updatedAt } : {}),
          ...(lastActiveAt ? { lastActiveAt } : {}),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          ...(gitBranch ? { gitBranch } : {}),
          ...(lastTurnSummary ? { lastTurnSummary } : {}),
        });
      } catch {
        /* skip corrupt or missing summaries */
      }
    }
  }
  return out;
}
