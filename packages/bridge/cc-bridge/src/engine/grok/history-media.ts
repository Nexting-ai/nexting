import { AsyncLocalStorage } from "node:async_hooks";
import fsp from "node:fs/promises";
import {
  hydrateTranscriptMedia,
  type MediaCacheScope,
  type TranscriptMediaUploader,
} from "../../media-hydrator.js";
import {
  GROK_MAX_LINE_BYTES,
  extractGrokSessionTurns,
  grokMediaRef,
  grokRecordId,
  readGrokHistoryWindow,
  type GrokHistoryMedia,
  type GrokHistorySlice,
  type GrokHistoryTurn,
  type GrokHistoryWindowOpts,
} from "./history.js";

export type GrokHistoryMediaRefParts = {
  epoch: string;
  startByte: number;
  sub: number;
  attachmentIndex: number;
};

export type GrokLocatedHistoryMedia = {
  media: GrokHistoryMedia;
  sourceEpoch: string;
};

export type GrokLocateMediaMiss = {
  reason: NonNullable<GrokHistoryMedia["reason"]>;
  retryable: boolean;
  filename?: string;
};

const LOCATE_READ_CAP = GROK_MAX_LINE_BYTES;
/** How long one request waits for an image before answering without it. */
export const GROK_HISTORY_HYDRATE_ITEM_TIMEOUT_MS = 8_000;
/** How long one image's upload may run in the background across requests
 * before it is abandoned and a later ask starts over. */
export const GROK_HISTORY_MEDIA_WORK_TIMEOUT_MS = 60_000;
/** Same lane count as `history-media` so legacy reads upload in parallel. */
export const GROK_HISTORY_HYDRATE_CONCURRENCY = 3;
/** Legacy (non-v2) phones get media inline with the body, and Cloud stops
 * waiting for a history reply at 12s. The body never waits longer than this
 * for images; unfinished ones keep uploading into the shared cache so the
 * next read returns them ready. */
export const GROK_HISTORY_LEGACY_MEDIA_BUDGET_MS = 5_000;

const hydrateTimeoutStore = new AsyncLocalStorage<number>();

export function runGrokHistoryHydrateTimeout<T>(timeoutMs: number, fn: () => T): T {
  return hydrateTimeoutStore.run(timeoutMs, fn);
}

function itemHydrateTimeoutMs(options?: { timeoutMs?: number }): number {
  if (
    typeof options?.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0
  ) {
    return options.timeoutMs;
  }
  const fromStore = hydrateTimeoutStore.getStore();
  if (typeof fromStore === "number" && Number.isFinite(fromStore) && fromStore > 0) {
    return fromStore;
  }
  return GROK_HISTORY_HYDRATE_ITEM_TIMEOUT_MS;
}

function abortedError(): Error {
  return Object.assign(new Error("aborted"), { code: "aborted" });
}

function errorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    return String((error as { code: unknown }).code);
  }
  return "";
}

async function jsonlStillExists(file: string): Promise<boolean> {
  try {
    await fsp.stat(file);
    return true;
  } catch {
    return false;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortedError();
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => reject(abortedError());
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
  });
}

async function withAbort<T>(
  signal: AbortSignal | undefined,
  work: Promise<T>,
): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return work;
  return Promise.race([work, waitForAbort(signal)]);
}

export function parseGrokHistoryMediaRef(
  ref: string,
): GrokHistoryMediaRefParts | null {
  if (typeof ref !== "string" || !ref) return null;
  if (
    ref.includes("/") ||
    ref.includes("\\") ||
    ref.includes("..") ||
    /file:/i.test(ref)
  ) {
    return null;
  }
  const parts = ref.split(":");
  if (parts.length < 4) return null;
  const attachmentIndex = Number(parts[parts.length - 1]);
  const sub = Number(parts[parts.length - 2]);
  const startByte = Number(parts[parts.length - 3]);
  const epoch = parts.slice(0, -3).join(":");
  if (!epoch || /[\\/]/.test(epoch)) return null;
  if (
    ![attachmentIndex, sub, startByte].every(
      (value) => Number.isInteger(value) && value >= 0,
    )
  ) {
    return null;
  }
  return { epoch, startByte, sub, attachmentIndex };
}

async function readBoundedSlice(
  file: string,
  startByte: number,
  maxBytes: number,
): Promise<string> {
  const stat = await fsp.stat(file);
  if (startByte < 0 || startByte >= stat.size) return "";
  const length = Math.min(maxBytes, stat.size - startByte);
  const buffer = Buffer.alloc(length);
  const fh = await fsp.open(file, "r");
  try {
    const { bytesRead } = await fh.read(buffer, 0, length, startByte);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

export async function locateGrokHistoryMedia(input: {
  file: string;
  sourceEpoch: string;
  ref: string;
  persistDir?: string;
  signal?: AbortSignal;
  readWindow?: (
    file: string,
    opts: GrokHistoryWindowOpts,
  ) => Promise<GrokHistorySlice>;
}): Promise<GrokLocatedHistoryMedia | { unavailable: GrokLocateMediaMiss }> {
  throwIfAborted(input.signal);
  const parsed = parseGrokHistoryMediaRef(input.ref);
  if (!parsed) {
    return {
      unavailable: { reason: "decode_failed", retryable: false },
    };
  }
  if (parsed.epoch !== input.sourceEpoch) {
    return {
      unavailable: { reason: "source_missing", retryable: true },
    };
  }
  const readWindow =
    input.readWindow ??
    ((file, opts) => readGrokHistoryWindow(file, opts, input.persistDir));
  let slice: GrokHistorySlice;
  try {
    slice = await withAbort(
      input.signal,
      readWindow(input.file, {
        expectedSourceEpoch: input.sourceEpoch,
        fromIndex: 0,
        limit: 0,
      }),
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "aborted" || code === "ABORT_ERR") throw error;
    // Index persist ENOENT is not a missing JSONL / image source.
    if (code === "ENOENT" && (await jsonlStillExists(input.file))) {
      return {
        unavailable: { reason: "transfer_failed", retryable: true },
      };
    }
    return {
      unavailable: {
        reason: code === "ENOENT" ? "source_missing" : "decode_failed",
        retryable: true,
      },
    };
  }
  throwIfAborted(input.signal);
  if (slice.failure?.code === "source_changed") {
    return {
      unavailable: { reason: "source_missing", retryable: true },
    };
  }
  if (slice.source && slice.source.epoch !== input.sourceEpoch) {
    return {
      unavailable: { reason: "source_missing", retryable: true },
    };
  }
  let raw: string;
  try {
    raw = await withAbort(
      input.signal,
      readBoundedSlice(input.file, parsed.startByte, LOCATE_READ_CAP),
    );
  } catch (error) {
    const code = errorCode(error);
    if (code === "aborted" || code === "ABORT_ERR") throw error;
    return {
      unavailable: {
        reason: code === "ENOENT" ? "source_missing" : "decode_failed",
        retryable: true,
      },
    };
  }
  throwIfAborted(input.signal);
  if (!raw) {
    return { unavailable: { reason: "source_missing", retryable: true } };
  }
  const turns = extractGrokSessionTurns(raw, input.file, {
    epoch: parsed.epoch,
    baseOffset: parsed.startByte,
  });
  const recordId = grokRecordId(parsed.epoch, parsed.startByte, parsed.sub);
  const fromRef = turns
    .flatMap((turn) => turn.media ?? [])
    .find((item) => item.ref === input.ref);
  if (fromRef) {
    return { media: fromRef, sourceEpoch: input.sourceEpoch };
  }
  const turn = turns.find((item) => item.id === recordId);
  const media = turn?.media?.[parsed.attachmentIndex];
  if (!media || (media.ref && media.ref !== input.ref)) {
    return { unavailable: { reason: "source_missing", retryable: true } };
  }
  return {
    media: {
      ...media,
      ref: media.ref ?? grokMediaRef(turn?.id ?? recordId, parsed.attachmentIndex),
    },
    sourceEpoch: input.sourceEpoch,
  };
}

function canHydrateMedia(item: GrokHistoryMedia): boolean {
  if (item.state === "ready" && (item.url || item.thumbUrl)) return false;
  if (item.reason === "unsupported") return false;
  return Boolean(
    item.source === "local_path" ||
      item.source === "data_uri" ||
      item.localPath ||
      item.dataBase64,
  );
}

function transferFailedMedia(item: GrokHistoryMedia): GrokHistoryMedia {
  return {
    ...item,
    state: "unavailable",
    reason:
      item.reason === "source_missing" || item.reason === "decode_failed"
        ? item.reason
        : "transfer_failed",
  };
}

/** Resolves when `work` settles, or with null once the caller stops waiting
 * (its own wait budget or signal). Never cancels `work`. */
function waitAtMost<T>(
  work: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    };
    const stop = () => {
      done();
      resolve(null);
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    work.then(
      (value) => {
        done();
        resolve(value);
      },
      (error) => {
        done();
        reject(error);
      },
    );
  });
}

async function hydrateGrokHistoryMediaItem(
  item: GrokHistoryMedia,
  uploader: TranscriptMediaUploader,
  sessionId: string,
  options: {
    signal?: AbortSignal;
    cacheScope?: MediaCacheScope;
    timeoutMs: number;
    workTimeoutMs: number;
  },
): Promise<GrokHistoryMedia> {
  if (options.signal?.aborted) return transferFailedMedia(item);
  // The upload has its own bound and lands in the uploader's cache. A reply
  // that stops waiting (item wait, batch wait, legacy body budget) leaves it
  // running, so an image that needs longer than one request is served ready
  // on a later ask instead of being restarted and aborted forever.
  const work = hydrateTranscriptMedia(
    [{ kind: "image", media: item }],
    uploader,
    sessionId,
    { cacheScope: options.cacheScope, uploadTimeoutMs: options.workTimeoutMs },
  );
  work.catch(() => undefined);
  try {
    const hydrated = await waitAtMost(work, options.timeoutMs, options.signal);
    if (!hydrated) return transferFailedMedia(item);
    const next = hydrated[0]?.media;
    if (next?.url || next?.thumbUrl) {
      return {
        ...item,
        ...next,
        ref: item.ref,
        state: "ready",
      };
    }
    return transferFailedMedia({
      ...item,
      ...next,
      ref: item.ref,
    });
  } catch {
    return transferFailedMedia(item);
  }
}

export async function hydrateGrokHistoryMedia(
  page: GrokHistorySlice,
  uploader: TranscriptMediaUploader,
  sessionId: string,
  options?: {
    signal?: AbortSignal;
    cacheScope?: MediaCacheScope;
    timeoutMs?: number;
    workTimeoutMs?: number;
  },
): Promise<GrokHistorySlice> {
  const timeoutMs = itemHydrateTimeoutMs(options);
  const workTimeoutMs = Math.max(
    timeoutMs,
    options?.workTimeoutMs ?? GROK_HISTORY_MEDIA_WORK_TIMEOUT_MS,
  );
  const turns: GrokHistoryTurn[] = page.turns.map((turn) =>
    turn.media ? { ...turn, media: turn.media.map((item) => ({ ...item })) } : turn,
  );
  page.turns = turns;
  const jobs: Array<{ media: GrokHistoryMedia[]; index: number }> = [];
  for (const turn of turns) {
    if (!turn.media?.length) continue;
    for (let i = 0; i < turn.media.length; i += 1) {
      const item = turn.media[i];
      if (item && canHydrateMedia(item)) jobs.push({ media: turn.media, index: i });
    }
  }
  // Each finished item lands in place, so a caller that stops waiting keeps
  // every image already resolved (see the legacy response budget).
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const job = jobs[next]!;
      next += 1;
      job.media[job.index] = await hydrateGrokHistoryMediaItem(
        job.media[job.index]!,
        uploader,
        sessionId,
        {
          signal: options?.signal,
          cacheScope: options?.cacheScope,
          timeoutMs,
          workTimeoutMs,
        },
      );
    }
  };
  const lanes = Math.min(GROK_HISTORY_HYDRATE_CONCURRENCY, jobs.length);
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  return { ...page, turns };
}
