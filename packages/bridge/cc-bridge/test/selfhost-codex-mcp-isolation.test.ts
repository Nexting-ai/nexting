import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "smol-toml";
import { resolveBridgeCodexHome, createCodexDaemonSpawn, startCodexDaemonWatchdog, startCodexManagedDaemon } from "../src/codex-daemon-transport.js";
import { createCodexAdapter } from "../src/engine/codex-adapter.js";
import * as codexEngine from "../src/engine/codex-adapter.js";
import { codexAppServerQueryArgs } from "../src/codex-thread-source.js";
import type { ChildLike } from "../src/session-runner.js";
import type { TranslatedFrame } from "../src/stream-translate.js";
import { codexMcpAdmissionOverride, isolatedCodexConfigToml, privateNextingMcpNames } from "../src/selfhost/codex-mcp-isolation.js";

const directories: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });

const nativeConfig = `
model = "user-model"
[mcp_servers."private.proxy.with.dots"]
command = "/fixture/formal-runtime/bin/node"
args = ["/fixture/formal-runtime/cc-bridge/dist/mcp-device-proxy.js"]
env = { NEXTING_BUS_SOCKET = "/fixture/formal.sock", NEXTING_BUS_NONCE = "fixture-nonce", NEXTING_ENGINE = "codex", NEXTING_SESSION_ID = "fixture-session" }
[mcp_servers."legacy-proxy"]
command = "/fixture/node"
args = ["/fixture/development/clients/cc-bridge/dist/mcp-device-proxy.js"]
env = { NEXTING_BUS_TOKEN = "fixture-token", NEXTING_CLOUD_URL = "https://fixture.invalid", NEXTING_ENGINE = "codex", NEXTING_SESSION_ID = "fixture-session" }
[mcp_servers."pinclaw-device-user-owned"]
command = "/fixture/user-tool"
env = { NEXTING_BUS_TOKEN = "user-data" }
[mcp_servers.nexting-devices]
command = "/fixture/nexting-sdk"
args = ["mcp"]
[mcp_servers."docs.with.dots"]
url = "https://docs.invalid/mcp"
[mcp_servers.node_repl]
command = "/fixture/node_repl"
[plugins."example@latest"]
enabled = true
`;

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "selfhost-codex-config-"));
  directories.push(home);
  const native = path.join(home, ".codex");
  fs.mkdirSync(native);
  fs.writeFileSync(path.join(native, "config.toml"), nativeConfig, { mode: 0o600 });
  const bridgeHome = path.join(home, "candidate", "codex-home");
  const env = { NEXTING_SELF_HOSTED_STATE_DIR: path.join(home, "candidate"), NEXTING_CODEX_HOME: bridgeHome };
  // Prevent binary discovery outside this completely synthetic fixture.
  const fixtureFs = { ...fs, existsSync: (file: fs.PathLike) => String(file).startsWith(home + path.sep) && fs.existsSync(file) } as typeof fs;
  return { home, native, bridgeHome, env, fixtureFs };
}

describe("selfhost Codex MCP isolation", () => {
  it("prepares selfhost stdio without discovering a daemon binary or sharing its package directory", () => {
    const f = fixture();
    const packages = path.join(f.native, "packages");
    fs.mkdirSync(packages);
    fs.writeFileSync(path.join(packages, "untouched"), "native package marker");
    const discover = vi.spyOn(codexEngine, "resolveCodexBin").mockImplementation(() => {
      throw new Error("unexpected_global_cli_discovery");
    });
    try {
      resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: f.fixtureFs });
      expect(discover).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(f.bridgeHome, "packages"))).toBe(false);
      expect(fs.readdirSync(packages)).toEqual(["untouched"]);
      expect(fs.readFileSync(path.join(packages, "untouched"), "utf8")).toBe("native package marker");
    } finally { discover.mockRestore(); }
  });

  it("removes a prior selfhost package alias without changing the native package tree", () => {
    const f = fixture();
    const packages = path.join(f.native, "packages");
    fs.mkdirSync(packages);
    fs.writeFileSync(path.join(packages, "untouched"), "native package marker");
    fs.mkdirSync(f.bridgeHome, { recursive: true });
    fs.symlinkSync(packages, path.join(f.bridgeHome, "packages"));
    resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: f.fixtureFs });
    expect(fs.existsSync(path.join(f.bridgeHome, "packages"))).toBe(false);
    expect(fs.readdirSync(packages)).toEqual(["untouched"]);
    expect(fs.readFileSync(path.join(packages, "untouched"), "utf8")).toBe("native package marker");
  });

  it("excludes inherited private phone proxies while retaining user MCP semantics and native bytes", () => {
    const f = fixture();
    const original = fs.readFileSync(path.join(f.native, "config.toml"));
    resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: f.fixtureFs });
    const copied = parse(fs.readFileSync(path.join(f.bridgeHome, "config.toml"), "utf8"));
    const servers = copied.mcp_servers as Record<string, unknown>;
    expect(servers["private.proxy.with.dots"]).toBeUndefined();
    expect(servers["legacy-proxy"]).toBeUndefined();
    const expected = parse(nativeConfig).mcp_servers as Record<string, unknown>;
    for (const name of ["pinclaw-device-user-owned", "nexting-devices", "docs.with.dots", "node_repl"]) {
      expect(servers[name]).toEqual(expected[name]);
    }
    expect(copied.model).toBe("user-model");
    expect(fs.readFileSync(path.join(f.native, "config.toml"))).toEqual(original);
  });

  it("refuses a failed selfhost config write instead of proceeding with the previous unsafe copy", () => {
    const f = fixture();
    fs.mkdirSync(f.bridgeHome, { recursive: true });
    const copied = path.join(f.bridgeHome, "config.toml");
    fs.writeFileSync(copied, nativeConfig);
    const failure = Object.assign(new Error("synthetic write failure"), { code: "EIO" });
    const failedFs = { ...f.fixtureFs, writeFileSync: () => { throw failure; } } as typeof fs;
    expect(() => resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: failedFs }))
      .toThrow("selfhost_codex_config_unavailable");
    expect(fs.readFileSync(path.join(f.native, "config.toml"), "utf8")).toBe(nativeConfig);
  });

  it("identifies installed App shims and direct App MCP entry, retaining an equally named user SDK", () => {
    const f = fixture();
    const shim = path.join(f.home, "installed-nexting");
    fs.writeFileSync(shim, '#!/bin/sh\n# nexting-cli-shim v1\nexec "/Applications/Nexting.app/Contents/MacOS/Nexting" --exec-agent nexting-tui "$@"\n', { mode: 0o755 });
    const config = { mcp_servers: {
      "user-chosen-name": { command: shim, args: ["mcp"] },
      "direct-entry": { command: "/Applications/Nexting.app/Contents/MacOS/Nexting", args: ["--exec-agent", "nexting-tui", "mcp"] },
      "nexting-devices": { command: "/fixture/public-sdk", args: ["mcp"] },
    } };
    expect(privateNextingMcpNames(config, { fsImpl: f.fixtureFs })).toEqual(["user-chosen-name", "direct-entry"]);
    fs.writeFileSync(shim, '#!/bin/sh\n# nexting-cli-shim v1\nexec "/fixture/user-sdk" "$@"\n');
    expect(privateNextingMcpNames(config, { fsImpl: f.fixtureFs })).toEqual(["direct-entry"]);
  });

  it("preserves quoted names, inline tables and unrelated numeric types while removing only a proven proxy", () => {
    const input = `mcp_servers = { "private.key" = { command = "node", args = ["/fixture/mcp-device-proxy.js"], env = { NEXTING_ENGINE = "codex", NEXTING_SESSION_ID = "s", NEXTING_BUS_SOCKET = "sock", NEXTING_BUS_NONCE = "n" } }, "user.key" = { command = "user", args = ["with spaces"], env = { NOTE = "[mcp_servers.fake]" } } }\nlarge = 9223372036854775807\nfraction = 1.0\n`;
    const result = isolatedCodexConfigToml(input);
    const before = parse(input, { integersAsBigInt: true });
    const after = parse(result, { integersAsBigInt: true });
    delete (before.mcp_servers as Record<string, unknown>)["private.key"];
    expect(after).toEqual(before);
    expect(result).toContain("fraction = 1.0");
    const config = parse(input, { integersAsBigInt: true });
    const servers = config.mcp_servers as Record<string, unknown>;
    servers['quote"key'] = servers["private.key"];
    const override = codexMcpAdmissionOverride({ config, layers: [] });
    expect(override).toEqual({ mcp_servers: {
      ...servers,
      "private.key": { ...(servers["private.key"] as object), enabled: false },
      'quote"key': { ...(servers['quote"key'] as object), enabled: false },
    } });
  });

  it("does not mistake a proxy filename passed as user data for the executable entry", () => {
    const servers = parse(nativeConfig).mcp_servers as Record<string, Record<string, unknown>>;
    const proxy = servers["private.proxy.with.dots"];
    expect(privateNextingMcpNames({ mcp_servers: {
      thirdParty: { ...proxy, command: "/fixture/user-tool" },
      nodeData: { ...proxy, args: ["/fixture/user-tool.js", "/fixture/mcp-device-proxy.js"] },
      http: { url: "https://third-party.invalid/mcp" },
    } })).toEqual([]);
  });

  it("uses the executable PATH candidate rather than a preceding non-executable file", () => {
    const f = fixture();
    const first = path.join(f.home, "first");
    const second = path.join(f.home, "second");
    fs.mkdirSync(first); fs.mkdirSync(second);
    fs.writeFileSync(path.join(first, "nexting"), "not executable", { mode: 0o600 });
    fs.writeFileSync(path.join(second, "nexting"), '#!/bin/sh\n# nexting-cli-shim v1\nexec "/Applications/Nexting.app/Contents/MacOS/Nexting" --exec-agent nexting-tui "$@"\n', { mode: 0o755 });
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      expect(privateNextingMcpNames({ mcp_servers: { chosen: { command: "nexting", args: ["mcp"] } } },
        { fsImpl: f.fixtureFs, env: { PATH: [first, second].join(path.delimiter) } })).toEqual(["chosen"]);
    } finally { Object.defineProperty(process, "platform", platform); }
  });

  it("allows higher managed layers that do not re-enable a private entry and preserves all user maps", () => {
    const config = parse(nativeConfig);
    for (const type of ["system", "project", "legacyManagedConfigTomlFromFile", "legacyManagedConfigTomlFromMdm"]) {
      const override = codexMcpAdmissionOverride({ config, layers: [{ name: { type }, config: {
        mcp_servers: { "private.proxy.with.dots": { enabled: false }, thirdParty: { enabled: true } },
      } }] });
      const servers = override.mcp_servers as Record<string, Record<string, unknown>>;
      expect(servers["private.proxy.with.dots"].enabled).toBe(false);
      expect(servers["nexting-devices"]).toEqual((config.mcp_servers as Record<string, unknown>)["nexting-devices"]);
    }
  });

  it("rejects malformed native config without changing it or using an old copy", () => {
    const f = fixture();
    const malformed = 'secret = "fixture-secret"\n[mcp_servers.broken';
    fs.writeFileSync(path.join(f.native, "config.toml"), malformed);
    expect(() => resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: f.fixtureFs }))
      .toThrow(/^selfhost_codex_config_unavailable$/);
    expect(fs.readFileSync(path.join(f.native, "config.toml"), "utf8")).toBe(malformed);
  });

  it("replaces a legacy candidate symlink atomically without writing through it", () => {
    const f = fixture();
    fs.mkdirSync(f.bridgeHome, { recursive: true });
    const target = path.join(f.bridgeHome, "config.toml");
    fs.symlinkSync(path.join(f.native, "config.toml"), target);
    resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: f.fixtureFs });
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(false);
    if (process.platform !== "win32") expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(f.native, "config.toml"), "utf8")).toBe(nativeConfig);
  });

  it("does not retain stale private config when native config is absent", () => {
    const f = fixture();
    fs.mkdirSync(f.bridgeHome, { recursive: true });
    fs.writeFileSync(path.join(f.bridgeHome, "config.toml"), nativeConfig);
    fs.unlinkSync(path.join(f.native, "config.toml"));
    resolveBridgeCodexHome({ home: f.home, env: f.env, fsImpl: f.fixtureFs });
    expect(parse(fs.readFileSync(path.join(f.bridgeHome, "config.toml"), "utf8"))).toEqual({});
  });

  it("does not let a proxy environment overlay erase the active selfhost namespace or copy policy", () => {
    const f = fixture();
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", f.env.NEXTING_SELF_HOSTED_STATE_DIR);
    vi.stubEnv("NEXTING_CODEX_HOME", f.bridgeHome);
    const resolved = resolveBridgeCodexHome({ home: f.home, env: { NEXTING_SELF_HOSTED_STATE_DIR: "" }, fsImpl: f.fixtureFs });
    expect(resolved).toBe(f.bridgeHome);
    const config = parse(fs.readFileSync(path.join(resolved, "config.toml"), "utf8"));
    expect((config.mcp_servers as Record<string, unknown>)["private.proxy.with.dots"]).toBeUndefined();
    expect(fs.existsSync(path.join(f.home, ".nexting"))).toBe(false);
  });

  it("keeps the official profile's existing config and MCP behavior", () => {
    const f = fixture();
    resolveBridgeCodexHome({ home: f.home, env: { NEXTING_CODEX_HOME: f.bridgeHome, NEXTING_CODEX_BIN: "codex" }, fsImpl: f.fixtureFs });
    const copied = parse(fs.readFileSync(path.join(f.bridgeHome, "config.toml"), "utf8"));
    expect(copied.mcp_servers).toEqual(parse(nativeConfig).mcp_servers);
    expect(copied.plugins).toBeUndefined();
    expect(fs.readFileSync(path.join(f.native, "config.toml"), "utf8")).toBe(nativeConfig);
  });
});

describe("selfhost Codex execution admission", () => {
  const threadId = "346ca4e6-e6af-547d-a9f9-47865f6aca12";
  function runtime(resume?: string) {
    vi.useFakeTimers();
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/fixture/isolated-state");
    const adapter = createCodexAdapter({ coldStart: true });
    const frames: TranslatedFrame[] = [];
    const writes: Array<{ id: number; method: string; params: Record<string, unknown> }> = [];
    const io = { write: (line: string) => { if (line.trim()) writes.push(JSON.parse(line)); } };
    adapter.setEventSink?.(frame => frames.push(frame));
    adapter.start(io, resume);
    adapter.translate({ id: writes[0].id, result: { userAgent: "codex/0.169.0" } }, io);
    return { adapter, frames, writes, io };
  }
  function config(layers: unknown[] = []) {
    return { config: parse(nativeConfig), layers };
  }

  it("checks effective project config before creation and submits the buffered send once", () => {
    const r = runtime();
    r.adapter.encodeUserTurn("fixture new", "intent-new");
    const read = r.writes.at(-1)!;
    expect(read.method).toBe("config/read");
    expect(read.params.includeLayers).toBe(true);
    r.adapter.translate({ id: read.id, result: config() }, r.io);
    const start = r.writes.at(-1)!;
    expect(start.method).toBe("thread/start");
    expect(start.params.cwd).toBe(read.params.cwd);
    const expected = parse(nativeConfig).mcp_servers as Record<string, Record<string, unknown>>;
    expected["private.proxy.with.dots"].enabled = false;
    expected["legacy-proxy"].enabled = false;
    expect(start.params.config).toEqual({ mcp_servers: expected });
    r.adapter.translate({ id: start.id, result: { thread: { id: threadId, cwd: read.params.cwd } } }, r.io);
    expect(r.writes.filter(frame => frame.method === "turn/start")).toHaveLength(1);
    r.adapter.dispose?.();
  });

  it("reads the original thread cwd and resumes the same ID with project-specific admission", () => {
    const r = runtime(threadId);
    r.adapter.encodeUserTurn("fixture continue", "intent-resume");
    const history = r.writes.at(-1)!;
    expect(history).toMatchObject({ method: "thread/read", params: { threadId, includeTurns: false } });
    r.adapter.translate({ id: history.id, result: { thread: { id: threadId, cwd: "/fixture/original-project" } } }, r.io);
    const read = r.writes.at(-1)!;
    expect(read).toMatchObject({ method: "config/read", params: { cwd: "/fixture/original-project", includeLayers: true } });
    r.adapter.translate({ id: read.id, result: config() }, r.io);
    expect(r.writes.at(-1)).toMatchObject({ method: "thread/resume", params: { threadId, cwd: "/fixture/original-project" } });
    expect(r.writes.some(frame => frame.method === "thread/start" || frame.method === "turn/start")).toBe(false);
    r.adapter.dispose?.();
  });

  it.each([
    { result: { config: {}, layers: undefined } },
    { error: { message: "fixture secret config line", code: -32601 } },
    { result: config([{ name: { type: "legacyManagedConfigTomlFromMdm" }, config: { mcp_servers: { "private.proxy.with.dots": { enabled: true } } } }]) },
    { result: config([{ name: { type: "futureHighPriorityLayer" }, config: {} }]) },
  ])("fails closed without exposing config details or executing a fallback", response => {
    const r = runtime();
    r.adapter.encodeUserTurn("fixture blocked", "intent-blocked");
    const read = r.writes.at(-1)!;
    const returned = r.adapter.translate({ id: read.id, ...response }, r.io);
    expect(r.writes.some(frame => frame.method === "thread/start" || frame.method === "turn/start")).toBe(false);
    expect(r.frames).toContainEqual({ type: "event", kind: "send_receipt", payload: { requestId: "intent-blocked", ok: false, error: "selfhost_codex_config_unavailable", safeToRetry: true } });
    expect(JSON.stringify([...r.frames, ...returned])).not.toContain("fixture secret");
    r.adapter.dispose?.();
  });

  it("times out admission without dispatch and ignores the late config reply", async () => {
    const r = runtime();
    r.adapter.encodeUserTurn("fixture timeout", "intent-timeout");
    const read = r.writes.at(-1)!;
    await vi.advanceTimersByTimeAsync(15_000);
    r.adapter.translate({ id: read.id, result: config() }, r.io);
    expect(r.writes.some(frame => frame.method === "thread/start" || frame.method === "turn/start")).toBe(false);
    expect(r.frames.some(frame => frame.type === "event" && frame.kind === "send_receipt")).toBe(true);
    r.adapter.dispose?.();
  });

  it("rechecks on explicit retry and cannot replay the timed-out intent", async () => {
    const r = runtime();
    r.adapter.encodeUserTurn("old input", "intent-old");
    const old = r.writes.at(-1)!;
    await vi.advanceTimersByTimeAsync(15_000);
    r.adapter.encodeUserTurn("new explicit input", "intent-retry");
    const retry = r.writes.at(-1)!;
    expect(retry.method).toBe("config/read");
    expect(retry.id).not.toBe(old.id);
    r.adapter.translate({ id: old.id, result: config() }, r.io);
    expect(r.writes.filter(frame => frame.method === "thread/start")).toHaveLength(0);
    r.adapter.translate({ id: retry.id, result: config() }, r.io);
    const start = r.writes.at(-1)!;
    r.adapter.translate({ id: start.id, result: { thread: { id: threadId } } }, r.io);
    const turns = r.writes.filter(frame => frame.method === "turn/start");
    expect(turns).toHaveLength(1);
    expect(JSON.stringify(turns)).toContain("new explicit input");
    expect(JSON.stringify(turns)).not.toContain("old input");
    r.adapter.dispose?.();
  });

  it("refuses a different thread ID or absent canonical cwd before loading execution config", () => {
    for (const thread of [{ id: "other", cwd: "/fixture" }, { id: threadId }]) {
      const r = runtime(threadId);
      const read = r.writes.at(-1)!;
      r.adapter.translate({ id: read.id, result: { thread } }, r.io);
      expect(r.writes.some(frame => ["config/read", "thread/resume", "thread/start", "turn/start"].includes(frame.method))).toBe(false);
      r.adapter.dispose?.();
    }
  });

  it("never connects or starts a recovering daemon, including when CODEX_HOME is preconfigured", () => {
    const env = { NEXTING_SELF_HOSTED_STATE_DIR: "/fixture/isolated-state", CODEX_HOME: "/fixture/old-home" };
    const child = { stdin: { write() {} }, stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {} } as ChildLike;
    const spawn = vi.fn(() => child);
    const attach = vi.fn(() => child);
    const startDaemon = vi.fn(() => true);
    const socketLive = vi.fn(() => true);
    createCodexDaemonSpawn({ env, platform: "darwin", codexPath: "/fixture/codex", exists: () => true, spawn,
      socketLive, createManagedSocketChild: attach, startDaemon })("ignored", [], { cwd: "/fixture/project" });
    expect(spawn).toHaveBeenCalledWith("/fixture/codex", ["app-server", "--stdio"], { cwd: "/fixture/project" });
    expect(attach).not.toHaveBeenCalled();
    const watchdog = startCodexDaemonWatchdog({ env, platform: "darwin", socketLive, startDaemon });
    watchdog.ensureLive("fixture");
    watchdog.stop();
    const daemonSpawn = vi.fn();
    startCodexManagedDaemon("/fixture/codex", env, { spawn: daemonSpawn });
    expect(socketLive).not.toHaveBeenCalled();
    expect(startDaemon).not.toHaveBeenCalled();
    expect(daemonSpawn).not.toHaveBeenCalled();
  });

  it("keeps native catalog queries on stdio even if a control socket is supplied", () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/fixture/isolated-state");
    expect(codexAppServerQueryArgs("/fixture/old-daemon.sock")).toEqual(["app-server", "--stdio"]);
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "");
    expect(codexAppServerQueryArgs("/fixture/official.sock")).toEqual(["app-server", "proxy", "--sock", "/fixture/official.sock"]);
  });

  it("cannot erase the active profile with an empty engine environment value", () => {
    vi.stubEnv("NEXTING_SELF_HOSTED_STATE_DIR", "/fixture/active-profile");
    const child = { stdin: { write() {} }, stdout: { on() {} }, stderr: { on() {} }, on() {}, kill() {} } as ChildLike;
    const spawn = vi.fn(() => child);
    const attach = vi.fn(() => child);
    const startDaemon = vi.fn(() => true);
    const socketLive = vi.fn(() => true);
    const env = { NEXTING_SELF_HOSTED_STATE_DIR: "" };
    createCodexDaemonSpawn({ env, platform: "darwin", codexPath: "/fixture/codex", exists: () => true,
      spawn, socketLive, startDaemon, createManagedSocketChild: attach })("ignored", [], { cwd: "/fixture/project" });
    expect(spawn).toHaveBeenCalledOnce();
    expect(attach).not.toHaveBeenCalled();
    const watcher = startCodexDaemonWatchdog({ env, platform: "darwin", socketLive, startDaemon });
    watcher.ensureLive("fixture"); watcher.stop();
    const daemonSpawn = vi.fn();
    startCodexManagedDaemon("/fixture/codex", env, { spawn: daemonSpawn });
    expect(socketLive).not.toHaveBeenCalled();
    expect(startDaemon).not.toHaveBeenCalled();
    expect(daemonSpawn).not.toHaveBeenCalled();
  });
});
