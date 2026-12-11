/** Codex built-in image generation → phone-visible image rows.
 *
 * Codex records a generation in two shapes:
 *   • rollout `event_msg.item_completed` → `{ type: "Extension", kind: "image_gen.generation",
 *     status, savedPath, result: <base64 PNG>, revisedPrompt, failure }`
 *   • Desktop/app-server items → `{ type: "imageGeneration", status, src | savedPath | result, failure }`
 * Generations made inside a JS `exec` cell have no `imagegen` function call; this
 * item is the only record, so it is the single source of truth.
 *
 * Codex App collects a turn's completed generated images into one gallery after
 * the final answer; clients reproduce that placement from `subtype`. The prompt
 * stays on the Mac — only the image itself is transported. */
import { closeSync, openSync, readSync } from "node:fs";
import type { TranscriptEntry, TranscriptMedia } from "../types.js";
import { mediaFromImageBlock, mediaFromLocalPath } from "../media-hydrator.js";

export const CODEX_GENERATED_IMAGE_SUBTYPE = "codex_generated_image";

function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function isCodexImageGenerationItem(item: Record<string, unknown>): boolean {
  const type = string(item.type);
  return (type === "Extension" && string(item.kind) === "image_gen.generation")
    || type === "imageGeneration" || type === "image_generation";
}

/** PNG IHDR width/height, so the phone can lay out the real aspect ratio. */
function pngSize(head: Buffer): { width: number; height: number } | null {
  if (head.length < 24 || head.readUInt32BE(0) !== 0x89504e47 || head.toString("latin1", 12, 16) !== "IHDR") return null;
  const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

// A saved image never changes; re-parses of the same rollout must not repeat file I/O.
const savedHeads = new Map<string, Buffer>();

/** First PNG bytes of a saved image, or null when the file is gone. */
function savedHead(file: string): Buffer | null {
  const cached = savedHeads.get(file);
  if (cached) return cached;
  const head = Buffer.alloc(24);
  let fd: number | undefined;
  let read: Buffer | null = null;
  try { fd = openSync(file, "r"); read = head.subarray(0, readSync(fd, head, 0, 24, 0)); }
  catch { read = null; }
  finally { if (fd !== undefined) closeSync(fd); }
  if (!read) return null; // a missing file may still be written; never cache absence
  if (savedHeads.size >= 512) savedHeads.delete(savedHeads.keys().next().value!);
  savedHeads.set(file, read);
  return read;
}

function withSize(media: TranscriptMedia, head: Buffer): TranscriptMedia {
  const size = pngSize(head);
  return size ? { ...media, ...size } : media;
}

/** Saved file first (smaller upload source); embedded base64 covers a moved/deleted file. */
function generatedMedia(item: Record<string, unknown>): TranscriptMedia | null {
  const savedPath = string(item.savedPath) || string(item.saved_path);
  const head = savedPath ? savedHead(savedPath) : null;
  const saved = head ? mediaFromLocalPath(savedPath) : null;
  if (saved && head) return withSize(saved, head);
  const src = string(item.src);
  const fromSrc = src ? mediaFromImageBlock({ url: src }) : null;
  if (fromSrc) return fromSrc;
  const result = string(item.result);
  if (!result) return null;
  const embedded = mediaFromImageBlock({ data: result, mimeType: "image/png" });
  return embedded && withSize(embedded, Buffer.from(result.slice(0, 64), "base64"));
}

function failureText(failure: unknown): string {
  if (typeof failure === "string") return failure;
  if (!failure || typeof failure !== "object") return "";
  const f = failure as Record<string, unknown>;
  return string(f.message) || string(f.type);
}

/** Returns null for non-image items; [] while a generation is still running. */
export function codexGeneratedImageEntries(
  item: Record<string, unknown>,
  timestamp: string | null | undefined,
): TranscriptEntry[] | null {
  if (!isCodexImageGenerationItem(item)) return null;
  const id = string(item.id) || string(item.call_id);
  const base = { ...(id ? { uuid: `generated-image-${id}` } : {}), timestamp: timestamp ?? null };
  const status = string(item.status).toLowerCase();
  const failure = item.failure ?? item.error;
  if (failure || status === "failed" || status === "error") {
    const reason = failureText(failure).slice(0, 300);
    return [{
      kind: "tool_use",
      ...base,
      name: "codex_activity",
      // `activity` lets phones localize; `title` is the English fallback for older apps.
      inputJson: JSON.stringify({ title: reason ? `Image generation failed: ${reason}` : "Image generation failed",
        activity: "image_generation_failed", ...(reason ? { reason } : {}) }),
    }];
  }
  const media = generatedMedia(item);
  if (!media) return [];
  return [{
    kind: "image",
    subtype: CODEX_GENERATED_IMAGE_SUBTYPE,
    ...base,
    media,
  }];
}
