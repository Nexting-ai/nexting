import { createHash } from "node:crypto";
import fs from "node:fs";

import type { SessionLifecycleEvent, SessionSeed } from "../snapshot.js";

/**
 * One native turn as recorded by the engine. `human` turns were started by a person typing into the
 * session; other turns (tool callbacks, background notifications, scheduled wake-ups) only extend the
 * preceding human turn's activity and never count as a turn of their own.
 */
export type NativeSpan = {
  human: boolean; synthetic?: boolean; automatic?: boolean; trigger?: string; turnId?: string; startedAt: number; humanMessage: string | null;
  lastModelAt: number | null; endedAt: number | null; contextTokens?: number;
  mentionedFiles?: Set<string>; editedFiles: Set<string>; shellFiles: Set<string>; pullRequests: Set<string>;
};

export function hasSpanActivity(span: Pick<NativeSpan, "human" | "lastModelAt" | "editedFiles" | "shellFiles"> & { waitingAt?: number }) {
  return span.human || span.lastModelAt != null || span.waitingAt != null ||
    span.editedFiles.size > 0 || span.shellFiles.size > 0;
}

export type NativeTurnWindow = { turnId?: string; startedAt: number; endedAt: number | null; human: boolean };

/** What an adapter extracts from one native record file; feed `seed` and `events` into `SessionSnapshotStore`. */
export type NativeSessionRead = {
  seed: SessionSeed; firstAt: number; events: SessionLifecycleEvent[];
  /** Per-turn activity windows, for hosts that attribute observed directory changes with `attributeShellChanges`. */
  turns: NativeTurnWindow[];
  /** Latest model name observed in the native rollout, if any (kept off `seed` to preserve A1 golden card schemas). */
  model?: string;
  cacheTtlMs?: number;
};

export const newSpan = (human: boolean, startedAt: number, turnId?: string): NativeSpan => ({
  human, startedAt, humanMessage: null, lastModelAt: null, endedAt: null,
  editedFiles: new Set(), shellFiles: new Set(), pullRequests: new Set(), ...(turnId !== undefined ? { turnId } : {}),
});

export type NativeCheckpoint = {
  parserVersion?: number; recordDigest?: string; spacingDigest?: string; unterminated?: boolean;
  offset: number; truncated: boolean; end: number;
  launchWorkspaceDir?: string; cwd?: string; branch?: string; model?: string; sessionId?: string; firstAt?: number | null;
  tail?: NativeSpan;
  pending?: { at: number; text: string | null; id?: string; command?: true; synthetic?: boolean } | null;
  pendingEdits?: Map<string, string[]>;
  claudeTtlMs?: number;
};

export type NativeReadOptions = {
  computerId: string;
  provenanceLabel?: string;
  checkpoint?: NativeCheckpoint;
  confirmedWritesOnly?: boolean;
  onSpans?: (spans: NativeSpan[]) => void;
  onStandalonePullRequests?: (urls: ReadonlySet<string>) => void;
};

// Commit only complete UTF-8 records. An unfinished code point is re-read with its line.
export async function* readJsonl(file: string, cursor?: NativeCheckpoint): AsyncGenerator<Record<string, any>> {
  const start = cursor?.offset ?? 0;
  if (cursor) {
    cursor.truncated = false;
    if (cursor.end <= start) return;
  }
  // Small append-only deltas need one positioned read. Stream larger backfills.
  const size = cursor ? cursor.end - start : Infinity;
  let stream: Buffer[] | fs.ReadStream;
  if (size <= 65536) {
    const buffer = Buffer.allocUnsafe(size);
    const fd = fs.openSync(file, "r");
    try {
      const n = fs.readSync(fd, buffer, 0, size, start);
      if (n !== size) throw new Error("short_read");
    } finally { fs.closeSync(fd); }
    stream = [buffer];
  } else {
    stream = fs.createReadStream(file, { start, ...(cursor ? { end: cursor.end - 1 } : {}) });
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: Buffer[] = [];
  // Chain complete raw records so append and rebuild produce the same identity.
  const commitLine = (line: Buffer, bytes: number, hasRecord: boolean) => {
    if (!cursor) return;
    if (hasRecord) cursor.recordDigest = createHash("sha256").update(cursor.recordDigest ?? "").update(line).digest("hex");
    // Blank lines are not records, but their bytes and positions distinguish atomic replacements.
    else if (!(cursor.unterminated && !line.length)) {
      cursor.spacingDigest = createHash("sha256").update(cursor.spacingDigest ?? "").update(String(cursor.offset) + ":").update(line).digest("hex");
    }
    cursor.unterminated = bytes === line.length;
    cursor.offset += bytes;
  };
  const parse = (line: Buffer) => {
    const text = decoder.decode(line).trim();
    if (!text) return;
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid record");
    return value;
  };
  for await (const chunk of stream as AsyncIterable<Buffer> | Buffer[]) {
    let pos = 0;
    for (;;) {
      const next = chunk.indexOf(10, pos);
      if (next < 0) break;
      const part = chunk.subarray(pos, next);
      const line = parts.length ? Buffer.concat([...parts, part]) : part;
      parts.length = 0;
      pos = next + 1;
      let record;
      try { record = parse(line); } catch {
        if (cursor) { cursor.truncated = true; return; }
        continue;
      }
      commitLine(line, line.length + 1, !!record);
      if (record) yield record;
    }
    if (pos < chunk.length) parts.push(chunk.subarray(pos));
  }
  if (parts.length) {
    const line = Buffer.concat(parts);
    let record;
    try { record = parse(line); } catch {
      if (cursor) cursor.truncated = true;
      return;
    }
    commitLine(line, line.length, !!record);
    if (record) yield record;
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
export function spansToEvents(sessionId: string, spans: readonly NativeSpan[], standalone?: ReadonlySet<string>): SessionLifecycleEvent[] {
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
        ...(head.synthetic ? { synthetic: true } : {}),
        ...(head.turnId !== undefined ? { turnId: head.turnId } : {}),
      });
    }
    // A later human turn supersedes an unfinished one; only the final turn can still be running.
    if (last.endedAt === null && index === groups.length - 1) return;
    let at = head.startedAt, contextTokens: number | undefined;
    const nextStart = groups[index + 1]?.[0]?.startedAt ?? Infinity;
    const edited = new Set<string>(), shell = new Set<string>(), prs = new Set<string>();
    // Carry sidebar metadata on the first real completion without creating an extra turn.
    if (standalone && group.some(hasSpanActivity)) {
      standalone.forEach(url => prs.add(url));
      standalone = undefined;
    }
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
