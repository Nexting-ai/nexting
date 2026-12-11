import { createHmac, timingSafeEqual } from "node:crypto";

export type ChannelRole = "client" | "server";
export type ChannelEngine = "cc" | "codex";

/** HMAC-SHA256 hex over the v2 transcript; the key is the raw secret bytes. */
export function channelProof(secret: string, role: ChannelRole, engine: ChannelEngine, serverNonce: string, clientNonce: string): string {
  return createHmac("sha256", Buffer.from(secret, "hex"))
    .update(`nexting-engine-channel/v2\n${role}\n${engine}\n${serverNonce}\n${clientNonce}`)
    .digest("hex");
}

export function proofMatches(a: string, b: string): boolean {
  return a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}
