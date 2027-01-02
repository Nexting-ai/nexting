import type { MediaAttachment } from "../types.js";
import { mediaOrigins } from "../product.js";
import { relayEndpoints } from "../relay-endpoints.js";

const maximumBytes = 20 * 1024 * 1024;

export function trustedMediaUrl(address: string, relay?: string): boolean {
  try {
    const url = new URL(address);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    if (mediaOrigins.length) return mediaOrigins.includes(url.origin);
    const configured = relayEndpoints(relay);
    return !!configured && url.origin === new URL(configured.http).origin;
  } catch {
    return false;
  }
}

export function boundedInlineMedia(data: string) {
  const error = "media attachment too large";
  if (data.length > Math.ceil(maximumBytes / 3) * 4) throw new Error(error);
  if (data.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(data)) throw new Error("Invalid media data");
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > maximumBytes) throw new Error(error);
  if (bytes.length === 0) throw new Error("Empty media");
  return bytes;
}

export async function* readAttachment(attachment: MediaAttachment, relay?: string) {
  if (!attachment.url) {
    yield boundedInlineMedia(attachment.data ?? "");
    return;
  }
  if (!trustedMediaUrl(attachment.url, relay)) throw new Error("Unknown media origin");
  const response = await fetch(attachment.url, {
    redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maximumBytes) {
    await response.body?.cancel();
    throw new Error("Media unavailable or too large");
  }
  // Stream one bounded chunk at a time. The caller owns partial-file cleanup.
  let length = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximumBytes) {
        await reader.cancel();
        throw new Error("media attachment too large");
      }
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
  if (!length) throw new Error("Empty media");
}
