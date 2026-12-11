import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSelfHostedE2EStores } from "../src/selfhost/e2e-storage.js";
import { e2eStorageKey } from "../src/e2e/storage-seal.js";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { CONTROLLED_SECURITY_TEST_TIMEOUT_MS, controlledSecurity, type ControlledSecurity } from "./helpers/controlled-security.js";

vi.setConfig({ testTimeout: CONTROLLED_SECURITY_TEST_TIMEOUT_MS });

const namespace = "ai.nexting.selfhost.0123456789abcdef01234567.codex";
const rootService = `${namespace}.storage-root`;
const sessionService = `${namespace}.sessions`;
const anchorService = `${sessionService}.sender-sequence-anchor`;
const account = "selfhost:batch-fixture";
let directory: string;
let profile: string;
let security: ControlledSecurity;
const catalogFile = () => path.join(profile, "e2e-session-catalog.sealed");
const open = () => createSelfHostedE2EStores(namespace, profile, {
  platform: "darwin", securityCommand: security.command, securityCommandArgs: security.commandArgs,
});
const rootRecord = () => JSON.parse(security.item(rootService, rootService)!);
const readCatalog = () => {
  const opened = e2eStorageKey(rootRecord().secret)!.open(fs.readFileSync(catalogFile(), "utf8"), sessionService, sessionService);
  if (opened.kind !== "sealed") throw new Error("fixture must be sealed");
  return JSON.parse(opened.value);
};
// Deliberately author malformed but authenticated synthetic state to exercise
// semantic validation independently from the trusted hash rollback checks.
const writeCatalog = (catalog: unknown) => {
  const root = rootRecord();
  const ciphertext = e2eStorageKey(root.secret)!.seal(JSON.stringify(catalog), sessionService, sessionService);
  fs.writeFileSync(catalogFile(), ciphertext);
  security.setItem(rootService, rootService, JSON.stringify({ ...root, hash: createHash("sha256").update(ciphertext).digest("hex") }));
};
const floorKey = (scope: string, engine: string, id: string) => JSON.stringify([scope, engine, id]);
const deleteItem = (name: string) => {
  const items = security.items(); delete items[`${name}\0${name}`];
  fs.writeFileSync(path.join(directory, "security-items.json"), JSON.stringify(items));
};
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-key-batch-"));
  profile = path.join(directory, "profile"); fs.mkdirSync(profile, { mode: 0o700 });
  security = controlledSecurity(directory);
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(directory, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32")("selfhost durable CEK batch", () => {
  test("256 completed sessions use one trusted catalog transaction, with identical keys after restart", () => {
    const stores = open();
    const ids = Array.from({ length: 256 }, (_, index) => `batch-session-${index}`);
    const keys = stores.persistence.prepareSessions!(account, "codex", ids.map(sessionId => ({ sessionId, minRevision: 1 })));
    stores.persistence.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ids);
    const before = security.invocations().length;
    const rename = vi.spyOn(fs, "renameSync"), lock = vi.spyOn(fs, "openSync");
    stores.persistence.completePeerSyncSessions!(account, "codex", 1, ids);
    expect(rename.mock.calls.filter(([, target]) => target === catalogFile())).toHaveLength(1);
    expect(lock.mock.calls.filter(([file]) => String(file).endsWith(".lock"))).toHaveLength(1);
    expect(security.invocations().slice(before).filter(row => row.command[0] === "add-generic-password")).toHaveLength(2);
    expect(Object.values(stores.persistence.loadPeerSyncMetadata!(account, "codex")!.pending!.sessions).every(row => row.complete)).toBe(true);
    rename.mockRestore(); lock.mockRestore();
    const restarted = open();
    restarted.persistence.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ids);
    restarted.persistence.commitPeerSyncGeneration!(account, "codex", 1);
    expect(restarted.persistence.prepareSessions!(account, "codex", ids.map(sessionId => ({ sessionId, minRevision: 1 })))).toEqual(keys);
    expect(restarted.persistence.loadPeerSyncMetadata!(account, "codex")!.pending).toBeNull();
  });

  test("batch completion validates every key revision and new peer before changing any progress", () => {
    const p = open().persistence;
    const first = { deviceId: "phone-a", publicKey: generateDeviceKeyPair().publicKeyB64 };
    const second = { deviceId: "phone-b", publicKey: generateDeviceKeyPair().publicKeyB64 };
    p.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }, { sessionId: "two", minRevision: 1 }]);
    p.save(account, "codex", "two", 2, Buffer.alloc(32, 2));
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [first] }, ["one", "two"]);
    p.recordPeerSyncWrap!(account, "codex", 1, "one", 1, [first]);
    p.recordPeerSyncWrap!(account, "codex", 1, "two", 2, [first]);
    const before = fs.readFileSync(catalogFile(), "utf8");
    // Current revision alone is insufficient; the retained historical key
    // must also have a receipt for every recipient.
    expect(() => p.completePeerSyncSessions!(account, "codex", 1, ["one", "two"])).toThrow("incomplete");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    expect(p.loadPeerSyncMetadata!(account, "codex")!.pending!.sessions.one!.complete).toBe(false);
    p.recordPeerSyncWrap!(account, "codex", 1, "two", 1, [first]);
    // A separate store advances the directory; the original instance must
    // reload under its lock instead of completing a cached generation.
    open().persistence.beginPeerSyncGeneration!(account, "codex", { revision: 2, peers: [first, second] }, ["one", "two"]);
    expect(() => p.completePeerSyncSessions!(account, "codex", 1, ["one", "two"])).toThrow("unavailable");
    expect(() => p.completePeerSyncSessions!(account, "codex", 2, ["one", "two"])).toThrow("incomplete");
    for (const [id, revision] of [["one", 1], ["two", 1], ["two", 2]] as const) p.recordPeerSyncWrap!(account, "codex", 2, id, revision, [second]);
    expect(() => p.completePeerSyncSessions!(account, "codex", 2, ["one", "unrequired"])).toThrow("not required");
    expect(p.loadPeerSyncMetadata!(account, "codex")!.pending!.sessions.one!.complete).toBe(false);
    p.completePeerSyncSessions!(account, "codex", 2, ["one", "two", "one"]);
    p.commitPeerSyncGeneration!(account, "codex", 2);
    // Revocation requires a durable rotation even though every remaining
    // recipient already has the old key; old receipts cannot skip that step.
    p.beginPeerSyncGeneration!(account, "codex", { revision: 3, peers: [second] }, ["one", "two"]);
    expect(() => p.completePeerSyncSessions!(account, "codex", 3, ["one", "two"])).toThrow("incomplete");
    for (const id of ["one", "two"]) {
      const rotated = p.ensurePeerSyncRotation!(account, "codex", 3, id);
      p.recordPeerSyncWrap!(account, "codex", 3, id, rotated.keyRevision, [second]);
    }
    p.completePeerSyncSessions!(account, "codex", 3, ["one", "two"]);
    p.commitPeerSyncGeneration!(account, "codex", 3);
  });

  // Includes setup, injected failure and a fresh-store recovery. The controlled
  // security tool starts a Node process for each call; this is an atomicity
  // check, not a five-second recovery latency contract.
  test.each(["before-write", "after-rename", "generation-commit"])("completion batch stays atomic when trusted storage fails %s", failure => {
    const p = open().persistence;
    const ids = ["one", "two"];
    p.prepareSessions!(account, "codex", ids.map(sessionId => ({ sessionId, minRevision: 1 })));
    p.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ids);
    if (failure === "generation-commit") p.completePeerSyncSessions!(account, "codex", 1, ids);
    const before = fs.readFileSync(catalogFile(), "utf8");
    if (failure !== "after-rename") fs.writeFileSync(security.modeFile, "write-denied");
    else {
      const realRename = fs.renameSync;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        realRename(from, to);
        if (to === catalogFile()) fs.writeFileSync(security.modeFile, "write-denied");
      });
    }
    expect(() => failure === "generation-commit"
      ? p.commitPeerSyncGeneration!(account, "codex", 1)
      : p.completePeerSyncSessions!(account, "codex", 1, ids)).toThrow();
    if (failure !== "after-rename") expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    vi.restoreAllMocks(); fs.writeFileSync(security.modeFile, "normal");
    const restarted = open().persistence;
    const progress = Object.values(restarted.loadPeerSyncMetadata!(account, "codex")!.pending!.sessions).map(row => row.complete);
    expect(progress).toEqual(failure === "before-write" ? [false, false] : [true, true]);
    restarted.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ids);
    restarted.completePeerSyncSessions!(account, "codex", 1, ids);
    restarted.commitPeerSyncGeneration!(account, "codex", 1);
    expect(restarted.loadPeerSyncMetadata!(account, "codex")!.pending).toBeNull();
    expect(rootRecord().pending).toBeNull();
  });

  test("256 missing keys use one catalog lock, one encrypted catalog commit and constant trusted writes", () => {
    const stores = open();
    const requests = Array.from({ length: 256 }, (_, index) => ({ sessionId: `synthetic-session-${index}`, minRevision: 3 }));
    const before = security.invocations().length;
    const rename = vi.spyOn(fs, "renameSync");
    const lock = vi.spyOn(fs, "openSync");
    const keys = stores.persistence.prepareSessions!(account, "codex", requests);
    expect(keys).toHaveLength(256);
    expect(new Set(keys.map(row => row.cek.toString("base64"))).size).toBe(256);
    expect(keys.every(row => row.keyRevision === 3 && row.cek.length === 32)).toBe(true);
    expect(rename.mock.calls.filter(([, target]) => target === catalogFile())).toHaveLength(1);
    expect(lock.mock.calls.filter(([file]) => String(file).endsWith(".lock"))).toHaveLength(1);
    const writes = security.invocations().slice(before).filter(row => row.command[0] === "add-generic-password");
    expect(writes).toHaveLength(2); // trusted root pending + commit; never per-session.
    expect(writes.every(row => row.command[row.command.indexOf("-s") + 1] === rootService)).toBe(true);
    const ciphertext = fs.readFileSync(catalogFile(), "utf8");
    expect(ciphertext).not.toContain("synthetic-session-");
    for (const key of keys) {
      expect(ciphertext).not.toContain(key.cek.toString("base64"));
      expect(writes.every(row => !row.argv.join(" ").includes(key.cek.toString("base64")))).toBe(true);
    }
    rename.mockRestore(); lock.mockRestore();
    const restarted = open();
    const again = restarted.persistence.prepareSessions!(account, "codex", requests);
    expect(again).toEqual(keys);
    const after = security.invocations().length;
    const returned = restarted.persistence.prepareSessions!(account, "codex", requests);
    expect(security.invocations().slice(after).filter(row => row.command[0] === "add-generic-password")).toEqual([]);
    returned[0]!.cek.fill(0);
    expect(restarted.persistence.load(account, "codex", requests[0]!.sessionId, 3)).toEqual(keys[0]!.cek);
  });

  test("existing revisions stay byte-exact; duplicate requests use the highest floor and conflicts reject the whole batch", () => {
    const stores = open();
    stores.persistence.save(account, "codex", "existing", 1, Buffer.alloc(32, 1));
    stores.persistence.save(account, "codex", "existing", 4, Buffer.alloc(32, 4));
    const keys = stores.persistence.prepareSessions!(account, "codex", [
      { sessionId: "existing", minRevision: 2 }, { sessionId: "new", minRevision: 1 }, { sessionId: "new", minRevision: 7 },
    ]);
    expect(keys.map(row => [row.sessionId, row.keyRevision])).toEqual([["existing", 4], ["new", 7]]);
    expect(keys[0]!.cek).toEqual(Buffer.alloc(32, 4));
    expect(stores.persistence.load(account, "codex", "existing", 1)).toEqual(Buffer.alloc(32, 1));
    const before = fs.readFileSync(catalogFile(), "utf8");
    expect(() => stores.persistence.prepareSessions!(account, "codex", [
      { sessionId: "must-not-commit", minRevision: 1 }, { sessionId: "existing", minRevision: 5 },
    ])).toThrow("E2E session key batch revision conflicts with floor");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    expect(stores.persistence.currentRevision(account, "codex", "must-not-commit")).toBe(0);
  });

  test("malformed input is rejected before any partial write or key creation", () => {
    const stores = open();
    const before = fs.readFileSync(catalogFile(), "utf8");
    const malformed = [null, {}, [{ sessionId: "", minRevision: 1 }], [{ sessionId: " ", minRevision: 1 }],
      [{ sessionId: "bad", minRevision: 0 }], [{ sessionId: "bad", minRevision: -1 }],
      [{ sessionId: "bad", minRevision: 1.5 }], [{ sessionId: "bad", minRevision: Number.MAX_SAFE_INTEGER + 1 }],
      [{ sessionId: "bad", minRevision: "1" }], [{ sessionId: 42, minRevision: 1 }], [null]];
    const after = security.invocations().length;
    for (const input of malformed) expect(() => stores.persistence.prepareSessions!(account, "codex", input as never)).toThrow("E2E session key batch is malformed");
    expect(() => stores.persistence.prepareSessions!(" ", "codex", [])).toThrow("E2E session key batch is malformed");
    expect(() => stores.persistence.prepareSessions!(account, "invalid" as never, [])).toThrow("E2E session key batch is malformed");
    expect(() => stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "would-be-valid", minRevision: 1 }, { sessionId: "", minRevision: 1 }])).toThrow();
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    expect(security.invocations()).toHaveLength(after);
    expect(stores.persistence.prepareSessions!(account, "codex", [])).toEqual([]);
  });

  test("the same session id remains isolated by account and engine without a stale catalog cache", () => {
    const first = open(); const second = open();
    const request = [{ sessionId: "same", minRevision: 1 }];
    const own = first.persistence.prepareSessions!(account, "codex", request)[0]!;
    const other = second.persistence.prepareSessions!("selfhost:other", "codex", request)[0]!;
    const engine = second.persistence.prepareSessions!(account, "cc", request)[0]!;
    expect(own.cek).not.toEqual(other.cek); expect(own.cek).not.toEqual(engine.cek);
    expect(first.persistence.prepareSessions!(account, "codex", request)).toEqual([own]);
    expect(first.persistence.prepareSessions!("selfhost:other", "codex", request)).toEqual([other]);
    expect(first.persistence.prepareSessions!(account, "cc", request)).toEqual([engine]);
  });

  test("missing root, rolled-back catalog and missing established sequence anchor still fail closed", () => {
    const stores = open();
    const request = [{ sessionId: "protected", minRevision: 1 }];
    const oldCatalog = fs.readFileSync(catalogFile(), "utf8");
    stores.persistence.prepareSessions!(account, "codex", request);
    stores.persistence.reserveOutboundSequenceRange(account, "codex", "bridge", 10);
    const current = fs.readFileSync(catalogFile(), "utf8");
    const root = security.item(rootService, rootService)!;
    deleteItem(rootService);
    expect(() => stores.persistence.prepareSessions!(account, "codex", request)).toThrow("root_missing_restore_or_pair_again");
    security.setItem(rootService, rootService, root);
    fs.writeFileSync(catalogFile(), oldCatalog);
    expect(() => stores.persistence.prepareSessions!(account, "codex", request)).toThrow("catalog_rollback_or_corrupt");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(oldCatalog);
    fs.writeFileSync(catalogFile(), current);
    deleteItem(anchorService);
    expect(() => stores.persistence.prepareSessions!(account, "codex", request)).toThrow("anchor missing after establishment");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(current);
  });

  test("a catalog with a missing current CEK is never healed by batch generation", () => {
    const stores = open();
    stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "damaged", minRevision: 2 }]);
    const root = rootRecord(); const key = e2eStorageKey(root.secret)!;
    const opened = key.open(fs.readFileSync(catalogFile(), "utf8"), sessionService, sessionService);
    if (opened.kind !== "sealed") throw new Error("fixture must be sealed");
    const catalog = JSON.parse(opened.value);
    for (const record of Object.values(catalog.records) as Array<{ revisions: Record<string, string> }>) delete record.revisions["2"];
    const broken = key.seal(JSON.stringify(catalog), sessionService, sessionService);
    fs.writeFileSync(catalogFile(), broken);
    security.setItem(rootService, rootService, JSON.stringify({ ...root, hash: createHash("sha256").update(broken).digest("hex") }));
    expect(() => stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "damaged", minRevision: 2 }])).toThrow();
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(broken);
  });

  test("failure before the trusted pending write exposes no keys and commits no partial batch", () => {
    const stores = open();
    const before = fs.readFileSync(catalogFile(), "utf8");
    fs.writeFileSync(security.modeFile, "write-denied");
    let result: unknown;
    expect(() => { result = stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }, { sessionId: "two", minRevision: 4 }]); }).toThrow();
    expect(result).toBeUndefined(); expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    fs.writeFileSync(security.modeFile, "normal");
    expect(rootRecord().pending).toBeNull();
    expect(open().persistence.listSessionIds!(account, "codex")).toEqual([]);
  });

  test("a failed post-rename commit returns no keys and restart recovers the complete durable batch", () => {
    const stores = open(); const realRename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to);
      if (to === catalogFile()) fs.writeFileSync(security.modeFile, "write-denied");
    });
    const requests = [{ sessionId: "one", minRevision: 2 }, { sessionId: "two", minRevision: 5 }];
    let result: unknown;
    expect(() => { result = stores.persistence.prepareSessions!(account, "codex", requests); }).toThrow();
    expect(result).toBeUndefined(); expect(rootRecord().pending).not.toBeNull();
    vi.restoreAllMocks(); fs.writeFileSync(security.modeFile, "normal");
    const restarted = open();
    const committed = restarted.persistence.loadSessions!(account, "codex", requests.map(row => row.sessionId));
    const recovered = restarted.persistence.prepareSessions!(account, "codex", requests);
    expect(recovered.map(row => ({ sessionId: row.sessionId, currentRevision: row.keyRevision, revisions: [{ keyRevision: row.keyRevision, cek: row.cek }] }))).toEqual(committed);
    expect(rootRecord().pending).toBeNull();
  });

  test("fresh profiles establish floors; established catalogs without the marker require explicit recovery", () => {
    const stores = open();
    expect(readCatalog().revisionFloors).toEqual({});
    const catalog = readCatalog(); delete catalog.revisionFloors; writeCatalog(catalog);
    const before = fs.readFileSync(catalogFile(), "utf8");
    expect(open).toThrow("revision_floors_missing_restore_or_pair_again");
    expect(() => stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "new", minRevision: 1 }])).toThrow("revision_floors_missing_restore_or_pair_again");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
  });

  test("pruning persists floors and removes keys in one trusted transaction; restart cannot recreate revision one", () => {
    const stores = open();
    const original = stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 4 }, { sessionId: "two", minRevision: 8 }]);
    const before = fs.readFileSync(catalogFile(), "utf8");
    const rename = vi.spyOn(fs, "renameSync");
    stores.persistence.pruneSessions!(account, "codex", ["one", "two", "one"]);
    expect(rename.mock.calls.filter(([, target]) => target === catalogFile())).toHaveLength(1);
    expect(readCatalog().revisionFloors).toEqual({ [floorKey(account, "codex", "one")]: 4, [floorKey(account, "codex", "two")]: 8 });
    expect(Object.keys(readCatalog().records)).toEqual([]);
    rename.mockRestore();
    const restarted = open();
    const next = restarted.persistence.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }, { sessionId: "two", minRevision: 2 }]);
    expect(next.map(row => row.keyRevision)).toEqual([5, 9]);
    expect(next[0]!.cek).not.toEqual(original[0]!.cek);
    expect(next[1]!.cek).not.toEqual(original[1]!.cek);
    fs.writeFileSync(catalogFile(), before);
    expect(open).toThrow("catalog_rollback_or_corrupt");
  });

  test("save, rotate, peer rotation and both legacy deletion entrypoints cannot bypass a strict floor", () => {
    const stores = open(); const persistence = stores.persistence;
    persistence.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 7 }, { sessionId: "two", minRevision: 9 }]);
    persistence.removeSession!(account, "codex", "one");
    persistence.removeSessions!(account, "codex", ["two"]);
    for (const revision of [1, 7]) expect(() => persistence.save(account, "codex", "one", revision, Buffer.alloc(32, 1))).toThrow("revision conflicts with floor");
    expect(persistence.rotate(account, "codex", "one").keyRevision).toBe(8);
    persistence.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ["two"]);
    expect(persistence.ensurePeerSyncRotation!(account, "codex", 1, "two").keyRevision).toBe(10);
    expect(readCatalog().revisionFloors).toEqual({ [floorKey(account, "codex", "one")]: 7, [floorKey(account, "codex", "two")]: 9 });
    expect(() => persistence.save(account, "codex", "two", 9, Buffer.alloc(32, 2))).toThrow("revision conflicts with floor");
  });

  test("a prune crash after rename recovers deletion and its matching floors together", () => {
    const stores = open();
    stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 5 }, { sessionId: "two", minRevision: 6 }]);
    const realRename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      realRename(from, to); if (to === catalogFile()) fs.writeFileSync(security.modeFile, "write-denied");
    });
    expect(() => stores.persistence.pruneSessions!(account, "codex", ["one", "two"])).toThrow();
    vi.restoreAllMocks(); fs.writeFileSync(security.modeFile, "normal");
    const restarted = open();
    expect(restarted.persistence.listSessionIds!(account, "codex")).toEqual([]);
    expect(restarted.persistence.prepareSessions!(account, "codex", [{ sessionId: "one", minRevision: 1 }, { sessionId: "two", minRevision: 1 }]).map(row => row.keyRevision)).toEqual([6, 7]);
  });

  test("semantic floor corruption is rejected without dropping invalid entries", () => {
    const stores = open(); const baseline = readCatalog();
    for (const invalid of [null, [], { [floorKey(account, "codex", "id")]: "1" },
      { [floorKey(account, "codex", "id")]: 0 }, { [floorKey(account, "codex", "id")]: -1 },
      { [floorKey(account, "codex", "id")]: 1.5 }, { [floorKey(account, "codex", "id")]: Number.MAX_SAFE_INTEGER + 1 },
      { "not-json": 1 }, { '["account", "codex", "id"]': 1 }, { '["account","unknown","id"]': 1 },
      { '["account","codex",""]': 1 }, { '["","codex","id"]': 1 }]) {
      writeCatalog({ ...baseline, revisionFloors: invalid });
      const before = fs.readFileSync(catalogFile(), "utf8");
      expect(() => stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "new", minRevision: 1 }])).toThrow("catalog is malformed");
      expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    }
  });

  test("exhausted floors reject the entire batch and every rotation without any durable write", () => {
    const stores = open(); const persistence = stores.persistence;
    persistence.prepareSessions!(account, "codex", [{ sessionId: "exhausted", minRevision: Number.MAX_SAFE_INTEGER }]);
    persistence.pruneSessions!(account, "codex", ["exhausted"]);
    const before = fs.readFileSync(catalogFile(), "utf8");
    expect(() => persistence.prepareSessions!(account, "codex", [{ sessionId: "new", minRevision: 1 }, { sessionId: "exhausted", minRevision: 1 }])).toThrow("revision exhausted");
    expect(() => persistence.rotate(account, "codex", "exhausted")).toThrow("revision exhausted");
    for (const revision of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]) expect(() => persistence.save(account, "codex", "exhausted", revision, Buffer.alloc(32, 1))).toThrow();
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    persistence.beginPeerSyncGeneration!(account, "codex", { revision: 1, peers: [] }, ["exhausted"]);
    const pending = fs.readFileSync(catalogFile(), "utf8");
    expect(() => persistence.ensurePeerSyncRotation!(account, "codex", 1, "exhausted")).toThrow("revision exhausted");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(pending);
  });

  test("strict account key removal retains minimum tombstones without affecting another account or engine", () => {
    const stores = open(); const request = [{ sessionId: "same", minRevision: 3 }];
    stores.persistence.prepareSessions!(account, "codex", request);
    const other = stores.persistence.prepareSessions!("other", "codex", request);
    const engine = stores.persistence.prepareSessions!(account, "cc", [{ sessionId: "same", minRevision: 8 }]);
    stores.persistence.pruneSessions!(account, "codex", ["same"]);
    expect(stores.persistence.prepareSessions!(account, "cc", request)).toEqual(engine);
    stores.persistence.removeAccount(account);
    const restarted = open();
    expect(restarted.persistence.prepareSessions!("other", "codex", request)).toEqual(other);
    expect(restarted.persistence.prepareSessions!(account, "codex", request)[0]!.keyRevision).toBe(4);
    expect(restarted.persistence.prepareSessions!(account, "cc", request)[0]!.keyRevision).toBe(9);
  });

  test("floor tombstones do not inherit the legacy 50000-entry eviction limit", () => {
    const stores = open(); const catalog = readCatalog();
    catalog.revisionFloors = Object.fromEntries(Array.from({ length: 50_001 }, (_, index) => [floorKey(account, "codex", `old-${index}`), 2]));
    writeCatalog(catalog);
    expect(stores.persistence.prepareSessions!(account, "codex", [{ sessionId: "old-0", minRevision: 1 }])[0]!.keyRevision).toBe(3);
    const floors = readCatalog().revisionFloors;
    expect(Object.keys(floors)).toHaveLength(50_001);
    expect(floors[floorKey(account, "codex", "old-0")]).toBe(2);
    expect(floors[floorKey(account, "codex", "old-50000")]).toBe(2);
  });

  test("strict prune retires only committed wraps, forces fresh publication, and rejects pending-generation pruning", () => {
    const stores = open(); const persistence = stores.persistence;
    const peer = { deviceId: "synthetic-peer", publicKey: generateDeviceKeyPair().publicKeyB64 };
    const directory = { revision: 1, peers: [peer] };
    const initial = persistence.prepareSessions!(account, "codex", [{ sessionId: "prune", minRevision: 3 }, { sessionId: "keep", minRevision: 2 }]);
    persistence.beginPeerSyncGeneration!(account, "codex", directory, ["prune", "keep"]);
    for (const row of initial) {
      persistence.recordPeerSyncWrap!(account, "codex", 1, row.sessionId, row.keyRevision, [peer]);
      persistence.completePeerSyncSession!(account, "codex", 1, row.sessionId);
    }
    persistence.commitPeerSyncGeneration!(account, "codex", 1);
    persistence.pruneSessions!(account, "codex", ["prune"]);
    const restarted = open().persistence;
    expect(restarted.loadPeerSyncMetadata!(account, "codex")!.wrapReceipts.map(row => row.sessionId)).toEqual(["keep"]);
    expect(restarted.prepareSessions!(account, "codex", [{ sessionId: "prune", minRevision: 1 }])[0]!.keyRevision).toBe(4);
    const resumed = restarted.beginPeerSyncGeneration!(account, "codex", directory, ["prune", "keep"]);
    expect(resumed.disposition).toBe("pending");
    restarted.completePeerSyncSession!(account, "codex", 1, "prune");
    expect(() => restarted.commitPeerSyncGeneration!(account, "codex", 1)).toThrow();
    const before = fs.readFileSync(catalogFile(), "utf8");
    expect(() => restarted.pruneSessions!(account, "codex", ["prune"])).toThrow("pending peer sync");
    expect(fs.readFileSync(catalogFile(), "utf8")).toBe(before);
    restarted.recordPeerSyncWrap!(account, "codex", 1, "prune", 4, [peer]);
    restarted.completePeerSyncSession!(account, "codex", 1, "prune");
    restarted.completePeerSyncSession!(account, "codex", 1, "keep");
    restarted.commitPeerSyncGeneration!(account, "codex", 1);
    expect(restarted.loadPeerSyncMetadata!(account, "codex")!.wrapReceipts.map(row => [row.sessionId, row.keyRevision])).toEqual([["keep", 2], ["prune", 4]]);
    const catalog = readCatalog();
    const metadata = Object.values(catalog.peerSync)[0] as { wrapReceipts: Array<{ sessionId: string }> };
    metadata.wrapReceipts[0]!.sessionId = "unrelated-missing";
    catalog.revisionFloors[floorKey(account, "codex", "unrelated-missing")] = 2;
    writeCatalog(catalog);
    expect(() => restarted.prepareSessions!(account, "codex", [{ sessionId: "unrelated-missing", minRevision: 1 }])).toThrow("catalog is malformed");
  });
});
