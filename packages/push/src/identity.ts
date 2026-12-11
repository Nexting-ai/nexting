import { createHash } from "node:crypto";

/**
 * computerId: SHA-256 of the computer identity public key (raw 32-byte
 * X25519), base64url, first 16 characters. The relay (packages/relay/src/identity.ts)
 * and the computer (deploy/computer-identity.mjs) use the same derivation;
 * each package keeps its own copy with the same test vectors
 * (RFC 7748 section 6.1 public keys) so they cannot drift silently.
 */
export const COMPUTER_ID_LENGTH = 16;

export function computerIdFromPublicKey(raw: Uint8Array): string {
  if (raw.byteLength !== 32) throw new Error("computer_public_key_invalid");
  return createHash("sha256").update(raw).digest("base64url").slice(0, COMPUTER_ID_LENGTH);
}

/** Rejects the many base64 spellings of the same bytes, so the transcript a
 * computer answers is a function of its key alone. */
export function decodeCanonicalBase64(value: unknown, expectedBytes: number): Buffer | null {
  if (typeof value !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64");
  return decoded.byteLength === expectedBytes && decoded.toString("base64") === value ? decoded : null;
}

/** Logs may carry at most this much of a computerId. */
export function computerLogPrefix(computerId: string): string {
  return computerId.slice(0, 4);
}
