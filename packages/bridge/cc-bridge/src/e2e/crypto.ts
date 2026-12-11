import {
  randomBytes,
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  createPublicKey,
  createPrivateKey,
  diffieHellman,
  hkdfSync,
} from "node:crypto";

const ALG = "aes-256-gcm";
const ENV_PREFIX = "e2e:v1:";
const WRAP_PREFIX = "wrap:v1:";
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function generateCEK(): Buffer {
  // 32-byte key (Uint8Array-compatible); Swift/Kotlin treat as raw bytes.
  return randomBytes(32);
}

export function sealEnvelope(
  plaintext: string,
  cek: Buffer,
  aad: string,
): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALG, cek, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ENV_PREFIX + Buffer.concat([nonce, ct, tag]).toString("base64");
}

export function openEnvelope(sealed: string, cek: Buffer, aad: string): string {
  if (!sealed.startsWith(ENV_PREFIX)) throw new Error("not an e2e envelope");
  const buf = Buffer.from(sealed.slice(ENV_PREFIX.length), "base64");
  if (buf.length < 12 + 16) throw new Error("envelope too short");
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(12, buf.length - 16);
  const decipher = createDecipheriv(ALG, cek, nonce);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return decipher.update(ct, undefined, "utf8") + decipher.final("utf8");
}

export function isEnvelope(v: unknown): v is string {
  return typeof v === "string" && v.startsWith(ENV_PREFIX);
}

export type DeviceKeyPair = { publicKeyB64: string; privateKeyB64: string };

export function generateDeviceKeyPair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return {
    publicKeyB64: publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64"),
    privateKeyB64: privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
  };
}

// HKDF-SHA256: salt = UTF-8(sessionId), info = UTF-8("pinclaw-e2e-cek-wrap"), L=32.
// Must match cloud/iOS/Android byte-for-byte or unwrap fails silently.
function deriveWrapKey(shared: Buffer, salt: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.from(salt, "utf8"),
      "pinclaw-e2e-cek-wrap",
      32,
    ),
  );
}

export function wrapCEK(
  cek: Buffer,
  recipientPubB64: string,
  sessionId: string,
): string {
  const eph = generateKeyPairSync("x25519");
  const recipientPub = createPublicKey({
    key: Buffer.from(recipientPubB64, "base64"),
    type: "spki",
    format: "der",
  });
  const shared = Buffer.from(
    diffieHellman({ privateKey: eph.privateKey, publicKey: recipientPub }),
  );
  const wrapKey = deriveWrapKey(shared, sessionId);
  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALG, wrapKey, nonce);
  const ct = Buffer.concat([cipher.update(cek), cipher.final()]);
  const tag = cipher.getAuthTag();
  const ephPub = eph.publicKey.export({ type: "spki", format: "der" });
  return (
    WRAP_PREFIX + Buffer.concat([ephPub, nonce, ct, tag]).toString("base64")
  );
}

export function unwrapCEK(
  wrapped: string,
  recipientPrivB64: string,
  sessionId: string,
): Buffer {
  if (!wrapped.startsWith(WRAP_PREFIX)) throw new Error("not a wrapped key");
  const buf = Buffer.from(wrapped.slice(WRAP_PREFIX.length), "base64");
  if (buf.length < 44 + 12 + 16) throw new Error("wrapped key too short");
  const ephPubDer = buf.subarray(0, 44); // X25519 SPKI DER is 44 bytes
  const nonce = buf.subarray(44, 56);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(56, buf.length - 16);
  const ephPub = createPublicKey({
    key: ephPubDer,
    type: "spki",
    format: "der",
  });
  const priv = createPrivateKey({
    key: Buffer.from(recipientPrivB64, "base64"),
    type: "pkcs8",
    format: "der",
  });
  const shared = Buffer.from(
    diffieHellman({ privateKey: priv, publicKey: ephPub }),
  );
  const wrapKey = deriveWrapKey(shared, sessionId);
  const decipher = createDecipheriv(ALG, wrapKey, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/**
 * Binary-oriented AES-256-GCM seal/open.
 *
 * Layout on wire: nonce[12] || ciphertext || tag[16]
 * No text prefix — the metadata `encrypted:true` flag marks blobs encrypted.
 * AAD for media: `${sessionId}|0|media`
 */
export function sealBytes(data: Buffer, cek: Buffer, aad: string): Buffer {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALG, cek, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([nonce, ct, tag]);
}

export function openBytes(buf: Buffer, cek: Buffer, aad: string): Buffer {
  if (buf.length < 12 + 16) throw new Error("encrypted buffer too short");
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(12, buf.length - 16);
  const decipher = createDecipheriv(ALG, cek, nonce);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// Human-verification fingerprint (~50 bits base32), NOT a secret. Order-independent.
export function safetyNumber(pubA: string, pubB: string): string {
  const [x, y] = [pubA, pubB].sort();
  const h = createHash("sha256").update(x).update(y).digest();
  let s = "";
  for (let i = 0; i < 10; i++) s += B32[h[i] & 31];
  return s.slice(0, 5) + "-" + s.slice(5);
}
