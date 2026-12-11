import { bridgeStateDir } from "./bridge-profile.js";
/** Durable upload-result index: hydration cache key → public media metadata.
 *
 * Keys already carry account, session, source, encryption generation and file
 * identity (path+size+mtime or content hash). Keeping the result across bridge
 * restarts lets a restarted bridge re-sign the object it already uploaded
 * instead of creating a new `media_files` row (quota) and a new mediaId (phone
 * cache miss). Only public metadata is stored — never bytes, keys or tokens —
 * in a 0600 file inside a 0700 dir. Entries leave once the object retention
 * (`expiresAt`) has passed. */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PublicTranscriptMedia } from "./media-hydrator.js";

export type MediaUploadStore = {
  /** Bind the Cloud account (bus-token uid) the entries belong to. Entries of
   * any other account (a re-paired Mac) are dropped; until bound, the store
   * neither returns nor records anything. */
  bindAccount(accountUid: string): void;
  get(key: string): PublicTranscriptMedia | undefined;
  set(key: string, media: PublicTranscriptMedia): void;
  delete(key: string): void;
  /** Resolves once pending writes reached disk (tests, shutdown). */
  flush(): Promise<void>;
};

const STORE_VERSION = 2;
const DEFAULT_MAX_ENTRIES = 4000;

function alive(media: PublicTranscriptMedia, now: number): boolean {
  if (!media.expiresAt) return true;
  const expires = Date.parse(media.expiresAt);
  return !Number.isFinite(expires) || expires > now;
}

function usable(value: unknown): value is PublicTranscriptMedia {
  if (!value || typeof value !== "object") return false;
  const media = value as Record<string, unknown>;
  return typeof media.mediaId === "string" && typeof media.url === "string";
}

/** One file per engine bridge: each engine runs in its own process, so a
 * shared file would let one process's write drop another's entries. */
export function defaultMediaUploadStorePath(engine: string, home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "media-upload-cache", `${engine.replace(/[^a-z0-9_-]/gi, "_")}.json`);
}

export function createMediaUploadStore(opts: {
  file: string;
  maxEntries?: number;
  writeDelayMs?: number;
  now?: () => number;
}): MediaUploadStore {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const now = opts.now ?? Date.now;
  const entries = new Map<string, PublicTranscriptMedia>();
  let fileAccount: string | undefined;
  let account: string | undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(opts.file, "utf8")) as {
      version?: number;
      account?: unknown;
      entries?: [string, unknown][];
    };
    // Version 1 files carried no account owner: never trust them.
    if (raw.version === STORE_VERSION && typeof raw.account === "string" && Array.isArray(raw.entries)) {
      fileAccount = raw.account;
      for (const row of raw.entries) {
        if (!Array.isArray(row) || typeof row[0] !== "string" || !usable(row[1])) continue;
        if (alive(row[1], now())) entries.set(row[0], row[1]);
      }
    }
  } catch {
    // Missing or corrupt: start empty. The worst case is one extra upload.
  }
  while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);

  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> = Promise.resolve();
  const write = async (): Promise<void> => {
    const at = now();
    const rows = [...entries].filter(([, media]) => alive(media, at));
    const dir = path.dirname(opts.file);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${opts.file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({ version: STORE_VERSION, account, entries: rows }), { mode: 0o600 });
    await fsp.rename(tmp, opts.file);
  };
  const schedule = () => {
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      writing = writing.then(write).catch(() => undefined);
    }, opts.writeDelayMs ?? 1000);
    timer.unref?.();
  };

  return {
    bindAccount(accountUid) {
      if (!accountUid || account === accountUid) return;
      const owner = account ?? fileAccount;
      account = accountUid;
      if (owner !== accountUid) {
        entries.clear();
        schedule();
      }
    },
    get(key) {
      if (!account) return undefined;
      const media = entries.get(key);
      if (!media) return undefined;
      if (!alive(media, now())) {
        entries.delete(key);
        schedule();
        return undefined;
      }
      return media;
    },
    set(key, media) {
      if (!account || !usable(media)) return;
      entries.delete(key);
      entries.set(key, media);
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value!);
      schedule();
    },
    delete(key) {
      if (entries.delete(key)) schedule();
    },
    async flush() {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
        writing = writing.then(write).catch(() => undefined);
      }
      await writing;
    },
  };
}

const shared = new Map<string, MediaUploadStore>();
/** One process-wide store per engine under ~/.nexting/media-upload-cache/,
 * bound to the Cloud account that owns this bridge's credential. */
export function sharedMediaUploadStore(engine: string, accountUid: string): MediaUploadStore {
  const file = defaultMediaUploadStorePath(engine);
  let store = shared.get(file);
  if (!store) {
    store = createMediaUploadStore({ file });
    shared.set(file, store);
  }
  store.bindAccount(accountUid);
  return store;
}

/** The Cloud account uid inside this bridge's own `pbt.<payload>.<sig>` bus
 * token. Decoded, not verified: it only scopes local caches of results the
 * same credential uploaded; Cloud still verifies every request. */
export function busTokenAccountUid(token: string | undefined): string | null {
  if (!token?.startsWith("pbt.")) return null;
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { uid?: unknown };
    return typeof decoded.uid === "string" && decoded.uid ? decoded.uid : null;
  } catch {
    return null;
  }
}
