import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectService } from "../src/doctor.js";
import { digest, readServiceOwner, recoverServiceLock } from "../src/ownership.js";
import { initializeState, StateStore } from "../src/state.js";

async function fixture(t: TestContext) {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-doctor-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const owner = await initializeState(directory, "http://127.0.0.1:7799");
  const state = path.join(directory, "state.json");
  return { directory, owner, state };
}
async function holder(t: TestContext, directory: string) {
  const source = new URL("../src/state.ts", import.meta.url).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import {StateStore} from ${JSON.stringify(source)}; await StateStore.load(${JSON.stringify(directory)}); console.log('ready'); setInterval(()=>{},1000);`],
  { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  await new Promise<void>((resolve, reject) => {
    let output = "";
    child.stdout.on("data", chunk => { output += chunk.toString(); if (output.includes("ready\n")) resolve(); });
    child.once("exit", () => reject(new Error("synthetic_holder_exited_before_ready")));
    child.once("error", reject);
  });
  return { child, async crash() { child.kill("SIGKILL"); await exited; } };
}

test("doctor exposes no credentials and does not write files or acquire a lease", async t => {
  const f = await fixture(t);
  const before = await readFile(f.state); const names = await readdir(f.directory);
  const result = await inspectService(f.directory);
  assert.equal(result.state, "valid_local_snapshot"); assert.equal(result.lock, "absent");
  assert.equal(result.runtime, "not_probed"); assert.equal(result.stateFingerprint, digest(before));
  assert.deepEqual(await readFile(f.state), before); assert.deepEqual(await readdir(f.directory), names);
  const text = JSON.stringify(result);
  for (const secret of [f.owner.adminToken, f.owner.web.token, f.owner.accountScope, f.owner.bridges.cc.token]) assert.equal(text.includes(secret), false);
});
test("doctor missing, corrupt, legacy and unsafe entries fail closed without creating state", async t => {
  const f = await fixture(t);
  assert.equal((await inspectService(path.join(f.directory, "absent"))).state, "missing_directory");
  await assert.rejects(lstat(path.join(f.directory, "absent")), { code: "ENOENT" });
  await writeFile(f.state, '{"private":"synthetic-never-print"', { mode: 0o600 });
  const report = await inspectService(f.directory);
  assert.equal(report.state, "invalid_unsafe_or_changing_state"); assert.equal(JSON.stringify(report).includes("synthetic-never-print"), false);
});
test("kernel lease blocks recovery even if a live owner's PID record claims absence", async t => {
  const f = await fixture(t); const h = await holder(t, f.directory);
  const initial = await readServiceOwner(f.directory);
  const bytes = await readFile(f.state);
  await writeFile(path.join(f.directory, "service.lock", "owner.json"), JSON.stringify({ ...initial.owner, pid: 2147483647 }), { mode: 0o600 });
  await assert.rejects(recoverServiceLock(f.directory, initial.owner.lockId, digest(bytes)), /service_state_in_use/);
  await assert.rejects(StateStore.load(f.directory), /service_state_in_use/);
  await assert.rejects(initializeState(f.directory, "http://127.0.0.1:7799"), { code: "EEXIST" });
  assert.deepEqual(await readFile(f.state), bytes); await h.crash();
});
test("crash recovery archives only the exact lock and preserves durable receipts", async t => {
  const f = await fixture(t);
  const writer = await StateStore.load(f.directory);
  await writer.mutate(state => { state.operations["synthetic-browser"] = { "unknown-operation": 123 }; }); await writer.close();
  const h = await holder(t, f.directory); await h.crash();
  const before = await readFile(f.state); const { owner } = await readServiceOwner(f.directory);
  const report = await inspectService(f.directory);
  assert.equal((report.lock as { status: string }).status, "process_absent_recovery_requires_kernel_lease");
  await recoverServiceLock(f.directory, owner.lockId, digest(before));
  assert.deepEqual(await readFile(f.state), before);
  await assert.rejects(lstat(path.join(f.directory, "service.lock")), { code: "ENOENT" });
  assert.equal(JSON.parse(await readFile(path.join(f.directory, `recovered-lock-${owner.lockId}`, "owner.json"), "utf8")).lockId, owner.lockId);
  const reopened = await StateStore.load(f.directory);
  assert.equal(reopened.value.operations["synthetic-browser"]!["unknown-operation"], 123); await reopened.close();
});
test("recovery refuses stale identity, changed state, malformed owner and legacy contracts", async t => {
  const f = await fixture(t); const h = await holder(t, f.directory); await h.crash();
  const original = await readServiceOwner(f.directory); const before = await readFile(f.state);
  await assert.rejects(recoverServiceLock(f.directory, "00000000-0000-4000-8000-000000000000", digest(before)), /owner_mismatch/);
  await assert.rejects(recoverServiceLock(f.directory, original.owner.lockId, "0".repeat(64)), /state_changed/);
  const file = path.join(f.directory, "service.lock", "owner.json");
  for (const owner of [{ pid: original.owner.pid, createdAt: 1 }, { ...original.owner, directory: path.dirname(f.directory) }, { ...original.owner, hostname: "synthetic-foreign-host" }, { ...original.owner, pid: process.pid }]) {
    await writeFile(file, JSON.stringify(owner), { mode: 0o600 });
    await assert.rejects(recoverServiceLock(f.directory, original.owner.lockId, digest(before)), /owner_legacy_or_invalid|owner_mismatch|process_not_proven_absent/);
  }
  assert.deepEqual(await readFile(f.state), before);
});
test("recovery and startup serialize without deleting the new owner's sentinel", async t => {
  const f = await fixture(t); const h = await holder(t, f.directory); await h.crash();
  const before = await readFile(f.state); const { owner } = await readServiceOwner(f.directory);
  const outcomes = await Promise.allSettled([recoverServiceLock(f.directory, owner.lockId, digest(before)), StateStore.load(f.directory)]);
  for (const [index, outcome] of outcomes.entries()) if (outcome.status === "fulfilled" && index === 1) await (outcome.value as StateStore).close();
  // Whichever command won the lease, recovery can complete once the contender
  // exits. No command retries a mutation and the durable state is identical.
  if ((await inspectService(f.directory)).lock !== "absent") await recoverServiceLock(f.directory, owner.lockId, digest(before));
  const started = await StateStore.load(f.directory);
  await assert.rejects(recoverServiceLock(f.directory, owner.lockId, digest(before)), /service_state_in_use/);
  await started.close(); assert.deepEqual(await readFile(f.state), before);
});
test("kernel sentinel symlinks and nonprivate files are rejected", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t); const file = path.join(f.directory, ".nexting", "agent-control-service-owner.lock");
  await rm(file); await symlink(f.state, file);
  await assert.rejects(StateStore.load(f.directory), /path_not_private_regular/);
  await rm(file); await writeFile(file, "", { mode: 0o600 }); await chmod(file, 0o644);
  await assert.rejects(StateStore.load(f.directory), /path_not_private_regular/);
});

test("close is idempotent and drains admitted writes while rejecting new mutations", async t => {
  const f = await fixture(t); const store = await StateStore.load(f.directory);
  const write = store.mutate(state => { state.operations["before-close"] = { accepted: 456 }; });
  const first = store.close(); const second = store.close();
  assert.equal(first, second); assert.equal(store.healthy, false);
  let attempted = false;
  await assert.rejects(store.mutate(() => { attempted = true; }), /storage_unavailable/);
  await Promise.all([write, first, second]); assert.equal(attempted, false);
  const reopened = await StateStore.load(f.directory);
  assert.equal(reopened.value.operations["before-close"]!.accepted, 456);
  await reopened.close(); await store.close();
});

test("simultaneous initializers cannot replace state or mint two active identities", async t => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-init-race-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const outcomes = await Promise.allSettled([initializeState(directory, "http://127.0.0.1:7799"), initializeState(directory, "http://127.0.0.1:7799")]);
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  const winner = outcomes.find(result => result.status === "fulfilled");
  assert.equal(JSON.parse(await readFile(path.join(directory, "state.json"), "utf8")).accountScope, winner?.status === "fulfilled" ? winner.value.accountScope : undefined);
});
test("official directory symlink and its ancestors cannot become service roots", { skip: process.platform === "win32" }, async t => {
  const f = await fixture(t); const fakeHome = path.join(f.directory, "synthetic-home");
  await mkdir(fakeHome, { mode: 0o700 }); await symlink(f.directory, path.join(fakeHome, ".nexting"));
  const identity = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...identity, homedir: fakeHome }));
  await assert.rejects(StateStore.load(f.directory), /overlaps_official_state/);
  await assert.rejects(StateStore.load(fakeHome), /overlaps_official_state/);
  for (const candidate of [path.join(fakeHome, ".nexting", "new", "service"), path.join(f.directory, "new", "service")]) {
    await assert.rejects(initializeState(candidate, "http://127.0.0.1:7799"), /overlaps_official_state/);
  }
  await assert.rejects(lstat(path.join(f.directory, "new")), { code: "ENOENT" });
});
test("CLI doctor has explicit targeting, emits safe JSON and starts no service", async t => {
  const f = await fixture(t);
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const execute = promisify(execFile);
  const result = await execute(process.execPath, ["--import", "tsx", "src/cli.ts", "doctor", "--data-dir", f.directory], { cwd });
  assert.equal(result.stderr, ""); assert.equal(JSON.parse(result.stdout).runtime, "not_probed");
  assert.equal(result.stdout.includes(f.owner.web.token), false);
  await assert.rejects(lstat(path.join(f.directory, "service.lock")), { code: "ENOENT" });
  await assert.rejects(execute(process.execPath, ["--import", "tsx", "src/cli.ts", "doctor"], { cwd }), /missing_--data-dir/);
  await assert.rejects(execute(process.execPath, ["--import", "tsx", "src/cli.ts", "doctor", "--data-dir", f.directory, "--repair", "yes"], { cwd }), /unknown_diagnostic_argument/);
});

test("CLI init writes the chosen browser grant and rejects invalid selection before creating any state", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-init-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const execute = promisify(execFile);
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const args = ["--import", "tsx", "src/cli.ts", "init", "--data-dir", path.join(root, "service"),
    "--url", "http://127.0.0.1:7799", "--owner-output", path.join(root, "owner.json"), "--web-output", path.join(root, "browser.json")];
  for (const engineFlag of [["--engine", "cursor"], ["--engines", "cursor,unknown"], ["--engines", "cursor,cursor"]]) {
    await assert.rejects(execute(process.execPath, [...args, ...engineFlag], { cwd }), /unknown_init_argument|distinct engines/);
    assert.deepEqual(await readdir(root), []);
  }
  await execute(process.execPath, [...args, "--engines", "cursor,grok"], { cwd });
  const browser = JSON.parse(await readFile(path.join(root, "browser.json"), "utf8"));
  assert.deepEqual(Object.keys(browser.bridges).sort(), ["cursor", "grok"]);
  assert.equal(browser.adminToken, undefined);
});

test("CLI refuses Nexting product hosts even as the configured hosted relay or the hosted operator's own URL", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-reserved-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const execute = promisify(execFile);
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  for (const origin of ["https://api.nexting.ai", "https://bridge.nexting.ai", "https://media.pinclaw.ai", "https://nexting.ai"]) {
    const env = { ...process.env, NEXTING_AGENT_CONTROL_HOSTED_ORIGIN: origin };
    await assert.rejects(execute(process.execPath, ["--import", "tsx", "src/cli.ts", "init", "--data-dir", path.join(root, "service"),
      "--url", origin, "--owner-output", path.join(root, "owner.json"), "--web-output", path.join(root, "browser.json")], { cwd, env }), /use_your_self_hosted_origin/);
    await assert.rejects(execute(process.execPath, ["--import", "tsx", "src/cli.ts", "serve", "--hosted", "--url", origin, "--memory-store", "yes"], { cwd, env }), /use_your_self_hosted_origin/);
  }
  assert.deepEqual(await readdir(root), []);
});

test("a failed CLI credential handoff leaves the state uninitialized and can be retried", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-init-handoff-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "state");
  const owner = path.join(root, "owner.json");
  const browser = path.join(root, "browser.json");
  const execute = promisify(execFile);
  const init = (ownerOutput = owner, webOutput = browser) => execute(process.execPath, [
    "--import", "tsx", "src/cli.ts", "init", "--url", "http://127.0.0.1:7799", "--data-dir", directory,
    "--owner-output", ownerOutput, "--web-output", webOutput, "--engines", "cursor",
  ], { cwd: fileURLToPath(new URL("..", import.meta.url)) });
  const absent = (file: string) => assert.rejects(lstat(file), { code: "ENOENT" });
  const state = path.join(directory, "state.json");
  await symlink(path.join(root, "missing"), owner);
  await assert.rejects(init(), /output_exists/);
  assert.ok((await lstat(owner)).isSymbolicLink()); await absent(state); await absent(browser);
  await rm(owner);
  const alias = path.join(root, "alias");
  await symlink(directory, alias);
  for (const internal of ["state.json", "state.json/nested", "service.lock/owner.json", ".nexting/other", "media/browser.json"]) {
    await assert.rejects(init(owner, path.join(alias, internal)), /overlaps_service_storage/);
    await absent(owner); await absent(state);
  }
  await assert.rejects(init(owner, path.join(owner, "nested")), /outputs_must_differ/);
  if (process.getuid?.() !== 0) {
    const locked = path.join(root, "read-only");
    await mkdir(locked, { mode: 0o500 });
    try { await assert.rejects(init(owner, path.join(locked, "browser.json")), /EACCES|EPERM/); }
    finally { await chmod(locked, 0o700); }
    await absent(owner); await absent(state);
  }
  // Existing output data are never removed to make a failed retry succeed.
  await writeFile(browser, "unrelated-data");
  await assert.rejects(init(), /output_exists/);
  assert.equal(await readFile(browser, "utf8"), "unrelated-data");
  await absent(owner); await absent(state); await rm(browser);
  await init();
  const snapshot = await readFile(state, "utf8");
  assert.equal(JSON.parse(snapshot).accountScope, JSON.parse(await readFile(owner, "utf8")).accountScope);
  assert.deepEqual(JSON.parse(await readFile(browser, "utf8")), JSON.parse(await readFile(owner, "utf8")).web);
  await assert.rejects(init(path.join(root, "unused-owner"), path.join(root, "unused-browser")), /service_state_exists/);
  await absent(path.join(root, "unused-owner")); await absent(path.join(root, "unused-browser"));
  assert.equal(await readFile(state, "utf8"), snapshot);
});

test("competing initializers publish credentials only for the committed identity", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-init-contenders-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "service");
  const outputs = ["left", "right"].map(label => ({
    ownerOutput: path.join(root, label, "owner.json"), webOutput: path.join(root, label, "web.json"),
  }));
  const attempts = await Promise.allSettled(outputs.map(files => initializeState(directory, "http://127.0.0.1:7799", ["cursor"], files)));
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  const state = JSON.parse(await readFile(path.join(directory, "state.json"), "utf8"));
  for (const [index, result] of attempts.entries()) {
    const files = outputs[index]!;
    if (result.status === "fulfilled") {
      assert.equal(JSON.parse(await readFile(files.ownerOutput, "utf8")).accountScope, state.accountScope);
      assert.deepEqual(JSON.parse(await readFile(files.webOutput, "utf8")), result.value.web);
    } else {
      for (const file of Object.values(files)) await assert.rejects(lstat(file), { code: "ENOENT" });
    }
  }
});

test("an output replaced during initialization survives rollback and cannot activate an inaccessible identity", async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "agent-control-init-replaced-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = { ownerOutput: path.join(root, "owner.json"), webOutput: path.join(root, "web.json") };
  const directory = path.join(root, "service");
  const marker = await open(path.join(root, "marker"), "wx");
  const prototype = Object.getPrototypeOf(marker) as FileHandle;
  const sync = prototype.sync;
  await marker.close();
  let replaced = false;
  t.mock.method(prototype, "sync", async function(this: FileHandle) {
    await sync.call(this);
    const web = await lstat(files.webOutput).catch(() => undefined);
    if (!replaced && web && web.ino === (await this.stat()).ino) {
      replaced = true;
      await rename(files.ownerOutput, path.join(root, "original-owner"));
      await writeFile(files.ownerOutput, "another-writer");
    }
  });
  await assert.rejects(initializeState(directory, "http://127.0.0.1:7799", ["cursor"], files), /initialization_file_changed/);
  assert.equal(replaced, true);
  assert.equal(await readFile(files.ownerOutput, "utf8"), "another-writer");
  await assert.rejects(lstat(files.webOutput), { code: "ENOENT" });
  await assert.rejects(lstat(path.join(directory, "state.json")), { code: "ENOENT" });
});

test("startup finishes an interrupted state publication and keeps other links intact", async t => {
  const f = await fixture(t);
  const staging = path.join(f.directory, ".nexting", `initial-state-${f.owner.accountScope}.tmp`);
  await link(f.state, staging);
  const store = await StateStore.load(f.directory);
  assert.equal(store.value.accountScope, f.owner.accountScope);
  await store.close();
  await assert.rejects(lstat(staging), { code: "ENOENT" });
  const unrelated = path.join(f.directory, "some-other-link");
  await link(f.state, unrelated);
  await assert.rejects(StateStore.load(f.directory), /service_path_not_private_regular/);
  assert.equal((await lstat(unrelated)).nlink, 2);
});
