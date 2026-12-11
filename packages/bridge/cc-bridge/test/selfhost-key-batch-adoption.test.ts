import { expect, test, vi } from "vitest";
import { generateDeviceKeyPair } from "../src/e2e/crypto.js";
import { SessionKeyStore, memorySessionKeyPersistence, type SessionKeyPersistence } from "../src/e2e/key-store.js";

function fixture(prepare?: NonNullable<SessionKeyPersistence["prepareSessions"]>) {
  const persistence = memorySessionKeyPersistence();
  if (prepare) persistence.prepareSessions = prepare;
  else delete persistence.prepareSessions;
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { accountScope: "synthetic-scope", engine: "cc", persistence });
  return { keys, persistence };
}
const requests = [{ sessionId: "one", minRevision: 2 }, { sessionId: "two", minRevision: 5 }];

test("missing-key preparation delegates once, deduplicates upward floors, and adopts only the durable scoped result", () => {
  const result = [{ sessionId: "one", keyRevision: 4, cek: Buffer.alloc(32, 4) }, { sessionId: "two", keyRevision: 5, cek: Buffer.alloc(32, 5) }];
  const prepare = vi.fn(() => result);
  const { keys, persistence } = fixture(prepare);
  expect(keys.currentRevision("one")).toBe(0); expect(keys.currentRevision("two")).toBe(0);
  const load = vi.spyOn(persistence, "load"); const save = vi.spyOn(persistence, "save");
  expect(keys.prepareSessions([...requests, { sessionId: "one", minRevision: 3 }])).toBe(true);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare).toHaveBeenCalledWith("synthetic-scope", "cc", [{ sessionId: "one", minRevision: 3 }, requests[1]]);
  expect(keys.currentRevision("one")).toBe(4); expect(keys.currentRevision("two")).toBe(5);
  result[0]!.cek.fill(0);
  expect(keys.cekFor("one")).toEqual(Buffer.alloc(32, 4));
  expect(load).not.toHaveBeenCalled(); expect(save).not.toHaveBeenCalled();
});

test("a failing durable transaction leaves all previously primed cache entries missing", () => {
  const { keys, persistence } = fixture();
  for (const row of requests) expect(keys.currentRevision(row.sessionId)).toBe(0);
  persistence.prepareSessions = () => {
    // Simulate an uncertain post-commit acknowledgement. No return means the
    // caller may not publish keys; the next validated catalog reload recovers.
    for (const row of requests) persistence.save("synthetic-scope", "cc", row.sessionId, row.minRevision, Buffer.alloc(32, row.minRevision));
    throw new Error("synthetic_commit_ack_failed");
  };
  expect(() => keys.prepareSessions(requests)).toThrow("synthetic_commit_ack_failed");
  for (const row of requests) expect(keys.currentRevision(row.sessionId)).toBe(0);
  expect(keys.refreshPersistedSessions(requests.map(row => row.sessionId))).toBe(true);
  for (const row of requests) expect(keys.currentRevision(row.sessionId)).toBe(row.minRevision);
});

test.each([
  [],
  [{ sessionId: "one", keyRevision: 2, cek: Buffer.alloc(32) }],
  [{ sessionId: "one", keyRevision: 2, cek: Buffer.alloc(32) }, { sessionId: "one", keyRevision: 5, cek: Buffer.alloc(32) }],
  [{ sessionId: "one", keyRevision: 2, cek: Buffer.alloc(32) }, { sessionId: "two", keyRevision: 4, cek: Buffer.alloc(32) }],
  [{ sessionId: "one", keyRevision: 2, cek: Buffer.alloc(32) }, { sessionId: "two", keyRevision: 5, cek: Buffer.alloc(31) }],
])("a partial or malformed durable response cannot partially populate the cache: %#", (...rows) => {
  // Vitest spreads array table rows; retain each entire response as one value.
  const prepare = vi.fn(() => rows);
  const { keys } = fixture(prepare as NonNullable<SessionKeyPersistence["prepareSessions"]>);
  for (const row of requests) expect(keys.currentRevision(row.sessionId)).toBe(0);
  expect(() => keys.prepareSessions(requests)).toThrow("E2E prepared session keys are malformed");
  for (const row of requests) expect(keys.currentRevision(row.sessionId)).toBe(0);
});

test("unsupported persistence preserves the ordinary key lifecycle and empty/invalid batches do no work", () => {
  const { keys } = fixture();
  expect(keys.prepareSessions(requests)).toBe(false);
  expect(keys.currentRevision("one")).toBe(0);
  expect(keys.cekFor("one")).toHaveLength(32);
  const prepare = vi.fn(() => []);
  const other = fixture(prepare).keys;
  expect(other.prepareSessions([])).toBe(true);
  expect(() => other.prepareSessions([...requests, { sessionId: "bad", minRevision: 0 }])).toThrow("E2E session key batch is malformed");
  expect(prepare).not.toHaveBeenCalled();
});

test("refreshing a missing durable row clears old CEK cache before its floor-aware preparation", () => {
  const { keys, persistence } = fixture();
  const old = Buffer.from(keys.cekFor("one"));
  persistence.removeSession!("synthetic-scope", "cc", "one");
  expect(keys.refreshPersistedSessions(["one"])).toBe(true);
  expect(keys.currentRevision("one")).toBe(0);
  expect(keys.cekForRevision("one", 1)).toBeNull();
  persistence.prepareSessions = () => [{ sessionId: "one", keyRevision: 2, cek: Buffer.alloc(32, 7) }];
  expect(keys.prepareSessions([{ sessionId: "one", minRevision: 2 }])).toBe(true);
  expect(keys.currentRevision("one")).toBe(2);
  expect(keys.cekFor("one")).not.toEqual(old);
  expect(keys.cekForRevision("one", 1)).toBeNull();
});

test("complete refresh and cached revision enumeration visit stored keys rather than a billion-sized revision range", () => {
  const { keys, persistence } = fixture();
  persistence.save("synthetic-scope", "cc", "sparse", 1, Buffer.alloc(32, 1));
  persistence.save("synthetic-scope", "cc", "sparse", 1_800_000_001, Buffer.alloc(32, 2));
  expect(keys.refreshPersistedSessions(["sparse", "absent"])).toBe(true);
  expect(keys.cachedSessionRevisions("sparse")).toEqual([1, 1_800_000_001]);
  expect(keys.cachedSessionRevisions("absent")).toEqual([]);
  expect(persistence.beginPeerSyncGeneration!("synthetic-scope", "cc", { revision: 1, peers: [] }, ["sparse"]).disposition).toBe("pending");
  persistence.removeSession!("synthetic-scope", "cc", "sparse");
  expect(keys.refreshPersistedSessions(["sparse"])).toBe(true);
  expect(keys.cachedSessionRevisions("sparse")).toEqual([]);
});

test("an incomplete durable refresh fails before replacing any cached revisions", () => {
  const { keys, persistence } = fixture();
  keys.cekFor("one"); keys.cekFor("two");
  persistence.loadSessions = () => [{ sessionId: "one", currentRevision: 0, revisions: [] }];
  expect(() => keys.refreshPersistedSessions(["one", "two"])).toThrow("snapshot is incomplete");
  expect(keys.cachedSessionRevisions("one")).toEqual([1]);
  expect(keys.cachedSessionRevisions("two")).toEqual([1]);
});

test("trusted prune failure leaves active cache intact and success retains the floor for later preparation", () => {
  const persistence = memorySessionKeyPersistence();
  const identity = generateDeviceKeyPair();
  const keys = new SessionKeyStore({ load: () => identity, save() {} }, { accountScope: "synthetic-scope", engine: "cc", persistence });
  keys.prepareSessions([{ sessionId: "one", minRevision: 7 }]);
  const oldKey = Buffer.from(keys.cekFor("one"));
  const prune = persistence.pruneSessions!;
  persistence.pruneSessions = () => { throw new Error("synthetic_trusted_commit_failed"); };
  expect(() => keys.discardSessions(["one"], { preserveRevisionFloors: true })).toThrow("synthetic_trusted_commit_failed");
  expect(keys.currentRevision("one")).toBe(7);
  expect(keys.cekFor("one")).toEqual(oldKey);
  persistence.pruneSessions = prune;
  keys.discardSessions(["one"], { preserveRevisionFloors: true });
  expect(keys.currentRevision("one")).toBe(0);
  expect(keys.cachedSessionRevisions("one")).toEqual([]);
  keys.prepareSessions([{ sessionId: "one", minRevision: 1 }]);
  expect(keys.currentRevision("one")).toBe(8);
  expect(keys.cekFor("one")).not.toEqual(oldKey);
  expect(() => persistence.save("synthetic-scope", "cc", "one", 7, oldKey)).toThrow("conflicts with floor");
});
