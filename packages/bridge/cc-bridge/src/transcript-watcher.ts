// Tail-follows one session JSONL and emits parsed entries as
// cc_event{kind:"transcript_append"} — the push that replaces the phone's
// 1.5s full-transcript polling. Works for ALL session flavors (live pty TUI,
// attach children, local shell) because the jsonl is claude's own record.
//
// Pure tail state machine (consumeChunk) is unit-tested; chokidar + a cheap
// local stat() backstop are the IO glue.

import fsp from "node:fs/promises";
import chokidar from "chokidar";
import { parseTranscript } from "./transcript.js";
import type { TranscriptEntry } from "./types.js";
import {
  buildTranscriptIndex,
  defaultTranscriptIndexPersistDir,
  openTranscriptWindowBounds,
  readIndexedTranscriptWindow,
} from "./transcript-window-core.js";

const BACKSTOP_MS = 3000; // fs events can be dropped; stat() locally is cheap

export type TailState = { remainder: Buffer; entryIndex: number };

export function freshTailState(): TailState {
  return { remainder: Buffer.alloc(0), entryIndex: 0 };
}

/** Fold appended bytes into the tail state; complete lines → entries.
 * Byte-level remainder so a UTF-8 char split across reads never garbles. */
export function consumeChunk(
  state: TailState,
  chunk: Buffer,
  parse: (lines: string[]) => TranscriptEntry[] = parseTranscript,
): { entries: TranscriptEntry[]; startIndex: number } {
  const buf = Buffer.concat([state.remainder, chunk]);
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl === -1) {
    state.remainder = buf;
    return { entries: [], startIndex: state.entryIndex };
  }
  const complete = buf.subarray(0, lastNl).toString("utf8");
  state.remainder = Buffer.from(buf.subarray(lastNl + 1));
  const entries = parse(complete.split("\n"));
  const startIndex = state.entryIndex;
  state.entryIndex += entries.length;
  return { entries, startIndex };
}

export type TranscriptFileWatcher = {
  start: () => Promise<void>;
  poke: () => Promise<void>;
  stop: () => void;
};

/** Shared chokidar + periodic backstop lifecycle for transcript consumers that
 * own their parsing/continuity state. The ordinary TranscriptFollower keeps its
 * existing state machine; the CC subagent watcher plugs into this same IO seam. */
type TranscriptChangeWatcher = {
  on(event: "change", listener: () => void): TranscriptChangeWatcher;
  on(event: "error", listener: (error: unknown) => void): TranscriptChangeWatcher;
  off(event: "change", listener: () => void): TranscriptChangeWatcher;
  off(event: "error", listener: (error: unknown) => void): TranscriptChangeWatcher;
  close(): Promise<void> | void;
};

/** Settles on chokidar `ready` — or on `error`, `release()` (stop), or after
 * `capMs`, so a watcher that never arms cannot hang start(); the backstop
 * poll keeps running either way. */
function whenWatcherArmed(
  watcher: { once(event: string, listener: (...args: unknown[]) => void): unknown },
  capMs: number,
): { armed: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const armed = new Promise<void>((resolve) => {
    const timer = setTimeout(done, capMs);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      resolve();
    }
    release = done;
    watcher.once("ready", done);
    watcher.once("error", done);
  });
  return { armed, release };
}

function errorFromUnknown(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function createTranscriptFileWatcher(opts: {
  file: string;
  poke: () => Promise<void>;
  backstopMs?: number;
  onError?: (error: Error) => void;
  createWatcher?: (file: string) => TranscriptChangeWatcher;
}): TranscriptFileWatcher {
  let watcher: TranscriptChangeWatcher | null = null;
  let timer: NodeJS.Timeout | null = null;
  let started = false;
  let backgroundActive = false;
  let backgroundQueued = false;
  let releaseArmWait: (() => void) | null = null;
  /** Bumped per start(); a superseded start's continuation must not touch
   * the newer start's arm wait. */
  let startGeneration = 0;

  const poke = async (): Promise<void> => {
    if (!started) return;
    await opts.poke();
  };

  const reportError = (error: unknown): void => {
    try {
      opts.onError?.(errorFromUnknown(error));
    } catch {
      // Error reporting must not create a second background rejection.
    }
  };

  const drainBackgroundPokes = async (): Promise<void> => {
    await Promise.resolve();
    try {
      while (started && backgroundQueued) {
        backgroundQueued = false;
        try {
          await poke();
        } catch (error) {
          reportError(error);
        }
      }
    } finally {
      backgroundActive = false;
      if (started && backgroundQueued) backgroundPoke();
    }
  };

  const backgroundPoke = (): void => {
    if (!started) return;
    backgroundQueued = true;
    if (backgroundActive) return;
    backgroundActive = true;
    void drainBackgroundPokes();
  };

  const watcherError = (error: unknown): void => {
    reportError(error);
  };

  const closeWatcher = async (target: TranscriptChangeWatcher): Promise<void> => {
    try {
      target.off("change", backgroundPoke);
    } catch (error) {
      reportError(error);
    }
    try {
      target.off("error", watcherError);
    } catch (error) {
      reportError(error);
    }
    try {
      await target.close();
    } catch (error) {
      reportError(error);
    }
  };

  return {
    start: async () => {
      if (started) return;
      started = true;
      const backstopMs = opts.backstopMs ?? BACKSTOP_MS;
      const generation = ++startGeneration;
      let armed: Promise<void> | null = null;
      try {
        if (opts.createWatcher) {
          watcher = opts.createWatcher(opts.file);
        } else {
          // This is one exact native transcript path, never a glob. Keep
          // filename metacharacters out of chokidar's pattern compiler.
          const real = chokidar.watch(opts.file, { ignoreInitial: true, disableGlobbing: true });
          watcher = real;
          const wait = whenWatcherArmed(real, backstopMs);
          armed = wait.armed;
          releaseArmWait = wait.release;
        }
        watcher.on("error", watcherError);
        watcher.on("change", backgroundPoke);
        timer = setInterval(backgroundPoke, backstopMs);
        timer.unref?.();
      } catch (error) {
        started = false;
        if (watcher) await closeWatcher(watcher);
        watcher = null;
        throw error;
      }
      if (!armed) return;
      // chokidar raises no `change` for bytes written before its native
      // watch is armed, so those waited for the backstop poll (up to 3s on a
      // busy Mac: a just-opened session showed its latest turn late). Wait
      // for `ready`, then reconcile the gap once. Queued, not awaited: an
      // owner may still hold its own lifecycle lock around start().
      await armed;
      if (generation !== startGeneration) return;
      releaseArmWait = null;
      if (started) backgroundPoke();
    },
    poke,
    stop: () => {
      if (!started) return;
      started = false;
      backgroundQueued = false;
      releaseArmWait?.();
      releaseArmWait = null;
      if (watcher) void closeWatcher(watcher);
      watcher = null;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

export type TranscriptFollower = {
  start: () => Promise<void>;
  poke: () => Promise<void>;
  reconcileWatermark: () => Promise<number>;
  stop: () => void;
  entryCount: () => number;
};

export type TranscriptEntrySnapshot = {
  size: number;
  entryCount: number;
};

const BASELINE_CHUNK_BYTES = 256 * 1024;

/** Count parsed entries by streaming the file in chunks. Never `readFile`s the
 * whole jsonl — a 27MB Codex rollout used to pin the worker event loop so
 * phone `cc_send` could not run. Yields between chunks so inbound sends
 * interleave. */
export async function countTranscriptEntriesFromFile(
  file: string,
  parse: (lines: string[]) => TranscriptEntry[],
): Promise<TranscriptEntrySnapshot> {
  const fh = await fsp.open(file, "r");
  try {
    const st = await fh.stat();
    const buf = Buffer.alloc(
      Math.max(1, Math.min(BASELINE_CHUNK_BYTES, st.size || 1)),
    );
    let remainder = Buffer.alloc(0);
    let count = 0;
    let pos = 0;
    while (pos < st.size) {
      const { bytesRead } = await fh.read(
        buf,
        0,
        Math.min(buf.length, st.size - pos),
        pos,
      );
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const chunk = Buffer.concat([remainder, buf.subarray(0, bytesRead)]);
      const lastNl = chunk.lastIndexOf(0x0a);
      if (lastNl === -1) {
        remainder = chunk;
      } else {
        const complete = chunk.subarray(0, lastNl).toString("utf8");
        remainder = Buffer.from(chunk.subarray(lastNl + 1));
        if (complete.length > 0) count += parse(complete.split("\n")).length;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return { size: st.size, entryCount: count };
  } finally {
    await fh.close();
  }
}

export function createTranscriptFollower(opts: {
  sessionId: string;
  file: string;
  /** Returns `false` when the frame was dropped (socket not OPEN) so a
   * transcript_append can be rolled back and re-sent on the next poke; any
   * other return (true / void) is treated as delivered. */
  emit: (frame: Record<string, unknown>) => boolean | void;
  /** Line parser — claude jsonl by default; codex injects its rollout parser. */
  parse?: (lines: string[]) => TranscriptEntry[];
  /** Additional native lifecycle evidence from appended bytes only, never baseline/history. */
  nativeFrames?: (lines: string[]) => Record<string, unknown>[];
  /** Optional async post-processor, used by media hydration before cloud emit.
   * Receives the sessionId so the transform can apply per-session operations
   * (e.g. E2E media encryption keyed by session CEK). */
  transform?: (
    entries: TranscriptEntry[],
    sessionId: string,
    /** Absolute index of entries[0], so deferred media can wake its row. */
    startIndex: number,
  ) => Promise<TranscriptEntry[]>;
  /** Override the atomic file-size + entry-count snapshot. */
  countEntries?: (file: string) => Promise<TranscriptEntrySnapshot>;
  /** Parser-specific persisted index namespace, shared by HTTP and follower reads. */
  indexPersistDir?: string;
}): TranscriptFollower {
  const parse = opts.parse ?? parseTranscript;
  const transform =
    opts.transform ??
    (async (entries: TranscriptEntry[], _sessionId: string, _startIndex: number) => entries);
  let state = freshTailState();
  let offset = 0;
  let fileWatcher: TranscriptFileWatcher | null = null;
  let operationLane: Promise<void> = Promise.resolve();
  const indexCache = new Map();
  let pendingOpenWindow:
    | { startIndex: number; entries: TranscriptEntry[]; total: number }
    | null = null;

  async function emitOpenWindow(): Promise<void> {
    if (state.entryIndex <= 0) return;
    try {
      const persistDir = opts.indexPersistDir ?? defaultTranscriptIndexPersistDir();
      const indexLine = (line: Buffer) => parse([line.toString("utf8")]);
      const index = await buildTranscriptIndex(
        opts.file,
        indexCache,
        indexLine,
        persistDir,
      );
      const bounds = openTranscriptWindowBounds(
        index.entries.length,
        index.userEntryIndexes,
      );
      if (bounds.start >= bounds.end) return;
      const window = await readIndexedTranscriptWindow(
        opts.file,
        { fromIndex: bounds.start, limit: bounds.end - bounds.start },
        indexCache,
        parse,
        indexLine,
        persistDir,
      );
      if (window.notFound || window.entries.length === 0) return;
      const payload = {
        startIndex: window.startIndex,
        entries: await transform(window.entries, opts.sessionId, window.startIndex),
        total: window.total,
      };
      const sent = opts.emit({
        type: "cc_event",
        sessionId: opts.sessionId,
        kind: "transcript_append",
        payload,
      });
      pendingOpenWindow = sent === false ? payload : null;
    } catch {
      /* HTTP remains the fallback when the open window cannot be read. */
    }
  }

  const snapshotEntries = (): Promise<TranscriptEntrySnapshot> =>
    opts.countEntries
      ? opts.countEntries(opts.file)
      : countTranscriptEntriesFromFile(opts.file, parse);

  async function baseline(): Promise<void> {
    state = freshTailState();
    offset = 0;
    try {
      const snapshot = await snapshotEntries();
      state.entryIndex = snapshot.entryCount;
      offset = snapshot.size;
    } catch {
      /* unreadable → counts stay 0; next poke retries */
    }
    // A stale Codex window index can report 0 entries / 0 size on a live
    // rollout. Tail from EOF so reconnect does not replay the whole file
    // and does not miss new bytes while the index catches up.
    if (state.entryIndex === 0) {
      const st = await fsp.stat(opts.file).catch(() => null);
      if (st && st.size > offset) offset = st.size;
    }
  }

  async function pokeOnce(): Promise<boolean> {
    if (pendingOpenWindow) {
      const sent = opts.emit({
        type: "cc_event",
        sessionId: opts.sessionId,
        kind: "transcript_append",
        payload: pendingOpenWindow,
      });
      if (sent === false) return false;
      pendingOpenWindow = null;
    }
    const st = await fsp.stat(opts.file).catch(() => null);
    if (!st) return true;
    if (st.size < offset) {
      // Truncated/rewritten (e.g. compaction) — phone refetches the anchor.
      await baseline();
      opts.emit({
        type: "cc_event",
        sessionId: opts.sessionId,
        kind: "transcript_reset",
        payload: {},
      });
      return true;
    }
    if (st.size === offset) return true;
    const fh = await fsp.open(opts.file, "r");
    try {
      const len = st.size - offset;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, offset);
      // Snapshot the tail state BEFORE consuming so a dropped emit (socket
      // mid-reconnect, or closed during the transform await) can be rolled
      // back in full — offset stays put and the next poke re-reads the same
      // bytes and re-emits. Previously offset advanced before the emit, so a
      // frame lost to a closed socket was gone for good and the phone's
      // spinner spun until the ~4min re-watch reconciled (the "卡住，必须手动
      // 刷新" bug).
      const snapRemainder = state.remainder;
      const snapEntryIndex = state.entryIndex;
      const { entries, startIndex } = consumeChunk(state, buf, parse);
      let nativeFrames: Record<string, unknown>[] = [];
      if (opts.nativeFrames) {
        const nativeBytes = Buffer.concat([snapRemainder, buf]);
        const nativeEnd = nativeBytes.lastIndexOf(0x0a);
        if (nativeEnd >= 0) nativeFrames = opts.nativeFrames(nativeBytes.subarray(0, nativeEnd).toString("utf8").split("\n"));
      }
      if (entries.length > 0) {
        const transformed = await transform(entries, opts.sessionId, startIndex);
        const sent = opts.emit({
          type: "cc_event",
          sessionId: opts.sessionId,
          kind: "transcript_append",
          // `total` = authoritative jsonl entry count at emit time. The phone
          // uses it as a per-frame cursor: local count < total → it anchors
          // the gap immediately instead of waiting for the re-watch heartbeat.
          payload: {
            startIndex,
            entries: transformed,
            total: state.entryIndex,
          },
        });
        if (sent === false) {
          state.remainder = snapRemainder;
          state.entryIndex = snapEntryIndex;
          return false; // leave offset unadvanced → next poke re-reads & re-emits
        }
      }
      for (const frame of nativeFrames) {
        if (opts.emit({ ...frame, sessionId: opts.sessionId }) === false) {
          state.remainder = snapRemainder;
          state.entryIndex = snapEntryIndex;
          return false;
        }
      }
      offset = st.size;
    } finally {
      await fh.close();
    }
    return true;
  }

  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = operationLane.then(operation, operation);
    operationLane = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const poke = (): Promise<void> => serialize(async () => { await pokeOnce(); });

  const reconcileWatermark = (): Promise<number> =>
    serialize(async () => {
      // A failed emission must keep its byte cursor, including native terminal
      // evidence. The index count is not a delivery acknowledgement.
      if (!await pokeOnce()) return state.entryIndex;
      // Claude's default follower already derives its count from the exact
      // bytes consumed above. Re-streaming every Claude transcript on each
      // 30s heartbeat would turn a Codex repair into an O(file-size) shared
      // regression. Codex supplies its incremental rollout-index provider,
      // which is the only path that needs the second authoritative snapshot.
      if (!opts.countEntries) return state.entryIndex;
      const snapshot = await opts.countEntries(opts.file);
      // Counting newer bytes is not consuming them. Keep appended or partial
      // native records for the next poke instead of silently skipping evidence.
      if (snapshot.size === offset && state.remainder.length === 0 && snapshot.entryCount >= state.entryIndex) {
        state.entryIndex = snapshot.entryCount;
      }
      return state.entryIndex;
    });

  return {
    start: async () => {
      await baseline();
      await emitOpenWindow();
      const watcher = createTranscriptFileWatcher({ file: opts.file, poke });
      fileWatcher = watcher;
      await watcher.start();
      // Bytes appended between baseline() and the watcher being armed raised
      // no change event; reconcile them before reporting the watch started.
      try {
        await poke();
      } catch (error) {
        // A failed start must not leave chokidar or the backstop timer behind.
        watcher.stop();
        if (fileWatcher === watcher) fileWatcher = null;
        throw error;
      }
    },
    poke,
    reconcileWatermark,
    stop: () => {
      fileWatcher?.stop();
      fileWatcher = null;
    },
    entryCount: () => state.entryIndex,
  };
}
