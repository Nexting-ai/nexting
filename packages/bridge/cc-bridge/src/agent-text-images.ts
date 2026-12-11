/** Inline images in Claude Code / Codex assistant text → image media.
 *
 * Phones strip `![](…)` markup from Agent prose and render the turn's media
 * rows instead, so an image an Agent embeds as markdown must become a real
 * image row or it silently vanishes. Accepted sources:
 *   • absolute local paths and `file://` URLs (relative paths when the line
 *     records its cwd) — marked as text mentions (local-image-policy.ts);
 *   • media URLs on the operator's own service origin.
 * Other remote URLs are not fetched or forwarded. Code spans/blocks are prose,
 * never images. Deterministic per text: transcript indexes count these rows. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isSelfHostedMediaUrl } from "./bridge-profile.js";
import { mediaFromLocalPath } from "./media-hydrator.js";
import type { TranscriptMedia } from "./types.js";

// ![alt](<target with spaces> "title") or ![alt](target "title")
const MARKDOWN_IMAGE = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
const MAX_IMAGES_PER_TEXT = 20;

function withoutCode(text: string): string {
  return text
    .replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[^\n]*(?=\n|$)|$)/g, "$1")
    .replace(/`[^`\n]*`/g, "");
}

function localTarget(raw: string, cwd: string | undefined): string | null {
  if (raw.startsWith("file:")) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) return null;
  if (path.isAbsolute(raw)) return path.normalize(raw);
  if (raw.startsWith("~") || !cwd || !path.isAbsolute(cwd)) return null;
  return path.resolve(cwd, raw);
}

export function agentTextImageMedia(
  text: string,
  opts: { cwd?: string } = {},
): TranscriptMedia[] {
  if (!text.includes("![")) return [];
  const out: TranscriptMedia[] = [];
  const seen = new Set<string>();
  for (const match of withoutCode(text).matchAll(MARKDOWN_IMAGE)) {
    if (out.length >= MAX_IMAGES_PER_TEXT) break;
    const raw = (match[2] ?? match[3] ?? "").trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    if (/^https:\/\//i.test(raw)) {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        continue;
      }
      if (!isSelfHostedMediaUrl(raw)) continue;
      const filename = path.basename(url.pathname) || undefined;
      const local = filename ? mediaFromLocalPath(filename) : null;
      if (!local) continue; // only image objects
      out.push({ source: "remote_url", url: raw, filename, mimeType: local.mimeType });
      continue;
    }
    const file = localTarget(raw, opts.cwd);
    const media = file ? mediaFromLocalPath(file) : null;
    if (!media) continue;
    out.push({ ...media, localPathOrigin: "mention" });
  }
  return out;
}
