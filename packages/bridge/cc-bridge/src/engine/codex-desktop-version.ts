// Codex Desktop version, read from the installed app bundle. Phone images ride
// `thread-follower-start-turn` as `image` / `localImage` inputs; Desktop's
// answer is only `{ resultType: "success" }` (no echo of the accepted input),
// so a Desktop that silently drops image items cannot be detected from the
// acknowledgement. The bridge therefore refuses image sends to a Desktop older
// than the version where image input was verified end to end, instead of
// risking a text-only turn. Codex-only — never import from any cc-* module.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** ChatGPT.app (com.openai.codex) build on which phone image input through
 * thread-follower-start-turn was verified to reach the model as images. */
export const CODEX_DESKTOP_IMAGE_INPUT_VERIFIED_VERSION = "26.1023.51421";

export type CodexDesktopImageInputSupport = "supported" | "unsupported" | "unknown";

/** Numeric dotted-version comparison; null when either side is not a version. */
export function compareCodexDesktopVersions(a: string, b: string): number | null {
  const parse = (value: string) =>
    /^\d+(\.\d+)*$/.test(value.trim()) ? value.trim().split(".").map(Number) : null;
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** An undetectable version is `unknown` and is not blocked (Windows, a moved
 * bundle): only a version proven older than the verified build is refused. */
export function codexDesktopImageInputSupport(
  version: string | null | undefined,
): CodexDesktopImageInputSupport {
  if (!version) return "unknown";
  const order = compareCodexDesktopVersions(
    version,
    CODEX_DESKTOP_IMAGE_INPUT_VERIFIED_VERSION,
  );
  if (order === null) return "unknown";
  return order < 0 ? "unsupported" : "supported";
}

/** App bundles that host the Desktop IPC socket in use: the current
 * `~/.codex/ipc/ipc.sock` belongs to ChatGPT.app-embedded Codex; the legacy
 * per-user tmp socket belongs to standalone Codex.app. */
export function codexDesktopBundleCandidates(
  socketPath: string,
  home = os.homedir(),
): string[] {
  const current = socketPath.startsWith(path.join(home, ".codex") + path.sep);
  const names = current ? ["ChatGPT.app"] : ["Codex.app"];
  return names.flatMap((name) => [
    path.join("/Applications", name),
    path.join(home, "Applications", name),
  ]);
}

function plistShortVersion(plist: string): string | null {
  try {
    const out = execFileSync(
      "/usr/bin/plutil",
      ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", plist],
      { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

const versionCache = new Map<string, { mtimeMs: number; version: string | null }>();

/** Installed version of the Desktop serving `socketPath`, or null when it is
 * not detectable. Re-read after an app upgrade (Info.plist mtime changes). */
export function readCodexDesktopVersion(
  opts: {
    socketPath: string;
    platform?: NodeJS.Platform;
    home?: string;
    statMtimeMs?: (file: string) => number | null;
    readVersion?: (plist: string) => string | null;
  },
): string | null {
  if ((opts.platform ?? process.platform) !== "darwin") return null;
  const statMtimeMs =
    opts.statMtimeMs ??
    ((file: string) => {
      try {
        return fs.statSync(file).mtimeMs;
      } catch {
        return null;
      }
    });
  const readVersion = opts.readVersion ?? plistShortVersion;
  for (const bundle of codexDesktopBundleCandidates(opts.socketPath, opts.home)) {
    const plist = path.join(bundle, "Contents", "Info.plist");
    const mtimeMs = statMtimeMs(plist);
    if (mtimeMs === null) continue;
    const cached = versionCache.get(plist);
    if (cached && cached.mtimeMs === mtimeMs) return cached.version;
    const version = readVersion(plist);
    versionCache.set(plist, { mtimeMs, version });
    return version;
  }
  return null;
}
