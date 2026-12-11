import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const native = vi.hoisted(() => ({ spawn: vi.fn(), home: "/tmp/grok-selfhost-uninitialized" }));
vi.mock("node:os", async original => {
  const module = await original<typeof import("node:os")>();
  return { ...module, default: { ...module, homedir: () => native.home }, homedir: () => native.home };
});
vi.mock("../../../src/engine-spawn.js", () => ({ spawnEngine: native.spawn }));
vi.mock("node:child_process", () => ({
  execFileSync: () => "",
  execFile: (_file: string, _args: unknown, _options: unknown, callback: (error: Error) => void) => callback(new Error("fixture_no_process_probe")),
  spawn: () => { throw new Error("unexpected_process_spawn"); },
}));

let home = "";
beforeEach(() => {
  vi.resetModules();
  home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-selfhost-isolation-"));
  native.home = home;
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", path.join(home, "private-profile"));
  native.spawn.mockReset().mockImplementation(() => { throw new Error("unexpected_native_spawn"); });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

test("selfhost cannot rewrite the native Grok leader setting", async () => {
  const file = path.join(home, ".grok", "config.toml");
  fs.mkdirSync(path.dirname(file));
  const original = '[cli]\nuse_leader = false\n[model]\nname = "fixture"\n';
  fs.writeFileSync(file, original);
  const { applyGrokUseLeaderConfig } = await import("../../../src/engine/grok/leader.js");
  expect(() => applyGrokUseLeaderConfig(home)).toThrow("selfhost_grok_shared_leader_forbidden");
  expect(fs.readFileSync(file, "utf8")).toBe(original);
});

test("selfhost rejects before probing or starting the shared leader", async () => {
  const { ensureGrokLeader } = await import("../../../src/engine/grok/runtime.js");
  const exists = vi.spyOn(fs, "existsSync");
  const environment = vi.fn(() => ({}));
  await expect(ensureGrokLeader("/fixture/grok", environment)).rejects.toThrow("selfhost_grok_shared_leader_forbidden");
  expect(exists).not.toHaveBeenCalled();
  expect(environment).not.toHaveBeenCalled();
  expect(native.spawn).not.toHaveBeenCalled();
});

test("selfhost owns a private no-leader agent", async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(), pid: 4321,
  });
  native.spawn.mockReturnValue(child);
  const { grokAcpArgs } = await import("../../../src/engine/grok/selfhost-policy.js");
  expect(grokAcpArgs()).toEqual(["agent", "--no-leader", "stdio"]);
  const { startGrokStdioTransport } = await import("../../../src/engine/grok/stdio-transport.js");
  const transport = startGrokStdioTransport({ bin: "/fixture/grok", args: grokAcpArgs(), env: {} });
  expect(native.spawn).toHaveBeenCalledWith("/fixture/grok", ["agent", "--no-leader", "stdio"], { stdio: ["pipe", "pipe", "pipe"], env: {} });
  transport.stop();
});

test.each([undefined, {}, { NEXTING_SELF_HOSTED_STATE_DIR: "" }])("selfhost cannot attach to the shared leader with env %j", async env => {
  const { startGrokStdioTransport } = await import("../../../src/engine/grok/stdio-transport.js");
  expect(() => startGrokStdioTransport({ bin: "/fixture/grok", args: ["agent", "--leader", "stdio"], env }))
    .toThrow("selfhost_grok_shared_leader_forbidden");
  expect(native.spawn).not.toHaveBeenCalled();
});

test("an explicit selfhost child env cannot attach to the shared leader even from a nonselfhost caller", async () => {
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
  const { startGrokStdioTransport } = await import("../../../src/engine/grok/stdio-transport.js");
  expect(() => startGrokStdioTransport({ bin: "/fixture/grok", args: ["agent", "--leader", "stdio"], env: { NEXTING_SELF_HOSTED_STATE_DIR: path.join(home, "private-profile") } }))
    .toThrow("selfhost_grok_shared_leader_forbidden");
  expect(native.spawn).not.toHaveBeenCalled();
});

test("official [cli] use_leader rewrite touches only the [cli] table", async () => {
  const { ensureGrokCliUseLeader } = await import("../../../src/engine/grok/leader.js");
  const toml = '[other]\nuse_leader = false\n\n[cli]\nuse_leader = false\n';
  expect(ensureGrokCliUseLeader(toml)).toEqual({ text: '[other]\nuse_leader = false\n\n[cli]\nuse_leader = true\n', changed: true });
  const otherOnly = '[other]\nuse_leader = true\n[cli]\nmodel = "x"\n';
  expect(ensureGrokCliUseLeader(otherOnly)).toEqual({ text: '[other]\nuse_leader = true\n[cli]\nuse_leader = true\nmodel = "x"\n', changed: true });
  expect(ensureGrokCliUseLeader('[cli]\nuse_leader = true\n')).toEqual({ text: '[cli]\nuse_leader = true\n', changed: false });
});

test("official profile keeps its config and owned transport behavior", async () => {
  vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
  const { applyGrokUseLeaderConfig } = await import("../../../src/engine/grok/leader.js");
  expect(applyGrokUseLeaderConfig(home)).toBe(true);
  expect(fs.readFileSync(path.join(home, ".grok", "config.toml"), "utf8")).toContain("use_leader = true");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
  });
  native.spawn.mockReturnValue(child);
  const { startGrokStdioTransport } = await import("../../../src/engine/grok/stdio-transport.js");
  const transport = startGrokStdioTransport({ bin: "/fixture/grok", args: ["agent", "--leader", "stdio"], env: {} });
  expect(native.spawn).toHaveBeenCalledWith("/fixture/grok", ["agent", "--leader", "stdio"], { stdio: ["pipe", "pipe", "pipe"], env: {} });
  transport.stop();
  expect(child.kill).toHaveBeenCalledWith("SIGTERM");
});
