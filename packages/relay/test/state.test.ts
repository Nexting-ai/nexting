import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { initializeState, StateStore } from "../src/state.js";

// Root ignores directory permissions, and Windows has no POSIX modes.
const skip = process.platform === "win32" || process.getuid?.() === 0;
async function store(t: TestContext) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-state-")));
  await initializeState(directory, "http://127.0.0.1:7799");
  const value = await StateStore.load(directory);
  t.after(async () => { await chmod(directory, 0o700); await value.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, store: value, file: path.join(directory, "state.json") };
}

test("a transient write failure rejects one request and later writes recover", { skip }, async t => {
  const f = await store(t);
  await f.store.mutate(draft => { draft.operations.before = { kept: 1 }; });
  await chmod(f.directory, 0o500);
  await assert.rejects(f.store.mutate(draft => { draft.operations.lost = { value: 2 }; }), /service_storage_unavailable/);
  assert.equal(f.store.healthy, true);
  assert.equal(f.store.value.operations.lost, undefined);
  await chmod(f.directory, 0o700);
  await f.store.mutate(draft => { draft.operations.after = { value: 3 }; });
  const disk = JSON.parse(await readFile(f.file, "utf8"));
  assert.deepEqual([disk.operations.before, disk.operations.lost, disk.operations.after], [{ kept: 1 }, undefined, { value: 3 }]);
});

test("a write failure with state changed outside the service stops further writes", { skip }, async t => {
  const f = await store(t);
  const outside = JSON.parse(await readFile(f.file, "utf8"));
  outside.operations.foreign = { value: 1 };
  await writeFile(f.file, JSON.stringify(outside));
  await chmod(f.directory, 0o500);
  await assert.rejects(f.store.mutate(draft => { draft.operations.mine = { value: 2 }; }), /service_storage_unavailable/);
  assert.equal(f.store.healthy, false);
  await chmod(f.directory, 0o700);
  await assert.rejects(f.store.mutate(draft => { draft.operations.later = { value: 3 }; }), /service_storage_unavailable/);
  assert.equal(JSON.parse(await readFile(f.file, "utf8")).operations.later, undefined);
});

test("the service answers a failed write with a retryable 503 and keeps serving", { skip }, async t => {
  const { createAgentControlService } = await import("../src/server.js");
  const { generateKeyPairSync } = await import("node:crypto");
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-state-service-")));
  const owner = await initializeState(directory, "http://127.0.0.1:0");
  const service = await createAgentControlService({ dataDirectory: directory, publicUrl: owner.serverUrl });
  const origin = await service.listen(0);
  t.after(async () => { await chmod(directory, 0o700); await service.close(); await rm(directory, { recursive: true, force: true }); });
  const bridge = owner.bridges.cursor;
  const register = () => fetch(`${origin}/api/v1/cursor/device-keys`, { method: "POST", headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
    body: JSON.stringify({ deviceId: bridge.bridgeId, publicKey: generateKeyPairSync("x25519").publicKey.export({ format: "der", type: "spki" }).toString("base64"), deviceKind: "bridge" }) });
  await chmod(directory, 0o500);
  const failed = await register();
  assert.deepEqual([failed.status, await failed.json()], [503, { error: "service_storage_unavailable" }]);
  await chmod(directory, 0o700);
  const recovered = await register();
  assert.equal(recovered.status, 200);
});
