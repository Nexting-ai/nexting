import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  classifyGrokJsonlLine,
  classifyGrokUpdatesLine,
  decodeGrokHistoryRecord,
  extractGrokSessionTurns,
  grokMediaRef,
  grokRecordId,
  grokUnreadableTurn,
  type GrokFoldOpts,
  type GrokHistoryTurn,
  type GrokHistoryTurnKind,
} from "./history-record.js";
import {
  buildTranscriptIndex,
  anchorTranscriptHistory,
  verifyTranscriptHistoryAnchor,
  retainTranscriptIndex,
  defaultTranscriptIndexPersistDir,
  loadPersistedTranscriptIndex,
  persistTranscriptIndex,
  openTranscriptWindowBounds,
  transcriptWindowBounds,
  type IndexedTranscriptEntry,
  type TranscriptIndex,
  type TranscriptLineIndexEntry,
  type TranscriptLineIndexInfo,
  type TranscriptLineIndexer,
} from "../../transcript-window-core.js";

export type {
  GrokAttachmentReason,
  GrokFoldOpts,
  GrokHistoryIssue,
  GrokHistoryMedia,
  GrokHistoryTurn,
  GrokHistoryTurnKind,
} from "./history-record.js";
export {
  extractGrokHistoryTurns,
  extractGrokSessionTurns,
  extractGrokUpdatesTurns,
  grokMediaRef,
  grokRecordId,
  grokUnreadableTurn,
  mergeGrokHistoryTurns,
} from "./history-record.js";

// v5 still counted auto_compact_started/completed and compaction_checkpoint
// as visible unavailable slots. Rebuild so official compaction stays off the paper.
export const GROK_INDEX_NAMESPACE = "grok-v6";
export const GROK_MAX_LINE_BYTES = 8 * 1024 * 1024;

export function grokTranscriptIndexPersistDir(
  base = defaultTranscriptIndexPersistDir(),
): string {
  if (path.basename(base) === GROK_INDEX_NAMESPACE) return base;
  return path.join(base, GROK_INDEX_NAMESPACE);
}

export type GrokSourceDescriptor = {
  kind: "updates" | "chat_history";
  epoch: string;
  revision: number;
  path: string;
};

export type GrokHistoryFailure = {
  code: "source_changed";
  retryable: true;
};

export type GrokHistorySlice = {
  turns: GrokHistoryTurn[];
  startIndex: number;
  total: number;
  source?: GrokSourceDescriptor;
  failure?: GrokHistoryFailure;
};

export function sliceGrokHistory(
  turns: GrokHistoryTurn[],
  opts: {
    tailTurns?: number;
    tail?: number;
    fromIndex?: number;
    limit?: number;
    beforeIndex?: number;
  } = {},
): GrokHistorySlice {
  const total = turns.length;
  const before =
    typeof opts.beforeIndex === "number"
      ? Math.max(0, Math.min(opts.beforeIndex, total))
      : total;
  const prefix = turns.slice(0, before);
  if (opts.tail && opts.tail > 0 && !opts.tailTurns) {
    const start = Math.max(0, prefix.length - opts.tail);
    return { turns: prefix.slice(start), startIndex: start, total };
  }
  if (opts.tailTurns && opts.tailTurns > 0) {
    let users = 0;
    let start = 0;
    for (let i = prefix.length - 1; i >= 0; i--) {
      if (prefix[i]?.kind === "user") {
        users += 1;
        if (users >= opts.tailTurns) {
          start = i;
          break;
        }
      }
    }
    return { turns: prefix.slice(start), startIndex: start, total };
  }
  const from = Math.max(0, opts.fromIndex ?? 0);
  const limit = opts.limit ?? Math.max(0, prefix.length - from);
  return {
    turns: prefix.slice(from, from + limit),
    startIndex: from,
    total,
  };
}

export function resolveGrokHistoryPath(
  sessionRoot: string,
  sessionId: string,
  cwd?: string,
  exists: (p: string) => boolean = (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  },
  listDir: (p: string) => string[] = (p) => fs.readdirSync(p),
): string | null {
  const sid = sessionId.trim();
  if (!sid) return null;
  const names = ["updates.jsonl", "chat_history.jsonl"];
  if (cwd) {
    for (const name of names) {
      const direct = path.join(
        sessionRoot,
        encodeURIComponent(cwd),
        sid,
        name,
      );
      if (exists(direct)) return direct;
    }
  }
  try {
    for (const cwdEntry of listDir(sessionRoot)) {
      for (const name of names) {
        const candidate = path.join(sessionRoot, cwdEntry, sid, name);
        if (exists(candidate)) return candidate;
      }
    }
  } catch {
    /* missing root */
  }
  return null;
}

export type GrokHistoryWindowOpts = {
  /** Explicit self-hosted stable history window; default reader is unchanged. */
  historyFormat?: 1;
  tailTurns?: number;
  tail?: number;
  fromIndex?: number;
  limit?: number;
  beforeIndex?: number;
  expectedSourceEpoch?: string;
  maxLineBytes?: number;
};

const grokHistoryIndexCache = new Map<string, TranscriptIndex>();
const grokIndexInflight = new Map<string, Promise<TranscriptIndex>>();

export function resetGrokHistoryWindowForTests(): void {
  grokHistoryIndexCache.clear();
  grokIndexInflight.clear();
}

function grokIndexKind(kind: GrokHistoryTurnKind): string {
  return kind === "user" ? "user_text" : kind;
}

function grokSourceKind(file: string): "updates" | "chat_history" {
  return file.endsWith("updates.jsonl") ? "updates" : "chat_history";
}

function mintGrokEpoch(
  kind: "updates" | "chat_history",
  digest: string,
): string {
  return `${kind}-${digest.slice(0, 16)}`;
}

/** Stream each physical JSONL range in 8 KiB pieces. Catches in-place
 * rewrites past the method prefix and past 4 KiB without one whole-file
 * buffer. Incremental append still inherits epoch and skips this. */
const GROK_DIGEST_CHUNK_BYTES = 8 * 1024;

function entryPhysicalRanges(
  entry: IndexedTranscriptEntry,
): { start: number; end: number }[] {
  return [{ start: entry.start, end: entry.end }, ...(entry.extraRanges ?? [])];
}

function entryCoverageEnd(entry: IndexedTranscriptEntry): number {
  let end = entry.end;
  for (const range of entry.extraRanges ?? []) {
    if (range.end > end) end = range.end;
  }
  return end;
}

async function grokContentDigest(
  file: string,
  index: TranscriptIndex,
): Promise<string> {
  const hash = createHash("sha256");
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.alloc(GROK_DIGEST_CHUNK_BYTES);
    const sampleRange = async (start: number, end: number) => {
      let offset = start;
      while (offset < end) {
        const length = Math.min(end - offset, buf.length);
        if (length <= 0) break;
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        if (bytesRead <= 0) break;
        hash.update(buf.subarray(0, bytesRead));
        offset += bytesRead;
      }
    };
    for (const entry of index.entries) {
      for (const range of entryPhysicalRanges(entry)) {
        await sampleRange(range.start, range.end);
      }
    }
  } finally {
    await fh.close();
  }
  return hash.digest("hex");
}

const MERGEABLE_GROK_KINDS = new Set<GrokHistoryTurnKind>([
  "user",
  "thought",
  "text",
]);

type GrokIndexerState = {
  lastKind: GrokHistoryTurnKind | null;
  lastToolId: string;
  tools: Map<string, number>;
};

function createGrokUpdatesIndexer(
  state: GrokIndexerState,
): TranscriptLineIndexer {
  return (line, info) => {
    if (info?.truncated) {
      state.lastKind = "unavailable";
      return [{ kind: "unavailable" }];
    }
    const classified = classifyGrokUpdatesLine(
      line.toString("utf8"),
      info?.terminated ?? true,
    );
    if (
      classified.status === "empty" ||
      classified.status === "hold" ||
      classified.status === "ignore"
    ) {
      return [];
    }
    if (classified.status === "unreadable") {
      state.lastKind = "unavailable";
      return [{ kind: "unavailable" }];
    }
    if (classified.status === "tool_update") {
      if (classified.toolCallId && state.tools.has(classified.toolCallId)) {
        if (
          state.lastKind === "tool_call" &&
          classified.toolCallId === state.lastToolId
        ) {
          return [{ kind: "tool_call", mergeWithPrevious: true }];
        }
        return [
          { kind: "tool_call", mergeIntoKey: classified.toolCallId },
        ];
      }
      state.lastKind = "unavailable";
      return [{ kind: "unavailable" }];
    }
    const turn = classified.turn;
    if (
      turn.kind === state.lastKind &&
      MERGEABLE_GROK_KINDS.has(turn.kind) &&
      !turn.issue
    ) {
      return [{ kind: grokIndexKind(turn.kind), mergeWithPrevious: true }];
    }
    state.lastKind = turn.kind;
    if (turn.kind === "tool_call" && classified.toolCallId) {
      state.lastToolId = classified.toolCallId;
      state.tools.set(classified.toolCallId, state.tools.size);
    }
    return [
      {
        kind: grokIndexKind(turn.kind),
        ...(turn.kind === "tool_call" && classified.toolCallId
          ? { providesContextKey: classified.toolCallId }
          : {}),
      },
    ];
  };
}

function indexGrokHistoryLine(
  line: Buffer,
  info?: TranscriptLineIndexInfo,
): TranscriptLineIndexEntry[] {
  if (info?.truncated) return [{ kind: "unavailable" }];
  const classified = classifyGrokJsonlLine(
    line.toString("utf8"),
    decodeGrokHistoryRecord,
    info?.terminated ?? true,
  );
  if (
    classified.status === "empty" ||
    classified.status === "hold" ||
    classified.status === "ignore"
  ) {
    return [];
  }
  if (classified.status === "unreadable") {
    return [{ kind: "unavailable" }];
  }
  if (classified.status === "tool_update") {
    return [{ kind: "unavailable" }];
  }
  return [{ kind: grokIndexKind(classified.turn.kind) }];
}

type SourceProbe = {
  size: number;
  mtimeMs: number;
  ino: number;
  dev: number;
  head: string;
};

function spanExceedsCap(start: number, end: number, maxLineBytes: number): boolean {
  return maxLineBytes > 0 && end - start > maxLineBytes;
}

async function readFileBytes(
  file: string,
  start: number,
  end: number,
): Promise<string> {
  const length = Math.max(0, end - start);
  if (length === 0) return "";
  const buffer = Buffer.alloc(length);
  const fh = await fsp.open(file, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fh.read(
        buffer,
        offset,
        length - offset,
        start + offset,
      );
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } finally {
    await fh.close();
  }
}

async function sourceProbe(file: string): Promise<SourceProbe> {
  const stat = await fsp.stat(file);
  const headLen = Math.min(64, Math.max(0, stat.size));
  const head = headLen ? await readFileBytes(file, 0, headLen) : "";
  return {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ino: stat.ino,
    dev: stat.dev,
    head,
  };
}

function probeChanged(left: SourceProbe, right: SourceProbe): boolean {
  return (
    left.ino !== right.ino ||
    left.dev !== right.dev ||
    left.size !== right.size ||
    left.head !== right.head
  );
}

async function classifyLastEntryKind(
  file: string,
  entry: IndexedTranscriptEntry,
): Promise<GrokHistoryTurnKind | null> {
  const raw = await readFileBytes(file, entry.start, entry.end);
  const lines = raw.split("\n").filter((line, index, all) => {
    if (index !== all.length - 1) return true;
    return line.length > 0;
  });
  const lastLine = lines[lines.length - 1] ?? "";
  const classified = classifyGrokUpdatesLine(lastLine, true);
  if (classified.status === "unreadable") return "unavailable";
  if (classified.status === "turn") return classified.turn.kind;
  if (classified.status === "tool_update") return "tool_call";
  return null;
}

function stampWindowTurns(
  parsed: GrokHistoryTurn[],
  entries: readonly IndexedTranscriptEntry[],
  start: number,
  epoch: string,
): GrokHistoryTurn[] {
  return parsed.map((turn, offset) => {
    const entry = entries[start + offset];
    const id = grokRecordId(epoch, entry?.start ?? 0);
    const media = turn.media?.map((item, index) => ({
      ...item,
      ref: item.ref ?? grokMediaRef(id, index),
    }));
    return media?.length ? { ...turn, id, media } : { ...turn, id };
  });
}

async function parseGrokIndexEntries(
  file: string,
  entries: readonly IndexedTranscriptEntry[],
  from: number,
  toInclusive: number,
  opts: {
    epoch: string;
    knownToolIds: ReadonlySet<string>;
    maxLineBytes: number;
  },
): Promise<GrokHistoryTurn[]> {
  const turns: GrokHistoryTurn[] = [];
  let spanStart = -1;
  let spanEnd = -1;
  const spanIndexes: number[] = [];

  const flush = async () => {
    if (spanStart < 0 || spanIndexes.length === 0) return;
    const extraParts: string[] = [];
    for (const index of spanIndexes) {
      for (const range of entries[index]?.extraRanges ?? []) {
        if (range.start >= spanStart && range.end <= spanEnd) continue;
        if (spanExceedsCap(range.start, range.end, opts.maxLineBytes)) continue;
        extraParts.push(await readFileBytes(file, range.start, range.end));
      }
    }
    const raw = `${await readFileBytes(file, spanStart, spanEnd)}${extraParts.join("")}`;
    const parsed = extractGrokSessionTurns(raw, file, {
      epoch: opts.epoch,
      baseOffset: spanStart,
      knownToolIds: opts.knownToolIds,
    });
    turns.push(...parsed);
    spanStart = -1;
    spanEnd = -1;
    spanIndexes.length = 0;
  };

  for (let i = from; i <= toInclusive; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (spanExceedsCap(entry.start, entry.end, opts.maxLineBytes)) {
      await flush();
      turns.push(grokUnreadableTurn());
      continue;
    }
    if (spanStart < 0) {
      spanStart = entry.start;
      spanEnd = entry.end;
      spanIndexes.push(i);
      continue;
    }
    if (entry.start <= spanEnd) {
      spanEnd = Math.max(spanEnd, entry.end);
      spanIndexes.push(i);
      continue;
    }
    await flush();
    spanStart = entry.start;
    spanEnd = entry.end;
    spanIndexes.push(i);
  }
  await flush();
  return turns;
}

async function buildGrokIndex(
  file: string,
  persistDir: string,
  maxLineBytes: number,
): Promise<TranscriptIndex> {
  const key = `${persistDir}\0${file}`;
  const pending = grokIndexInflight.get(key);
  if (pending) return pending;
  const work = buildGrokIndexOnce(file, persistDir, maxLineBytes);
  grokIndexInflight.set(key, work);
  try {
    return await work;
  } finally {
    if (grokIndexInflight.get(key) === work) grokIndexInflight.delete(key);
  }
}

async function buildGrokIndexOnce(
  file: string,
  persistDir: string | undefined,
  maxLineBytes: number,
  cache = grokHistoryIndexCache,
): Promise<TranscriptIndex> {
  const kind = grokSourceKind(file);
  const state: GrokIndexerState = {
    lastKind: null,
    lastToolId: "",
    tools: new Map(),
  };
  const indexLine: TranscriptLineIndexer =
    kind === "updates" ? createGrokUpdatesIndexer(state) : indexGrokHistoryLine;
  if (persistDir && !cache.has(file)) {
    const persisted = await loadPersistedTranscriptIndex(persistDir, file);
    if (persisted) cache.set(file, persisted);
  }
  const previous = cache.get(file);
  const index = await buildTranscriptIndex(
    file,
    cache,
    indexLine,
    persistDir,
    {
      maxLineBytes,
      onResume: async (entries) => {
        state.lastKind = null;
        state.lastToolId = "";
        state.tools.clear();
        for (let i = 0; i < entries.length; i += 1) {
          const key = entries[i]?.providesContextKey;
          if (key) state.tools.set(key, i);
        }
        const last = entries[entries.length - 1];
        if (!last) return;
        if (last.providesContextKey) {
          state.lastKind = "tool_call";
          state.lastToolId = last.providesContextKey;
          return;
        }
        if (kind === "updates") {
          state.lastKind = await classifyLastEntryKind(file, last);
        }
      },
    },
  );
  const cacheHit =
    previous &&
    previous.size === index.size &&
    previous.mtimeMs === index.mtimeMs &&
    previous.sourceEpoch &&
    previous.contentDigest;
  if (cacheHit) {
    index.sourceEpoch = previous.sourceEpoch;
    index.contentDigest = previous.contentDigest;
    return index;
  }
  const digest = await grokContentDigest(file, index);
  if (index.sourceEpoch) {
    index.contentDigest = digest;
  } else if (previous?.sourceEpoch && previous.contentDigest === digest) {
    index.sourceEpoch = previous.sourceEpoch;
    index.contentDigest = digest;
  } else {
    index.sourceEpoch = mintGrokEpoch(kind, digest);
    index.contentDigest = digest;
  }
  if (persistDir) await persistTranscriptIndex(persistDir, file, index);
  return index;
}

async function readGrokIndexedWindow(
  file: string,
  opts: GrokHistoryWindowOpts,
  persistDir: string,
): Promise<GrokHistorySlice> {
  const kind = grokSourceKind(file);
  const maxLineBytes = opts.maxLineBytes ?? GROK_MAX_LINE_BYTES;
  let index = await buildGrokIndex(file, persistDir, maxLineBytes);
  if (opts.historyFormat === 1) {
    index = await anchorTranscriptHistory(file, index,
      () => buildGrokIndexOnce(file, undefined, maxLineBytes, new Map()), opts.expectedSourceEpoch);
    retainTranscriptIndex(grokHistoryIndexCache, file, index);
    await persistTranscriptIndex(persistDir, file, index);
  }
  const finish = async (result: GrokHistorySlice): Promise<GrokHistorySlice> => {
    if (opts.historyFormat === 1) await verifyTranscriptHistoryAnchor(file, index);
    return result;
  };
  const epoch =
    index.sourceEpoch ??
    mintGrokEpoch(kind, index.contentDigest ?? index.fingerprint);
  const source: GrokSourceDescriptor = {
    kind,
    epoch,
    revision: index.size,
    path: file,
  };
  if (opts.expectedSourceEpoch && opts.expectedSourceEpoch !== epoch) {
    return {
      turns: [],
      startIndex: 0,
      total: index.entries.length,
      source,
      failure: { code: "source_changed", retryable: true },
    };
  }

  let windowOpts = {
    tailTurns: opts.tailTurns,
    tail: opts.tail,
    fromIndex: opts.fromIndex,
    limit: opts.limit,
  };
  let boundTotal = index.entries.length;
  if (typeof opts.beforeIndex === "number") {
    boundTotal = Math.max(0, Math.min(opts.beforeIndex, index.entries.length));
    const bounds = transcriptWindowBounds(boundTotal, opts, () =>
      index.userEntryIndexes.filter((entryIndex) => entryIndex < boundTotal),
    );
    windowOpts = {
      tailTurns: undefined,
      tail: undefined,
      fromIndex: bounds.start,
      limit: Math.max(0, bounds.end - bounds.start),
    };
  }
  const users = index.userEntryIndexes.filter(
    (entryIndex) => entryIndex < boundTotal,
  );
  const liveOpen =
    typeof opts.beforeIndex !== "number" &&
    windowOpts.tailTurns !== undefined &&
    windowOpts.fromIndex === undefined &&
    windowOpts.tail === undefined;
  const bounds = liveOpen
    ? openTranscriptWindowBounds(
        boundTotal,
        users,
        windowOpts.tailTurns ?? 2,
      )
    : transcriptWindowBounds(boundTotal, windowOpts, () => users);
  const start = bounds.start;
  const end = bounds.end;
  const lastUser = users.length ? users[users.length - 1] : undefined;
  const pinUser =
    liveOpen && lastUser !== undefined && lastUser < start ? lastUser : undefined;
  if (start >= end) {
    return finish({ turns: [], startIndex: start, total: index.entries.length, source });
  }

  let firstIndexedEntry = start;
  while (
    firstIndexedEntry > 0 &&
    index.entries[firstIndexedEntry - 1]?.start ===
      index.entries[firstIndexedEntry]?.start
  ) {
    firstIndexedEntry -= 1;
  }
  const requiredContextKeys = new Set<string>();
  const providedContextKeys = new Set<string>();
  for (let i = firstIndexedEntry; i < end; i += 1) {
    const entry = index.entries[i];
    if (entry?.requiresContextKey) requiredContextKeys.add(entry.requiresContextKey);
    if (entry?.providesContextKey) providedContextKeys.add(entry.providesContextKey);
  }
  for (const provided of providedContextKeys) requiredContextKeys.delete(provided);
  for (
    let i = firstIndexedEntry - 1;
    i >= 0 && requiredContextKeys.size > 0;
    i -= 1
  ) {
    const provided = index.entries[i]?.providesContextKey;
    if (!provided || !requiredContextKeys.delete(provided)) continue;
    firstIndexedEntry = i;
  }
  while (
    firstIndexedEntry > 0 &&
    index.entries[firstIndexedEntry - 1]?.start ===
      index.entries[firstIndexedEntry]?.start
  ) {
    firstIndexedEntry -= 1;
  }

  let lastIndexedEntry = end - 1;
  while (
    lastIndexedEntry + 1 < index.entries.length &&
    index.entries[lastIndexedEntry + 1]?.start === index.entries[end - 1]?.start
  ) {
    lastIndexedEntry += 1;
  }

  const knownToolIds = new Set(
    index.entries
      .map((entry) => entry.providesContextKey)
      .filter((key): key is string => Boolean(key)),
  );
  const parsed = await parseGrokIndexEntries(
    file,
    index.entries,
    firstIndexedEntry,
    lastIndexedEntry,
    {
      epoch,
      knownToolIds,
      maxLineBytes,
    },
  );
  const localStart = start - firstIndexedEntry;
  const sliced = parsed.slice(localStart, localStart + (end - start));
  const tail = stampWindowTurns(sliced, index.entries, start, epoch);
  if (pinUser === undefined) {
    return finish({ turns: tail, startIndex: start, total: index.entries.length, source });
  }
  let pinFrom = pinUser;
  let pinTo = pinUser;
  while (
    pinFrom > 0 &&
    index.entries[pinFrom - 1]?.start === index.entries[pinFrom]?.start
  ) {
    pinFrom -= 1;
  }
  while (
    pinTo + 1 < index.entries.length &&
    index.entries[pinTo + 1]?.start === index.entries[pinUser]?.start
  ) {
    pinTo += 1;
  }
  const pinParsed = await parseGrokIndexEntries(
    file,
    index.entries,
    pinFrom,
    pinTo,
    {
      epoch,
      knownToolIds,
      maxLineBytes,
    },
  );
  const pinned = stampWindowTurns(
    pinParsed.slice(pinUser - pinFrom, pinUser - pinFrom + 1),
    index.entries,
    pinUser,
    epoch,
  );
  return finish({ turns: [...pinned, ...tail], startIndex: start, total: index.entries.length, source });
}

/** Read one Grok history file's requested window. Indexes incrementally so a
 * reopen only parses new bytes plus the visible page — never the whole log. */
export async function readGrokHistoryWindow(
  file: string,
  opts: GrokHistoryWindowOpts = {},
  persistDir = defaultTranscriptIndexPersistDir(),
): Promise<GrokHistorySlice> {
  const namespaced = grokTranscriptIndexPersistDir(persistDir);
  if (opts.historyFormat === 1) {
    try { return await readGrokIndexedWindow(file, opts, namespaced); }
    catch (error) {
      if (error instanceof Error && error.message === "history_source_changed") return { turns: [], startIndex: 0, total: 0, failure: { code: "source_changed", retryable: true } };
      throw error;
    }
  }
  const before = await sourceProbe(file);
  let slice = await readGrokIndexedWindow(file, opts, namespaced);
  const after = await sourceProbe(file);
  if (probeChanged(before, after)) {
    grokHistoryIndexCache.delete(file);
    slice = await readGrokIndexedWindow(file, opts, namespaced);
    const afterRetry = await sourceProbe(file);
    if (probeChanged(after, afterRetry)) {
      return {
        turns: [],
        startIndex: 0,
        total: 0,
        source: slice.source,
        failure: { code: "source_changed", retryable: true },
      };
    }
  }
  return slice;
}

export type GrokFollowResume = {
  source: GrokSourceDescriptor;
  remainder: string;
  remainderStart: number;
  openTurn?: GrokHistoryTurn;
  lastKind: GrokHistoryTurnKind | null;
  toolTurns: Map<string, GrokHistoryTurn>;
  oversizedRanges: { start: number; end: number }[];
};

export async function grokFollowResumeContext(
  file: string,
  persistDir = defaultTranscriptIndexPersistDir(),
  offset?: number,
  maxLineBytes = GROK_MAX_LINE_BYTES,
): Promise<GrokFollowResume> {
  const namespaced = grokTranscriptIndexPersistDir(persistDir);
  const index = await buildGrokIndex(file, namespaced, maxLineBytes);
  const kind = grokSourceKind(file);
  const epoch =
    index.sourceEpoch ??
    mintGrokEpoch(kind, index.contentDigest ?? index.fingerprint);
  const source: GrokSourceDescriptor = {
    kind,
    epoch,
    revision: index.size,
    path: file,
  };
  const at = offset ?? index.size;
  const prefixEntries = index.entries.filter((entry) => entry.start < at);
  const last = prefixEntries[prefixEntries.length - 1];
  const lastRanges = last
    ? entryPhysicalRanges(last)
        .filter((range) => range.start < at)
        .map((range) => ({
          start: range.start,
          end: Math.min(range.end, at),
        }))
        .filter((range) => range.end > range.start)
    : [];
  const coveredEnd = last
    ? lastRanges.reduce((end, range) => Math.max(end, range.end), last.start)
    : 0;
  const unclampedEnd = last ? entryCoverageEnd(last) : 0;
  let remainder = "";
  let remainderStart = coveredEnd;
  let openTurn: GrokHistoryTurn | undefined;
  const firstRange = lastRanges[0];
  if (
    last &&
    firstRange &&
    !spanExceedsCap(firstRange.start, firstRange.end, maxLineBytes)
  ) {
    let raw = "";
    for (const range of lastRanges) {
      if (spanExceedsCap(range.start, range.end, maxLineBytes)) continue;
      raw += await readFileBytes(file, range.start, range.end);
    }
    const parsed = extractGrokSessionTurns(raw, file, {
      epoch,
      baseOffset: last.start,
    });
    openTurn = parsed.at(-1);
    if (openTurn && MERGEABLE_GROK_KINDS.has(openTurn.kind) && !openTurn.issue) {
      openTurn = stampWindowTurns(
        [openTurn],
        [{ start: last.start, end: coveredEnd }],
        0,
        epoch,
      )[0];
    } else {
      openTurn = undefined;
    }
    if (unclampedEnd > at && raw.length > 0 && !raw.endsWith("\n")) {
      const nl = raw.lastIndexOf("\n");
      remainder = nl < 0 ? raw : raw.slice(nl + 1);
      remainderStart =
        last.start +
        Buffer.byteLength(nl < 0 ? "" : raw.slice(0, nl + 1), "utf8");
    }
  }
  if (!last || unclampedEnd <= at) {
    remainderStart = last ? coveredEnd : 0;
    remainder =
      remainderStart < at ? await readFileBytes(file, remainderStart, at) : "";
    if (spanExceedsCap(remainderStart, at, maxLineBytes)) {
      remainder = "";
      remainderStart = at;
    }
  }
  const toolTurns = new Map<string, GrokHistoryTurn>();
  for (const entry of prefixEntries) {
    if (!entry.providesContextKey) continue;
    toolTurns.set(entry.providesContextKey, {
      kind: "tool_call",
      text: "",
      id: grokRecordId(epoch, entry.start),
    });
  }
  return {
    source,
    remainder,
    remainderStart,
    openTurn,
    lastKind: openTurn?.kind ?? null,
    toolTurns,
    oversizedRanges: index.entries.flatMap((entry) =>
      entryPhysicalRanges(entry)
        .filter((range) => spanExceedsCap(range.start, range.end, maxLineBytes))
        .map((range) => ({ start: range.start, end: range.end })),
    ),
  };
}

export async function readGrokByteRange(
  file: string,
  start: number,
  end: number,
): Promise<string> {
  return readFileBytes(file, start, end);
}
