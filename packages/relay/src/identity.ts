// A hosted relay serves many computers. The tenant is the computer itself:
// its long-lived X25519 identity key, never an account. `computerId` uses the
// same derivation as Orca's `relayHostId`: SHA-256 of the raw 32-byte public
// key, base64url, first 16 characters. The identity key only proves "this is
// that computer"; session keys stay wrapped to the per-engine bridge keys.
import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, timingSafeEqual, type KeyObject } from "node:crypto";

export const COMPUTER_ID = /^[A-Za-z0-9_-]{16}$/;
export const PROOF_PURPOSES = ["register", "resume", "recover"] as const;
export type ProofPurpose = typeof PROOF_PURPOSES[number];
const PROOF_INFO = "nexting-agent-control hosted computer proof v1";

/** Raw X25519 public key from standard base64, or null. */
export function rawPublicKey(value: unknown): Buffer | null {
  if (typeof value !== "string" || value.length !== 44) return null;
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 32 || bytes.toString("base64") !== value) return null;
  // All-zero and other small-order points yield an all-zero shared secret;
  // proof derivation below rejects those, here only the encoding is checked.
  return bytes;
}
export function computerIdFor(raw: Buffer): string {
  if (raw.length !== 32) throw new Error("identity_public_key_invalid");
  return createHash("sha256").update(raw).digest("base64url").slice(0, 16);
}
export function publicKeyObject(raw: Buffer): KeyObject {
  return createPublicKey({ key: { kty: "OKP", crv: "X25519", x: raw.toString("base64url") }, format: "jwk" });
}
export function rawFromKeyObject(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  if (jwk.kty !== "OKP" || jwk.crv !== "X25519" || typeof jwk.x !== "string") throw new Error("identity_public_key_invalid");
  return Buffer.from(jwk.x, "base64url");
}

/** What the computer keeps in its home (mode 0600). */
export type ComputerIdentityFile = { version: 1; privateKey: string; publicKey: string; computerId: string };
export function generateComputerIdentity(): ComputerIdentityFile {
  const { privateKey, publicKey } = generateKeyPairSync("x25519");
  const raw = rawFromKeyObject(publicKey);
  return { version: 1, privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"), publicKey: raw.toString("base64"), computerId: computerIdFor(raw) };
}
export function loadComputerIdentity(value: unknown): { privateKey: KeyObject; publicKey: string; computerId: string } {
  const record = value as Partial<ComputerIdentityFile> | null;
  if (!record || record.version !== 1 || typeof record.privateKey !== "string") throw new Error("computer_identity_invalid");
  const privateKey = createPrivateKey({ key: Buffer.from(record.privateKey, "base64"), format: "der", type: "pkcs8" });
  if (privateKey.asymmetricKeyType !== "x25519") throw new Error("computer_identity_invalid");
  const raw = rawFromKeyObject(createPublicKey(privateKey));
  // A file whose public half or id was edited must not silently become a
  // different tenant: everything is recomputed from the private key.
  if (record.publicKey !== raw.toString("base64") || record.computerId !== computerIdFor(raw)) throw new Error("computer_identity_invalid");
  return { privateKey, publicKey: record.publicKey, computerId: record.computerId };
}

export type ProofContext = {
  origin: string; challengeId: string; computerId: string; identityPublicKey: string;
  serverPublicKey: string; nonce: string; purpose: ProofPurpose;
};
/** Both sides derive the same HMAC key from X25519(identity, server ephemeral).
 * Only the holder of the identity private key (or the relay that issued the
 * challenge) can compute it. The transcript binds the relay origin, so a
 * proof made for one relay cannot be replayed to another. */
export function proofKey(privateKey: KeyObject, peerRaw: Buffer, nonce: Buffer): Buffer {
  const shared = diffieHellman({ privateKey, publicKey: publicKeyObject(peerRaw) });
  if (shared.length !== 32 || shared.every(byte => byte === 0)) throw new Error("identity_public_key_invalid");
  return Buffer.from(hkdfSync("sha256", shared, nonce, PROOF_INFO, 32));
}
export function proofTranscript(context: ProofContext): string {
  return JSON.stringify(["nexting-agent-control-hosted-proof-v1", context.origin, context.challengeId, context.computerId,
    context.identityPublicKey, context.serverPublicKey, context.nonce, context.purpose]);
}
export function computeProof(key: Buffer, context: ProofContext): string {
  return createHmac("sha256", key).update(proofTranscript(context)).digest("base64url");
}
export function proofMatches(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(actual)) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}
