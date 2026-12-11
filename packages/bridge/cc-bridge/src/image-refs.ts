import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isTrustedMediaUrl } from "./cc-media-localize.js";
import { canonicalMediaUrl } from "./media-resign-client.js";
import {
  mediaFromImageBlock,
  mediaFromLocalPath,
  mimeFromFilename,
  type MediaDownloader,
  type PublicTranscriptMedia,
} from "./media-hydrator.js";
import type { TranscriptMedia } from "./types.js";

const MARKDOWN_IMAGE =
  /!\[([^\]]*)\]\((file:\/\/[^\s)]+|https?:\/\/[^\s)]+|\/[^\s)]+)\)/g;

export function extractMarkdownImageMedia(text: string): TranscriptMedia[] {
  const out: TranscriptMedia[] = [];
  for (const match of text.matchAll(MARKDOWN_IMAGE)) {
    const raw = match[2]?.trim();
    if (!raw) continue;
    const fromBlock = mediaFromImageBlock({ url: raw, filename: match[1] });
    if (fromBlock) {
      out.push(fromBlock);
      continue;
    }
    const local = mediaFromLocalPath(raw);
    if (local) out.push(local);
  }
  return out;
}

export function stripMarkdownImageMarkup(text: string): string {
  return text.replace(MARKDOWN_IMAGE, "").replace(/\n{3,}/g, "\n\n").trim();
}

function imageFilesCandidate(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const numbered = /^\d+\.\s+(\S.+)$/.exec(trimmed);
  return (numbered?.[1] ?? trimmed).trim() || null;
}

function mediaFromImageFilesCandidate(value: string): TranscriptMedia | null {
  const local = mediaFromLocalPath(value);
  if (local) return local;
  if (/^(?:file:\/\/|https?:\/\/)/i.test(value)) {
    return mediaFromImageBlock({ url: value });
  }
  return null;
}

export function extractCursorImageFileMedia(text: string): TranscriptMedia[] {
  const out: TranscriptMedia[] = [];
  for (const match of text.matchAll(
    /<image_files(?:\s[^>]*)?>([\s\S]*?)<\/image_files>/gi,
  )) {
    const body = match[1] ?? "";
    for (const line of body.split(/\r?\n/)) {
      const value = imageFilesCandidate(line);
      if (!value) continue;
      const media = mediaFromImageFilesCandidate(value);
      if (media) out.push(media);
    }
  }
  return out;
}

export function extractAcpContentMedia(content: unknown): TranscriptMedia[] {
  if (!Array.isArray(content)) {
    if (content && typeof content === "object") {
      const one = mediaFromImageBlock(content as Record<string, unknown>);
      return one ? [one] : [];
    }
    return [];
  }
  const out: TranscriptMedia[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      out.push(
        ...extractMarkdownImageMedia(rec.text),
        ...extractCursorImageFileMedia(rec.text),
      );
      continue;
    }
    const media = mediaFromImageBlock(rec);
    if (media) out.push(media);
  }
  return out;
}

export function mediaFromData(
  data: string,
  mimeType: string,
  filename?: string,
): TranscriptMedia {
  return {
    source: "data_uri",
    dataBase64: data,
    mimeType,
    filename: filename ?? `image.${mimeFromFilename(`x.${mimeType.split("/")[1] ?? "jpg"}`).split("/")[1] ?? "jpg"}`,
  };
}

export function publicMediaList(
  media: Array<TranscriptMedia | PublicTranscriptMedia | undefined>,
): PublicTranscriptMedia[] {
  return media.filter((item): item is PublicTranscriptMedia => {
    if (!item) return false;
    return Boolean(item.url || item.thumbUrl || item.mediaId);
  });
}

export function uniqueMediaKey(media: TranscriptMedia): string {
  return (
    media.localPath ??
    media.url ??
    media.dataBase64?.slice(0, 32) ??
    media.filename ??
    path.basename("image")
  );
}

/** Phone → Cursor/Grok image preparation failed. `code` is the stable error
 * the runtime reports to the phone (send/request receipt), so a broken image
 * is visible instead of silently disappearing from the prompt. */
export class PromptImageError extends Error {
  constructor(readonly code: "attachment_unavailable" | "too_many_images" | "encrypted_media_unavailable") {
    super(code);
    this.name = "PromptImageError";
  }
}

export const PROMPT_IMAGE_MAX = 8;
const PROMPT_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const PROMPT_IMAGE_FETCH_TIMEOUT_MS = 20_000;

function sniffImageMime(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function localPathOf(raw: string): string | null {
  if (raw.startsWith("file://")) {
    try {
      return fileURLToPath(raw);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(raw) ? raw : null;
}

type ImageSource = { kind: "remote"; url: string } | { kind: "local"; file: string };

/** Which markdown images the bridge may turn into prompt images. Only
 * Nexting media hosts are downloaded; a third-party URL stays as the user's
 * text and is never fetched. An absolute local path is attached because the
 * prompt goes to a local engine that can already read this computer's files
 * (Next delegates `![image](/abs/path)` to Grok / Cursor); the bytes must
 * still prove to be an image. */
function classifyImageRef(raw: string): ImageSource | null {
  if (/^https?:\/\//i.test(raw)) {
    return isTrustedMediaUrl(raw) ? { kind: "remote", url: raw } : null;
  }
  const file = localPathOf(raw);
  return file ? { kind: "local", file } : null;
}

/** Fresh signed URL for one of this account's own objects (bridge credential,
 * `media-resign-client.ts`); null = gone or not this account's. */
export type PromptImageRenew = (url: string) => Promise<string | null>;

function signedLinkExpired(raw: string, nowMs: number): boolean {
  try {
    const exp = Number(new URL(raw).searchParams.get("exp"));
    return Number.isFinite(exp) && exp > 0 && exp * 1000 <= nowMs;
  } catch {
    return false;
  }
}

/** Download a Nexting attachment; a link whose signature expired (the send or
 * its Retry can arrive hours after the phone signed it) is re-signed once for
 * the SAME object on a Nexting host, never anything else. */
async function downloadAttachment(
  url: string,
  download: MediaDownloader,
  renew: PromptImageRenew | undefined,
): Promise<{ bytes: Buffer; mime: string } | null> {
  const first = signedLinkExpired(url, Date.now())
    ? null
    : await download(url, PROMPT_IMAGE_FETCH_TIMEOUT_MS).catch(() => null);
  if (first || !renew) return first;
  const fresh = await renew(url).catch(() => null);
  if (!fresh || fresh === url || !isTrustedMediaUrl(fresh) ||
      canonicalMediaUrl(fresh) !== canonicalMediaUrl(url)) return null;
  return download(fresh, PROMPT_IMAGE_FETCH_TIMEOUT_MS).catch(() => null);
}

async function loadPromptImage(
  source: ImageSource,
  download: MediaDownloader,
  renew?: PromptImageRenew,
): Promise<{ data: string; mimeType: string }> {
  let bytes: Buffer;
  let mime: string | null;
  if (source.kind === "local") {
    const info = await fsp.stat(source.file);
    if (!info.isFile() || info.size > PROMPT_IMAGE_MAX_BYTES) {
      throw new PromptImageError("attachment_unavailable");
    }
    bytes = await fsp.readFile(source.file);
    // Trust the bytes, not the file name: a renamed non-image never leaves.
    mime = sniffImageMime(bytes);
  } else {
    const got = await downloadAttachment(source.url, download, renew);
    if (!got) throw new PromptImageError("attachment_unavailable");
    bytes = got.bytes;
    mime = got.mime.startsWith("image/") ? got.mime : sniffImageMime(bytes);
  }
  if (!mime || bytes.byteLength === 0 || bytes.byteLength > PROMPT_IMAGE_MAX_BYTES) {
    throw new PromptImageError("attachment_unavailable");
  }
  return { data: bytes.toString("base64"), mimeType: mime };
}

/** Turn the phone's image markdown into inline prompt images for Cursor and
 * Grok (both take ACP image blocks). Media rule: only Nexting media hosts
 * are downloaded and local files must be real images; a
 * Nexting image that cannot be prepared (or more than PROMPT_IMAGE_MAX of them)
 * throws `PromptImageError` so the send fails visibly — never a silently
 * missing photo. The markdown of each attached image is removed from the text;
 * everything else stays as written. */
export async function collectPromptImages(
  content: string,
  download: MediaDownloader,
  opts: { renew?: PromptImageRenew } = {},
): Promise<{ text: string; images: Array<{ data: string; mimeType: string }> }> {
  const refs: Array<{ whole: string; source: ImageSource }> = [];
  for (const match of content.matchAll(MARKDOWN_IMAGE)) {
    const raw = match[2]?.trim();
    if (!raw) continue;
    const source = classifyImageRef(raw);
    if (source) refs.push({ whole: match[0], source });
  }
  if (refs.length === 0) return { text: content, images: [] };
  if (refs.length > PROMPT_IMAGE_MAX) throw new PromptImageError("too_many_images");

  const images: Array<{ data: string; mimeType: string }> = [];
  const attached: string[] = [];
  for (const ref of refs) {
    try {
      images.push(await loadPromptImage(ref.source, download, opts.renew));
      attached.push(ref.whole);
    } catch {
      // A local path that is missing or not an image is just the user's text.
      if (ref.source.kind === "local") continue;
      throw new PromptImageError("attachment_unavailable");
    }
  }
  let text = content;
  for (const whole of attached) text = text.replace(whole, "");
  return { text: text.replace(/\n{3,}/g, "\n\n").trim(), images };
}

/**
 * Pixel size from an image header (PNG, JPEG, GIF, WebP) without decoding.
 * Returns null when the header is not recognised or is truncated.
 */
export function imageHeaderDimensions(bytes: Buffer): { width: number; height: number } | null {
  const valid = (width: number, height: number) =>
    width > 0 && height > 0 && width <= 100_000 && height <= 100_000 ? { width, height } : null;
  try {
    if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 &&
        bytes.subarray(12, 16).toString("ascii") === "IHDR") {
      return valid(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
    }
    if (bytes.length >= 10 && bytes.subarray(0, 4).toString("ascii") === "GIF8") {
      return valid(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
    }
    if (bytes.length >= 30 && bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP") {
      const chunk = bytes.subarray(12, 16).toString("ascii");
      if (chunk === "VP8X") return valid(bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1);
      if (chunk === "VP8 ") return valid(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
      if (chunk === "VP8L") {
        const bits = bytes.readUInt32LE(21);
        return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
      }
      return null;
    }
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) { offset += 1; continue; }
        const marker = bytes[offset + 1]!;
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
          offset += marker === 0xff ? 1 : 2;
          continue;
        }
        const length = bytes.readUInt16BE(offset + 2);
        // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC).
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return valid(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
        }
        if (length < 2) return null;
        offset += 2 + length;
      }
    }
  } catch {
    return null;
  }
  return null;
}
