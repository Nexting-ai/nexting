import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { PostgresStore } from "../src/postgres-store.js";
import { FileStore, MemoryStore, type PushStore } from "../src/store.js";
import { TOKEN_A, TOKEN_B } from "./helpers.js";
import { postgresPrefix } from "../../../tests/postgres-socket.mjs";

const input = (deviceId: string, token = TOKEN_A) => ({ deviceId, platform: "ios" as const, token, apnsEnvironment: "sandbox" as const });

/** The same behaviour from every backend the gateway can run on. */
function contract(name: string, open: () => Promise<PushStore>, skip?: string) {
  describe(name, { skip }, () => {
    test("challenge is consumed once and checks expiry and proof", async () => {
      const store = await open();
      const id = "11111111-1111-4111-8111-111111111111";
      await store.putChallenge({ challengeId: id, computerId: "c1", proofHash: "hash", expiresAt: 100 });
      assert.deepEqual(await store.consumeChallenge(id, "hash", 50), { ok: true, computerId: "c1" });
      assert.deepEqual(await store.consumeChallenge(id, "hash", 50), { ok: false, reason: "unknown" });
      const late = "22222222-2222-4222-8222-222222222222";
      await store.putChallenge({ challengeId: late, computerId: "c1", proofHash: "hash", expiresAt: 100 });
      assert.deepEqual(await store.consumeChallenge(late, "hash", 101), { ok: false, reason: "expired" });
      const wrong = "33333333-3333-4333-8333-333333333333";
      await store.putChallenge({ challengeId: wrong, computerId: "c1", proofHash: "hash", expiresAt: 100 });
      assert.deepEqual(await store.consumeChallenge(wrong, "other", 50), { ok: false, reason: "mismatch" });
      await store.close();
    });
    test("sessions: one per computer, expiry", async () => {
      const store = await open();
      await store.putSession({ tokenHash: "t1", computerId: "c1", expiresAt: 100 });
      await store.putSession({ tokenHash: "t2", computerId: "c1", expiresAt: 100 });
      assert.equal(await store.findSession("t1", 50), null);
      assert.equal(await store.findSession("t2", 50), "c1");
      assert.equal(await store.findSession("t2", 100), null);
      await store.close();
    });
    test("devices: upsert, cap, isolation, dead only for the rejected token", async () => {
      const store = await open();
      const first = await store.upsertDevice("c1", input("p1"), 2, 1);
      assert.ok(first.ok && first.created);
      const again = await store.upsertDevice("c1", input("p1", TOKEN_B), 2, 2);
      assert.ok(again.ok && !again.created && first.ok && again.registrationId === first.registrationId);
      assert.ok((await store.upsertDevice("c1", input("p2"), 2, 3)).ok);
      assert.deepEqual(await store.upsertDevice("c1", input("p3"), 2, 4), { ok: false, reason: "capacity" });
      assert.ok((await store.upsertDevice("c2", input("p1"), 2, 5)).ok);
      const id = first.ok ? first.registrationId : "";
      assert.equal((await store.devicesForSend("c2", [id])).length, 0, "another computer cannot address it");
      await store.markDead("c1", id, TOKEN_A, 9);
      assert.equal((await store.devicesForSend("c1", [id])).length, 1, "stale token rejection ignored");
      await store.markDead("c1", id, TOKEN_B, 9);
      assert.equal((await store.devicesForSend("c1", [id])).length, 0);
      assert.equal((await store.listDevices("c1")).find(row => row.registrationId === id)?.deadAt, 9);
      assert.equal(await store.deleteDevice("c2", id), false);
      assert.equal(await store.deleteDevice("c1", id), true);
      assert.equal((await store.listDevices("c1")).length, 1);
      await store.close();
    });
    test("event quota: limit, refund, isolation by kind and computer", async () => {
      const store = await open();
      assert.equal(await store.chargeEvent("c1", "done", 0, 2), true);
      assert.equal(await store.chargeEvent("c1", "done", 0, 2), true);
      assert.equal(await store.chargeEvent("c1", "done", 0, 2), false);
      await store.refundEvent("c1", "done", 0);
      assert.equal(await store.chargeEvent("c1", "done", 0, 2), true);
      assert.equal(await store.chargeEvent("c1", "needs_approval", 0, 2), true);
      assert.equal(await store.chargeEvent("c2", "done", 0, 2), true);
      assert.equal(await store.chargeEvent("c1", "done", 900_000, 2), true);
      await store.close();
    });
  });
}

contract("MemoryStore", async () => new MemoryStore());

let fileDir = "";
contract("FileStore", async () => FileStore.open(path.join(fileDir || (fileDir = await mkdtemp(path.join(os.tmpdir(), "nexting-push-file-"))), `${Math.random()}.json`)));

test("FileStore keeps sessions and registrations across a restart, mode 0600, never challenges", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "nexting-push-file-"));
  try {
    const file = path.join(dir, "push.json");
    const store = await FileStore.open(file);
    await store.putSession({ tokenHash: "t", computerId: "c1", expiresAt: 100 });
    await store.upsertDevice("c1", input("p1"), 64, 1);
    await store.putChallenge({ challengeId: "11111111-1111-4111-8111-111111111111", computerId: "c1", proofHash: "h", expiresAt: 100 });
    const reopened = await FileStore.open(file);
    assert.equal(await reopened.findSession("t", 1), "c1");
    assert.equal((await reopened.listDevices("c1")).length, 1);
    assert.equal(JSON.parse(await readFile(file, "utf8")).challenges, undefined);
    if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// A throwaway local Postgres when the binaries exist (Homebrew, Debian
// postgresql packages). The hosted deployment runs this same store.
const initdb = ["/opt/homebrew/bin/initdb", "/usr/local/bin/initdb", "/usr/lib/postgresql/16/bin/initdb", "/usr/lib/postgresql/15/bin/initdb"]
  .find(file => spawnSync(file, ["--version"]).status === 0);
let cluster: { dir: string; port: number; stop: () => Promise<void> } | undefined;
before(async () => {
  if (!initdb) return;
  const dir = await mkdtemp(postgresPrefix());
  const data = path.join(dir, "data");
  if (spawnSync(initdb, ["-D", data, "-U", "push", "--auth=trust", "-E", "UTF8", "--no-locale"], { stdio: "ignore" }).status !== 0) {
    await rm(dir, { recursive: true, force: true });
    throw Error("Could not initialize the disposable push database");
  }
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(path.join(path.dirname(initdb), "postgres"), ["-D", data, "-p", String(port), "-k", dir, "-c", "listen_addresses="], { stdio: "ignore" });
  let exited = false;
  const done = new Promise<void>(resolve => {
    const finish = () => { exited = true; resolve(); };
    server.once("error", finish);
    server.once("exit", finish);
  });
  cluster = { dir, port, stop: async () => {
    if (!exited) server.kill("SIGTERM");
    await done;
    await rm(dir, { recursive: true, force: true });
  } };
  const { default: pg } = await import("pg");
  for (let i = 0; i < 100; i++) {
    if (exited) break;
    const client = new pg.Client({ host: dir, port, user: "push", database: "postgres" });
    try { await client.connect(); await client.end(); return; } catch { await new Promise(resolve => setTimeout(resolve, 100)); }
  }
  throw Error("Disposable push database did not become ready");
});
after(async () => { await cluster?.stop(); });

let database = 0;
contract("PostgresStore", async () => {
  const { default: pg } = await import("pg");
  const admin = new pg.Client({ host: cluster!.dir, port: cluster!.port, user: "push", database: "postgres" });
  await admin.connect();
  const name = `push_test_${++database}`;
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return PostgresStore.open(new pg.Pool({ host: cluster!.dir, port: cluster!.port, user: "push", database: name, max: 4 }));
}, initdb ? undefined : "no local Postgres binaries");
