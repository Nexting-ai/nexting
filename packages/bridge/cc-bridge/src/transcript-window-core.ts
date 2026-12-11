import { bridgeStateDir } from "./bridge-profile.js";
// Engine-neutral windowed byte-index reader for append-only jsonl transcripts.
//
// Shared by the Codex reader (codex-transcript.ts) and the Claude Code reader
// (cc-transcript-window.ts). This is a pure byte-level IO/math utility — the
// same sharing category as the wire DTO types — and carries no engine or mode
// state, so the CC/Codex mirroring rule is untouched.
//
// Mechanism: a per-file index maps every parsed entry to the byte range of the
// SOURCE LINE it was parsed from. Engines may provide a lightweight byte-level
// line indexer; otherwise the core falls back to the same parser the full reader
// uses. Either path maps one line → 0..N entry kinds, preserving absolute
// startIndex/total semantics. A windowed read then fully parses ONLY the lines
// covering the requested window.
//
// The index extends INCREMENTALLY on append (jsonl transcripts are append-only):
// a size-grown cache hit resumes scanning after the last complete line instead
// of re-parsing the whole file — the active-session hot path is O(appended
// bytes), not O(file). An in-place rewrite or truncation (size shrink, or same
// size with a bumped mtime) falls back to a full rebuild.

import { createHash, randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export type TranscriptWindowOptions = {
  fromIndex?: number;
  limit?: number;
  tail?: number;
  tailTurns?: number;
  /** Opt-in cursor evidence for independent history readers. */
  historyFormat?: 1;
  expectedSourceEpoch?: string;
};

export type TranscriptWindowResult<T> = {
  entries: T[];
  startIndex: number;
  total: number;
  notFound: boolean;
  sourceEpoch?: string;
};

/** Byte range of the source line an entry was parsed from. Multiple entries
 * from one line share the same range (expanded before slicing). */
export type IndexedTranscriptEntry = {
  start: number;
  end: number;
  /** Parser-neutral correlation metadata. A window that requires a key expands
   * backward to the indexed entry that provides it before parsing. */
  providesContextKey?: string;
  requiresContextKey?: string;
  /** Non-adjacent records that mutate this entry (Grok tool_call_update). */
  extraRanges?: { start: number; end: number }[];
};

export type TranscriptIndex = {
  size: number;
  mtimeMs: number;
  /** Offset where an incremental scan resumes: the end of the last COMPLETE
   * line. A trailing unterminated line is indexed optimistically (full-read
   * parity for torn writes) but re-parsed on the next extension. */
  scannedBytes: number;
  /** Hash of the file head + the bytes just before scannedBytes. An
   * incremental extension only trusts the cached prefix when this matches —
   * a longer file with a REWRITTEN prefix (atomic mv replace, crash-recovery
   * rewrite) would otherwise misalign every byte range and silently corrupt
   * the index forever. */
  fingerprint: string;
  entries: IndexedTranscriptEntry[];
  userEntryIndexes: number[];
  /** Opaque generation id. Copied on append, dropped on full rebuild. */
  sourceEpoch?: string;
  /** Grok reader interior sample. Copied on append with its sourceEpoch. */
  contentDigest?: string;
  /** Exact opt-in history snapshot prefix. Unlike the sampled fingerprint,
   * this is not a sample. It is verified before and after a paged read. */
  historyAnchor?: { bytes: number; sha256: string };
};

const INDEX_CHUNK_BYTES = 256 * 1024;

/** Budgets cover rebuildable indexes only, never source transcripts. A count
 * limit alone cannot bound long histories. Oversize indexes serve the current
 * request but are not retained; engines keep their caches/identities separate. */
export const TRANSCRIPT_INDEX_CACHE_MAX_FILES = 512;
export const TRANSCRIPT_INDEX_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const indexWeights = new WeakMap<TranscriptIndex, number>();

/** Conservative accounting estimate, not a promise about V8 heap layout. */
export function transcriptIndexRetainedBytes(index: TranscriptIndex): number {
  const known = indexWeights.get(index);
  if (known !== undefined) return known;
  let bytes = 256 + index.userEntryIndexes.length * 8;
  for (const entry of index.entries) {
    bytes += 96 + 2 * ((entry.providesContextKey?.length ?? 0) + (entry.requiresContextKey?.length ?? 0));
    bytes += (entry.extraRanges?.length ?? 0) * 48;
  }
  indexWeights.set(index, bytes);
  return bytes;
}

export function retainTranscriptIndex(cache: Map<string, TranscriptIndex>, file: string, index: TranscriptIndex): void {
  cache.delete(file);
  const weight = transcriptIndexRetainedBytes(index) + file.length * 2;
  if (weight > TRANSCRIPT_INDEX_CACHE_MAX_BYTES) return;
  cache.set(file, index);
  let bytes = 0;
  for (const [key, value] of cache) bytes += transcriptIndexRetainedBytes(value) + key.length * 2;
  for (const [key, value] of cache) {
    if (cache.size <= TRANSCRIPT_INDEX_CACHE_MAX_FILES && bytes <= TRANSCRIPT_INDEX_CACHE_MAX_BYTES) break;
    bytes -= transcriptIndexRetainedBytes(value) + key.length * 2;
    cache.delete(key);
  }
}
const PERSIST_VERSION = 1;

export function defaultTranscriptIndexPersistDir(): string {
  return (
    process.env.NEXTING_TRANSCRIPT_INDEX_DIR ||
    path.join(bridgeStateDir(os.homedir()), "transcript-index")
  );
}

function persistPathFor(persistDir: string, file: string): string {
  return path.join(
    persistDir,
    `${createHash("sha256").update(file).digest("hex")}.json`,
  );
}

type PersistedTranscriptIndex = TranscriptIndex & {
  version: number;
  file: string;
};

export async function loadPersistedTranscriptIndex(
  persistDir: string,
  file: string,
): Promise<TranscriptIndex | null> {
  try {
    const raw = await fsp.readFile(persistPathFor(persistDir, file), "utf8");
    const parsed = JSON.parse(raw) as PersistedTranscriptIndex;
    if (parsed?.version !== PERSIST_VERSION || parsed.file !== file) return null;
    if (
      !Array.isArray(parsed.entries) ||
      !Array.isArray(parsed.userEntryIndexes) ||
      typeof parsed.size !== "number" ||
      typeof parsed.scannedBytes !== "number" ||
      typeof parsed.fingerprint !== "string"
    ) {
      return null;
    }
    return {
      size: parsed.size,
      mtimeMs: parsed.mtimeMs,
      scannedBytes: parsed.scannedBytes,
      fingerprint: parsed.fingerprint,
      entries: parsed.entries,
      userEntryIndexes: parsed.userEntryIndexes,
      ...(typeof parsed.sourceEpoch === "string"
        ? { sourceEpoch: parsed.sourceEpoch }
        : {}),
      ...(typeof parsed.contentDigest === "string" ? { contentDigest: parsed.contentDigest } : {}),
      ...(parsed.historyAnchor && Number.isSafeInteger(parsed.historyAnchor.bytes) && parsed.historyAnchor.bytes >= 0 && /^[a-f0-9]{64}$/.test(parsed.historyAnchor.sha256)
        ? { historyAnchor: parsed.historyAnchor } : {}),
    };
  } catch {
    return null;
  }
}

export async function persistTranscriptIndex(
  persistDir: string,
  file: string,
  index: TranscriptIndex,
): Promise<void> {
  await savePersistedTranscriptIndex(persistDir, file, index);
}

async function savePersistedTranscriptIndex(
  persistDir: string,
  file: string,
  index: TranscriptIndex,
): Promise<void> {
  await fsp.mkdir(persistDir, { recursive: true });
  const target = persistPathFor(persistDir, file);
  const tmp = `${target}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const payload: PersistedTranscriptIndex = {
    version: PERSIST_VERSION,
    file,
    ...index,
  };
  await fsp.writeFile(tmp, JSON.stringify(payload));
  await fsp.rename(tmp, target);
}

export function nonnegativeInteger(
  value: number | undefined,
): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.floor(value));
}

/** The SINGLE implementation of window bounds semantics (tail / tailTurns /
 * fromIndex / limit) shared by every reader and by computeTranscriptWindow in
 * bridge.ts — parity by construction, not by test. `turnIndexes` lazily
 * supplies the ascending indexes of user-turn entries (only consulted in
 * tailTurns mode). Underflowing tailTurns pins to the FIRST user turn (or
 * `total` when there are none) — the established computeTranscriptWindow
 * contract. */
export function transcriptWindowBounds(
  total: number,
  opts: TranscriptWindowOptions,
  turnIndexes: () => number[],
): { start: number; end: number } {
  const fromIndex = nonnegativeInteger(opts.fromIndex);
  const limit = nonnegativeInteger(opts.limit);
  const tail = nonnegativeInteger(opts.tail);
  const tailTurns = nonnegativeInteger(opts.tailTurns);
  const hasFromIndex = fromIndex !== undefined;

  let start: number;
  if (tailTurns !== undefined && !hasFromIndex) {
    if (tailTurns === 0) {
      start = total;
    } else {
      const idx = turnIndexes();
      start = idx[idx.length - tailTurns] ?? idx[0] ?? total;
    }
  } else if (tail !== undefined && !hasFromIndex) {
    start = Math.max(0, total - tail);
  } else {
    start = Math.min(Math.max(0, fromIndex ?? 0), total);
  }

  const end = limit !== undefined ? Math.min(total, start + limit) : total;
  return { start, end };
}

/** Same first-paint window as iOS/Android `AgentTranscriptWindowPolicy.openWindow`. */
export function openTranscriptWindowBounds(
  total: number,
  userIndexes: number[],
  minUserTurns = 2,
  pageSize = 40,
  anchorMax = 240,
): { start: number; end: number } {
  const count = Math.max(0, total);
  if (count === 0) return { start: 0, end: 0 };
  const users = userIndexes.filter((i) => i >= 0 && i < count).sort((a, b) => a - b);
  const pageStart = Math.max(0, count - Math.max(1, pageSize));
  const turnStart =
    users.length === 0
      ? pageStart
      : users[users.length - Math.min(Math.max(1, minUserTurns), users.length)] ??
        pageStart;
  const start = Math.max(count - Math.max(1, anchorMax), Math.min(turnStart, pageStart));
  return { start, end: count };
}

const FINGERPRINT_BYTES = 64;

/** Hash the file head plus the bytes immediately before `boundary` — the two
 * regions whose stability proves a grown file is an APPEND to the file the
 * cached index was built from. Two tiny positioned reads. */
async function fingerprintFile(
  file: string,
  boundary: number,
): Promise<string> {
  const headLen = Math.min(FINGERPRINT_BYTES, Math.max(0, boundary));
  const head = Buffer.alloc(headLen);
  const tailStart = Math.max(0, boundary - FINGERPRINT_BYTES);
  const tail = Buffer.alloc(boundary - tailStart);
  const fh = await fsp.open(file, "r");
  try {
    const h = await fh.read(head, 0, head.length, 0);
    const t = await fh.read(tail, 0, tail.length, tailStart);
    return createHash("sha256")
      .update(head.subarray(0, h.bytesRead))
      .update(tail.subarray(0, t.bytesRead))
      .digest("hex");
  } finally {
    await fh.close();
  }
}

export type TranscriptLineIndexEntry = {
  kind: string;
  /** Continue the previous indexed entry (chunked Grok updates, etc.). */
  mergeWithPrevious?: boolean;
  /** Attach this line to the earlier entry that provides this key. */
  mergeIntoKey?: string;
  providesContextKey?: string;
  requiresContextKey?: string;
};

export type TranscriptLineIndexInfo = {
  terminated: boolean;
  truncated?: boolean;
};

export type TranscriptLineIndexer = (
  line: Buffer,
  info?: TranscriptLineIndexInfo,
) => readonly TranscriptLineIndexEntry[];

export type TranscriptIndexBuildOptions = {
  maxLineBytes?: number;
  onResume?: (
    entries: readonly IndexedTranscriptEntry[],
  ) => void | Promise<void>;
};

function indexParsedLine(
  parsed: readonly TranscriptLineIndexEntry[],
  start: number,
  end: number,
  entries: IndexedTranscriptEntry[],
  userEntryIndexes: number[],
): void {
  for (const entry of parsed) {
    if (entry.mergeIntoKey) {
      let found = false;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const target = entries[i];
        if (target?.providesContextKey !== entry.mergeIntoKey) continue;
        (target.extraRanges ??= []).push({ start, end });
        found = true;
        break;
      }
      if (found) continue;
    }
    if (entry.mergeWithPrevious && entries.length > 0) {
      const target = entries[entries.length - 1]!;
      (target.extraRanges ??= []).push({ start, end });
      continue;
    }
    const index = entries.length;
    entries.push({
      start,
      end,
      ...(entry.providesContextKey
        ? { providesContextKey: entry.providesContextKey }
        : {}),
      ...(entry.requiresContextKey
        ? { requiresContextKey: entry.requiresContextKey }
        : {}),
    });
    if (entry.kind === "user_text") userEntryIndexes.push(index);
  }
}

/** Build or incrementally extend the per-file index. `indexLine` maps ONE
 * source line's bytes to its entry kinds. Keeping this callback byte-based lets
 * engines skip decoding oversized lines that cannot contribute visible entries.
 * An unindexable line yields no entries, same as the full reader. */
const pendingIndexBuilds = new WeakMap<Map<string, TranscriptIndex>, Map<string, Promise<TranscriptIndex>>>();

/** Watch, cold-open and retry can request the same file concurrently. Serialize
 * per cache/file so they share the first scan, then re-stat for appended bytes.
 * Stateful indexers with resume hooks retain their caller-owned serialization. */
export async function buildTranscriptIndex(
  file: string,
  cache: Map<string, TranscriptIndex>,
  indexLine: TranscriptLineIndexer,
  persistDir?: string,
  options?: TranscriptIndexBuildOptions,
): Promise<TranscriptIndex> {
  if (options) return buildTranscriptIndexOnce(file, cache, indexLine, persistDir, options);
  let pending = pendingIndexBuilds.get(cache);
  if (!pending) { pending = new Map(); pendingIndexBuilds.set(cache, pending); }
  const previous = pending.get(file);
  const next = (async () => {
    if (previous) { try { await previous; } catch { /* This request gets its own fresh attempt. */ } }
    return buildTranscriptIndexOnce(file, cache, indexLine, persistDir);
  })();
  pending.set(file, next);
  try { return await next; }
  finally { if (pending.get(file) === next) pending.delete(file); }
}

async function buildTranscriptIndexOnce(
  file: string,
  cache: Map<string, TranscriptIndex>,
  indexLine: TranscriptLineIndexer,
  persistDir?: string,
  options?: TranscriptIndexBuildOptions,
): Promise<TranscriptIndex> {
  // Restores obey the same budget as scans, including unchanged cache hits.
  const cached = cache.get(file) ?? (persistDir
    ? await loadPersistedTranscriptIndex(persistDir, file) : null);
  const stat = await fsp.stat(file);
  const size = stat.size;
  const mtimeMs = stat.mtimeMs;
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    // Refresh recency — the eviction below is insertion-order, and a hot
    // session must not be evicted just because it was indexed long ago.
    retainTranscriptIndex(cache, file, cached);
    return cached;
  }

  let entries: IndexedTranscriptEntry[] = [];
  let userEntryIndexes: number[] = [];
  let position = 0;
  let incremental = false;
  if (
    cached &&
    cached.size < size &&
    // A grown file is only an APPEND if the cached prefix provably survived;
    // otherwise fall through to a full rebuild.
    (await fingerprintFile(file, cached.scannedBytes)) === cached.fingerprint
  ) {
    // Append-only growth: keep everything up to the last complete line and
    // resume there. Entries from the previously-unterminated tail line
    // (start >= scannedBytes) are dropped and re-parsed below.
    const resumeAt = cached.scannedBytes;
    entries = cached.entries.slice();
    let keep = entries.length;
    while (keep > 0 && (entries[keep - 1]?.start ?? 0) >= resumeAt) keep -= 1;
    entries.length = keep;
    for (const entry of entries) {
      if (!entry.extraRanges?.length) continue;
      const keptRanges = entry.extraRanges.filter((range) => range.start < resumeAt);
      if (keptRanges.length) entry.extraRanges = keptRanges;
      else delete entry.extraRanges;
    }
    userEntryIndexes = cached.userEntryIndexes.filter((i) => i < keep);
    position = resumeAt;
    incremental = true;
    await options?.onResume?.(entries);
  }

  const indexSafely = (
    line: Buffer,
    start: number,
    end: number,
    info: TranscriptLineIndexInfo,
  ) => {
    let parsed: readonly TranscriptLineIndexEntry[];
    try {
      parsed = indexLine(line, info);
    } catch {
      return; // an unindexable line yields no entries — same as the full reader
    }
    indexParsedLine(parsed, start, end, entries, userEntryIndexes);
  };

  let scannedBytes = size;
  const maxLineBytes = options?.maxLineBytes;
  const fh = await fsp.open(file, "r");
  try {
    const readBuffer = Buffer.alloc(INDEX_CHUNK_BYTES);
    let pendingParts: Buffer[] = [];
    let pendingBytes = 0;
    let oversize = false;
    let lineStart = position;

    const completeLine = (
      tail: Buffer,
      end: number,
      terminated: boolean,
    ) => {
      const truncated =
        oversize ||
        Boolean(maxLineBytes && pendingBytes + tail.length > maxLineBytes);
      const line = truncated
        ? Buffer.alloc(0)
        : pendingParts.length
          ? Buffer.concat(tail.length ? [...pendingParts, tail] : pendingParts)
          : tail;
      indexSafely(line, lineStart, end, { terminated, truncated });
      pendingParts = [];
      pendingBytes = 0;
      oversize = false;
      lineStart = end;
    };

    while (position < size) {
      const { bytesRead } = await fh.read(
        readBuffer,
        0,
        Math.min(readBuffer.length, size - position),
        position,
      );
      if (bytesRead <= 0) break;

      const chunk = readBuffer.subarray(0, bytesRead);
      let segmentStart = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 0x0a) continue; // '\n' never appears inside UTF-8 multibyte
        completeLine(chunk.subarray(segmentStart, i), position + i + 1, true);
        segmentStart = i + 1;
      }

      if (segmentStart < chunk.length) {
        const rest = chunk.subarray(segmentStart);
        if (
          oversize ||
          Boolean(maxLineBytes && pendingBytes + rest.length > maxLineBytes)
        ) {
          oversize = true;
          pendingParts = [];
          pendingBytes = 0;
        } else {
          // readBuffer is reused on the next iteration, so retain an owned copy.
          // Parts are joined only when the physical line completes: total copying
          // remains linear even when one JSONL record spans many chunks.
          pendingParts.push(Buffer.from(rest));
          pendingBytes += rest.length;
        }
      }
      position += bytesRead;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    if (pendingParts.length > 0 || oversize) {
      // Trailing unterminated line: index it (full-read parity) but mark the
      // scan boundary BEFORE it so an append re-parses the completed line.
      const unterminatedStart = lineStart;
      completeLine(Buffer.alloc(0), size, false);
      scannedBytes = unterminatedStart;
    }
  } finally {
    await fh.close();
  }

  const index: TranscriptIndex = {
    size,
    mtimeMs,
    scannedBytes,
    fingerprint: await fingerprintFile(file, scannedBytes),
    entries,
    userEntryIndexes,
    ...(incremental && cached?.sourceEpoch
      ? { sourceEpoch: cached.sourceEpoch }
      : {}),
    ...(incremental && cached?.contentDigest ? { contentDigest: cached.contentDigest } : {}),
    ...(incremental && cached?.historyAnchor ? { historyAnchor: cached.historyAnchor } : {}),
  };
  retainTranscriptIndex(cache, file, index);
  if (persistDir) {
    await savePersistedTranscriptIndex(persistDir, file, index);
  }
  return index;
}

/** Engine hook that substitutes a verified, smaller equivalent for one
 * oversized source line. It must return a line only after proving that the
 * engine's parser projects it identically, and only for the exact bytes it was
 * built from (`probe` reads the current file). Any doubt → undefined → full read. */
export type TranscriptLineReducer = {
  minLineBytes: number;
  lookup(
    file: string,
    start: number,
    end: number,
    probe: (offset: number, length: number) => Promise<Buffer>,
  ): Promise<string | undefined>;
  remember(file: string, start: number, end: number, line: Buffer): void;
};

export type TranscriptReadStats = {
  /** Bytes of source lines the window covers. */
  sourceBytes: number;
  /** Bytes actually read from disk (verified substitutions skip their lines). */
  readBytes: number;
  substitutedLines: number;
  ms: number;
};

export type TranscriptReadOptions = {
  lineReducer?: TranscriptLineReducer;
  /** Serializes reads above `bytes` so concurrent large windows do not stack. */
  heavyRead?: { bytes: number; run: <R>(task: () => Promise<R>) => Promise<R> };
  onRead?: (stats: TranscriptReadStats) => void;
};

/** One-at-a-time runner for large reads; small reads never wait on it. */
export function createSerialRunner(): <R>(task: () => Promise<R>) => Promise<R> {
  let tail: Promise<unknown> = Promise.resolve();
  return <R>(task: () => Promise<R>) => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
}

async function readTranscriptRanges(
  file: string,
  entries: readonly IndexedTranscriptEntry[],
  options: TranscriptReadOptions = {},
): Promise<string[]> {
  const started = Date.now();
  const reducer = options.lineReducer;
  // A first..last read also loads invisible context/media between visible
  // messages. Read only indexed source lines, preserving order and context.
  const ranges: Array<{ start: number; end: number }> = [];
  for (const entry of entries) {
    for (const range of [entry, ...(entry.extraRanges ?? [])]) {
      ranges.push({ start: range.start, end: range.end });
    }
  }
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const oversized = (range: { start: number; end: number }) =>
    reducer !== undefined && range.end - range.start >= reducer.minLineBytes;
  const merged: Array<{ start: number; end: number; single: boolean }> = [];
  for (const range of ranges) {
    const previous = merged.at(-1);
    if (previous && range.start === previous.start && range.end === previous.end) continue;
    if (previous && !previous.single && !oversized(range) && (range.start < previous.end ||
      (range.start === previous.end && range.end - previous.start <= INDEX_CHUNK_BYTES))) {
      previous.end = Math.max(previous.end, range.end);
    } else if (previous && range.start < previous.end) {
      // Overlap with an oversized line: keep plain byte reading.
      previous.end = Math.max(previous.end, range.end);
      previous.single = false;
    } else merged.push({ ...range, single: oversized(range) });
  }
  const fh = await fsp.open(file, "r");
  try {
    const probe = async (offset: number, length: number) => {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buffer, 0, length, offset);
      return buffer.subarray(0, bytesRead);
    };
    const substituted = new Map<number, string>();
    if (reducer) {
      for (const range of merged) {
        if (!range.single) continue;
        try {
          const line = await reducer.lookup(file, range.start, range.end, probe);
          if (line !== undefined) substituted.set(range.start, line);
        } catch {
          // A failed lookup is a cache miss.
        }
      }
    }
    let sourceBytes = 0;
    let readBytes = 0;
    for (const range of merged) {
      sourceBytes += range.end - range.start;
      if (!substituted.has(range.start)) readBytes += range.end - range.start;
    }
    const readAll = async (): Promise<string[]> => {
      const lines: string[] = [];
      for (const range of merged) {
        const { start, end } = range;
        const reduced = substituted.get(start);
        if (reduced !== undefined) {
          lines.push(reduced);
          continue;
        }
        const length = Math.max(0, end - start);
        if (length === 0) continue;
        const buffer = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
          const { bytesRead } = await fh.read(buffer, offset, length - offset, start + offset);
          if (bytesRead <= 0) break;
          offset += bytesRead;
        }
        const bytes = buffer.subarray(0, offset);
        if (range.single && reducer && offset === length) {
          // Built after this response is assembled; never on the reply path.
          setImmediate(() => {
            try { reducer.remember(file, start, end, bytes); } catch { /* cache only */ }
          });
        }
        for (const line of bytes.toString("utf8").split("\n")) {
          if (line.length) lines.push(line);
        }
      }
      return lines;
    };
    const heavy = options.heavyRead;
    const lines = heavy && readBytes >= heavy.bytes ? await heavy.run(readAll) : await readAll();
    options.onRead?.({ sourceBytes, readBytes, substitutedLines: substituted.size, ms: Date.now() - started });
    return lines;
  } finally {
    await fh.close();
  }
}

/** Read only the requested window of one transcript file: bounds from the
 * index alone → expand the slice to whole source lines → positioned read →
 * parse ONLY those lines → slice. Callers handle the notFound case (no file)
 * before calling. */
async function exactHistoryPrefix(file: string, length: number): Promise<string> {
  const fileHandle = await fsp.open(file, "r");
  const digest = createHash("sha256"); const buffer = Buffer.alloc(INDEX_CHUNK_BYTES);
  try {
    for (let offset = 0; offset < length;) {
      const { bytesRead } = await fileHandle.read(buffer, 0, Math.min(buffer.length, length - offset), offset);
      if (!bytesRead) throw new Error("history_source_changed");
      digest.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    return digest.digest("hex");
  } finally { await fileHandle.close(); }
}

/** Bind an opt-in window to exact source bytes while reusing its native indexer.
 * Latest reads rebuild before adopting the anchor; older reads keep its epoch. */
export async function anchorTranscriptHistory(
  file: string, index: TranscriptIndex, rebuild: () => Promise<TranscriptIndex>, expectedSourceEpoch?: string,
): Promise<TranscriptIndex> {
  const anchored = Boolean(index.historyAnchor && index.historyAnchor.bytes <= index.size &&
    await exactHistoryPrefix(file, index.historyAnchor.bytes) === index.historyAnchor.sha256);
  if (expectedSourceEpoch !== undefined && !anchored) throw new Error("history_source_changed");
  if (!anchored || expectedSourceEpoch === undefined) {
    const previousEpoch = anchored ? index.sourceEpoch : undefined;
    const size = index.size; const digest = await exactHistoryPrefix(file, size);
    index = await rebuild();
    if (index.size !== size || await exactHistoryPrefix(file, size) !== digest) throw new Error("history_source_changed");
    index.historyAnchor = { bytes: size, sha256: digest };
    index.sourceEpoch = previousEpoch ?? randomBytes(16).toString("hex");
  }
  index.sourceEpoch ??= randomBytes(16).toString("hex");
  if (expectedSourceEpoch !== undefined && expectedSourceEpoch !== index.sourceEpoch) throw new Error("history_source_changed");
  return index;
}
export async function verifyTranscriptHistoryAnchor(file: string, index: TranscriptIndex): Promise<void> {
  if (!index.historyAnchor || await exactHistoryPrefix(file, index.historyAnchor.bytes) !== index.historyAnchor.sha256) throw new Error("history_source_changed");
}

export async function readIndexedTranscriptWindow<T extends { kind: string }>(
  file: string,
  opts: TranscriptWindowOptions,
  cache: Map<string, TranscriptIndex>,
  parseTranscript: (lines: string[]) => T[],
  indexLine?: TranscriptLineIndexer,
  persistDir?: string,
  readOptions?: TranscriptReadOptions,
): Promise<TranscriptWindowResult<T>> {
  let index = await buildTranscriptIndex(
    file,
    cache,
    indexLine ?? ((line) => parseTranscript([line.toString("utf8")])),
    persistDir,
  );
  let source: { sourceEpoch?: string } = {};
  if (opts.historyFormat === 1) {
    index = await anchorTranscriptHistory(file, index,
      () => buildTranscriptIndex(file, new Map(), indexLine ?? ((line) => parseTranscript([line.toString("utf8")]))), opts.expectedSourceEpoch);
    retainTranscriptIndex(cache, file, index);
    if (persistDir) await persistTranscriptIndex(persistDir, file, index);
    source = { sourceEpoch: index.sourceEpoch };
  }
  const verifySource = async () => {
    if (opts.historyFormat === 1) await verifyTranscriptHistoryAnchor(file, index);
  };
  const total = index.entries.length;
  const { start, end } = transcriptWindowBounds(
    total,
    opts,
    () => index.userEntryIndexes,
  );
  if (start >= end) {
    await verifySource();
    return { entries: [], startIndex: start, total, notFound: false, ...source };
  }

  // Expand the slice to whole source lines: entries sharing a byte range came
  // from the same line and must be parsed together (then sliced locally).
  let firstIndexedEntry = start;
  while (
    firstIndexedEntry > 0 &&
    index.entries[firstIndexedEntry - 1]?.start === index.entries[start]?.start
  ) {
    firstIndexedEntry -= 1;
  }
  // Some parsers correlate records by an id that can span non-adjacent source
  // lines (CC task_result → its Task tool_use). Resolve each required key through
  // index metadata instead of guessing a fixed look-behind distance.
  const requiredContextKeys = new Set<string>();
  const providedContextKeys = new Set<string>();
  for (let i = firstIndexedEntry; i < end; i += 1) {
    const entry = index.entries[i];
    if (entry?.requiresContextKey) {
      requiredContextKeys.add(entry.requiresContextKey);
    }
    if (entry?.providesContextKey) {
      providedContextKeys.add(entry.providesContextKey);
    }
  }
  for (const provided of providedContextKeys) {
    requiredContextKeys.delete(provided);
  }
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
    lastIndexedEntry + 1 < total &&
    index.entries[lastIndexedEntry + 1]?.start === index.entries[end - 1]?.start
  ) {
    lastIndexedEntry += 1;
  }

  const parsed = parseTranscript(
    await readTranscriptRanges(file, index.entries.slice(firstIndexedEntry, lastIndexedEntry + 1), readOptions),
  );
  const localStart = start - firstIndexedEntry;
  await verifySource();
  return {
    entries: parsed.slice(localStart, localStart + (end - start)),
    startIndex: start,
    total,
    notFound: false,
    ...source,
  };
}
