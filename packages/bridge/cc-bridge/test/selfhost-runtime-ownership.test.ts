import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { acquireUserLock } from "../../desktop-bridge/src/platform/user-lock.js";
import { selfHostedMain } from "../src/selfhost-cli.js";
import { parseSelfHostedConnection, prepareSelfHostedState, selfHostedStateNamespace } from "../src/selfhost/config.js";
import { acquireSelfHostedRuntimeOwnership as acquireOwnership, SelfHostedRuntimeOwnership } from "../src/selfhost/runtime-ownership.js";

const directories: string[] = [];
async function temporary() { const directory = await mkdtemp(path.join(os.tmpdir(), "selfhost-ownership-")); directories.push(directory); return directory; }
let lockHome: string;
const identity = { namespace: "0123456789abcdef01234567", engine: "cc" as const };
const acquireSelfHostedRuntimeOwnership = (state: string, acquireLock?: NonNullable<Parameters<typeof acquireOwnership>[2]>["acquireLock"]) => acquireOwnership(state, identity, { home: lockHome, acquireLock });
beforeEach(async () => { lockHome = await temporary(); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true }); });

describe("self-hosted runtime ownership", () => {
  it("holds an engine profile after the guardian lock is released", async () => {
    const root = await temporary(); const state = path.join(root, "engine"); await mkdir(state, { mode: 0o700 });
    const guardian = await acquireUserLock({ home: root, fileName: "selfhost-supervisor.lock", waitSeconds: 0 });
    expect(guardian).not.toBeNull();
    const runtime = await acquireSelfHostedRuntimeOwnership(state);
    try {
      await expect(acquireSelfHostedRuntimeOwnership(state)).rejects.toThrow("runtime_already_running");
      await guardian?.();
      const nextGuardian = await acquireUserLock({ home: root, fileName: "selfhost-supervisor.lock", waitSeconds: 0 });
      expect(nextGuardian).not.toBeNull(); await nextGuardian?.();
      await expect(acquireSelfHostedRuntimeOwnership(state)).rejects.toThrow("runtime_already_running");
    } finally { await guardian?.(); await runtime.startupFailed(); }
    const replacement = await acquireSelfHostedRuntimeOwnership(state); await replacement.startupFailed();
  });

  it("rejects a competing direct CLI before environment or runtime initialization", async () => {
    const root = await temporary();
    const bundle = { version: 1, serverUrl: "https://agents.example.test", accountScope: "selfhost:test", bridges: {
      cc: { engine: "cc", token: "synthetic-credential", bridgeId: "bridge-cc", accountDeviceId: "computer-cc" },
    } };
    const config = path.join(root, "bundle.json"); await writeFile(config, JSON.stringify(bundle), { mode: 0o600 });
    const stateRoot = path.join(root, "profiles");
    const state = prepareSelfHostedState(stateRoot, parseSelfHostedConnection(bundle, "cc"));
    const owner = await acquireSelfHostedRuntimeOwnership(state);
    const before = { ...process.env };
    try {
      await expect(selfHostedMain(["--config", config, "--engine", "cc", "--state-dir", stateRoot], { ownershipHome: lockHome })).rejects.toThrow("runtime_already_running");
      expect(process.env).toEqual(before);
    } finally { await owner.startupFailed(); }
  });

  it("retains ownership during and after asynchronous stop without a full exit receipt", async () => {
    const release = vi.fn(async () => {}); const owner = new SelfHostedRuntimeOwnership(release); owner.markRuntimeStarting();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const stop = owner.stop(() => pending);
    expect(owner.stop(() => { throw new Error("must not invoke twice"); })).toBe(stop);
    expect(release).not.toHaveBeenCalled();
    finish(); await stop;
    expect(release).not.toHaveBeenCalled();
  });

  it("isolates engine profiles and releases safe pre-runtime startup failures", async () => {
    const first = await temporary(); const second = await temporary();
    const [a, b] = await Promise.all([acquireSelfHostedRuntimeOwnership(first), acquireOwnership(second, { ...identity, engine: "grok" }, { home: lockHome })]);
    await Promise.all([a.startupFailed(), b.startupFailed()]);
    const replacement = await acquireSelfHostedRuntimeOwnership(first); await replacement.startupFailed();
  });

  it("releases a fake runtime's kernel ownership only when its process exits", async () => {
    const state = await temporary();
    const moduleUrl = new URL("../dist/selfhost/runtime-ownership.js", import.meta.url).href;
    const script = `
      const { acquireSelfHostedRuntimeOwnership } = await import(${JSON.stringify(moduleUrl)});
      const owner = await acquireSelfHostedRuntimeOwnership(${JSON.stringify(state)}, ${JSON.stringify(identity)}, { home: ${JSON.stringify(lockHome)} });
      owner.markRuntimeStarting();
      const hold = setInterval(() => {}, 1000);
      process.once('SIGTERM', () => {
        void owner.stop(() => { clearInterval(hold); }).then(() => { process.disconnect(); });
      });
      process.send({ ready: true });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const exit = once(child, "exit");
    try {
      await Promise.race([once(child, "message"), exit.then(() => { throw new Error("fake runtime exited before acquiring lock"); })]);
      await expect(acquireSelfHostedRuntimeOwnership(state)).rejects.toThrow("runtime_already_running");
      child.kill("SIGTERM"); await exit;
      const next = await acquireSelfHostedRuntimeOwnership(state); await next.startupFailed();
    } finally {
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exit; }
    }
  });

  it("retains uncertain startup and rejected stop ownership until process exit", async () => {
    const release = vi.fn(async () => {}); const owner = new SelfHostedRuntimeOwnership(release);
    owner.markRuntimeStarting(); await owner.startupFailed(); expect(release).not.toHaveBeenCalled();
    await expect(owner.stop(() => { throw new Error("unconfirmed"); })).rejects.toThrow("unconfirmed");
    await expect(owner.stop(() => {})).rejects.toThrow("unconfirmed");
    expect(release).not.toHaveBeenCalled();
  });

  it("excludes the same logical bundle across distinct state roots", async () => {
    const first = await temporary(); const second = await temporary();
    const connection = parseSelfHostedConnection({ version: 1, serverUrl: "https://agents.example.test", accountScope: "selfhost:test", bridges: {
      cc: { engine: "cc", token: "synthetic", bridgeId: "bridge-cc", accountDeviceId: "computer-cc" },
    } }, "cc");
    const logical = { namespace: selfHostedStateNamespace(connection), engine: connection.engine };
    const stateA = prepareSelfHostedState(first, connection); const stateB = prepareSelfHostedState(second, connection);
    const a = await acquireOwnership(stateA, logical, { home: lockHome });
    try {
      await expect(acquireOwnership(stateB, logical, { home: lockHome })).rejects.toThrow("runtime_already_running");
      const other = await acquireOwnership(stateB, { ...logical, namespace: "abcdef0123456789abcdef01" }, { home: lockHome });
      await other.startupFailed();
    } finally { await a.startupFailed(); }
    const replacement = await acquireOwnership(stateB, logical, { home: lockHome }); await replacement.startupFailed();
  });

  it("uses the operating-system account home even when HOME is overridden", async () => {
    const first = await temporary(); const second = await temporary(); const overrideHome = await temporary();
    const account = os.userInfo();
    vi.spyOn(os, "userInfo").mockReturnValue({ ...account, homedir: lockHome });
    vi.stubEnv("HOME", overrideHome);
    const a = await acquireOwnership(first, identity);
    try {
      vi.stubEnv("HOME", await temporary());
      await expect(acquireOwnership(second, identity)).rejects.toThrow("runtime_already_running");
    } finally { await a.startupFailed(); }
  });

  it("refuses a linked logical ownership namespace", async () => {
    const state = await temporary(); const target = await temporary();
    await symlink(target, path.join(lockHome, ".nexting-agent-control-locks"), process.platform === "win32" ? "junction" : "dir");
    const acquireLock = vi.fn(async () => async () => {});
    await expect(acquireOwnership(state, identity, { home: lockHome, acquireLock })).rejects.toThrow("lock_directory_unsafe");
    expect(acquireLock).not.toHaveBeenCalled();
  });

  it("releases a newly acquired logical lock when the physical profile is already owned", async () => {
    const first = await temporary(); const second = await temporary();
    const owner = await acquireSelfHostedRuntimeOwnership(first);
    const otherIdentity = { ...identity, namespace: "abcdef0123456789abcdef01" };
    try {
      await expect(acquireOwnership(first, otherIdentity, { home: lockHome })).rejects.toThrow("runtime_already_running");
      const available = await acquireOwnership(second, otherIdentity, { home: lockHome }); await available.startupFailed();
    } finally { await owner.startupFailed(); }
  });

  it.skipIf(process.platform === "win32")("refuses permissive logical ownership directories", async () => {
    const state = await temporary();
    await mkdir(path.join(lockHome, ".nexting-agent-control-locks"), { mode: 0o755 });
    const acquireLock = vi.fn(async () => async () => {});
    await expect(acquireOwnership(state, identity, { home: lockHome, acquireLock })).rejects.toThrow("lock_directory_unsafe");
    expect(acquireLock).not.toHaveBeenCalled();
  });

  it("refuses a linked lock directory before acquiring ownership", async () => {
    const state = await temporary(); const target = await temporary();
    await symlink(target, path.join(state, ".nexting"), process.platform === "win32" ? "junction" : "dir");
    const acquire = vi.fn(async () => async () => {});
    await expect(acquireSelfHostedRuntimeOwnership(state, acquire)).rejects.toThrow("lock_directory_unsafe");
    expect(acquire).not.toHaveBeenCalled();
  });
});
