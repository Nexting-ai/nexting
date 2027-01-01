import { createCipheriv, hkdfSync } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { e2eStorageKey, isSealedValue } from "../src/e2e/storage-seal.js";

const SECRET_A =
  "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const SECRET_B = "ff".repeat(32);
const SVC = "pinclaw-bridge-e2e";
const ACC = "identity";

function mustKey(hex: string) {
  const k = e2eStorageKey(hex);
  if (!k) throw new Error("key");
  return k;
}

describe("e2e storage seal", () => {
  it("round trips and never leaks plaintext", () => {
    const k = mustKey(SECRET_A);
    const sealed = k.seal("super-secret-plaintext", SVC, ACC);
    expect(isSealedValue(sealed)).toBe(true);
    expect(sealed).not.toContain("super-secret-plaintext");
    expect(
      Buffer.from(sealed.split(":")[3] ?? "", "base64").toString("utf8"),
    ).not.toContain("super-secret-plaintext");
    expect(k.open(sealed, SVC, ACC)).toEqual({
      kind: "sealed",
      value: "super-secret-plaintext",
    });
  });

  it("uses a fresh nonce per seal", () => {
    const k = mustKey(SECRET_A);
    expect(k.seal("x", SVC, ACC)).not.toBe(k.seal("x", SVC, ACC));
  });

  it("different service or account is corrupt", () => {
    const k = mustKey(SECRET_A);
    const sealed = k.seal("v", SVC, ACC);
    expect(k.open(sealed, "other", ACC)).toEqual({ kind: "corrupt" });
    expect(k.open(sealed, SVC, "other")).toEqual({ kind: "corrupt" });
  });

  it("different key is foreign_key", () => {
    const sealed = mustKey(SECRET_A).seal("v", SVC, ACC);
    const other = mustKey(SECRET_B);
    expect(other.keyId).not.toBe(mustKey(SECRET_A).keyId);
    expect(other.open(sealed, SVC, ACC)).toEqual({ kind: "foreign_key" });
  });

  it("flipped byte or truncation is corrupt", () => {
    const k = mustKey(SECRET_A);
    const sealed = k.seal("value", SVC, ACC);
    const idx = sealed.lastIndexOf(":") + 1;
    const blob = Buffer.from(sealed.slice(idx), "base64");
    blob[blob.length - 1] ^= 1;
    expect(
      k.open(sealed.slice(0, idx) + blob.toString("base64"), SVC, ACC),
    ).toEqual({ kind: "corrupt" });
    expect(k.open(sealed.slice(0, idx) + "AAAA", SVC, ACC)).toEqual({
      kind: "corrupt",
    });
    expect(k.open("nexting-e2e-sealed:v1:nokeyid", SVC, ACC)).toEqual({
      kind: "corrupt",
    });
  });

  it("plain passes through; bad secret gives null", () => {
    const k = mustKey(SECRET_A);
    expect(k.open('{"a":1}', SVC, ACC)).toEqual({
      kind: "plain",
      value: '{"a":1}',
    });
    expect(isSealedValue('{"a":1}')).toBe(false);
    expect(e2eStorageKey("abc")).toBeNull();
    expect(e2eStorageKey(SECRET_A.toUpperCase())).toBeNull();
    expect(e2eStorageKey("g".repeat(64))).toBeNull();
  });

  it("pins the wire format with a literal vector", () => {
    const k = mustKey(SECRET_A);
    expect(k.keyId).toBe("347bc981451f215f");
    expect(
      k.open(
        "nexting-e2e-sealed:v1:347bc981451f215f:BwcHBwcHBwcHBwcHyBRFlGQek6Qqa3m40yg79peKbjuu",
        SVC,
        ACC,
      ),
    ).toEqual({ kind: "sealed", value: "hello" });
  });

  it("matches an inline AES-256-GCM recomputation", () => {
    const k = mustKey(SECRET_A);
    const sealed = k.seal("hello", SVC, ACC);
    const blob = Buffer.from(sealed.split(":")[3] ?? "", "base64");
    const nonce = blob.subarray(0, 12);
    const key = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.from(SECRET_A, "hex"),
        Buffer.alloc(0),
        "nexting-e2e-storage/v1/aead",
        32,
      ),
    );
    const c = createCipheriv("aes-256-gcm", key, nonce);
    c.setAAD(Buffer.from(`nexting-e2e-sealed:v1\n${SVC}\n${ACC}`));
    const ct = Buffer.concat([c.update("hello", "utf8"), c.final()]);
    expect(Buffer.concat([nonce, ct, c.getAuthTag()]).equals(blob)).toBe(true);
  });

  it("flipped nonce or ciphertext byte is corrupt", () => {
    const k = mustKey(SECRET_A);
    const sealed = k.seal("some value", SVC, ACC);
    const idx = sealed.lastIndexOf(":") + 1;
    for (const pos of [0, 12]) {
      const blob = Buffer.from(sealed.slice(idx), "base64");
      blob[pos] ^= 1;
      expect(
        k.open(sealed.slice(0, idx) + blob.toString("base64"), SVC, ACC),
      ).toEqual({ kind: "corrupt" });
    }
  });

  it("empty string round trips; empty or non-canonical blob is corrupt", () => {
    const k = mustKey(SECRET_A);
    const sealed = k.seal("", SVC, ACC);
    expect(k.open(sealed, SVC, ACC)).toEqual({ kind: "sealed", value: "" });
    const head = `nexting-e2e-sealed:v1:${k.keyId}:`;
    expect(k.open(head, SVC, ACC)).toEqual({ kind: "corrupt" });
    expect(k.open(sealed + "!", SVC, ACC)).toEqual({ kind: "corrupt" });
    expect(k.open(sealed + "=", SVC, ACC)).toEqual({ kind: "corrupt" });
  });

  it("authenticates the compressed format, service, account and ciphertext", () => {
    const k = mustKey(SECRET_A);
    const plain = '{"receipts":["old-receipt"]}'.repeat(1000);
    const sealed = k.sealCompressed(plain, SVC, ACC)!;
    expect(sealed).toMatch(/^nexting-e2e-sealed:v2:/);
    expect(isSealedValue(sealed)).toBe(true);
    expect(sealed.length).toBeLessThan(k.seal(plain, SVC, ACC).length);
    expect(sealed).not.toContain("old-receipt");
    expect(k.open(sealed, SVC, ACC)).toEqual({ kind: "sealed", value: plain });
    expect(k.open(sealed, "other", ACC)).toEqual({ kind: "corrupt" });
    expect(k.open(sealed, SVC, "other")).toEqual({ kind: "corrupt" });
    expect(mustKey(SECRET_B).open(sealed, SVC, ACC)).toEqual({ kind: "foreign_key" });
    expect(k.open(sealed.replace(":v2:", ":v1:"), SVC, ACC)).toEqual({ kind: "corrupt" });
    const split = sealed.lastIndexOf(":") + 1;
    const blob = Buffer.from(sealed.slice(split), "base64");
    blob[blob.length - 1] ^= 1;
    expect(k.open(sealed.slice(0, split) + blob.toString("base64"), SVC, ACC))
      .toEqual({ kind: "corrupt" });
  });

  it("bounds both compression and authenticated inflation", () => {
    const k = mustKey(SECRET_A);
    const limit = 8 * 1024 * 1024;
    expect(k.sealCompressed("a", SVC, ACC)).toBeNull();
    const large = "x".repeat(limit + 1);
    expect(k.sealCompressed(large, SVC, ACC)).toBeNull();

    // An authentic compressed value still needs a hard decompression bound.
    const key = Buffer.from(hkdfSync(
      "sha256", Buffer.from(SECRET_A, "hex"), Buffer.alloc(0), "nexting-e2e-storage/v1/aead", 32,
    ));
    const nonce = Buffer.alloc(12, 5);
    const c = createCipheriv("aes-256-gcm", key, nonce);
    c.setAAD(Buffer.from(`nexting-e2e-sealed:v2\n${SVC}\n${ACC}`));
    const ciphertext = Buffer.concat([c.update(deflateRawSync(large)), c.final()]);
    const encoded = Buffer.concat([nonce, ciphertext, c.getAuthTag()]).toString("base64");
    expect(k.open(`nexting-e2e-sealed:v2:${k.keyId}:${encoded}`, SVC, ACC))
      .toEqual({ kind: "corrupt" });
  });
});
