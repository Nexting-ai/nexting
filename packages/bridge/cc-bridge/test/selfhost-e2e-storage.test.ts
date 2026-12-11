import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { controlledSecurity, type ControlledSecurity } from "./helpers/controlled-security.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { keychainIdentityStore } from "../src/e2e/keychain-identity.js";
import { e2eStorageKey, isSealedValue } from "../src/e2e/storage-seal.js";

const service = "ai.nexting.selfhost.0123456789abcdef01234567.codex";
const rootService = `${service}.storage-root`;
const identityService = `${service}.identity`;
const sessionService = `${service}.sessions`;
const anchorService = `${sessionService}.sender-sequence-anchor`;
const account = "selfhost:synthetic-account";
let directory: string;
let state: string;
let security: ControlledSecurity;
const options = () => ({ platform: "darwin" as const, securityCommand: security.command, securityCommandArgs: security.commandArgs });
const open = () => createSelfHostedE2EStores(service, state, options());
const catalog = () => path.join(state, "e2e-session-catalog.sealed");
const root = () => JSON.parse(security.item(rootService, rootService)!);
const removeItem = (name: string) => {
  const items = security.items(); delete items[`${name}\0${name}`];
  fs.writeFileSync(path.join(directory, "security-items.json"), JSON.stringify(items));
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-e2e-store-"));
  state = path.join(directory, "profile"); fs.mkdirSync(state, { mode: 0o700 });
  security = controlledSecurity(directory);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("self-hosted trusted Keychain root and encrypted file catalog", () => {
  it("persists 16 CEKs, exact identity, and monotonic sequence state across restart without secret argv", () => {
    const first = open();
    const pair = first.identity.load()!;
    for (let n = 0; n < 16; n++) first.persistence.save(account, "codex", `session-${n}`, 1, Buffer.alloc(32, n));
    const before = first.persistence.reserveOutboundSequenceRange!(account, "codex", "bridge", 10);
    const again = open();
    expect(again.identity.load()).toEqual(pair);
    for (let n = 0; n < 16; n++) expect(again.persistence.load(account, "codex", `session-${n}`, 1)).toEqual(Buffer.alloc(32, n));
    const after = again.persistence.reserveOutboundSequenceRange!(account, "codex", "bridge", 10);
    expect(after.start).toBeGreaterThan(before.end);
    expect(again.persistence.sequencePersistenceCapability!().restoreProtection).toBe("trusted_anchor");
    const ciphertext = fs.readFileSync(catalog(), "utf8");
    expect(isSealedValue(ciphertext)).toBe(true);
    expect(ciphertext).not.toContain("session-15");
    expect(fs.statSync(catalog()).mode & 0o777).toBe(0o600);
    expect(security.item(sessionService, sessionService)).toBeUndefined();
    const secret = root().secret;
    for (const invocation of security.invocations()) {
      const argv = invocation.argv.join("\0");
      expect(argv).not.toContain(secret);
      expect(argv).not.toContain(pair.privateKeyB64);
      expect(argv).not.toContain(Buffer.alloc(32, 15).toString("base64"));
      if (invocation.command[0] === "add-generic-password") expect(invocation.argv).toEqual(["-i"]);
    }
  }, 30_000);

  it("writes a thousands-session peer catalog exceeding ARG_MAX without sending it to Keychain", () => {
    const stores = open();
    const ids = Array.from({ length: 5000 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    stores.persistence.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ids);
    expect(fs.statSync(catalog()).size).toBeGreaterThan(262144);
    const restarted = open();
    expect(restarted.persistence.loadPeerSyncMetadata!(account, "codex")?.pending?.requiredSessionIds).toEqual(ids);
    for (const invocation of security.invocations()) {
      if (invocation.command[0] === "add-generic-password") expect(Buffer.byteLength(invocation.stdin)).toBeLessThan(4000);
    }
  }, 15_000);

  it("resumes a root-only crash, then refuses missing root or initialized identity", () => {
    security.setItem(rootService, rootService, JSON.stringify({ version: 1, secret: "ab".repeat(32), initialized: false, hash: null, pending: null }));
    const pair = open().identity.load();
    expect(pair).not.toBeNull();
    expect(root().initialized).toBe(true);
    const recorded = security.item(rootService, rootService)!;
    removeItem(rootService);
    expect(open).toThrow("root_missing_restore_or_pair_again");
    expect(security.item(rootService, rootService)).toBeUndefined();
    security.setItem(rootService, rootService, recorded);
    removeItem(identityService);
    expect(open).toThrow("identity_missing_restore_or_pair_again");
  });

  it("rejects a wrong root key, empty/corrupt identity, and preserves the original bytes", () => {
    open();
    const savedRoot = security.item(rootService, rootService)!;
    const savedIdentity = security.item(identityService, identityService)!;
    security.setItem(rootService, rootService, JSON.stringify({ ...root(), secret: "cd".repeat(32) }));
    expect(open).toThrow();
    expect(security.item(identityService, identityService)).toBe(savedIdentity);
    security.setItem(rootService, rootService, savedRoot);
    const invalidPair = e2eStorageKey(root().secret)!.seal(JSON.stringify({ publicKeyB64: "bad", privateKeyB64: "bad" }), identityService, identityService);
    for (const malformed of ["", "not-json", "nexting-e2e-sealed:v1:bad:value", invalidPair]) {
      security.setItem(identityService, identityService, malformed);
      expect(open).toThrow();
      expect(security.item(identityService, identityService)).toBe(malformed);
    }
  });

  it("refuses old unsealed v3 state without creating a root or altering its identity", () => {
    const pair = generateDeviceKeyPair();
    keychainIdentityStore(identityService, { ...options(), lockDirectory: state }).save(pair);
    const saved = security.item(identityService, identityService);
    expect(open).toThrow("root_missing_restore_or_pair_again");
    expect(security.item(rootService, rootService)).toBeUndefined();
    expect(security.item(identityService, identityService)).toBe(saved);
  });

  it("rejects missing, truncated, or rolled-back catalogs even before sequence establishment", () => {
    const stores = open();
    const previous = fs.readFileSync(catalog(), "utf8");
    stores.persistence.save(account, "codex", "new-session", 1, Buffer.alloc(32, 7));
    const current = fs.readFileSync(catalog(), "utf8");
    fs.writeFileSync(catalog(), previous);
    expect(open).toThrow("catalog_rollback_or_corrupt");
    fs.writeFileSync(catalog(), current.slice(0, -10));
    expect(open).toThrow("catalog_rollback_or_corrupt");
    fs.unlinkSync(catalog());
    expect(open).toThrow("catalog_missing_restore_or_pair_again");
  });

  it("keeps the independent sequence anchor mandatory after it was established", () => {
    const stores = open();
    stores.persistence.reserveOutboundSequenceRange!(account, "codex", "bridge", 10);
    removeItem(anchorService);
    expect(open).toThrow("anchor missing after establishment");
  });

  it("rejects valid plaintext identity and anchor replacement during the same process without rewriting them", () => {
    const stores = open();
    const pair = stores.identity.load()!;
    stores.persistence.reserveOutboundSequenceRange!(account, "codex", "bridge", 10);
    const sealedIdentity = security.item(identityService, identityService)!;
    const plainIdentity = JSON.stringify(pair);
    security.setItem(identityService, identityService, plainIdentity);
    expect(() => stores.identity.load()).toThrow("e2e_storage_corrupt");
    expect(security.item(identityService, identityService)).toBe(plainIdentity);
    security.setItem(identityService, identityService, sealedIdentity);
    const opened = e2eStorageKey(root().secret)!.open(security.item(anchorService, anchorService)!, anchorService, anchorService);
    if (opened.kind !== "sealed") throw new Error("fixture anchor is not sealed");
    security.setItem(anchorService, anchorService, opened.value);
    expect(() => stores.persistence.reserveOutboundSequenceRange!(account, "codex", "bridge", 10)).toThrow("e2e_storage_corrupt");
    expect(security.item(anchorService, anchorService)).toBe(opened.value);
  });

  it("recovers a durable pending temp after a crash before rename", () => {
    const stores = open();
    const realRename = fs.renameSync;
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
      if (target === catalog()) throw new Error("simulated crash before rename");
      realRename(source, target);
    });
    expect(() => stores.persistence.save(account, "codex", "pending", 1, Buffer.alloc(32, 9))).toThrow("simulated crash");
    expect(root().pending).not.toBeNull();
    rename.mockRestore();
    expect(open().persistence.load(account, "codex", "pending", 1)).toEqual(Buffer.alloc(32, 9));
    expect(root().pending).toBeNull();
  });

  it("recovers a completed rename when Keychain commit failed and refuses an incomplete pending write", () => {
    const stores = open();
    const realRename = fs.renameSync;
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((source, target) => {
      realRename(source, target);
      if (target === catalog()) fs.writeFileSync(security.modeFile, "write-denied");
    });
    expect(() => stores.persistence.save(account, "codex", "pending", 1, Buffer.alloc(32, 8))).toThrow();
    rename.mockRestore(); fs.writeFileSync(security.modeFile, "normal");
    expect(open().persistence.load(account, "codex", "pending", 1)).toEqual(Buffer.alloc(32, 8));
    const record = root();
    security.setItem(rootService, rootService, JSON.stringify({ ...record, pending: { hash: "0".repeat(64), temp: "e2e-session-catalog.sealed.00000000-0000-4000-8000-000000000000.tmp" } }));
    expect(open).toThrow("catalog_recovery_incomplete");
  });

  it("recovers an uncertain successful pending write whose Keychain readback failed", () => {
    const stores = open();
    const script = security.commandArgs[0]!;
    const flag = path.join(directory, "fail-one-read");
    const stateFile = path.join(directory, "security-items.json");
    const original = fs.readFileSync(script, "utf8");
    fs.writeFileSync(script, original
      .replace('if (argv[0] === "find-generic-password") {', `if (argv[0] === "find-generic-password") { if (fs.existsSync(${JSON.stringify(flag)})) { fs.unlinkSync(${JSON.stringify(flag)}); process.exit(36); }`)
      .replace(`fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(items));`, `fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(items)); if (mode === "fail-pending-readback" && service === ${JSON.stringify(rootService)} && JSON.parse(value).pending) fs.writeFileSync(${JSON.stringify(flag)}, "1");`));
    fs.writeFileSync(security.modeFile, "fail-pending-readback");
    expect(() => stores.persistence.save(account, "codex", "uncertain", 1, Buffer.alloc(32, 4))).toThrow("e2e_storage_unavailable");
    expect(root().pending).not.toBeNull();
    fs.writeFileSync(security.modeFile, "normal");
    expect(open().persistence.load(account, "codex", "uncertain", 1)).toEqual(Buffer.alloc(32, 4));
  });

  it("preserves the committed preimage if the pending write never reaches Keychain", () => {
    const stores = open();
    const committed = fs.readFileSync(catalog(), "utf8");
    fs.writeFileSync(security.modeFile, "write-denied");
    expect(() => stores.persistence.save(account, "codex", "failed", 1, Buffer.alloc(32, 3))).toThrow();
    expect(fs.readFileSync(catalog(), "utf8")).toBe(committed);
    expect(root().pending).toBeNull();
    fs.writeFileSync(security.modeFile, "normal");
    expect(open().persistence.load(account, "codex", "failed", 1)).toBeNull();
  });

  it("binds ciphertext to its namespace even when the byte hash matches", () => {
    open();
    const record = root();
    const foreign = `${sessionService}.foreign`;
    const wrong = e2eStorageKey(record.secret)!.seal("{}", foreign, foreign);
    fs.writeFileSync(catalog(), wrong);
    security.setItem(rootService, rootService, JSON.stringify({ ...record, hash: createHash("sha256").update(wrong).digest("hex") }));
    expect(open).toThrow("catalog_corrupt_or_wrong_key");
  });

  it("fails closed on locked/write-denied Keychain and unsafe catalog files", () => {
    fs.writeFileSync(security.modeFile, "denied");
    expect(open).toThrow("e2e_storage_unavailable");
    fs.writeFileSync(security.modeFile, "write-denied");
    expect(open).toThrow("e2e_storage_unavailable");
    fs.writeFileSync(security.modeFile, "normal");
    open();
    fs.chmodSync(catalog(), 0o644);
    expect(open).toThrow("file_unsafe");
    fs.chmodSync(catalog(), 0o600);
    const other = path.join(directory, "other"); fs.renameSync(catalog(), other); fs.symlinkSync(other, catalog());
    expect(open).toThrow("file_unsafe");
  });
});
