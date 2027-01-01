import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export type E2EOpenResult =
  | { kind: "plain"; value: string }
  | { kind: "sealed"; value: string }
  | { kind: "foreign_key" }
  | { kind: "corrupt" };

export type E2EStorageKey = {
  keyId: string;
  seal(plain: string, service: string, account: string): string;
  sealCompressed(plain: string, service: string, account: string): string | null;
  open(value: string, service: string, account: string): E2EOpenResult;
};

const V1_PREFIX = "nexting-e2e-sealed:v1:";
const V2_PREFIX = "nexting-e2e-sealed:v2:";
const INFO_AEAD = "nexting-e2e-storage/v1/aead";
const INFO_ID = "nexting-e2e-storage/v1/id";
const NONCE_LEN = 12;
const TAG_LEN = 16;
const MAX_COMPRESSED_PLAINTEXT_BYTES = 8 * 1024 * 1024;
const SECRET_RE = /^[0-9a-f]{64}$/;

function envelopePrefix(value: string): typeof V1_PREFIX | typeof V2_PREFIX | null {
  if (value.startsWith(V1_PREFIX)) return V1_PREFIX;
  if (value.startsWith(V2_PREFIX)) return V2_PREFIX;
  return null;
}

export function isSealedValue(value: string): boolean {
  return envelopePrefix(value) !== null;
}

function derive(secret: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));
}

function aad(prefix: string, service: string, account: string): Buffer {
  return Buffer.from(`${prefix.slice(0, -1)}\n${service}\n${account}`, "utf8");
}

function build(secretHex: string): E2EStorageKey | null {
  if (!SECRET_RE.test(secretHex)) return null;
  const secret = Buffer.from(secretHex, "hex");
  const key = derive(secret, INFO_AEAD);
  const keyId = derive(secret, INFO_ID).subarray(0, 8).toString("hex");

  function sealBytes(plain: Buffer, prefix: string, service: string, account: string): string {
    const nonce = randomBytes(NONCE_LEN);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(aad(prefix, service, account));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const blob = Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]);
    return `${prefix}${keyId}:${blob.toString("base64")}`;
  }

  return {
    keyId,
    seal(plain, service, account) {
      return sealBytes(Buffer.from(plain, "utf8"), V1_PREFIX, service, account);
    },
    sealCompressed(plain, service, account) {
      if (Buffer.byteLength(plain, "utf8") > MAX_COMPRESSED_PLAINTEXT_BYTES) return null;
      const data = Buffer.from(plain, "utf8");
      const compressed = deflateRawSync(data);
      if (compressed.length >= data.length) return null;
      return sealBytes(compressed, V2_PREFIX, service, account);
    },
    open(value, service, account) {
      const prefix = envelopePrefix(value);
      if (prefix === null) return { kind: "plain", value };
      const rest = value.slice(prefix.length);
      const sep = rest.indexOf(":");
      if (sep < 0) return { kind: "corrupt" };
      if (rest.slice(0, sep) !== keyId) return { kind: "foreign_key" };
      const b64 = rest.slice(sep + 1);
      const blob = Buffer.from(b64, "base64");
      if (blob.toString("base64") !== b64) return { kind: "corrupt" };
      if (blob.length < NONCE_LEN + TAG_LEN) return { kind: "corrupt" };
      try {
        const decipher = createDecipheriv(
          "aes-256-gcm",
          key,
          blob.subarray(0, NONCE_LEN),
        );
        decipher.setAAD(aad(prefix, service, account));
        decipher.setAuthTag(blob.subarray(blob.length - TAG_LEN));
        const authenticated = Buffer.concat([
          decipher.update(blob.subarray(NONCE_LEN, blob.length - TAG_LEN)),
          decipher.final(),
        ]);
        const plain = prefix === V2_PREFIX
          ? inflateRawSync(authenticated, { maxOutputLength: MAX_COMPRESSED_PLAINTEXT_BYTES })
          : authenticated;
        return { kind: "sealed", value: plain.toString("utf8") };
      } catch {
        return { kind: "corrupt" };
      }
    },
  };
}

export function e2eStorageKey(secretHex: string): E2EStorageKey | null {
  return build(secretHex);
}

export type E2EStorageErrorCode =
  | "e2e_storage_unavailable"
  | "e2e_storage_corrupt";

/** A sealed E2E item cannot be used: no key (unavailable) or failed integrity
 *  (corrupt). Callers fail closed; the message is only the reason code. */
export class E2EStorageError extends Error {
  readonly code: E2EStorageErrorCode;
  constructor(code: E2EStorageErrorCode) {
    super(code);
    this.name = "E2EStorageError";
    this.code = code;
  }
}
