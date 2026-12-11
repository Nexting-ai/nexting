import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes,
} from "node:crypto";

export type E2EOpenResult =
  | { kind: "plain"; value: string }
  | { kind: "sealed"; value: string }
  | { kind: "foreign_key" }
  | { kind: "corrupt" };

export type E2EStorageKey = {
  keyId: string;
  seal(plain: string, service: string, account: string): string;
  open(value: string, service: string, account: string): E2EOpenResult;
};

const PREFIX = "nexting-e2e-sealed:v1:";
const INFO_AEAD = "nexting-e2e-storage/v1/aead";
const INFO_ID = "nexting-e2e-storage/v1/id";
const NONCE_LEN = 12;
const TAG_LEN = 16;
const SECRET_RE = /^[0-9a-f]{64}$/;

export function isSealedValue(value: string): boolean {
  return value.startsWith(PREFIX);
}

function derive(secret: Buffer, info: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));
}

function aad(service: string, account: string): Buffer {
  return Buffer.from(`nexting-e2e-sealed:v1\n${service}\n${account}`, "utf8");
}

function build(secretHex: string): E2EStorageKey | null {
  if (!SECRET_RE.test(secretHex)) return null;
  const secret = Buffer.from(secretHex, "hex");
  const key = derive(secret, INFO_AEAD);
  const keyId = derive(secret, INFO_ID).subarray(0, 8).toString("hex");
  const head = `${PREFIX}${keyId}:`;

  return {
    keyId,
    seal(plain, service, account) {
      const nonce = randomBytes(NONCE_LEN);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad(service, account));
      const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      const blob = Buffer.concat([nonce, ct, cipher.getAuthTag()]);
      return head + blob.toString("base64");
    },
    open(value, service, account) {
      if (!isSealedValue(value)) return { kind: "plain", value };
      const rest = value.slice(PREFIX.length);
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
        decipher.setAAD(aad(service, account));
        decipher.setAuthTag(blob.subarray(blob.length - TAG_LEN));
        const plain = Buffer.concat([
          decipher.update(blob.subarray(NONCE_LEN, blob.length - TAG_LEN)),
          decipher.final(),
        ]);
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
