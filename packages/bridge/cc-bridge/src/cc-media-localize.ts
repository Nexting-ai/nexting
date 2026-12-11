import { isSelfHostedMediaUrl } from "./bridge-profile.js";
// Localize trusted-media image URLs in a Claude Code phone message.
//
// The phone composes an attached image as markdown `![name](https://<service>/
// …)` and injects that text into the Claude Code terminal. A URL is
// not something the model can "see": the agent shells out to `curl` to download
// it first — which, in a phone-started PTY running in DEFAULT permission mode,
// blocks on an interactive Bash-permission prompt (the turn freezes; the phone
// shows an eternal `Bash(curl…)` spinner; the image never loads). The signed URL
// also dies after its short lifetime, so a queued or retried turn breaks.
//
// Fix: download trusted-media images to a local file up-front and rewrite the
// markdown to point at that local PATH. Claude Code then reads the image with
// its auto-approved, read-only `Read` tool (native image vision) — no curl, no
// permission prompt. Mirrors the Codex data-URL prefetch (codex-adapter.ts) but
// uses a local path, which is what the Claude Code CLI consumes; the two engines
// share nothing else (Codex feeds structured app-server input, CC injects PTY
// text), so this is a separate implementation on purpose.
//
// Safety / robustness (matching review):
//   - Local filenames are bridge-generated UUIDs, NEVER derived from the URL, so
//     no attacker-controlled bytes reach the shell/TUI. The rewritten markdown
//     also strips control chars from the alt text.
//   - Downloads reuse the uploader's SNI-pinned + IP-fallback dial chain (a bare
//     fetch that hangs in CN would just move the freeze) and carry a timeout.
//   - Each session has its own private dir (0700, files 0600) under
//     ~/.nexting/cc-media/s/ (session-media-dir.ts), pruned by age (3 days) +
//     count so it can't grow without bound. Only that dir is granted to the
//     session's engine.
//   - Bridge send paths pass `requireDownload`: a failed trusted-media fetch
//     fails the send with a visible error instead of handing CC the raw signed
//     URL. Direct callers without it keep the original markdown.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MediaDownloader } from "./media-hydrator.js";
import {
  ensureSessionMediaDir,
  pruneSessionMediaDir,
  SESSION_MEDIA_MAX_AGE_MS,
} from "./session-media-dir.js";

// `![alt](http(s)://…)` — alt may contain escaped `]`. Capture group 1 = URL.
// Same shape as codex-adapter's MARKDOWN_IMAGE_RE. NOTE: only IMAGE markdown
// (`![…]`) is localized; plain file links (`[name](url)`, e.g. a PDF) are left
// as URLs — Claude Code can't Read a non-image the same way.
const MARKDOWN_IMAGE_RE =
  /!\[([^\]\n]*(?:\\.[^\]\n]*)*)\]\((https?:\/\/[^\s)]+)\)/g;
const FILE_URL_IMAGE_RE =
  /!\[([^\]\n]*(?:\\.[^\]\n]*)*)\]\((file:\/\/[^\s)]+)\)/g;

const MEDIA_MAX_BYTES = 20 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

// Process-lifetime (dir, URL) → local-path cache so a re-sent / retried image
// reuses the file instead of re-downloading (and re-UUID-ing) it. Keyed by the
// destination dir too: the same URL sent into another session must land in
// THAT session's private dir, never resolve to a path in a foreign one.
const urlToLocalPath = new Map<string, string>();

/** Only the operator's own service origin is downloaded — never an arbitrary
 * URL the model or a third party could plant (SSRF / surprise-fetch guard).
 * Shared by every bridge download path. */
export function isTrustedMediaUrl(value: string): boolean {
  return isSelfHostedMediaUrl(value);
}

/** Cheap synchronous pre-check so the async download path only runs for messages
 * that actually carry a trusted-media image — never for ordinary keystrokes
 * (arrows/enter) or plain text routed through the same term-input seam. */
export function textHasTrustedMedia(text: string): boolean {
  for (const m of text.matchAll(MARKDOWN_IMAGE_RE)) {
    if (isTrustedMediaUrl(m[2])) return true;
  }
  return false;
}

/** The Claude Code session's private media dir (0700), created on demand.
 * Every bridge-launched CC process passes exactly this dir to `--add-dir`:
 * reading a file OUTSIDE the project cwd otherwise triggers a permission
 * prompt (the curl freeze just moves to Read). Only this session's dir is
 * granted — never the shared root (per-session media isolation). */
export function ccSessionMediaDir(sessionId: string, root?: string): string {
  return ensureSessionMediaDir("cc", sessionId, root);
}

/** Which session dir a Claude Code id's images use. A phone-created session
 * localizes its first turn under the provisional id; after the mint rekey its
 * real id keeps that dir, so the process granted at spawn (provisional) and a
 * later resume (real id) both get the dir the images actually sit in.
 *
 * With `aliasFile` the rekeys survive a bridge restart (0600 file in the media
 * root): otherwise the real id would hash to a fresh dir and the first turn's
 * images — still on disk within retention — would read as unavailable. An
 * alias is kept while its dir exists or within retention, and the file is
 * bounded. */
export const CC_MEDIA_ALIAS_MAX_ENTRIES = 5000;

type CcMediaAlias = { key: string; at: number };

function readAliasFile(file: string): Map<string, CcMediaAlias> {
  const out = new Map<string, CcMediaAlias>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return out;
  }
  const aliases = (parsed as { aliases?: unknown })?.aliases;
  if (!aliases || typeof aliases !== "object") return out;
  for (const [id, value] of Object.entries(aliases as Record<string, unknown>)) {
    const key = (value as { key?: unknown })?.key;
    const at = (value as { at?: unknown })?.at;
    if (id && typeof key === "string" && key && typeof at === "number") {
      out.set(id, { key, at });
    }
  }
  return out;
}

export function createCcMediaKeys(opts: {
  mediaDir?: (key: string) => string;
  onError?: (error: unknown) => void;
  /** Persist rekeys here (0600). Without it aliases live in memory only. */
  aliasFile?: string;
  /** Whether a key's dir still exists, without creating it (alias pruning). */
  keyDirExists?: (key: string) => boolean;
  now?: () => number;
} = {}) {
  const now = opts.now ?? Date.now;
  const keep = (alias: CcMediaAlias): boolean =>
    now() - alias.at <= SESSION_MEDIA_MAX_AGE_MS ||
    (opts.keyDirExists?.(alias.key) ?? false);
  const bounded = (entries: Map<string, CcMediaAlias>): Map<string, CcMediaAlias> => {
    const kept = [...entries].filter(([, alias]) => keep(alias))
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, CC_MEDIA_ALIAS_MAX_ENTRIES);
    return new Map(kept);
  };
  const aliases = opts.aliasFile ? bounded(readAliasFile(opts.aliasFile)) : new Map<string, CcMediaAlias>();
  const persist = (): void => {
    const file = opts.aliasFile;
    if (!file) return;
    try {
      // Another bridge process may share the root: merge, this process wins.
      const merged = readAliasFile(file);
      for (const [id, alias] of aliases) merged.set(id, alias);
      const body = JSON.stringify({ v: 1, aliases: Object.fromEntries(bounded(merged)) });
      const dir = path.dirname(file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
      fs.writeFileSync(temp, body, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
      fs.chmodSync(file, 0o600);
    } catch (error) {
      opts.onError?.(error);
    }
  };
  const mediaDir = opts.mediaDir ?? ((key: string) => ccSessionMediaDir(key));
  const key = (sessionId: string): string => aliases.get(sessionId)?.key ?? sessionId;
  return {
    key,
    rekey(oldId: string, newId: string): void {
      if (!oldId || !newId || oldId === newId) return;
      aliases.set(newId, { key: key(oldId), at: now() });
      persist();
    },
    /** The session's media dir for this id (created, 0700). */
    dir: (sessionId: string): string => mediaDir(key(sessionId)),
    /** Dirs to grant via `--add-dir` for a process hosting these ids. */
    dirsFor(...sessionIds: (string | undefined)[]): string[] {
      const dirs = new Set<string>();
      for (const id of sessionIds) {
        if (!id || id === "new") continue;
        try {
          dirs.add(mediaDir(key(id)));
        } catch (error) {
          opts.onError?.(error);
        }
      }
      return [...dirs];
    },
  };
}

function extForMime(mime: string): string {
  if (mime.includes("png")) return ".png";
  if (mime.includes("jpeg") || mime.includes("jpg")) return ".jpg";
  if (mime.includes("webp")) return ".webp";
  if (mime.includes("gif")) return ".gif";
  if (mime.includes("bmp")) return ".bmp";
  if (mime.includes("heic")) return ".heic";
  return ".img";
}

/** Strip CR/LF and other C0 control chars (keep normal printable text). Applied
 * to the alt label that goes back into the injected PTY text so a crafted alt
 * can't smuggle newlines/escapes into the terminal. */
function sanitizeInline(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\x00-\x1f]/g, " ").trim();
}

/** Privacy-mode materialization yields `![name](file:///…)`. Claude Code's Read
 * tool takes a plain absolute path, so rewrite file URLs that point INTO the
 * session's media dir to that path (same shape as localized plaintext media).
 * Anything else is left exactly as the user wrote it. */
export function ccFileUrlsToLocalPaths(text: string, mediaDir: string): string {
  return text.replace(FILE_URL_IMAGE_RE, (whole, alt: string, raw: string) => {
    let local: string;
    try {
      local = fileURLToPath(raw);
    } catch {
      return whole;
    }
    if (path.dirname(path.resolve(local)) !== path.resolve(mediaDir)) {
      return whole;
    }
    return `![${sanitizeInline(alt)}](${local})`;
  });
}

type LocalizeDeps = {
  download: MediaDownloader;
  /** The session's private media dir (see ccSessionMediaDir). Required: there
   * is no shared fallback location. */
  mediaDir: string;
  /** Session-network callers must not execute the original URL after a failed
   * bound download, or reuse another binding's process-global URL cache. */
  requireDownload?: boolean;
  cache?: Map<string, string>;
};

async function downloadOne(
  url: string,
  deps: LocalizeDeps,
): Promise<string | null> {
  const cache = deps.cache ?? urlToLocalPath;
  const dir = deps.mediaDir;
  const cacheKey = `${path.resolve(dir)}\0${url}`;
  const cached = cache.get(cacheKey);
  if (cached && fs.existsSync(cached)) return cached;

  const got = await deps.download(url, FETCH_TIMEOUT_MS);
  if (!got) return null;
  if (!got.mime.startsWith("image/")) return null;
  if (got.bytes.byteLength === 0 || got.bytes.byteLength > MEDIA_MAX_BYTES) {
    return null;
  }

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    // Bridge-generated name — NEVER derived from the URL.
    const file = path.join(
      dir,
      `cc-media-${randomUUID()}${extForMime(got.mime)}`,
    );
    fs.writeFileSync(file, got.bytes, { mode: 0o600, flag: "wx" });
    cache.set(cacheKey, file);
    pruneSessionMediaDir(dir);
    return file;
  } catch {
    return null;
  }
}

/** Replace every trusted-media image markdown in `text` with `![alt](localPath)`
 * pointing at the downloaded file, so a Claude Code terminal Reads the image
 * (auto-approved) instead of curling it (permission-blocked). Downloads run
 * concurrently. Untrusted URLs keep their original markdown. A failed download
 * throws under `requireDownload`, otherwise keeps its markdown. */
export async function localizeCcMediaInText(
  text: string,
  deps: LocalizeDeps,
): Promise<string> {
  const urls = new Set<string>();
  for (const m of text.matchAll(MARKDOWN_IMAGE_RE)) {
    if (isTrustedMediaUrl(m[2])) urls.add(m[2]);
  }
  if (urls.size === 0) return text;

  const localByUrl = new Map<string, string>();
  await Promise.all(
    [...urls].map(async (u) => {
      try {
        const local = await downloadOne(u, deps);
        if (local) localByUrl.set(u, local);
        else if (deps.requireDownload)
          throw new Error("session_media_download_failed");
      } catch (error) {
        if (deps.requireDownload) throw error;
        /* leave this URL un-localized */
      }
    }),
  );
  if (localByUrl.size === 0) return text;

  return text.replace(MARKDOWN_IMAGE_RE, (whole, alt: string, url: string) => {
    const local = localByUrl.get(url);
    if (!local) return whole;
    return `![${sanitizeInline(alt)}](${local})`;
  });
}
