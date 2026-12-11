import { bridgeStateDir, isSelfHostedMediaUrl } from "./bridge-profile.js";
// Phone attachments inside a Claude Code user message.
//
// A phone send reaches Claude Code as text: the bridge rewrites each attached
// image to `![name](/Users/<user>/.nexting/cc-media/…png)` so the engine can
// Read it, and files stay `[name](signed-url)`. The jsonl therefore records the
// computer's local path (with the user name) and signed media URLs inside the
// user's own words. Echoing that text to the phone would paint raw paths and
// links in the user bubble.
//
// This projector removes only links the bridge itself produced — targets inside
// the bridge-owned media folders, or our trusted media hosts — and returns them
// as attachments carried on the SAME transcript entry (`media.attachments`), so
// the entry count and every absolute index stay unchanged. Image attachments
// keep a bridge-internal `local_path` source; the media hydrator uploads them
// and strips the path before anything leaves the computer. Files keep only
// their name. Any other link (a URL or path the person typed) stays text.

import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TranscriptAttachment, TranscriptMedia } from "./types.js";
import { isImagePath, mimeFromFilename } from "./media-hydrator.js";

// `![alt](target)` or `[alt](target)`; alt may contain escaped `]`.
const LINK_RE = /(!?)\[((?:\\.|[^\]\\\n])*)\]\(([^)\s]+)\)/g;

/** Folders the bridge writes phone attachments into (cc-media-localize.ts
 * `ccMediaDir`, e2e/phone-media.ts `defaultPhoneMediaOutputDir`). */
export function bridgeOwnedMediaDirs(home: string = os.homedir()): string[] {
  return [
    path.join(bridgeStateDir(home), "cc-media"),
    path.join(bridgeStateDir(home), "e2e-media"),
  ];
}

export type UserAttachment = TranscriptAttachment;

export type UserAttachmentProjection = {
  text: string;
  attachments: UserAttachment[];
  /** No words remain: `text` is only a file-name fallback for older phones. */
  attachmentsOnly: boolean;
};

function localTarget(target: string): string | null {
  if (target.startsWith("file:")) {
    try {
      return fileURLToPath(target);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(target) ? target : null;
}

function insideOwnedDir(file: string, dirs: readonly string[]): boolean {
  const resolved = path.resolve(file);
  return dirs.some((dir) => {
    const root = path.resolve(dir);
    return resolved.startsWith(root + path.sep);
  });
}

function trustedMediaUrl(target: string): URL | null {
  try {
    const url = new URL(target);
    return isSelfHostedMediaUrl(target)
      ? url
      : null;
  } catch {
    return null;
  }
}

function unescapeAlt(alt: string): string {
  return alt.replace(/\\(.)/g, "$1").trim();
}

const SEND_MARKER_RE = /<!--\s*nexting-send:[A-Za-z0-9-]+\s*-->/g;

/** Split bridge-owned attachment links out of one user message. Returns null
 * when the text carries none (the entry is left exactly as it was). */
export function projectUserAttachments(
  text: string,
  dirs: readonly string[] = bridgeOwnedMediaDirs(),
): UserAttachmentProjection | null {
  const attachments: UserAttachment[] = [];
  const stripped = text.replace(
    LINK_RE,
    (whole, bang: string, rawAlt: string, target: string) => {
      const alt = unescapeAlt(rawAlt);
      const local = localTarget(target);
      if (local) {
        if (!insideOwnedDir(local, dirs)) return whole;
        const filename = alt || path.basename(local);
        if (bang) {
          const mimeType = isImagePath(local)
            ? mimeFromFilename(local)
            : isImagePath(filename)
              ? mimeFromFilename(filename)
              : "image/png";
          attachments.push({
            kind: "image",
            source: "local_path",
            localPath: path.resolve(local),
            filename,
            mimeType,
          });
        } else {
          attachments.push({
            kind: "file",
            filename,
            mimeType: mimeFromFilename(filename),
          });
        }
        return "";
      }
      const remote = trustedMediaUrl(target);
      if (!remote) return whole;
      const filename =
        alt || path.basename(decodeURIComponent(remote.pathname)) || "attachment";
      if (bang) {
        attachments.push({
          kind: "image",
          url: remote.toString(),
          filename,
          mimeType: isImagePath(filename) ? mimeFromFilename(filename) : "image/png",
        });
      } else {
        // A signed link is never shown; the file keeps only its name.
        attachments.push({
          kind: "file",
          filename,
          mimeType: mimeFromFilename(filename),
        });
      }
      return "";
    },
  );
  if (attachments.length === 0) return null;
  const markers = stripped.match(SEND_MARKER_RE) ?? [];
  const words = stripped
    .replace(SEND_MARKER_RE, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const attachmentsOnly = words.length === 0;
  const body = attachmentsOnly
    ? attachments.map((a) => a.filename ?? "").filter(Boolean).join("\n")
    : words;
  return {
    text: [body, ...markers].filter(Boolean).join("\n\n"),
    attachments,
    attachmentsOnly,
  };
}

/** Readable one-line form for list previews and titles: links become their
 * names, never paths or signed URLs. */
export function userTextPreview(
  text: string,
  dirs: readonly string[] = bridgeOwnedMediaDirs(),
): string {
  const projected = projectUserAttachments(text, dirs);
  if (!projected) return text;
  return projected.text.replace(SEND_MARKER_RE, "").trim();
}

/** Readers that never upload media (subagent detail) still must not ship a
 * local path: attachments keep their kind and name only. */
export function withoutLocalAttachmentSources<T extends { kind: string; media?: TranscriptMedia }>(
  entry: T,
): T {
  const attachments = entry.media?.attachments;
  if (entry.kind !== "user_text" || !attachments) return entry;
  return {
    ...entry,
    media: {
      ...entry.media,
      attachments: attachments.map((a) => ({
        ...(a.kind ? { kind: a.kind } : {}),
        ...(a.filename ? { filename: a.filename } : {}),
        ...(a.mimeType ? { mimeType: a.mimeType } : {}),
        ...(a.url ? { url: a.url } : {}),
      })),
    },
  };
}
