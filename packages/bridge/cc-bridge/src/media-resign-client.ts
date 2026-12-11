/** The one bridge client for `POST /api/v1/{engine}/media/sign`: renews the
 * signed GET URLs of objects this bridge's account already uploaded, keeping
 * their mediaId (no new `media_files` row, no phone cache miss).
 *
 * - Identity is the signed URL with only `sig`/`exp` removed (other params such
 *   as `dim=` select the variant and stay).
 * - Concurrent requests coalesce into batches of at most 50 URLs.
 * - Cloud answers `{urls: (string|null)[]}`; `null` = gone or not this
 *   account's object (caller re-uploads).
 * - 404/405 = an old Cloud without the route: MediaResignUnsupportedError, and
 *   that Cloud is not asked again for 10 minutes. */

/** The Cloud route that re-signs a bridge's own objects is not deployed
 * (404/405) or cannot sign this URL: callers fall back to a fresh upload. */
export class MediaResignUnsupportedError extends Error {
  constructor(message = "media_resign_unsupported") {
    super(message);
    this.name = "MediaResignUnsupportedError";
  }
}

/** Signed URL without its signature (`sig`, `exp`): the stable object identity. */
export function canonicalMediaUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    url.searchParams.delete("sig");
    url.searchParams.delete("exp");
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

/** Cloud's per-request limit for POST …/media/sign. */
export const MEDIA_SIGN_BATCH_MAX = 50;
const SIGN_BATCH_WINDOW_MS = 20;
/** An old Cloud without the sign route is not asked again for a while. */
export const MEDIA_SIGN_UNSUPPORTED_RETRY_MS = 10 * 60_000;
const signUnsupportedUntil = new Map<string, number>();

/** Test seam: forget that a Cloud lacked the sign route. */
export function resetMediaSignSupportForTests(): void {
  signUnsupportedUntil.clear();
}

export type MediaSignTarget = { url: string; dispatcher?: unknown };

export type MediaResignClient = {
  /** Fresh signed URL for one (signed or canonical) object URL; null = gone. */
  sign(url: string): Promise<string | null>;
  /** Renew `url` and `thumbUrl` together; null when either object is gone. */
  resign<T extends { url?: string; thumbUrl?: string }>(media: T): Promise<T | null>;
};

export function createMediaResignClient(opts: {
  /** `…/api/v1/{engine}/media/sign`. */
  signUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Ordered dial targets (primary first, then pinned fallbacks). */
  dialTargets?: (url: string) => Promise<MediaSignTarget[]>;
  /** Host header when a fallback target dials by IP. */
  hostHeader?: string;
  now?: () => number;
}): MediaResignClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const dialTargets = opts.dialTargets ?? (async (url: string): Promise<MediaSignTarget[]> => [{ url }]);
  const supported = () => (signUnsupportedUntil.get(opts.signUrl) ?? 0) <= now();

  const postSign = async (urls: string[]): Promise<(string | null)[]> => {
    let lastErr: unknown;
    for (const target of await dialTargets(opts.signUrl)) {
      try {
        const res = await fetchImpl(target.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${opts.token}`,
            ...(opts.hostHeader ? { Host: opts.hostHeader } : {}),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ urls }),
          ...(target.dispatcher ? { dispatcher: target.dispatcher } : {}),
        } as Parameters<typeof fetchImpl>[1]);
        if (res.status === 404 || res.status === 405) {
          signUnsupportedUntil.set(opts.signUrl, now() + MEDIA_SIGN_UNSUPPORTED_RETRY_MS);
          throw new MediaResignUnsupportedError();
        }
        if (!res.ok) {
          lastErr = new Error(`media sign failed (${res.status})`);
          continue;
        }
        const json = (await res.json()) as { urls?: unknown };
        if (!Array.isArray(json.urls) || json.urls.length !== urls.length) {
          throw new Error("media sign: malformed response");
        }
        return json.urls.map((u) => (typeof u === "string" && u ? u : null));
      } catch (e) {
        if (e instanceof MediaResignUnsupportedError) throw e;
        lastErr = e;
      }
    }
    throw lastErr ?? new Error("media sign failed");
  };

  type Waiter = { resolve: (url: string | null) => void; reject: (err: unknown) => void };
  let queued = new Map<string, Waiter[]>();
  let flushTimer: NodeJS.Timeout | undefined;
  const flush = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = undefined;
    const batch = queued;
    queued = new Map();
    const urls = [...batch.keys()];
    if (urls.length === 0) return;
    postSign(urls).then(
      (signed) => urls.forEach((u, i) => batch.get(u)!.forEach((w) => w.resolve(signed[i] ?? null))),
      (err) => batch.forEach((waiters) => waiters.forEach((w) => w.reject(err))),
    );
  };

  const sign = (url: string): Promise<string | null> =>
    new Promise((resolve, reject) => {
      const canonical = canonicalMediaUrl(url);
      if (!canonical || !supported()) {
        reject(new MediaResignUnsupportedError());
        return;
      }
      const waiters = queued.get(canonical);
      if (waiters) waiters.push({ resolve, reject });
      else queued.set(canonical, [{ resolve, reject }]);
      if (queued.size >= MEDIA_SIGN_BATCH_MAX) flush();
      else if (!flushTimer) {
        flushTimer = setTimeout(flush, SIGN_BATCH_WINDOW_MS);
        flushTimer.unref?.();
      }
    });

  return {
    sign,
    async resign(media) {
      const sources = [...new Set([media.url, media.thumbUrl].filter((u): u is string => !!u))];
      if (sources.length === 0) throw new MediaResignUnsupportedError();
      const signed = await Promise.all(sources.map(sign));
      if (signed.some((u) => !u)) return null;
      const renewed = new Map(sources.map((u, i) => [u, signed[i]!]));
      return {
        ...media,
        ...(media.url ? { url: renewed.get(media.url)! } : {}),
        ...(media.thumbUrl ? { thumbUrl: renewed.get(media.thumbUrl)! } : {}),
      };
    },
  };
}
