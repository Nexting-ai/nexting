import { bridgeStateDir } from "./bridge-profile.js";
// Per-session private media directories for phone → Agent images.
//
// Media rule: the bridge localizes each
// user image into a directory owned by ONE session (dir 0700, files 0600) and
// grants the engine only that directory. The old layout put every session's
// images into one shared `~/.nexting/cc-media` folder that was `--add-dir`-ed
// into every Claude Code PTY, so any session could list (and auto-approve
// Reads of) another session's photos.
//
// Layout: `~/.nexting/cc-media/s/<engine>-<sha256(engine, sessionId)[:24]>/`.
// The per-session dirs stay under `~/.nexting/cc-media` on purpose: process
// classification (engine-egress.ts) recognizes Nexting-started phone PTYs by
// the `--add-dir …/.nexting/cc-media` argv prefix, and older bridges' PTYs
// keep matching. Session ids are hashed, never used as path segments.
//
// Legacy files in the shared root are only ever removed when they carry our own
// `cc-media-<uuid>.<ext>` name and are past retention; nothing else in that
// folder is touched.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Chat media retention: 3 days. */
export const SESSION_MEDIA_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Per-session cap so one chatty session cannot grow without bound. */
export const SESSION_MEDIA_MAX_FILES = 200;
const ROOT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const LEGACY_FILE_RE =
  /^cc-media-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[a-z]{3,4}$/;
const SESSION_DIR_RE = /^[a-z]+-[0-9a-f]{24}$/;

export type SessionMediaEngine = "cc" | "codex" | "cursor" | "grok";

export function defaultMediaRoot(): string {
  return path.join(bridgeStateDir(os.homedir()), "cc-media");
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode is masked by umask and ignored for existing dirs.
  fs.chmodSync(dir, 0o700);
}

function sessionDirName(engine: SessionMediaEngine, sessionId: string): string {
  const digest = createHash("sha256")
    .update(engine)
    .update("\0")
    .update(sessionId)
    .digest("hex")
    .slice(0, 24);
  return `${engine}-${digest}`;
}

/** Path of the session's private media dir, without touching the disk. */
export function sessionMediaDirPath(
  engine: SessionMediaEngine,
  sessionId: string,
  root = defaultMediaRoot(),
): string {
  return path.join(root, "s", sessionDirName(engine, sessionId));
}

const lastRootSweep = new Map<string, number>();

/** Create (0700) and return the session's private media dir. Also runs the
 * hourly root sweep (expired session dirs + expired legacy files). Throws when
 * the directory cannot be created — callers must not fall back to a shared
 * location. */
export function ensureSessionMediaDir(
  engine: SessionMediaEngine,
  sessionId: string,
  root = defaultMediaRoot(),
): string {
  if (!sessionId) throw new Error("session_media_dir_requires_session");
  const container = path.join(root, "s");
  ensurePrivateDir(root);
  ensurePrivateDir(container);
  const dir = path.join(container, sessionDirName(engine, sessionId));
  ensurePrivateDir(dir);
  // Touch so an active session's dir is never swept as expired.
  const now = new Date();
  try {
    fs.utimesSync(dir, now, now);
  } catch {
    /* best effort */
  }
  const last = lastRootSweep.get(root) ?? 0;
  if (Date.now() - last >= ROOT_SWEEP_INTERVAL_MS) {
    lastRootSweep.set(root, Date.now());
    sweepMediaRoot(root);
  }
  return dir;
}

/** Test hook. */
export function _resetMediaRootSweep(): void {
  lastRootSweep.clear();
}

function unlinkQuiet(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* best effort */
  }
}

/** Drop files older than retention, then trim to the newest
 * SESSION_MEDIA_MAX_FILES. Only regular files directly inside `dir`. */
export function pruneSessionMediaDir(dir: string, now = Date.now()): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const survivors: { full: string; mtime: number }[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (now - st.mtimeMs > SESSION_MEDIA_MAX_AGE_MS) unlinkQuiet(full);
    else survivors.push({ full, mtime: st.mtimeMs });
  }
  survivors.sort((a, b) => b.mtime - a.mtime);
  for (const e of survivors.slice(SESSION_MEDIA_MAX_FILES)) unlinkQuiet(e.full);
}

/** Retention across the root: expired files in every session dir (removing
 * dirs that end up empty and idle), and expired legacy `cc-media-<uuid>` files
 * of the old shared layout. Never throws; never touches other names. */
export function sweepMediaRoot(root = defaultMediaRoot(), now = Date.now()): void {
  const container = path.join(root, "s");
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(container);
  } catch {
    /* no per-session dirs yet */
  }
  for (const name of dirs) {
    if (!SESSION_DIR_RE.test(name)) continue;
    const dir = path.join(container, name);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(dir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    pruneSessionMediaDir(dir, now);
    if (now - st.mtimeMs > SESSION_MEDIA_MAX_AGE_MS) {
      try {
        if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
      } catch {
        /* best effort */
      }
    }
  }
  let legacy: string[] = [];
  try {
    legacy = fs.readdirSync(root);
  } catch {
    return;
  }
  for (const name of legacy) {
    if (!LEGACY_FILE_RE.test(name)) continue;
    const full = path.join(root, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isFile() && now - st.mtimeMs > SESSION_MEDIA_MAX_AGE_MS) {
        fs.unlinkSync(full);
      }
    } catch {
      /* best effort */
    }
  }
}

/** A phone image an older bridge localized into the shared root before
 * per-session dirs existed: our own `cc-media-<uuid>` name directly in the
 * root (never a subdir or another name), a regular file, within retention.
 * Only those bridges wrote there, under unguessable names, so such a file is
 * still the message's own image for as long as retention keeps it. */
export function isLegacySharedMediaFile(
  file: string,
  root = defaultMediaRoot(),
  now = Date.now(),
): boolean {
  const realOrNull = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return null;
    }
  };
  const real = realOrNull(file);
  const realRoot = realOrNull(root);
  if (!real || !realRoot || path.dirname(real) !== realRoot) return false;
  if (!LEGACY_FILE_RE.test(path.basename(real))) return false;
  try {
    const st = fs.lstatSync(real);
    return st.isFile() && now - st.mtimeMs <= SESSION_MEDIA_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** True when `candidate` (after resolving symlinks) is `root` itself or lives
 * inside it. Missing paths resolve lexically so callers can still reject them. */
export function isPathInside(candidate: string, root: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const c = real(candidate);
  const r = real(root);
  const rel = path.relative(r, c);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}
