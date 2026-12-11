import fs from "node:fs";
import readline from "node:readline";
import type { SessionLifecycleEvent, SessionSeed } from "../snapshot.js";

/**
 * One native turn as recorded by the engine. `human` turns were started by a person typing into the
 * session; other turns (tool callbacks, background notifications, scheduled wake-ups) only extend the
 * preceding human turn's activity and never count as a turn of their own.
 */
export type NativeSpan = {
  human: boolean; turnId?: string; startedAt: number; humanMessage: string | null;
  lastModelAt: number | null; endedAt: number | null; contextTokens?: number;
  editedFiles: Set<string>; shellFiles: Set<string>; pullRequests: Set<string>;
};

export type NativeTurnWindow = { turnId?: string; startedAt: number; endedAt: number | null; human: boolean };

/** What an adapter extracts from one native record file; feed `seed` and `events` into `SessionSnapshotStore`. */
export type NativeSessionRead = {
  seed: SessionSeed; firstAt: number; events: SessionLifecycleEvent[];
  /** Per-turn activity windows, for hosts that attribute observed directory changes with `attributeShellChanges`. */
  turns: NativeTurnWindow[];
  /** Latest model name observed in the native rollout, if any (kept off `seed` to preserve A1 golden card schemas). */
  model?: string;
};

export const newSpan = (human: boolean, startedAt: number, turnId?: string): NativeSpan => ({
  human, startedAt, humanMessage: null, lastModelAt: null, endedAt: null,
  editedFiles: new Set(), shellFiles: new Set(), pullRequests: new Set(), ...(turnId !== undefined ? { turnId } : {}),
});

export async function* readJsonl(file: string): AsyncGenerator<Record<string, any>> {
  const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith("{")) continue;
    try { yield JSON.parse(line); } catch { /* partially written trailing line */ }
  }
}

export const parseTime = (raw: unknown): number | null => {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const t = typeof raw === "number" ? raw : Date.parse(raw);
  return Number.isFinite(t) ? t : null;
};

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/g;

/** Adds every GitHub pull request URL found in string leaves of `value`, canonicalised to `https://github.com/o/r/pull/n`. */
export function collectPullRequests(value: unknown, into: Set<string>, depth = 0): void {
  if (typeof value === "string") {
    if (!value.includes("/pull/")) return;
    for (const m of value.matchAll(PR_URL_RE)) into.add(`https://github.com/${m[1]}/${m[2]!.replace(/\.git$/, "")}/pull/${m[3]}`);
  } else if (depth < 8 && value && typeof value === "object") {
    for (const v of Array.isArray(value) ? value : Object.values(value)) collectPullRequests(v, into, depth + 1);
  }
}

/** Removes pasted-image placeholders (`[Image #1]`, `[Image: source: ...]`, `<image ...>`) and keeps any words around them. */
export const stripImagePlaceholders = (text: string): string =>
  text.replace(/\[Images?(?:\s*#\d+)?(?:\s*:[^\]]*)?\]/g, " ").replace(/<\/?image\b[^>]*>/gi, " ").trim();

/** Turns ordered native spans into lifecycle events: one `turn_started` per human turn and one `turn_completed` per finished turn. */
export function spansToEvents(sessionId: string, spans: readonly NativeSpan[]): SessionLifecycleEvent[] {
  const events: SessionLifecycleEvent[] = [];
  const groups: NativeSpan[][] = [];
  for (const span of spans) {
    if (span.human || groups.length === 0) groups.push([span]);
    else groups[groups.length - 1]!.push(span);
  }
  groups.forEach((group, index) => {
    const head = group[0]!, last = group[group.length - 1]!;
    if (head.human) {
      events.push({
        type: "turn_started", sessionId, at: head.startedAt, humanMessage: head.humanMessage,
        ...(head.turnId !== undefined ? { turnId: head.turnId } : {}),
      });
    }
    // A later human turn supersedes an unfinished one; only the final turn can still be running.
    if (last.endedAt === null && index === groups.length - 1) return;
    let at = head.startedAt, contextTokens: number | undefined;
    const nextStart = groups[index + 1]?.[0]?.startedAt ?? Infinity;
    const edited = new Set<string>(), shell = new Set<string>(), prs = new Set<string>();
    for (const span of group) {
      at = Math.min(nextStart, Math.max(at, span.lastModelAt ?? span.startedAt));
      if (span.contextTokens !== undefined) contextTokens = span.contextTokens;
      span.editedFiles.forEach(f => edited.add(f));
      span.shellFiles.forEach(f => { if (!edited.has(f)) shell.add(f); });
      span.pullRequests.forEach(p => prs.add(p));
    }
    events.push({
      type: "turn_completed", sessionId, at, toolEditedFiles: [...edited], shellTouchedFiles: [...shell].filter(f => !edited.has(f)),
      linkedPullRequests: [...prs], ...(contextTokens !== undefined ? { contextTokens } : {}),
      ...(head.human && head.turnId !== undefined ? { turnId: head.turnId } : {}),
    });
  });
  return events;
}

export const spanWindows = (spans: readonly NativeSpan[]): NativeTurnWindow[] => spans.map(s => ({
  ...(s.turnId !== undefined ? { turnId: s.turnId } : {}), startedAt: s.startedAt,
  endedAt: s.endedAt === null ? null : Math.max(s.endedAt, s.lastModelAt ?? s.endedAt), human: s.human,
}));
