import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { memorySessionKeyPersistence, type PeerSyncWrapEntry, type SessionKeyPersistence } from "../src/e2e/key-store.js";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { CONTROLLED_SECURITY_TEST_TIMEOUT_MS, controlledSecurity } from "./helpers/controlled-security.js";

vi.setConfig({ testTimeout: CONTROLLED_SECURITY_TEST_TIMEOUT_MS });

const account = "selfhost:receipt-batch";
const namespace = "ai.nexting.selfhost.0123456789abcdef01234567.codex";
const rootService = `${namespace}.storage-root`;
const directories: string[] = [];
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-wrap-batch-")); directories.push(directory);
  const profile = path.join(directory, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
  const security = controlledSecurity(directory);
  const open = () => createSelfHostedE2EStores(namespace, profile, {
    platform: "darwin", securityCommand: security.command, securityCommandArgs: security.commandArgs,
  }).persistence;
  return { open, security, file: path.join(profile, "e2e-session-catalog.sealed") };
}
const peer = (deviceId: string) => ({ deviceId, publicKey: generateDeviceKeyPair().publicKeyB64 });
const entry = (sessionId: string, keyRevision: number, recipients: PeerSyncWrapEntry["recipients"]): PeerSyncWrapEntry => ({ sessionId, keyRevision, recipients });
const metadata = (p: SessionKeyPersistence) => p.loadPeerSyncMetadata!(account, "codex")!;
afterEach(() => { vi.restoreAllMocks(); for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

describe.each(["memory", "trusted"] as const)("atomic wrap receipts (%s)", kind => {
  const open = () => kind === "memory" ? memorySessionKeyPersistence() : fixture().open();
  test("all historical revisions and recipients persist without completing or rotating sessions", () => {
    const p = open(), a = peer("a"), b = peer("b"), peers = [a, b];
    p.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }, { sessionId: "two", minRevision: 1 }]);
    p.save(account, "codex", "one", 3, Buffer.alloc(32, 3));
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers }, ["one", "two"]);
    const entries = [entry("one", 1, peers), entry("one", 3, peers), entry("two", 1, peers)];
    p.recordPeerSyncWraps!(account, "codex", 1, entries);
    expect(metadata(p).pending!.wrapReceipts).toHaveLength(6);
    expect(Object.values(metadata(p).pending!.sessions).every(s => !s.complete && s.assignedKeyRevision === null)).toBe(true);
    p.completePeerSyncSessions!(account, "codex", 1, ["one", "two"]);
    p.commitPeerSyncGeneration!(account, "codex", 1);
    // An already committed receipt is idempotent, but never creates a new one.
    p.recordPeerSyncWraps!(account, "codex", 1, entries);
    expect(metadata(p).wrapReceipts).toHaveLength(6);
    p.save(account, "codex", "one", 4, Buffer.alloc(32, 4));
    expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 4, peers)])).toThrow("unavailable");
    expect(metadata(p).wrapReceipts).toHaveLength(6);
  });

  test("a bad final entry leaves the whole batch untouched, including memory state", () => {
    const p = open(), a = peer("a"), other = peer("a");
    p.prepareSessions!(account, "codex", ["one", "two", "unrequested"].map(sessionId => ({ sessionId, minRevision: 1 })));
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ["one", "two"]);
    const before = metadata(p);
    for (const bad of [entry("two", 2, [a]), entry("two", 1, [other]), entry("unrequested", 1, [a]),
      entry("two", 0, [a]), entry("two", 1, []), entry("two", 1, [a, a])]) {
      expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a]), bad])).toThrow();
      expect(metadata(p)).toEqual(before);
    }
    p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a]), entry("two", 1, [a])]);
    expect(metadata(p).pending!.wrapReceipts).toHaveLength(2);
  });

  test("revocation still requires rotation and rejects old recipient keys", () => {
    const p = open(), a = peer("a"), b = peer("b");
    p.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }]);
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a, b] }, ["one"]);
    p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a, b])]);
    p.completePeerSyncSessions!(account, "codex", 1, ["one"]); p.commitPeerSyncGeneration!(account, "codex", 1);
    p.beginPeerSyncGeneration!(account, "codex", { revision: 2, peers: [b] }, ["one"]);
    const before = metadata(p);
    expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [b])])).toThrow("unavailable");
    expect(() => p.recordPeerSyncWraps!(account, "codex", 2, [entry("one", 1, [b]), entry("one", 1, [a])])).toThrow("recipients");
    expect(metadata(p)).toEqual(before);
    p.recordPeerSyncWraps!(account, "codex", 2, [entry("one", 1, [b])]);
    expect(() => p.completePeerSyncSessions!(account, "codex", 2, ["one"])).toThrow("incomplete");
    const rotated = p.ensurePeerSyncRotation!(account, "codex", 2, "one");
    expect(rotated.keyRevision).toBe(2);
    p.recordPeerSyncWraps!(account, "codex", 2, [entry("one", 2, [b])]);
    p.completePeerSyncSessions!(account, "codex", 2, ["one"]); p.commitPeerSyncGeneration!(account, "codex", 2);
    expect(metadata(p).pending).toBeNull();
    expect(metadata(p).wrapReceipts.every(r => r.deviceId === "b")).toBe(true);
  });

  test("a pruned CEK cannot gain a receipt from an earlier HTTP attempt", () => {
    const p = open(), a = peer("a");
    p.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }]);
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ["one"]);
    if (kind === "trusted") expect(() => p.pruneSessions!(account, "codex", ["one"])).toThrow("conflicts with pending");
    p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a])]);
    p.completePeerSyncSessions!(account, "codex", 1, ["one"]); p.commitPeerSyncGeneration!(account, "codex", 1);
    p.pruneSessions!(account, "codex", ["one"]);
    const before = metadata(p);
    expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a])])).toThrow();
    expect(metadata(p)).toEqual(before);
  });
});

describe.skipIf(process.platform === "win32")("trusted receipt batch recovery", () => {
  test("fresh catalog and observed generation fence concurrent peer changes and unobserved sessions", () => {
    const f = fixture(), p = f.open(), other = f.open(), a = peer("a"), replacement = peer("a");
    p.prepareSessions!(account, "codex", ["one", "two"].map(sessionId => ({ sessionId, minRevision: 1 })));
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ["one"]);
    other.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ["one", "two"]);
    let before = fs.readFileSync(f.file, "utf8");
    expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a]), entry("two", 1, [a])])).toThrow("not required");
    expect(fs.readFileSync(f.file, "utf8")).toBe(before);
    other.beginPeerSyncGeneration!(account, "codex", { revision: 2, peers: [replacement] }, ["one", "two"]);
    before = fs.readFileSync(f.file, "utf8");
    expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a])])).toThrow("unavailable");
    expect(() => p.recordPeerSyncWraps!(account, "codex", 2, [entry("one", 1, [replacement])])).toThrow("unavailable");
    expect(() => f.open().recordPeerSyncWraps!(account, "codex", 2, [entry("one", 1, [replacement])])).toThrow("unavailable");
    expect(fs.readFileSync(f.file, "utf8")).toBe(before);
    p.beginPeerSyncGeneration!(account, "codex", { revision: 2, peers: [replacement] }, ["one", "two"]);
    expect(() => p.recordPeerSyncWraps!(account, "codex", 2, [entry("one", 1, [a])])).toThrow("recipients");
    p.recordPeerSyncWraps!(account, "codex", 2, [entry("one", 1, [replacement])]);
  });

  test.each(["before-save", "after-rename", "root-commit"] as const)("receipt write %s failure exposes no successful result and recovers only durable receipts", failure => {
    const f = fixture(), p = f.open(), a = peer("a"), ids = ["one", "two"];
    p.prepareSessions!(account, "codex", ids.map(sessionId => ({ sessionId, minRevision: 1 })));
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ids);
    const before = fs.readFileSync(f.file, "utf8");
    const entries = ids.map(id => entry(id, 1, [a]));
    if (failure === "before-save") fs.writeFileSync(f.security.modeFile, "write-denied");
    else {
      const rename = fs.renameSync;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        rename(from, to);
        if (to === f.file) {
          if (failure === "after-rename") throw new Error("synthetic post-rename interruption");
          fs.writeFileSync(f.security.modeFile, "write-denied");
        }
      });
    }
    let succeeded = false;
    expect(() => { p.recordPeerSyncWraps!(account, "codex", 1, entries); succeeded = true; }).toThrow();
    expect(succeeded).toBe(false);
    if (failure === "before-save") expect(fs.readFileSync(f.file, "utf8")).toBe(before);
    vi.restoreAllMocks(); fs.writeFileSync(f.security.modeFile, "normal");
    const restarted = f.open();
    const receipts = metadata(restarted).pending!.wrapReceipts;
    expect(receipts).toHaveLength(failure === "before-save" ? 0 : 2);
    expect(Object.values(metadata(restarted).pending!.sessions).every(s => !s.complete)).toBe(true);
    restarted.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ids);
    if (receipts.length === 0) restarted.recordPeerSyncWraps!(account, "codex", 1, entries);
    restarted.completePeerSyncSessions!(account, "codex", 1, ids);
    restarted.commitPeerSyncGeneration!(account, "codex", 1);
    expect(metadata(restarted).wrapReceipts).toHaveLength(2);
    expect(JSON.parse(f.security.item(rootService, rootService)!).pending).toBeNull();
  });

  test("malformed final input never commits earlier valid entries", () => {
    const f = fixture(), p = f.open(), a = peer("a");
    p.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }]);
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [a] }, ["one"]);
    const before = fs.readFileSync(f.file, "utf8"), writes = f.security.invocations().length;
    expect(() => p.recordPeerSyncWraps!(account, "codex", 1, [entry("one", 1, [a]), entry("bad", 0, [a])])).toThrow("malformed");
    expect(fs.readFileSync(f.file, "utf8")).toBe(before);
    expect(f.security.invocations()).toHaveLength(writes);
  });
});
