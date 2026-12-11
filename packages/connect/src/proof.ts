// The computer proves possession of its long-lived X25519 identity key with
// the same scheme as the hosted relay (packages/relay/src/identity.ts): a fresh
// server ephemeral key, HKDF over the X25519 shared secret salted by the
// nonce, and an HMAC over a transcript that binds this service's origin.
// Only WebCrypto is used so the code runs in a Worker and in Node.

export const PROOF_INFO = "nexting-agent-control hosted computer proof v1";
export const PROOF_PURPOSE = "tunnel";

const encoder = new TextEncoder();

export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
export function base64Decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  return base64Decode(padded + "=".repeat((4 - (padded.length % 4)) % 4));
}

/** Raw X25519 public key from canonical standard base64, or null. */
export function rawPublicKey(value: unknown): Uint8Array | null {
  if (typeof value !== "string" || value.length !== 44 || !/^[A-Za-z0-9+/]{43}=$/.test(value)) return null;
  let bytes: Uint8Array;
  try { bytes = base64Decode(value); } catch { return null; }
  if (bytes.length !== 32 || base64Encode(bytes) !== value) return null;
  return bytes;
}

export async function computerIdFor(raw: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw));
  return base64UrlEncode(digest).slice(0, 16);
}

/** DNS label for a computer: the 12 bytes behind its id, base32 lowercase
 * (20 characters). Case-insensitive DNS cannot carry the mixed-case id. */
export function hostLabel(computerId: string): string {
  if (!/^[A-Za-z0-9_-]{16}$/.test(computerId)) throw new Error("computer_id_invalid");
  const bytes = base64UrlDecode(computerId);
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let bits = 0, value = 0, out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export type ProofContext = {
  origin: string; challengeId: string; computerId: string; identityPublicKey: string;
  serverPublicKey: string; nonce: string; purpose: string;
};
export function proofTranscript(c: ProofContext): string {
  return JSON.stringify(["nexting-agent-control-hosted-proof-v1", c.origin, c.challengeId, c.computerId,
    c.identityPublicKey, c.serverPublicKey, c.nonce, c.purpose]);
}

export type ServerEphemeral = { privateKey: string; publicKey: string };
export async function newServerEphemeral(): Promise<ServerEphemeral> {
  const pair = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey) as ArrayBuffer);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey) as ArrayBuffer);
  return { privateKey: base64Encode(pkcs8), publicKey: base64Encode(raw) };
}

/** HMAC key from X25519(server ephemeral, computer identity). */
async function proofHmacKey(serverPrivateKey: string, identityRaw: Uint8Array, nonce: Uint8Array): Promise<CryptoKey> {
  const privateKey = await crypto.subtle.importKey("pkcs8", base64Decode(serverPrivateKey), { name: "X25519" }, false, ["deriveBits"]);
  const publicKey = await crypto.subtle.importKey("raw", identityRaw, { name: "X25519" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: publicKey } as never, privateKey, 256));
  if (shared.every(byte => byte === 0)) throw new Error("identity_public_key_invalid");
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const keyBytes = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: nonce, info: encoder.encode(PROOF_INFO) }, ikm, 256);
  return crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
}

/** Constant-time check of the computer's proof. */
export async function verifyProof(serverPrivateKey: string, context: ProofContext, proof: unknown): Promise<boolean> {
  if (typeof proof !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
  const identityRaw = rawPublicKey(context.identityPublicKey);
  if (!identityRaw) return false;
  let key: CryptoKey;
  try { key = await proofHmacKey(serverPrivateKey, identityRaw, base64Decode(context.nonce)); } catch { return false; }
  return crypto.subtle.verify("HMAC", key, base64UrlDecode(proof), encoder.encode(proofTranscript(context)));
}
