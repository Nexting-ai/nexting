import { createHash } from "node:crypto";
import fs from "node:fs";
import { imageHeaderDimensions } from "../image-refs.js";
import type { PublicTranscriptMedia, TranscriptMediaUploader } from "../media-hydrator.js";
import type { TranscriptMedia } from "../types.js";
import type { CursorProtectedEvent } from "./acp-events.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type HistoryImageContent = PublicTranscriptMedia & {
  type: string;
  loading: boolean;
  failed?: boolean;
  width?: number;
  height?: number;
};
type Dimensions = { width: number; height: number };

const RESOLVED_LIMIT = 512;
const HEADER_BYTES = 64 * 1024;

function sourceIdentity(media: TranscriptMedia): string | null {
  if (media.localPath) return `path:${media.localPath}`;
  if (media.dataBase64) return `data:${createHash("sha256").update(media.dataBase64).digest("hex")}`;
  if (media.url) return `url:${media.url}`;
  return null;
}

function validDimensions(width: unknown, height: unknown): Dimensions | null {
  return Number.isSafeInteger(width) && Number.isSafeInteger(height) && Number(width) > 0 && Number(height) > 0
    ? { width: Number(width), height: Number(height) } : null;
}

/** Reads only an image header (sync, ≤64 KiB) for its pixel size. */
function headerDimensions(media: TranscriptMedia): Dimensions | null {
  const declared = validDimensions(media.width, media.height);
  if (declared) return declared;
  try {
    if (media.localPath) {
      const fd = fs.openSync(media.localPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const buffer = Buffer.alloc(HEADER_BYTES);
        const read = fs.readSync(fd, buffer, 0, HEADER_BYTES, 0);
        return imageHeaderDimensions(buffer.subarray(0, read));
      } finally {
        fs.closeSync(fd);
      }
    }
    if (media.dataBase64) {
      return imageHeaderDimensions(Buffer.from(media.dataBase64.slice(0, Math.ceil(HEADER_BYTES / 3) * 4), "base64"));
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Per-session history image state across follow ticks and window changes.
 * A block whose image was already uploaded is republished with
 * that readable content instead of a `loading:true` placeholder, an image is
 * uploaded at most once per stable block id + source, and a queued upload for
 * a block that left the published window is skipped.
 */
export class CursorHistoryMediaCache {
  readonly #resolved = new Map<string, HistoryImageContent>();
  readonly #inflight = new Map<string, Promise<HistoryImageContent>>();
  readonly #failed = new Map<string, HistoryImageContent>();
  readonly #stop = new AbortController();
  readonly #dimensions = new Map<string, Dimensions | null>();
  #windowKeys = new Set<string>();
  readonly #pageKeys = new Set<string>();

  static key(block: Record<string, unknown>, media: TranscriptMedia): string | null {
    const source = sourceIdentity(media);
    return typeof block.id === "string" && block.id && source ? JSON.stringify([block.id, source]) : null;
  }

  /** Readable or failed content already known for this block. A failure stays
   * failed across follow ticks (no spinner flip-flop) until {@link retryFailures}. */
  resolved(key: string): HistoryImageContent | undefined {
    const content = this.#resolved.get(key);
    if (content) { this.#resolved.delete(key); this.#resolved.set(key, content); }
    return content ?? this.#failed.get(key);
  }

  /** An explicit open/refresh retries thumbnails that failed before. */
  retryFailures(): void {
    this.#failed.clear();
  }

  /** Uploads outlive one window's job so a newer window can reuse them; only
   * stopping the session cancels them. */
  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  stop(): void {
    this.#stop.abort();
  }

  dimensions(key: string, media: TranscriptMedia): Dimensions | null {
    if (!this.#dimensions.has(key)) {
      this.#dimensions.set(key, headerDimensions(media));
      if (this.#dimensions.size > RESOLVED_LIMIT) this.#dimensions.delete(this.#dimensions.keys().next().value!);
    }
    return this.#dimensions.get(key) ?? null;
  }

  /** A full window (reconcile/refresh/reset) replaces the live window's keys; older pages stay wanted. */
  retainWindow(keys: Iterable<string>, reset = false): void {
    this.#windowKeys = new Set(keys);
    if (reset) this.#pageKeys.clear();
  }

  addWindowKeys(keys: Iterable<string>): void {
    for (const key of keys) this.#windowKeys.add(key);
  }

  addPageKeys(keys: Iterable<string>): void {
    for (const key of keys) this.#pageKeys.add(key);
  }

  wanted(key: string): boolean {
    return this.#windowKeys.has(key) || this.#pageKeys.has(key);
  }

  upload(key: string, start: () => Promise<HistoryImageContent>): Promise<HistoryImageContent> {
    const existing = this.#inflight.get(key);
    if (existing) return existing;
    const promise = start().then((content) => {
      if (this.#stop.signal.aborted) return content;
      if (!content.failed) {
        this.#failed.delete(key);
        this.#resolved.set(key, content);
        if (this.#resolved.size > RESOLVED_LIMIT) this.#resolved.delete(this.#resolved.keys().next().value!);
      } else {
        this.#failed.set(key, content);
        if (this.#failed.size > RESOLVED_LIMIT) this.#failed.delete(this.#failed.keys().next().value!);
      }
      return content;
    }).finally(() => {
      if (this.#inflight.get(key) === promise) this.#inflight.delete(key);
    });
    this.#inflight.set(key, promise);
    return promise;
  }
}

/** Preparation does no network work (only a bounded image-header read when a
 * cache is supplied). Publish this window before calling loadMedia; late
 * results replace a stable image block, never append a new turn. */
export function prepareCursorHistoryEvents(events: CursorProtectedEvent[], cache?: CursorHistoryMediaCache) {
  const pending: {
    event: Extract<CursorProtectedEvent, { kind: "content" }>;
    block: Record<string, unknown>;
    media: TranscriptMedia;
    key: string | null;
    dimensions: Dimensions | null;
  }[] = [];
  const keys: string[] = [];
  const safe = events.map((event): CursorProtectedEvent => {
    if (event.kind !== "content" || !isRecord(event.block)) return event;
    const block = event.block;
    const content = block.content;
    if (!isRecord(content) || content.type !== "image") return event;
    const media = content as TranscriptMedia;
    if (content.failed === true || (media.url && !media.localPath && !media.dataBase64)) return event;
    const key = cache ? CursorHistoryMediaCache.key(block, media) : null;
    if (key) keys.push(key);
    const known = key ? cache!.resolved(key) : undefined;
    // Never demote a readable image back to a spinner.
    if (known) return { ...event, block: { ...block, content: known } };
    const dimensions = key ? cache!.dimensions(key, media) : validDimensions(media.width, media.height);
    // Whitelist metadata: local filenames/paths and inline bytes stay on the Mac.
    const placeholder = { type: "image", loading: true, mimeType: media.mimeType ?? "image/jpeg", ...(dimensions ?? {}) };
    pending.push({ event, block, media, key, dimensions });
    return { ...event, block: { ...block, content: placeholder } };
  });
  return {
    events: safe,
    /** Stable media keys in this prepared set (cache-backed preparation only). */
    keys,
    async loadMedia(
      uploader: TranscriptMediaUploader,
      sessionId: string,
      signal: AbortSignal,
      onReady: (event: CursorProtectedEvent) => void,
    ): Promise<void> {
      let next = 0;
      const worker = async () => {
        while (!signal.aborted) {
          const item = pending[next++];
          if (!item) return;
          // Superseded: this block left the published window before its turn.
          if (cache && item.key && !cache.wanted(item.key)) continue;
          const start = async (): Promise<HistoryImageContent> => {
            // With a cache the upload is shared with later windows: abandoning
            // this job must not abort (and so fail) an upload a newer window awaits.
            const uploadSignal = AbortSignal.any([cache && item.key ? cache.signal : signal, AbortSignal.timeout(30_000)]);
            try {
              const media = await uploader.upload(item.media, sessionId, { signal: uploadSignal, variant: "thumbnail" });
              return { ...media, type: "image", loading: false, ...(item.dimensions ?? {}) };
            } catch {
              return { type: "image", loading: false, failed: true, ...(item.dimensions ?? {}) };
            }
          };
          const content = cache && item.key ? await cache.upload(item.key, start) : await start();
          if (signal.aborted) return;
          onReady({ ...item.event, block: { ...item.block, mediaUpdate: true, content } });
        }
      };
      await Promise.all([worker(), worker()]);
    },
  };
}

/** Contract limit for one protected history window (`history_reconcile` /
 * `history_page`), measured after media preparation. */
export const CURSOR_HISTORY_WINDOW_BYTES = 2 * 1024 * 1024;

/** Bytes this event adds to a published window array (JSON plus separator). */
export function preparedCursorHistoryEventBytes(event: CursorProtectedEvent): number {
  return Buffer.byteLength(JSON.stringify(prepareCursorHistoryEvents([event]).events[0])) + 1;
}

/** First index of the newest suffix that fits the window budget, cutting only
 * at record boundaries (`canCut`). Older records stay reachable through the
 * returned boundary's older-page cursor. When even the newest record cannot
 * fit, the read fails explicitly instead of publishing a truncated record. */
export function newestCursorHistoryCut(
  events: CursorProtectedEvent[],
  canCut: (index: number) => boolean,
  budget = CURSOR_HISTORY_WINDOW_BYTES,
): number {
  let bytes = 2;
  let cut = events.length;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    bytes += preparedCursorHistoryEventBytes(events[index]!);
    if (bytes > budget) break;
    if (index === 0 || canCut(index)) cut = index;
  }
  if (cut === 0) return 0;
  if (cut === events.length && events.length > 0) throw new Error("cursor_desktop_history_too_large");
  return cut;
}
