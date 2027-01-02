import { basename } from "node:path";
import { relayEndpoints } from "../relay-endpoints.js";
import type { RelayConfig } from "../types.js";

export type MediaUpload = (fileName: string, content: Buffer, mimeType: string) => Promise<string | null>;

// The existing opt-in for publishing generated media is a process credential.
// Never send data from a named account, a disabled relay or a different operator.
export function mediaUploadFor(
  accountId: string,
  relay: { url: string; token: string } | undefined,
  env: Pick<RelayConfig, "url" | "token">,
  fallback?: string,
): MediaUpload | undefined {
  if (accountId !== "default" || !relay || !env.token || relay.token !== env.token) return;
  const base = relayEndpoints(env.url ?? fallback);
  if (!base || base.websocket !== relay.url) return;
  const relayToken = relay.token;
  return async (fileName, content, mimeType) => {
    try {
      const response = await fetch(base.http + "/api/v1/relay/media-upload", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ relayToken, data: content.toString("base64"), mimeType, filename: basename(fileName) }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      const result = await response.json() as { url?: unknown };
      return typeof result?.url === "string" && result.url.trim() ? result.url : null;
    } catch {
      // A local result remains available even when the optional upload fails.
      return null;
    }
  };
}
