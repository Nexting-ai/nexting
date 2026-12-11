import { bridgeStateDir } from "./bridge-profile.js";
/** Which local image files the bridge may upload to the user's account.
 *
 * Media rule: an image the Agent shows in its own answer
 * (`![](/abs/x.png)`, a "mention") reaches the phone like the computer shows
 * it, from wherever it lives — the upload goes only to this account's private
 * media. The one fence: another session's phone-media dir stays out of reach.
 * Every local upload, mention or not, must be a regular file within the
 * upload limit whose bytes really are an image. */
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { TranscriptMedia } from "./types.js";
import { sessionMediaDirPath, type SessionMediaEngine } from "./session-media-dir.js";

/** Same ceiling as the Cloud media service (`MEDIA_MAX_FILE_SIZE`). */
export const LOCAL_IMAGE_MAX_BYTES = 50 * 1024 * 1024;

/** Per-session phone-media dirs live under `~/.nexting/cc-media/s/`
 * (`session-media-dir.ts` owns the layout). A text mention may reach only the
 * current session's own dir there, never another session's photos. */
const SESSION_MEDIA_ENGINES: readonly SessionMediaEngine[] = ["cc", "codex", "cursor", "grok"];

export function sessionMediaContainer(home = os.homedir()): string {
  return path.join(bridgeStateDir(home), "cc-media", "s");
}

export function ownSessionMediaDirs(sessionId: string, home = os.homedir()): string[] {
  if (!sessionId) return [];
  const root = path.join(bridgeStateDir(home), "cc-media");
  return SESSION_MEDIA_ENGINES.map((engine) => sessionMediaDirPath(engine, sessionId, root));
}

/** Magic-byte sniff; null when the bytes are not a supported image. */
export function sniffImageMime(head: Buffer): string | null {
  if (head.length >= 8 && head.readUInt32BE(0) === 0x89504e47 && head.readUInt32BE(4) === 0x0d0a1a0a) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.toString("latin1", 0, 6))) return "image/gif";
  if (head.length >= 12 && head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (head.length >= 12 && head.toString("latin1", 4, 8) === "ftyp"
    && /^(?:heic|heix|hevc|hevx|mif1|msf1|avif)$/.test(head.toString("latin1", 8, 12))) {
    return head.toString("latin1", 8, 12) === "avif" ? "image/avif" : "image/heic";
  }
  const text = head.toString("utf8").replace(/^﻿/, "").trimStart();
  if (/^<svg[\s>]/i.test(text) || (/^<\?xml/i.test(text) && /<svg[\s>]/i.test(text))) return "image/svg+xml";
  return null;
}

function within(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

async function realRoots(roots: Iterable<string>): Promise<string[]> {
  const out = new Set<string>();
  for (const root of roots) {
    if (!root || !path.isAbsolute(root)) continue;
    // A root that does not exist yet cannot contain an existing file.
    const real = await fsp.realpath(root).catch(() => null);
    if (real) out.add(real);
  }
  return [...out];
}

export type LocalImageAdmission =
  | { ok: true; realPath: string; size: number; mimeType: string }
  | { ok: false; reason: "missing" | "not_file" | "too_large" | "empty" | "not_image" | "other_session" };

/** Admit a local image for upload. `context` applies only to text mentions
 * (`context.sessionId` = the session whose transcript mentions it). */
export async function admitLocalImage(
  media: Pick<TranscriptMedia, "localPath" | "localPathOrigin">,
  context: { sessionId?: string; home?: string } = {},
): Promise<LocalImageAdmission> {
  const file = media.localPath;
  if (!file || !path.isAbsolute(file)) return { ok: false, reason: "missing" };
  const realPath = await fsp.realpath(file).catch(() => null);
  if (!realPath) return { ok: false, reason: "missing" };
  if (media.localPathOrigin === "mention") {
    // Another session's private phone photos stay out of reach of a mention.
    const [container] = await realRoots([sessionMediaContainer(context.home)]);
    if (container && within(realPath, container)) {
      const own = await realRoots(ownSessionMediaDirs(context.sessionId ?? "", context.home));
      if (!own.some((dir) => within(realPath, dir))) return { ok: false, reason: "other_session" };
    }
  }
  const st = await fsp.stat(realPath).catch(() => null);
  if (!st) return { ok: false, reason: "missing" };
  if (!st.isFile()) return { ok: false, reason: "not_file" };
  if (st.size === 0) return { ok: false, reason: "empty" };
  if (st.size > LOCAL_IMAGE_MAX_BYTES) return { ok: false, reason: "too_large" };
  const handle = await fsp.open(realPath, "r").catch(() => null);
  if (!handle) return { ok: false, reason: "missing" };
  try {
    const head = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const mimeType = sniffImageMime(head.subarray(0, bytesRead));
    if (!mimeType) return { ok: false, reason: "not_image" };
    return { ok: true, realPath, size: st.size, mimeType };
  } finally {
    await handle.close();
  }
}
