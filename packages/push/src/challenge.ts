import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID, timingSafeEqual, type KeyObject } from "node:crypto";
import { computerIdFromPublicKey, decodeCanonicalBase64 } from "./identity.js";

/**
 * Proof that the caller holds the computer identity private key.
 *
 * 1. The gateway makes an ephemeral X25519 key, derives a key with the
 *    computer's public key (HKDF-SHA256) and seals a random 32-byte secret
 *    with AES-256-GCM. The transcript below is the AAD, so the computer sees
 *    exactly which gateway, key and lifetime it is answering.
 * 2. The computer opens it and returns HMAC-SHA256(secret, proof input).
 * 3. The gateway stores only SHA-256 of the expected proof: reading the
 *    database is not enough to forge an answer. Each challenge is single use.
 *
 * Same shape as Orca's PushHostChallengeStore, with Node's X25519/AES-GCM in
 * place of nacl.box so the computer needs no extra dependency.
 */
export const CHALLENGE_VERSION = "nexting-push-challenge-v1";
const SPKI_X25519 = Buffer.from("302a300506032b656e032100", "hex");
const PKCS8_X25519 = Buffer.from("302e020100300506032b656e04220420", "hex");

export type ChallengeResponse = {
  v: 1; challengeId: string; computerId: string;
  gatewayEphemeralPublicKeyB64: string; nonceB64: string; ciphertextB64: string;
  issuedAt: number; expiresAt: number;
};
export type IssuedChallenge = { response: ChallengeResponse; proofHash: string };

export function x25519PublicKey(raw: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, raw]), format: "der", type: "spki" });
}
export function x25519PrivateKey(raw: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, raw]), format: "der", type: "pkcs8" });
}
export function rawPublicKey(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: "der", type: "spki" })).subarray(SPKI_X25519.length);
}

export function challengeTranscript(input: { gatewayOrigin: string; challengeId: string; computerId: string; hostPublicKeyB64: string;
  gatewayEphemeralPublicKeyB64: string; issuedAt: number; expiresAt: number }): string {
  return JSON.stringify([CHALLENGE_VERSION, input.gatewayOrigin, input.challengeId, input.computerId, input.hostPublicKeyB64,
    input.gatewayEphemeralPublicKeyB64, input.issuedAt, input.expiresAt]);
}
const proofInput = (transcript: string): Buffer => Buffer.from("nexting-push-proof-v1\n" + transcript, "utf8");
function sealingKey(shared: Buffer, challengeId: string): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, Buffer.from(challengeId, "utf8"), CHALLENGE_VERSION, 32));
}
export function proofDigest(proof: Uint8Array): string { return createHash("sha256").update(proof).digest("base64url"); }
export function digestsEqual(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function issueChallenge(hostPublicKeyB64: string, gatewayOrigin: string, ttlMs: number, now: number): IssuedChallenge | null {
  const hostPublicKey = decodeCanonicalBase64(hostPublicKeyB64, 32);
  if (!hostPublicKey) return null;
  let shared: Buffer;
  const ephemeral = generateKeyPairSync("x25519");
  try { shared = Buffer.from(diffieHellman({ privateKey: ephemeral.privateKey, publicKey: x25519PublicKey(hostPublicKey) })); }
  catch { return null; }
  // A low-order public key yields an all-zero secret: refuse it.
  if (shared.every(byte => byte === 0)) return null;
  const challengeId = randomUUID();
  const computerId = computerIdFromPublicKey(hostPublicKey);
  const gatewayEphemeralPublicKeyB64 = rawPublicKey(ephemeral.publicKey).toString("base64");
  const issuedAt = now, expiresAt = now + ttlMs;
  const transcript = challengeTranscript({ gatewayOrigin, challengeId, computerId, hostPublicKeyB64, gatewayEphemeralPublicKeyB64, issuedAt, expiresAt });
  const secret = randomBytes(32), nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sealingKey(shared, challengeId), nonce);
  cipher.setAAD(Buffer.from(transcript, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
  const expected = createHmac("sha256", secret).update(proofInput(transcript)).digest();
  return {
    proofHash: proofDigest(expected),
    response: { v: 1, challengeId, computerId, gatewayEphemeralPublicKeyB64, nonceB64: nonce.toString("base64"),
      ciphertextB64: ciphertext.toString("base64"), issuedAt, expiresAt },
  };
}

/** The computer's half. Exported for its client and for tests. */
export function answerChallenge(challenge: ChallengeResponse, identity: { privateKey: KeyObject; publicKeyB64: string },
  gatewayOrigin: string, now: number, maxTtlMs = 60_000): string {
  const ephemeral = decodeCanonicalBase64(challenge.gatewayEphemeralPublicKeyB64, 32);
  const nonce = decodeCanonicalBase64(challenge.nonceB64, 12);
  const sealed = decodeCanonicalBase64(challenge.ciphertextB64, 48);
  if (!ephemeral || !nonce || !sealed) throw new Error("push_challenge_invalid");
  if (challenge.expiresAt <= now || challenge.expiresAt - challenge.issuedAt > maxTtlMs) throw new Error("push_challenge_expired");
  const computerId = computerIdFromPublicKey(Buffer.from(identity.publicKeyB64, "base64"));
  if (challenge.computerId !== computerId) throw new Error("push_challenge_identity_mismatch");
  const transcript = challengeTranscript({ gatewayOrigin, challengeId: challenge.challengeId, computerId, hostPublicKeyB64: identity.publicKeyB64,
    gatewayEphemeralPublicKeyB64: challenge.gatewayEphemeralPublicKeyB64, issuedAt: challenge.issuedAt, expiresAt: challenge.expiresAt });
  const shared = Buffer.from(diffieHellman({ privateKey: identity.privateKey, publicKey: x25519PublicKey(ephemeral) }));
  const decipher = createDecipheriv("aes-256-gcm", sealingKey(shared, challenge.challengeId), nonce);
  decipher.setAAD(Buffer.from(transcript, "utf8"));
  decipher.setAuthTag(sealed.subarray(32));
  const secret = Buffer.concat([decipher.update(sealed.subarray(0, 32)), decipher.final()]);
  return createHmac("sha256", secret).update(proofInput(transcript)).digest().toString("base64");
}
