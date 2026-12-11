import { selfHostedProfileEnabled, isSelfHostedMediaUrl, profileControlFetch, selfHostedFetchUrl } from "./bridge-profile.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import type { Engine, TranscriptAttachment, TranscriptEntry, TranscriptMedia } from "./types.js";
import { sealBytes } from "./e2e/crypto.js";
import { compressImage, compressThumbnail } from "./image-compress.js";
import { admitLocalImage, LOCAL_IMAGE_MAX_BYTES } from "./local-image-policy.js";
import type { MediaUploadStore } from "./media-upload-store.js";
import { isLegacySharedMediaFile } from "./session-media-dir.js";
import {
  canonicalMediaUrl,
  createMediaResignClient,
  MediaResignUnsupportedError,
} from "./media-resign-client.js";

export {
  canonicalMediaUrl,
  MediaResignUnsupportedError,
  MEDIA_SIGN_BATCH_MAX,
  resetMediaSignSupportForTests,
} from "./media-resign-client.js";

// undici's `Agent` lets us pin TLS SNI + the Host header to the primary hostname
// while dialing a raw fallback IP, so the cert still validates. undici powers
// Node's global fetch but isn't always exposed as an importable package, so we
// load it lazily and degrade to a plain (no-SNI) attempt when it's unavailable.
let agentCtorPromise: Promise<unknown> | null = null;
async function loadAgentCtor(): Promise<
  (new (opts: unknown) => unknown) | null
> {
  if (!agentCtorPromise) {
    const spec: string = "undici";
    agentCtorPromise = import(spec)
      .then((m: { Agent?: new (opts: unknown) => unknown }) => m.Agent ?? null)
      .catch(() => null);
  }
  return (await agentCtorPromise) as (new (opts: unknown) => unknown) | null;
}

const IMAGE_EXT_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".heic": "image/heic",
  ".svg": "image/svg+xml",
};

export type PublicTranscriptMedia = Omit<
  TranscriptMedia,
  "source" | "localPath" | "dataBase64" | "sourceUrl" | "localPathOrigin"
>;

export type TranscriptMediaUploader = {
  upload: (
    media: TranscriptMedia,
    sessionId: string,
    options?: {
      signal?: AbortSignal;
      variant?: "thumbnail";
      /** A readable preview can arrive before the larger display variant. */
      onProgress?: (media: PublicTranscriptMedia) => void;
    },
  ) => Promise<PublicTranscriptMedia>;
  /** Renew the signed URLs of an object this bridge already uploaded, keeping
   * its mediaId. null: the object is gone or not this account's (re-upload).
   * Throws MediaResignUnsupportedError on an old Cloud (re-upload). */
  resign?: (
    media: PublicTranscriptMedia,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ) => Promise<PublicTranscriptMedia | null>;
  cache?: Map<string, Promise<PublicTranscriptMedia>>;
  /** Survives bridge restarts so a restart re-signs instead of re-uploading. */
  store?: MediaUploadStore;
};

export type MediaCacheScope = {
  accountId: string;
  sessionId: string;
  sourceEpoch?: string;
  ref?: string;
  keyGeneration: string;
};

export function mediaHydrationCacheKey(
  scope: MediaCacheScope,
  mediaKey: string,
): string {
  return [
    scope.accountId,
    scope.sessionId,
    scope.sourceEpoch ?? "",
    scope.ref ?? "",
    scope.keyGeneration,
    mediaKey,
  ].join("|");
}

/** Object retention (expiresAt) has not passed: the object can be re-signed. */
export function isMediaObjectAlive(
  media: PublicTranscriptMedia,
  now = Date.now(),
): boolean {
  if (!media.expiresAt) return true;
  const expires = Date.parse(media.expiresAt);
  return !Number.isFinite(expires) || expires > now;
}

export function isPublicMediaFresh(
  media: PublicTranscriptMedia,
  now = Date.now(),
): boolean {
  // Object retention (three days) and a signed GET (usually one hour) are
  // independent. Either variant can expire first; never reuse a dead link.
  if (media.expiresAt) {
    const expires = Date.parse(media.expiresAt);
    if (Number.isFinite(expires) && expires <= now) return false;
  }
  for (const value of [media.url, media.thumbUrl]) {
    if (!value) continue;
    try {
      const url = new URL(value);
      if (!url.searchParams.has("sig") || !url.searchParams.has("exp")) continue;
      const expiry = Number(url.searchParams.get("exp"));
      if (!Number.isFinite(expiry) || expiry * 1000 <= now) return false;
    } catch { /* Legacy non-URL metadata keeps its existing lifetime. */ }
  }
  return true;
}

export function isImagePath(value: string | undefined): boolean {
  if (!value) return false;
  return IMAGE_EXT_MIME[path.extname(value).toLowerCase()] != null;
}

export function mimeFromFilename(value: string | undefined): string {
  if (!value) return "application/octet-stream";
  return (
    IMAGE_EXT_MIME[path.extname(value).toLowerCase()] ??
    "application/octet-stream"
  );
}

export function filenameFromUrlOrPath(
  value: string | undefined,
): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    const last = path.basename(url.pathname);
    return last || undefined;
  } catch {
    const last = path.basename(value);
    return last || undefined;
  }
}

export function mediaFromLocalPath(localPath: string): TranscriptMedia | null {
  if (!isImagePath(localPath)) return null;
  return {
    source: "local_path",
    localPath,
    filename: path.basename(localPath),
    mimeType: mimeFromFilename(localPath),
  };
}

function localPathFromUrlish(value: string): string | null {
  if (value.startsWith("file:")) {
    try {
      return fileURLToPath(value);
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(value)) {
    return value;
  }
  return null;
}

export function mediaFromImageBlock(
  block: Record<string, unknown>,
): TranscriptMedia | null {
  const source =
    block.source && typeof block.source === "object"
      ? (block.source as Record<string, unknown>)
      : {};
  const directUrl =
    typeof block.url === "string"
      ? block.url
      : typeof source.url === "string"
        ? source.url
        : typeof block.uri === "string"
          ? block.uri
          : typeof block.image_url === "string"
            ? block.image_url
            : typeof (block.image_url as Record<string, unknown> | undefined)
                  ?.url === "string"
              ? ((block.image_url as Record<string, unknown>).url as string)
              : undefined;
  const directPath =
    typeof block.path === "string"
      ? block.path
      : typeof block.filePath === "string"
        ? block.filePath
        : typeof source.path === "string"
          ? source.path
          : typeof source.uri === "string"
            ? source.uri
            : undefined;
  const mimeType =
    typeof block.mimeType === "string"
      ? block.mimeType
      : typeof block.mime_type === "string"
        ? block.mime_type
        : typeof source.media_type === "string"
          ? source.media_type
          : typeof source.mimeType === "string"
            ? source.mimeType
            : undefined;
  const dataBase64 =
    typeof block.data === "string"
      ? block.data
      : typeof source.data === "string"
        ? source.data
        : undefined;

  if (directPath) return mediaFromLocalPath(directPath);
  if (directUrl) {
    // data: URLs must NOT be treated as remote URLs: the phone cannot render
    // a multi-hundred-KB inline URL, and filenameFromUrlOrPath() would label
    // it with the tail of the base64 payload (e.g. "2Q=="). Route them through
    // the data_uri branch so the hydrator uploads the bytes and hands the
    // phone a real public URL.
    const dataMatch = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(directUrl);
    if (dataMatch) {
      if (!dataMatch[2]) return null; // non-base64 data URL: not an image we can handle
      const inferred = mimeType ?? dataMatch[1] ?? "image/png";
      const ext = inferred.split("/")[1]?.replace("jpeg", "jpg") || "png";
      return {
        source: "data_uri",
        dataBase64: dataMatch[3],
        filename: `image.${ext}`,
        mimeType: inferred,
      };
    }
    if (directUrl.startsWith("file:")) {
      const filePath = localPathFromUrlish(directUrl);
      if (filePath) return mediaFromLocalPath(filePath);
      return null;
    }
    const localPath = localPathFromUrlish(directUrl);
    if (localPath) return mediaFromLocalPath(localPath);
    return {
      source: "remote_url",
      url: directUrl,
      filename: filenameFromUrlOrPath(directUrl),
      mimeType: mimeType ?? mimeFromFilename(directUrl),
    };
  }
  if (dataBase64) {
    const inferred = mimeType ?? "image/png";
    const ext = inferred.split("/")[1]?.replace("jpeg", "jpg") || "png";
    return {
      source: "data_uri",
      dataBase64,
      filename: `image.${ext}`,
      mimeType: inferred,
    };
  }
  return null;
}

function publicMedia(media: TranscriptMedia): PublicTranscriptMedia {
  const {
    source: _source,
    localPath: _localPath,
    dataBase64: _dataBase64,
    sourceUrl: _sourceUrl,
    localPathOrigin: _localPathOrigin,
    ...pub
  } = media;
  return pub;
}

async function cacheKey(media: TranscriptMedia): Promise<string | null> {
  if (media.source !== "local_path" || !media.localPath) return null;
  const st = await fsp.stat(media.localPath).catch(() => null);
  if (!st) return `missing:${media.localPath}`;
  return `local:${media.localPath}:${st.size}:${st.mtimeMs}`;
}

// The upload cache owns lifetime/scope. This weak projection lets a history
// read use an available preview without waiting on the larger image transfer.
const availableMediaUploads = new WeakMap<
  Promise<PublicTranscriptMedia>,
  PublicTranscriptMedia
>();
const completedMediaUploadAt = new WeakMap<Promise<PublicTranscriptMedia>, number>();
const incompleteMediaUploadAt = new WeakMap<Promise<PublicTranscriptMedia>, number>();
const mediaReadyListeners = new WeakMap<
  Promise<PublicTranscriptMedia>,
  Map<number, (entryIndex: number) => void>
>();

async function insidePhoneAttachmentDirs(
  file: string | undefined,
  dirs: readonly string[],
  legacyRoot?: string,
): Promise<boolean> {
  if (!file || !path.isAbsolute(file)) return false;
  const real = await fsp.realpath(file).catch(() => null);
  if (!real || !(await fsp.stat(real).then((st) => st.isFile(), () => false))) return false;
  if (legacyRoot && isLegacySharedMediaFile(real, legacyRoot)) return true;
  for (const dir of dirs) {
    const root = await fsp.realpath(dir).catch(() => null);
    if (root && real.startsWith(root + path.sep)) return true;
  }
  return false;
}

export async function hydrateTranscriptMedia(
  entries: TranscriptEntry[],
  uploader: TranscriptMediaUploader,
  sessionId: string,
  options?: {
    signal?: AbortSignal;
    cacheScope?: MediaCacheScope;
    /** History can return the same image entry as safe metadata while it loads. */
    waitForUploads?: boolean;
    /** Bounds background work so a hung upload can be retried by a later read. */
    uploadTimeoutMs?: number;
    /** A full cache leaves a safe placeholder until a later read has room. */
    maxCacheEntries?: number;
    /** Each newly available variant wakes its original image position. */
    onUploadReady?: (entryIndex: number) => void;
    startIndex?: number;
    /** The session's own private media dirs: the only place a phone
     * attachment on a user message (`media.attachments`) may upload from. */
    phoneAttachmentDirs?: () => string[];
    /** Shared root older bridges localized phone images into before
     * per-session dirs; its own-named files within retention stay readable. */
    legacyPhoneAttachmentRoot?: string;
    /** "defer": an image a tool read mid-turn (Claude Code `Read` of a
     * screenshot, an MCP capture — an `image` entry with `toolUseId`) is not
     * uploaded; it ships as metadata, or a link already uploaded, until the
     * phone asks for that one row. User and Agent-linked images always load. */
    toolImages?: "load" | "defer";
  },
): Promise<TranscriptEntry[]> {
  const cache =
    uploader.cache ?? new Map<string, Promise<PublicTranscriptMedia>>();
  // Only scoped keys (account, session, encryption generation) may outlive
  // this process; an unscoped key would leak results across sessions.
  const store = options?.cacheScope ? uploader.store : undefined;
  const signal = options?.signal;
  const seed = (key: string, media: PublicTranscriptMedia) => {
    const done = Promise.resolve(media);
    availableMediaUploads.set(done, media);
    completedMediaUploadAt.set(done, Date.now());
    cache.set(key, done);
  };
  const subscribe = (pending: Promise<PublicTranscriptMedia>, entryIndex: number) => {
    if (!options?.onUploadReady) return;
    const listeners = mediaReadyListeners.get(pending) ?? new Map();
    // Repeated reads replace the same position's old socket callback. Distinct
    // appearances of one image each receive their own in-place update.
    listeners.set((options.startIndex ?? 0) + entryIndex, options.onUploadReady);
    mediaReadyListeners.set(pending, listeners);
  };

  const hydrateOne = async (
    media: TranscriptMedia,
    entryIndex: number,
    deferUpload = false,
  ): Promise<PublicTranscriptMedia> => {
    if (media.source !== "local_path" && media.source !== "data_uri") {
      return publicMedia(media);
    }
    if (signal?.aborted) return publicMedia(media);
    if (media.source === "local_path" && media.localPathOrigin === "mention") {
      // A path the Agent shows in its answer uploads from anywhere except
      // another session's phone-media dir, and only if it really is an image.
      const admitted = await admitLocalImage(media, { sessionId });
      if (!admitted.ok) return publicMedia(media);
    }
    const inner =
      (await cacheKey(media)) ??
      `data:${media.mimeType}:${createHash("sha256").update(media.dataBase64 ?? "").digest("hex")}`;
    if (signal?.aborted) return publicMedia(media);
    const key = options?.cacheScope
      ? mediaHydrationCacheKey(options.cacheScope, inner)
      : inner;

    // An uploaded object whose signed links went stale is re-signed by its
    // canonical key (same mediaId, no new media_files row). Only an object
    // that is gone is uploaded again.
    let stale: PublicTranscriptMedia | undefined;
    const keepStale = (record: PublicTranscriptMedia | undefined) => {
      if (record?.mediaId && record.url && isMediaObjectAlive(record)) stale = record;
    };

    const reuse = async (
      pending: Promise<PublicTranscriptMedia>,
    ): Promise<PublicTranscriptMedia | null> => {
      const cached = incompleteMediaUploadAt.has(pending)
        ? availableMediaUploads.get(pending)!
        : await pending;
      if ((cached.url || cached.thumbUrl) && isPublicMediaFresh(cached)) {
        if (cache.get(key) === pending) { cache.delete(key); cache.set(key, pending); }
        return cached;
      }
      // Awaited: this is the final result, never a thumbnail-only preview.
      if (!incompleteMediaUploadAt.has(pending)) keepStale(cached);
      if (cache.get(key) === pending) cache.delete(key);
      return null;
    };

    let fallback: PublicTranscriptMedia | undefined;
    if (!cache.has(key) && store) {
      const stored = store.get(key);
      if (stored && (stored.url || stored.thumbUrl) && isPublicMediaFresh(stored)) seed(key, stored);
      else if (stored) {
        keepStale(stored);
        if (!stale) store.delete(key);
      }
    }
    let existing = cache.get(key);
    if (deferUpload) {
      // Not requested: reuse a link a previous request produced, start nothing.
      const ready = existing ? availableMediaUploads.get(existing) : undefined;
      return ready && (ready.url || ready.thumbUrl) && isPublicMediaFresh(ready)
        ? ready
        : publicMedia(media);
    }
    if (existing) {
      const retryAt = incompleteMediaUploadAt.get(existing);
      if (retryAt !== undefined && Date.now() - retryAt >= (options?.uploadTimeoutMs ?? 30_000)) {
        const preview = availableMediaUploads.get(existing);
        if (preview && isPublicMediaFresh(preview)) fallback = preview;
        cache.delete(key);
        existing = undefined;
      }
    }
    if (existing) {
      if (options?.waitForUploads === false) {
        const ready = availableMediaUploads.get(existing);
        if (!ready) {
          subscribe(existing, entryIndex);
          return publicMedia(media);
        }
        if ((ready.url || ready.thumbUrl) && isPublicMediaFresh(ready)) {
          if (!completedMediaUploadAt.has(existing)) subscribe(existing, entryIndex);
          cache.delete(key);
          cache.set(key, existing);
          return ready;
        }
        if (completedMediaUploadAt.has(existing) && !incompleteMediaUploadAt.has(existing)) keepStale(ready);
        if (cache.get(key) === existing) cache.delete(key);
      } else {
        const reused = await reuse(existing);
        if (reused) return reused;
      }
    }

    if (options?.maxCacheEntries !== undefined) {
      // Retain new results for one upload budget so media_ready can reread the
      // same URL. Older successes are LRU-evictable, even with no URL expiry.
      // Pending uploads are bounded by uploadTimeoutMs, never evicted/replayed.
      for (const [cachedKey, pending] of cache) {
        const ready = availableMediaUploads.get(pending);
        if (ready && (!(ready.url || ready.thumbUrl) || !isPublicMediaFresh(ready))) {
          cache.delete(cachedKey);
        }
      }
      for (const [cachedKey, pending] of cache) {
        if (cache.size < options.maxCacheEntries) break;
        const completedAt = completedMediaUploadAt.get(pending);
        if (completedAt !== undefined && Date.now() - completedAt >= (options.uploadTimeoutMs ?? 30_000)) {
          cache.delete(cachedKey);
        }
      }
      if (cache.size >= options.maxCacheEntries) return publicMedia(media);
    }

    // On upload failure, degrade to public metadata (no bytes) for THIS
    // entry only — NEVER let one failed upload reject the whole hydration,
    // which would make the bridge ship raw base64/localPath inline. A
    // session full of inline images is tens of MB; sent whole it blows the
    // transcript request timeout and the phone hangs on "reading…" forever.
    // Do not cache that degraded result as a successful Promise: a later
    // attempt must be able to retry. A usable preview survives display failure.
    const controller = options?.uploadTimeoutMs !== undefined
      ? new AbortController()
      : undefined;
    const uploadSignal = controller
      ? (signal ? AbortSignal.any([signal, controller.signal]) : controller.signal)
      : signal;
    const timeout = controller
      ? setTimeout(() => controller.abort(), options!.uploadTimeoutMs)
      : undefined;
    timeout?.unref();
    const inflight: { promise?: Promise<PublicTranscriptMedia> } = {};
    const notifyReady = () => {
      for (const [index, notify] of mediaReadyListeners.get(inflight.promise!) ?? []) {
        try { notify(index); }
        catch { /* A later read still consumes the available preview. */ }
      }
    };
    const fail = (): PublicTranscriptMedia => {
      mediaReadyListeners.delete(inflight.promise!);
      const preview = availableMediaUploads.get(inflight.promise!);
      if (preview && (preview.url || preview.thumbUrl) && isPublicMediaFresh(preview)) {
        // Keep a readable thumbnail when the display upload fails. A later
        // read after the upload budget retries, retaining this preview meanwhile.
        completedMediaUploadAt.set(inflight.promise!, Date.now());
        incompleteMediaUploadAt.set(inflight.promise!, Date.now());
        return preview;
      }
      if (cache.get(key) === inflight.promise) cache.delete(key);
      return publicMedia(media);
    };
    const renewable = stale;
    const renew = async (): Promise<PublicTranscriptMedia | null> => {
      if (!renewable || !uploader.resign) return null;
      try {
        return await uploader.resign(renewable, sessionId, { signal: uploadSignal });
      } catch (err) {
        // Old Cloud: keep today's behaviour. Any other failure is transient and
        // must not mint a duplicate object; a later read retries the re-sign.
        if (err instanceof MediaResignUnsupportedError) return null;
        throw err;
      }
    };
    const upload = () => uploader.upload(media, sessionId, {
      signal: uploadSignal,
      onProgress: (partial) => {
        if (uploadSignal?.aborted || cache.get(key) !== inflight.promise) return;
        const preview = publicMedia(partial);
        if (!(preview.url || preview.thumbUrl) || !isPublicMediaFresh(preview)) return;
        availableMediaUploads.set(inflight.promise!, preview);
        notifyReady();
      },
    });
    inflight.promise = Promise.resolve().then(
      () => renewable && uploader.resign
        ? renew().then((renewed) => renewed ?? upload())
        : upload(),
    ).then(
      (ok) => {
        if (uploadSignal?.aborted) {
          return fail();
        }
        availableMediaUploads.set(inflight.promise!, ok);
        completedMediaUploadAt.set(inflight.promise!, Date.now());
        if ((ok.url || ok.thumbUrl) && isPublicMediaFresh(ok)) {
          notifyReady();
        }
        mediaReadyListeners.delete(inflight.promise!);
        if (!isPublicMediaFresh(ok) && cache.get(key) === inflight.promise) {
          cache.delete(key);
        }
        if (cache.get(key) === inflight.promise && ok.mediaId && ok.url) store?.set(key, ok);
        return ok;
      },
      fail,
    ).finally(() => {
      if (timeout) clearTimeout(timeout);
    });
    cache.set(key, inflight.promise);
    if (fallback) availableMediaUploads.set(inflight.promise, fallback);
    subscribe(inflight.promise, entryIndex);
    const drop = () => {
      fail();
    };
    uploadSignal?.addEventListener("abort", drop, { once: true });
    if (options?.waitForUploads === false) return fallback ?? publicMedia(media);
    if (!uploadSignal) return inflight.promise;
    return Promise.race([
      inflight.promise,
      new Promise<PublicTranscriptMedia>((resolve) => {
        const finish = () => {
          resolve(fail());
        };
        if (uploadSignal.aborted) {
          finish();
          return;
        }
        uploadSignal.addEventListener("abort", finish, { once: true });
      }),
    ]);
  };

  const out: TranscriptEntry[] = [];
  for (const [entryIndex, entry] of entries.entries()) {
    if (entry.kind === "user_text" && entry.media?.attachments) {
      // Phone attachments carried on the user's own message: images upload
      // like any transcript image and wake this same row; files keep their
      // name only. No local path or source field ever leaves the computer.
      const attachments: TranscriptAttachment[] = [];
      for (const attachment of entry.media.attachments) {
        if (attachment.kind === "file") {
          attachments.push({
            kind: "file",
            ...(attachment.filename ? { filename: attachment.filename } : {}),
            ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
          });
          continue;
        }
        // A local image uploads only from this session's own private media
        // dir; a removed file, or one in another
        // session's dir, is unavailable rather than published.
        if (attachment.source === "local_path" &&
            !(await insidePhoneAttachmentDirs(
              attachment.localPath,
              options?.phoneAttachmentDirs?.() ?? [],
              options?.legacyPhoneAttachmentRoot,
            ))) {
          attachments.push({ ...publicMedia(attachment), kind: "image", state: "unavailable" });
          continue;
        }
        attachments.push({ ...(await hydrateOne(attachment, entryIndex)), kind: "image" });
      }
      out.push({ ...entry, media: { ...entry.media, attachments } });
      continue;
    }
    if (entry.kind !== "image" || !entry.media) {
      out.push(entry);
      continue;
    }
    // Ownership belongs to this transcript occurrence, not the shared upload
    // cache: the same bytes can appear in both a user and an assistant message.
    const { sourceRole, ...sourceMedia } = entry.media;
    const hydrated = await hydrateOne(
      sourceMedia, entryIndex, options?.toolImages === "defer" && !!entry.toolUseId);
    // Uploads re-encode bytes; the source's pixel size still drives layout.
    const { width, height } = entry.media;
    out.push({ ...entry, media: {
      ...hydrated,
      ...(width && height ? { width, height } : {}),
      ...(sourceRole === "user" ? { sourceRole } : {}),
    } });
  }
  return out;
}

export type MediaUploadEngine = Engine | "cursor" | "grok";

export function mediaUploadUrlForBridge(
  bridgeUrl: string,
  engine: MediaUploadEngine,
): string {
  const url = new URL(bridgeUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname =
    engine === "codex"
      ? "/api/v1/codex/media/upload"
      : engine === "cursor"
        ? "/api/v1/cursor/media/upload"
        : engine === "grok"
          ? "/api/v1/grok/media/upload"
          : "/api/v1/cc/media/upload";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function mediaSignUrlForBridge(
  bridgeUrl: string,
  engine: MediaUploadEngine,
): string {
  return mediaUploadUrlForBridge(bridgeUrl, engine).replace(/\/media\/upload$/, "/media/sign");
}

export function createBridgeMediaUploader(opts: {
  bridgeUrl: string;
  token: string;
  engine: MediaUploadEngine;
  fetchImpl?: typeof fetch;
  /** Runtime-owned upload results may outlive an operation's captured fetch. */
  cache?: Map<string, Promise<PublicTranscriptMedia>>;
  /** When provided and e2eEnabled is true, media bytes are encrypted with the
   * session CEK before upload and `encrypted:true` is set on the metadata. */
  e2eEnabled?: boolean;
  /** Returns the AES-256-GCM CEK for the given session, or null if none exists.
   * Called only when e2eEnabled is true. */
  cekProvider?: (sessionId: string) => Buffer | null;
  /** Ordered IPv4 fallbacks for the PRIMARY upload host — the SAME list the WS
   * dial-chain uses. When the primary CF hostname `fetch failed`s (the dominant
   * China outage), each IP is retried with SNI+Host pinned to the hostname so
   * TLS still validates. */
  fallbackIps?: string[];
  /** Durable upload-result index (see media-upload-store.ts). */
  store?: MediaUploadStore;
}): TranscriptMediaUploader {
  const uploadUrl = mediaUploadUrlForBridge(opts.bridgeUrl, opts.engine);
  const signUrl = mediaSignUrlForBridge(opts.bridgeUrl, opts.engine);
  const fetchImpl = profileControlFetch(opts.fetchImpl ?? fetch);
  const cache = opts.cache ?? new Map<string, Promise<PublicTranscriptMedia>>();

  const primary = new URL(uploadUrl);
  const primaryHost = primary.host;

  // Primary hostname first, then each fallback IP with SNI + Host pinned.
  const dialTargets = async (target: string) => {
    const targets: { url: string; dispatcher?: unknown }[] = [{ url: target }];
    for (const ip of opts.fallbackIps ?? []) {
      if (!ip) continue;
      const u = new URL(target);
      u.host = ip;
      const AgentCtor = await loadAgentCtor();
      targets.push({
        url: u.toString(),
        dispatcher: AgentCtor
          ? new AgentCtor({ connect: { servername: primary.hostname } })
          : undefined,
      });
    }
    return targets;
  };

  // The shared re-sign client: batches, canonical identity, 404/405 back-off.
  const resignClient = createMediaResignClient({
    signUrl,
    token: opts.token,
    fetchImpl,
    dialTargets,
    hostHeader: primaryHost,
  });
  const resign: NonNullable<TranscriptMediaUploader["resign"]> = async (media, _sessionId, options) => {
    if (options?.signal?.aborted) {
      throw Object.assign(new Error("aborted"), { code: "aborted" });
    }
    return resignClient.resign(media);
  };

  type UploadJson = {
    id: string;
    url: string;
    filename: string;
    mimeType: string;
    size: number;
    degraded: boolean;
    expiresAt?: string;
  };

  return {
    cache,
    resign,
    ...(opts.store ? { store: opts.store } : {}),
    upload: async (media, sessionId, options) => {
      if (options?.signal?.aborted) {
        throw Object.assign(new Error("aborted"), { code: "aborted" });
      }
      const filename = media.filename ?? "image";
      let mimeType = media.mimeType ?? mimeFromFilename(filename);
      let bytes: Buffer;
      if (media.source === "local_path" && media.localPath) {
        // Every local upload must be a regular image file within the upload
        // limit (symlinks resolved). Text mentions were root-checked by the
        // hydrator, which knows the session's workspace.
        const admitted = await admitLocalImage({ localPath: media.localPath });
        if (!admitted.ok) {
          throw Object.assign(new Error(`local image refused: ${admitted.reason}`), { code: admitted.reason });
        }
        mimeType = admitted.mimeType;
        bytes = await fsp.readFile(admitted.realPath);
      } else if (media.source === "data_uri" && media.dataBase64) {
        if (media.dataBase64.length > Math.ceil((LOCAL_IMAGE_MAX_BYTES * 4) / 3) + 4) {
          throw Object.assign(new Error("inline image too large"), { code: "too_large" });
        }
        bytes = Buffer.from(media.dataBase64, "base64");
      } else {
        throw new Error("unsupported media source");
      }
      if (options?.signal?.aborted) {
        throw Object.assign(new Error("aborted"), { code: "aborted" });
      }

      // E2E: when enabled, seal every variant with the session CEK before
      // upload. A missing CEK is a protected-delivery failure, never permission
      // to fall back to the legacy plaintext media path.
      const cek =
        opts.e2eEnabled && opts.cekProvider
          ? opts.cekProvider(sessionId)
          : null;
      if (opts.e2eEnabled && !cek) {
        throw new Error("E2E media key unavailable");
      }
      const encrypted = cek != null;

      // Build the dial targets once per upload: primary CF hostname first, then
      // each fallback IP with SNI+Host pinned to the hostname (mirrors the WS
      // dial-chain in bridge.ts so a CN `fetch failed` on the primary recovers).
      const postBytes = async (
        buf: Buffer,
        mime: string,
        name: string,
      ): Promise<UploadJson> => {
        const outBytes = cek
          ? sealBytes(buf, cek, `${sessionId}|0|media`)
          : buf;
        const targets = await dialTargets(uploadUrl);
        let lastErr: unknown;
        for (const t of targets) {
          if (options?.signal?.aborted) {
            throw Object.assign(new Error("aborted"), { code: "aborted" });
          }
          try {
            const form = new FormData();
            const ab = outBytes.buffer.slice(
              outBytes.byteOffset,
              outBytes.byteOffset + outBytes.byteLength,
            ) as ArrayBuffer;
            form.append("file", new Blob([ab], { type: mime }), name);
            const res = await fetchImpl(t.url, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${opts.token}`,
                Host: primaryHost,
              },
              body: form,
              ...(options?.signal ? { signal: options.signal } : {}),
              ...(t.dispatcher ? { dispatcher: t.dispatcher } : {}),
            } as Parameters<typeof fetchImpl>[1]);
            if (!res.ok) {
              const body = await res.text().catch(() => "");
              lastErr = new Error(
                `media upload failed (${res.status}): ${body}`,
              );
              continue;
            }
            const json = (await res.json()) as Omit<UploadJson, "expiresAt"> & { expiresAt?: string | number };
            // Self-hosted relays before 2026-12 answered epoch milliseconds;
            // the lifetime checks and the phones read ISO time.
            return { ...json, expiresAt: typeof json.expiresAt === "number" ? new Date(json.expiresAt).toISOString() : json.expiresAt };
          } catch (e) {
            lastErr = e;
          }
        }
        throw lastErr ?? new Error("media upload failed");
      };

      // Cursor history needs only its inline thumbnail. Never fall back to the
      // original on resize failure, and do not create/upload a display variant.
      if (options?.variant === "thumbnail") {
        const thumb = await compressThumbnail(bytes, { signal: options.signal });
        if (!thumb) throw new Error("thumbnail_unavailable");
        const json = await postBytes(thumb.bytes, "image/jpeg", "thumbnail.jpg");
        return {
          mediaId: json.id, thumbMediaId: json.id,
          url: json.url, thumbUrl: json.url,
          mimeType: "image/jpeg", sizeBytes: json.size,
          expiresAt: json.expiresAt,
          ...(encrypted ? { encrypted: true, e2eSessionId: sessionId } : {}),
        };
      }

      // Compress + thumbnail images before upload so the transcript never ships
      // multi-MB originals. The thumb is a separate uploaded asset; the client
      // shows it inline and taps to load the display image. Non-images, or any
      // sips failure, fall through to uploading the original bytes unchanged.
      let displayBytes = bytes;
      let displayMime = mimeType;
      let displayName = filename;
      let thumbResult: { url: string; id: string } | null = null;
      if ((mimeType ?? "").startsWith("image/")) {
        const compressed = await compressImage(bytes, mimeType, { signal: options?.signal });
        if (compressed) {
          displayBytes = compressed.display.bytes;
          displayMime = "image/jpeg";
          displayName = `${filename.replace(/\.[^./\\]+$/, "")}.jpg`;
          const tj = await postBytes(
            compressed.thumb.bytes,
            "image/jpeg",
            `thumb-${filename}.jpg`,
          );
          thumbResult = { url: tj.url, id: tj.id };
          // Both old and new phones can render/open this best available image.
          // The final result upgrades `url`/`mediaId` to the display variant,
          // while the thumbnail identity stays stable for inline rendering.
          options?.onProgress?.({
            mediaId: tj.id, url: tj.url,
            thumbMediaId: tj.id, thumbUrl: tj.url,
            filename: displayName, mimeType: "image/jpeg", sizeBytes: tj.size,
            expiresAt: tj.expiresAt, degraded: tj.degraded,
            ...(encrypted ? { encrypted: true, e2eSessionId: sessionId } : {}),
          });
        }
      }

      const json = await postBytes(displayBytes, displayMime, displayName);
      return {
        mediaId: json.id,
        url: json.url,
        // A self-hosted relay stores sealed bytes and does not echo the name
        // or type; phones open only a known image type.
        filename: json.filename ?? displayName,
        mimeType: json.mimeType ?? displayMime,
        sizeBytes: json.size,
        expiresAt: json.expiresAt,
        degraded: json.degraded,
        ...(thumbResult
          ? { thumbUrl: thumbResult.url, thumbMediaId: thumbResult.id }
          : {}),
        ...(encrypted ? { encrypted: true, e2eSessionId: sessionId } : {}),
      };
    },
  };
}

export type MediaDownloader = (
  url: string,
  timeoutMs: number,
) => Promise<{ mime: string; bytes: Buffer } | null>;

/** GET a media URL over the SAME dial-chain the uploader uses: primary CF
 * hostname first, then each fallback IP with SNI + Host pinned to the hostname,
 * so a CN `fetch failed` on the primary recovers instead of stalling (the whole
 * reason we localize CC media in the first place — a bare fetch that hangs would
 * just move the freeze). Never throws: returns null on every failure so callers
 * fall back to the original URL. */
export function createMediaDownloader(opts: {
  fallbackIps?: string[];
  fetchImpl?: typeof fetch;
}): MediaDownloader {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return async (requested, timeoutMs) => {
    if (selfHostedProfileEnabled() && !isSelfHostedMediaUrl(requested)) return null;
    const url = selfHostedFetchUrl(requested);
    let primary: URL;
    try {
      primary = new URL(url);
    } catch {
      return null;
    }
    const targets: { url: string; dispatcher?: unknown; host?: string }[] = [
      { url },
    ];
    for (const ip of opts.fallbackIps ?? []) {
      if (!ip) continue;
      const u = new URL(url);
      u.host = ip;
      const AgentCtor = await loadAgentCtor();
      targets.push({
        url: u.toString(),
        host: primary.host,
        dispatcher: AgentCtor
          ? new AgentCtor({ connect: { servername: primary.hostname } })
          : undefined,
      });
    }
    let lastErr: unknown;
    for (const t of targets) {
      try {
        const res = await fetchImpl(t.url, {
          signal: AbortSignal.timeout(timeoutMs),
          ...(selfHostedProfileEnabled() ? { redirect: "error" as const } : {}),
          ...(t.host ? { headers: { Host: t.host } } : {}),
          ...(t.dispatcher ? { dispatcher: t.dispatcher } : {}),
        } as Parameters<typeof fetchImpl>[1]);
        if (!res.ok) {
          lastErr = new Error(`download failed (${res.status})`);
          continue;
        }
        const mime = (res.headers.get("content-type") ?? "")
          .split(";")[0]
          .trim()
          .toLowerCase();
        const bytes = Buffer.from(await res.arrayBuffer());
        return { mime, bytes };
      } catch (e) {
        lastErr = e;
      }
    }
    void lastErr;
    return null;
  };
}
