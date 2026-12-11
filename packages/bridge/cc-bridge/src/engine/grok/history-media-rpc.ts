import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import {
  isPublicMediaFresh,
  mediaHydrationCacheKey,
  type TranscriptMediaUploader,
} from "../../media-hydrator.js";
import type { GrokHistorySlice, GrokHistoryWindowOpts } from "./history.js";
import {
  stripGrokHistoryLeaks,
  type GrokHistoryMediaV2,
} from "./history-result.js";
import {
  hydrateGrokHistoryMedia,
  locateGrokHistoryMedia,
  parseGrokHistoryMediaRef,
} from "./history-media.js";

export const GB_HISTORY_MEDIA = "gb_history_media";
export const GROK_HISTORY_MEDIA_BATCH_MAX = 8;
export const GROK_HISTORY_MEDIA_CONCURRENCY = 3;
export const GROK_HISTORY_MEDIA_ITEM_TIMEOUT_MS = 8_000;
export const GROK_HISTORY_MEDIA_BATCH_TIMEOUT_MS = 10_000;
export const GROK_HISTORY_MEDIA_RETRY_DELAYS_MS = [2_000, 5_000] as const;

export type GrokHistoryMediaRequestMsg = {
  type?: string;
  sessionId?: unknown;
  requestId?: unknown;
  sourceEpoch?: unknown;
  refs?: unknown;
};

export type GrokHistoryMediaResult = {
  requestId: string;
  sessionId: string;
  sourceEpoch: string;
  items: GrokHistoryMediaV2[];
};

export type GrokHistoryMediaHandlerDeps = {
  accountId: string;
  resolvePath: (sessionId: string) => string | null;
  readWindow: (
    file: string,
    opts: GrokHistoryWindowOpts,
  ) => Promise<GrokHistorySlice>;
  uploader: TranscriptMediaUploader;
  persistDir?: string;
  e2eEnabled?: boolean;
  cek?: Buffer | null;
  keyGeneration?: string;
  cache?: Map<string, Promise<GrokHistoryMediaV2>>;
  now?: () => number;
  delay?: (ms: number, signal?: AbortSignal) => Promise<void>;
  jitter?: (base: number) => number;
  itemTimeoutMs?: number;
  batchTimeoutMs?: number;
  retryDelaysMs?: readonly [number, number] | readonly number[];
  concurrency?: number;
};

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function refsFromMsg(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const refs: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !item) return null;
    refs.push(item);
  }
  return refs;
}

export function grokHistoryMediaKeyGeneration(
  cek: Buffer | null | undefined,
  e2eEnabled: boolean,
): string {
  if (!e2eEnabled) return "plain";
  if (!cek) return "missing";
  return createHash("sha256").update(cek).digest("hex").slice(0, 16);
}

function defaultDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error("aborted"), { code: "aborted" }));
    }
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("aborted"), { code: "aborted" }));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultJitter(base: number): number {
  if (base <= 0) return 0;
  const jitter = base * 0.2 * (Math.random() * 2 - 1);
  return Math.max(0, Math.round(base + jitter));
}

function unavailableItem(
  ref: string,
  reason: NonNullable<GrokHistoryMediaV2["reason"]>,
  retryable: boolean,
  filename?: string,
): GrokHistoryMediaV2 {
  return {
    ref,
    state: "unavailable",
    reason,
    retryable,
    ...(filename ? { filename } : {}),
  };
}

function toPublicItem(ref: string, media: GrokHistoryMediaV2): GrokHistoryMediaV2 {
  const state: GrokHistoryMediaV2["state"] =
    media.state === "ready" || media.state === "unavailable"
      ? media.state
      : media.url || media.thumbUrl
        ? "ready"
        : "unavailable";
  const out: GrokHistoryMediaV2 = { ref, state };
  if (typeof media.filename === "string") out.filename = media.filename;
  if (typeof media.mimeType === "string") out.mimeType = media.mimeType;
  if (state === "unavailable" && media.reason) out.reason = media.reason;
  if (typeof media.url === "string") out.url = media.url;
  if (typeof media.thumbUrl === "string") out.thumbUrl = media.thumbUrl;
  if (typeof media.mediaId === "string") out.mediaId = media.mediaId;
  if (typeof media.thumbMediaId === "string") out.thumbMediaId = media.thumbMediaId;
  if (typeof media.encrypted === "boolean") out.encrypted = media.encrypted;
  if (typeof media.e2eSessionId === "string") out.e2eSessionId = media.e2eSessionId;
  if (typeof media.sizeBytes === "number") out.sizeBytes = media.sizeBytes;
  if (typeof media.width === "number") out.width = media.width;
  if (typeof media.height === "number") out.height = media.height;
  if (typeof media.expiresAt === "string") out.expiresAt = media.expiresAt;
  if (state === "unavailable") {
    if (media.retryable === true || media.retryable === false) {
      out.retryable = media.retryable;
    } else if (media.reason === "unsupported") {
      out.retryable = false;
    } else {
      out.retryable =
        media.reason === "transfer_failed" ||
        media.reason === "decode_failed" ||
        media.reason === "source_missing";
    }
  }
  return stripGrokHistoryLeaks(out);
}

function canAutoRetry(item: GrokHistoryMediaV2): boolean {
  return item.state === "unavailable" && item.reason === "transfer_failed" && item.retryable === true;
}

async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      out[index] = await worker(items[index] as T, index);
    }
  };
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, () => run()));
  return out;
}

function abortedError(): Error {
  return Object.assign(new Error("aborted"), { code: "aborted" });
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

async function statLocalMedia(
  localPath: string | undefined,
  signal?: AbortSignal,
): Promise<"ok" | "missing" | "denied"> {
  throwIfAborted(signal);
  if (!localPath) return "ok";
  try {
    await withAbort(signal, fsp.stat(localPath));
    return "ok";
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code: unknown }).code)
        : "";
    if (code === "aborted" || code === "ABORT_ERR") throw error;
    if (code === "ENOENT") return "missing";
    if (code === "EACCES" || code === "EPERM") return "denied";
    return "missing";
  }
}

async function hydrateLocatedRef(input: {
  ref: string;
  sessionId: string;
  sourceEpoch: string;
  file: string;
  persistDir?: string;
  readWindow: GrokHistoryMediaHandlerDeps["readWindow"];
  uploader: TranscriptMediaUploader;
  cacheScope: Parameters<typeof mediaHydrationCacheKey>[0];
  signal?: AbortSignal;
}): Promise<GrokHistoryMediaV2> {
  if (!parseGrokHistoryMediaRef(input.ref)) {
    return unavailableItem(input.ref, "decode_failed", false);
  }
  const located = await locateGrokHistoryMedia({
    file: input.file,
    sourceEpoch: input.sourceEpoch,
    ref: input.ref,
    persistDir: input.persistDir,
    signal: input.signal,
    readWindow: input.readWindow,
  });
  if ("unavailable" in located) {
    return unavailableItem(
      input.ref,
      located.unavailable.reason,
      located.unavailable.retryable,
      located.unavailable.filename,
    );
  }
  const access = await statLocalMedia(located.media.localPath, input.signal);
  if (access === "missing" || access === "denied") {
    return unavailableItem(
      input.ref,
      "source_missing",
      true,
      located.media.filename,
    );
  }
  if (located.media.reason === "unsupported") {
    return unavailableItem(
      input.ref,
      "unsupported",
      false,
      located.media.filename,
    );
  }
  const hydrated = await hydrateGrokHistoryMedia(
    {
      turns: [
        {
          kind: "user",
          text: "",
          media: [{ ...located.media, state: "pending", ref: input.ref }],
        },
      ],
      startIndex: 0,
      total: 1,
    },
    input.uploader,
    input.sessionId,
    { signal: input.signal, cacheScope: input.cacheScope },
  );
  const next = hydrated.turns[0]?.media?.[0];
  if (!next) {
    return unavailableItem(input.ref, "transfer_failed", true, located.media.filename);
  }
  if (next.state === "ready" && (next.url || next.thumbUrl)) {
    return toPublicItem(input.ref, { ...next, ref: input.ref, state: "ready" });
  }
  return toPublicItem(
    input.ref,
    {
      ...next,
      ref: input.ref,
      state: "unavailable",
      reason: next.reason ?? "transfer_failed",
      retryable: next.reason !== "unsupported",
    },
  );
}

export async function handleGrokHistoryMediaRequest(
  msg: GrokHistoryMediaRequestMsg,
  deps: GrokHistoryMediaHandlerDeps,
): Promise<GrokHistoryMediaResult> {
  const sessionId = stringValue(msg.sessionId);
  const requestId = stringValue(msg.requestId);
  const sourceEpoch = stringValue(msg.sourceEpoch);
  const refs = refsFromMsg(msg.refs) ?? [];
  const publicRefFor = (ref: string, fallbackIndex: number): string =>
    parseGrokHistoryMediaRef(ref) ? ref : `invalid:${fallbackIndex}`;

  const finish = (items: GrokHistoryMediaV2[]): GrokHistoryMediaResult =>
    stripGrokHistoryLeaks({
      requestId,
      sessionId,
      sourceEpoch,
      items: items.map((item, index) =>
        toPublicItem(
          publicRefFor(item.ref || refs[index] || "", index),
          item,
        ),
      ),
    });

  if (refs.length > GROK_HISTORY_MEDIA_BATCH_MAX) {
    return finish(
      refs.map((ref) => unavailableItem(ref, "unsupported", false)),
    );
  }

  const file = sessionId ? deps.resolvePath(sessionId) : null;
  if (!sessionId || !file || !sourceEpoch) {
    return finish(
      refs.map((ref) =>
        unavailableItem(
          ref,
          parseGrokHistoryMediaRef(ref) ? "source_missing" : "decode_failed",
          Boolean(parseGrokHistoryMediaRef(ref)),
        ),
      ),
    );
  }

  const keyGeneration =
    deps.keyGeneration ??
    grokHistoryMediaKeyGeneration(deps.cek ?? null, deps.e2eEnabled === true);
  const cache = deps.cache ?? new Map<string, Promise<GrokHistoryMediaV2>>();
  const delay = deps.delay ?? defaultDelay;
  const jitter = deps.jitter ?? defaultJitter;
  const retryDelays = deps.retryDelaysMs ?? GROK_HISTORY_MEDIA_RETRY_DELAYS_MS;
  const itemTimeoutMs = deps.itemTimeoutMs ?? GROK_HISTORY_MEDIA_ITEM_TIMEOUT_MS;
  const batchTimeoutMs = deps.batchTimeoutMs ?? GROK_HISTORY_MEDIA_BATCH_TIMEOUT_MS;
  const concurrency = deps.concurrency ?? GROK_HISTORY_MEDIA_CONCURRENCY;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const batchDeadline = startedAt + batchTimeoutMs;

  const batch = new AbortController();
  const batchTimer = setTimeout(() => batch.abort(), batchTimeoutMs);

  const resolveOne = async (
    ref: string,
    signal: AbortSignal,
    itemDeadline: number,
  ): Promise<GrokHistoryMediaV2> => {
    const cacheScope = {
      accountId: deps.accountId,
      sessionId,
      sourceEpoch,
      ref,
      keyGeneration,
    };
    const cacheKey = mediaHydrationCacheKey(cacheScope, "item");
    const existing = cache.get(cacheKey);
    if (existing) {
      const cached = await existing;
      if (cached.state === "ready" && isPublicMediaFresh(cached, now())) {
        return toPublicItem(ref, cached);
      }
      if (cache.get(cacheKey) === existing) cache.delete(cacheKey);
    }

    let settle!: (value: GrokHistoryMediaV2) => void;
    const placeholder = new Promise<GrokHistoryMediaV2>((resolve) => {
      settle = resolve;
    });
    cache.set(cacheKey, placeholder);

    const remaining = () => Math.min(itemDeadline, batchDeadline) - now();

    const runAttempt = async (): Promise<GrokHistoryMediaV2> => {
      if (signal.aborted || remaining() <= 0) {
        return unavailableItem(ref, "transfer_failed", true);
      }
      try {
        return await hydrateLocatedRef({
          ref,
          sessionId,
          sourceEpoch,
          file,
          persistDir: deps.persistDir,
          readWindow: deps.readWindow,
          uploader: deps.uploader,
          cacheScope,
          signal,
        });
      } catch {
        return unavailableItem(ref, "transfer_failed", true);
      }
    };

    try {
      let last = await runAttempt();
      for (const base of retryDelays) {
        if (!canAutoRetry(last) || signal.aborted) break;
        const wait = jitter(base);
        if (remaining() <= wait) break;
        try {
          await delay(wait, signal);
        } catch {
          break;
        }
        if (signal.aborted || remaining() <= 0) break;
        last = await runAttempt();
      }
      if (last.state === "ready") {
        settle(last);
        return last;
      }
      if (cache.get(cacheKey) === placeholder) cache.delete(cacheKey);
      settle(last);
      return last;
    } catch {
      const failed = unavailableItem(ref, "transfer_failed", true);
      if (cache.get(cacheKey) === placeholder) cache.delete(cacheKey);
      settle(failed);
      return failed;
    }
  };

  try {
    const items = await mapPool(refs, concurrency, async (ref) => {
      const itemCtl = new AbortController();
      const onBatchAbort = () => itemCtl.abort();
      batch.signal.addEventListener("abort", onBatchAbort);
      if (batch.signal.aborted) itemCtl.abort();
      const itemDeadline = now() + itemTimeoutMs;
      const itemTimer = setTimeout(() => itemCtl.abort(), itemTimeoutMs);
      try {
        return await resolveOne(ref, itemCtl.signal, itemDeadline);
      } finally {
        clearTimeout(itemTimer);
        batch.signal.removeEventListener("abort", onBatchAbort);
      }
    });
    return finish(items);
  } finally {
    clearTimeout(batchTimer);
  }
}
