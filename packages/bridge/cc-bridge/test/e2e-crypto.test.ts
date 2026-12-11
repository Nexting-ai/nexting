import { describe, it, expect } from "vitest";
import vector from "./e2e-golden-vectors.json";
import {
  sealEnvelope,
  openEnvelope,
  generateCEK,
  generateDeviceKeyPair,
  wrapCEK,
  unwrapCEK,
  safetyNumber,
  sealBytes,
  openBytes,
} from "../src/e2e/crypto.js";

// Key-wrap vector produced by cloud/api/src/utils/e2e-crypto.ts.
const CLOUD_WRAP = {
  devPriv: "MC4CAQAwBQYDK2VuBCIEIFB+m1UVZOoAhLCokfnH3v00Qv4MXR0Pcm4vgtMLmHNa",
  wrapped:
    "wrap:v1:MCowBQYDK2VuAyEAUsOotS4v+QTF9vgva3Lmza3ci2GdKLSH0iguU1kqL3CTY/HjK/S/ah8tHXbhHBv+qYw089oHy4FJILV274QQagSzznsQyLwMcaU+D6LK2nT8Ey79Ir1aTZQdnFo=",
};

describe("bridge e2e crypto", () => {
  it("uses supported canonical vector metadata", () => {
    expect(vector.version).toBe(1);
    expect(vector.aad).toBe(
      `${vector.sessionId}|${vector.seq}|${vector.field}`,
    );
  });

  it("round-trips its own envelope", () => {
    const cek = generateCEK();
    const sealed = sealEnvelope("hello 世界", cek, "s|1|text");
    expect(openEnvelope(sealed, cek, "s|1|text")).toBe("hello 世界");
  });

  it("opens the canonical cross-language envelope and rejects authentication failures", () => {
    const cek = Buffer.from(vector.cekHex, "hex");
    expect(openEnvelope(vector.envelope, cek, vector.aad)).toBe(
      vector.plaintextUtf8,
    );
    expect(() =>
      openEnvelope(vector.tamperedEnvelope, cek, vector.aad),
    ).toThrow();
    expect(() => openEnvelope(vector.envelope, cek, "other|0|send")).toThrow();
  });

  it("unwraps a CEK wrapped by the cloud module (ECDH interop)", () => {
    const cek = unwrapCEK(
      CLOUD_WRAP.wrapped,
      CLOUD_WRAP.devPriv,
      vector.sessionId,
    );
    expect(cek.toString("hex")).toBe(vector.cekHex);
  });

  it("wrap/unwrap round-trips locally", () => {
    const cek = generateCEK();
    const dev = generateDeviceKeyPair();
    const w = wrapCEK(cek, dev.publicKeyB64, "sess1");
    expect(unwrapCEK(w, dev.privateKeyB64, "sess1").equals(cek)).toBe(true);
  });

  it("safety number is order-independent", () => {
    const a = generateDeviceKeyPair().publicKeyB64;
    const b = generateDeviceKeyPair().publicKeyB64;
    expect(safetyNumber(a, b)).toBe(safetyNumber(b, a));
    expect(safetyNumber(a, b)).toMatch(/^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  });
});

describe("sealBytes / openBytes", () => {
  it("round-trips arbitrary binary data", () => {
    const cek = generateCEK();
    const data = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0xfd]);
    const aad = "sess1|0|media";
    const sealed = sealBytes(data, cek, aad);
    const opened = openBytes(sealed, cek, aad);
    expect(opened.equals(data)).toBe(true);
  });

  it("round-trips UTF-8 text as bytes", () => {
    const cek = generateCEK();
    const data = Buffer.from("你好世界 hello", "utf8");
    const sealed = sealBytes(data, cek, "s1|0|media");
    expect(openBytes(sealed, cek, "s1|0|media").toString("utf8")).toBe(
      "你好世界 hello",
    );
  });

  it("output length is nonce(12) + plaintext + tag(16)", () => {
    const cek = generateCEK();
    const data = Buffer.from("test data");
    const sealed = sealBytes(data, cek, "s|0|media");
    expect(sealed.length).toBe(12 + data.length + 16);
  });

  it("two seals of the same plaintext produce different ciphertexts (random nonce)", () => {
    const cek = generateCEK();
    const data = Buffer.from("same plaintext");
    const a = sealBytes(data, cek, "s|0|media");
    const b = sealBytes(data, cek, "s|0|media");
    expect(a.equals(b)).toBe(false);
  });

  it("throws on auth-tag mismatch (tampered ciphertext)", () => {
    const cek = generateCEK();
    const sealed = sealBytes(Buffer.from("secret"), cek, "s|0|media");
    sealed[12] ^= 0xff; // flip a ciphertext byte
    expect(() => openBytes(sealed, cek, "s|0|media")).toThrow();
  });

  it("throws on AAD mismatch", () => {
    const cek = generateCEK();
    const sealed = sealBytes(Buffer.from("secret"), cek, "s|0|media");
    expect(() => openBytes(sealed, cek, "s|0|WRONG")).toThrow();
  });

  it("throws on wrong key", () => {
    const cek = generateCEK();
    const wrong = generateCEK();
    const sealed = sealBytes(Buffer.from("secret"), cek, "s|0|media");
    expect(() => openBytes(sealed, wrong, "s|0|media")).toThrow();
  });

  it("has no text prefix — raw binary output", () => {
    const cek = generateCEK();
    const sealed = sealBytes(Buffer.from("x"), cek, "s|0|media");
    // Must NOT start with the e2e:v1: envelope prefix
    expect(sealed.toString("utf8", 0, 7)).not.toBe("e2e:v1:");
    expect(Buffer.isBuffer(sealed)).toBe(true);
  });
});
