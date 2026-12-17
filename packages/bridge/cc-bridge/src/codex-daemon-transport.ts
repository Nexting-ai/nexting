import { bridgeStateDir, selfHostedProfileEnabled, SELF_HOSTED_STATE_ENV } from "./bridge-profile.js";
import { isolatedCodexConfigToml } from "./selfhost/codex-mcp-isolation.js";
import { randomUUID } from "node:crypto";
import { customCliPath, resolveCliForLaunch } from "./cli-paths.js";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { spawnEngine } from "./engine-spawn.js";
import { resolveCodexBin } from "./engine/codex-adapter.js";
import { findDesktopAppServerPid } from "./codex-thread-source.js";
import { parsePsOutput } from "./scanner.js";
import { writeQueuedStdio } from "./engine/adapter.js";
import type { ChildLike, SpawnFn } from "./session-runner.js";
import {
  describeEngineEgress,
  egressRefusedChild,
  ENGINE_EGRESS_MARKER,
  EngineEgressUnknownError,
  probeEngineEgress,
  type EngineEgress,
  type EngineEgressPolicy,
  type UnknownEngineEgress,
} from "./engine-egress.js";

type Env = Record<string, string | undefined>;

/** Real ~/.codex entries mirrored into the isolated bridge home via symlink so
 * the bridge's Codex daemon shares session rollouts + the managed standalone
 * runtime with the desktop while keeping its OWN state_5.sqlite. auth.json is
 * the desktop's own login file (see shareDesktopAuthJson), so managed work
 * always runs as the account the official Codex App currently uses.
 * `sessions` is shared so the bridge can resume desktop sessions AND new
 * phone-session rollouts land where the desktop imports them (visibility
 * handoff). `packages` is shared because `codex app-server daemon start`
 * refuses to run without the standalone binary at
 * <CODEX_HOME>/packages/standalone/current/codex (missing it → no warm daemon →
 * every new session cold-spawns → ~5s attach → phone 5s timeout → 未送达).
 * `config.toml` is NOT symlinked — it is a plugin-STRIPPED real copy (see
 * writeStrippedBridgeConfig). `state_5.sqlite` is NOT linked: codex auto-creates
 * a fresh one in the isolated home (write isolation → the bridge can never
 * lock/corrupt the desktop DB). */
const BRIDGE_HOME_SYMLINKS = ["sessions", "packages"] as const;

/** Remove every `[plugins."…"]` and `[marketplaces.*]` table (header + body)
 * from a Codex config.toml, keeping everything else (top-level keys like
 * model/personality/reasoning_effort/service_tier, `[features]`,
 * `[mcp_servers.*]`, …). The desktop's plugins/marketplaces make Codex start the
 * `codex_apps` MCP that handshakes https://chatgpt.com/backend-api/ps/mcp on
 * EVERY new session; on a slow/blocked network that ~5s failure blocks
 * new-session init. The bridge's isolated home must never inherit them. */
export function stripCodexConfigPlugins(toml: string): string {
  const headerRe = /^\s*\[\[?\s*([^\]#]*?)\s*\]\]?/;
  const out: string[] = [];
  let dropping = false;
  for (const line of toml.split("\n")) {
    const m = line.match(headerRe);
    if (m) {
      const top = m[1].match(/^([A-Za-z0-9_-]+)/)?.[1] ?? "";
      dropping = top === "plugins" || top === "marketplaces";
      if (dropping) continue;
      out.push(line);
      continue;
    }
    if (dropping) continue; // body line of a stripped table
    out.push(line);
  }
  return out.join("\n");
}

/** Read the desktop's ~/.codex/config.toml, strip its plugins/marketplaces, and
 * write the result as a REAL file at <bridgeHome>/config.toml (replacing any
 * legacy symlink an older bridge left). Regenerated on every setup so it tracks
 * the desktop's model/mcp settings but never the plugins. No-op if the desktop
 * has no config.toml yet. Non-fatal on any I/O error. */
function writeStrippedBridgeConfig(
  fsImpl: typeof fs,
  realCodex: string,
  bridgeHome: string,
  env: Env = process.env,
): void {
  const realConfig = path.join(realCodex, "config.toml");
  if (selfHostedProfileEnabled(env)) {
    const target = path.join(bridgeHome, "config.toml");
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      let text = "";
      try { text = fsImpl.readFileSync(realConfig, "utf8"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      const isolated = isolatedCodexConfigToml(text, { fsImpl, env });
      fsImpl.writeFileSync(temporary, isolated, { mode: 0o600, flag: "wx" });
      // Replaces a legacy link itself, never writes through it to native config.
      fsImpl.renameSync(temporary, target);
    } catch {
      try { fsImpl.unlinkSync(temporary); } catch { /* own temporary may not exist */ }
      throw new Error("selfhost_codex_config_unavailable");
    }
    return;
  }
  if (!fsImpl.existsSync(realConfig)) return;
  const bridgeConfig = path.join(bridgeHome, "config.toml");
  try {
    const stripped = stripCodexConfigPlugins(
      fsImpl.readFileSync(realConfig, "utf8"),
    );
    // A prior bridge build symlinked config.toml → remove it so we write a real
    // file (writeFileSync through a symlink would clobber the desktop's config).
    if (lpExists(fsImpl, bridgeConfig)) {
      fsImpl.rmSync(bridgeConfig, { force: true });
    }
    fsImpl.writeFileSync(bridgeConfig, stripped);
  } catch {
    /* non-fatal — a stale/missing bridge config only degrades warm-daemon speed */
  }
}

/** Pure path of the bridge's isolated CODEX_HOME. No side effects (safe in
 * tests / path resolution). `NEXTING_CODEX_HOME` overrides for scratch runs. */
export function bridgeCodexHomeDir(
  opts: { env?: Env; home?: string } = {},
): string {
  const env = opts.env ?? process.env;
  return (
    env.NEXTING_CODEX_HOME ||
    path.join(bridgeStateDir(opts.home ?? os.homedir(), env), "codex-home")
  );
}

function lpExists(fsImpl: typeof fs, p: string): boolean {
  try {
    fsImpl.lstatSync(p); // lstat: a symlink (even dangling) counts as present
    return true;
  } catch {
    return false;
  }
}

type BridgeAuthIdentity = { accountId: string | null; refreshedAt: string | null };

export type BridgeAuthRefreshReason =
  | "replaced_same_account_newer_desktop_auth"
  | "bridge_auth_missing"
  | "bridge_auth_not_regular_file"
  | "desktop_auth_missing"
  | "bridge_account_unknown"
  | "desktop_account_unknown"
  | "different_account"
  | "desktop_refresh_unknown"
  | "desktop_auth_not_newer"
  | "write_failed";

/** Safe, token-free evidence for why a bridge auth refresh did or did not
 * happen. The bridge logs this shape on a workspace-routing 401 so the next
 * incident can distinguish stale credentials from account mismatch and file
 * access failures without persisting account ids or token material. */
export type BridgeAuthRefreshDiagnostic = {
  replaced: boolean;
  reason: BridgeAuthRefreshReason;
  bridgeAuthPresent: boolean;
  desktopAuthPresent: boolean;
  sameAccount: boolean;
  desktopNewer: boolean;
};

/** Identity the replace predicate is allowed to see. Tokens themselves stay
 * in the file. */
export function bridgeAuthIdentity(raw: string): BridgeAuthIdentity {
  try {
    const parsed = JSON.parse(raw) as {
      last_refresh?: unknown;
      tokens?: { account_id?: unknown; last_refresh?: unknown };
    };
    const account = parsed.tokens?.account_id;
    const stamp =
      typeof parsed.last_refresh === "string"
        ? parsed.last_refresh
        : typeof parsed.tokens?.last_refresh === "string"
          ? parsed.tokens.last_refresh
          : null;
    return {
      accountId: typeof account === "string" && account.length > 0 ? account : null,
      refreshedAt: stamp,
    };
  } catch {
    return { accountId: null, refreshedAt: null };
  }
}

/** True only when both files name the same Codex account and the desktop
 * login is newer. A missing or different account id never replaces — a
 * profile switch may intentionally differ from the desktop. */
export function bridgeAuthShouldReplace(bridgeRaw: string, desktopRaw: string): boolean {
  const bridge = bridgeAuthIdentity(bridgeRaw);
  const desktop = bridgeAuthIdentity(desktopRaw);
  if (!bridge.accountId || bridge.accountId !== desktop.accountId) return false;
  if (!desktop.refreshedAt) return false;
  if (!bridge.refreshedAt) return true;
  const desktopMs = Date.parse(desktop.refreshedAt);
  const bridgeMs = Date.parse(bridge.refreshedAt);
  if (!Number.isFinite(desktopMs) || !Number.isFinite(bridgeMs)) return false;
  return desktopMs > bridgeMs;
}

export function refreshBridgeOwnedAuthFromDesktopDetailed(opts: {
  realCodex: string;
  bridgeHome: string;
  fsImpl?: typeof fs;
}): BridgeAuthRefreshDiagnostic {
  const fsImpl = opts.fsImpl ?? fs;
  const link = path.join(opts.bridgeHome, "auth.json");
  const realAuth = path.join(opts.realCodex, "auth.json");
  let bridgeRaw = "";
  let desktopRaw = "";
  try {
    const stat = fsImpl.lstatSync(link);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return {
        replaced: false,
        reason: "bridge_auth_not_regular_file",
        bridgeAuthPresent: true,
        desktopAuthPresent: fsImpl.existsSync(realAuth),
        sameAccount: false,
        desktopNewer: false,
      };
    }
    bridgeRaw = fsImpl.readFileSync(link, "utf8");
  } catch {
    return {
      replaced: false,
      reason: "bridge_auth_missing",
      bridgeAuthPresent: false,
      desktopAuthPresent: fsImpl.existsSync(realAuth),
      sameAccount: false,
      desktopNewer: false,
    };
  }
  try {
    desktopRaw = fsImpl.readFileSync(realAuth, "utf8");
  } catch {
    return {
      replaced: false,
      reason: "desktop_auth_missing",
      bridgeAuthPresent: true,
      desktopAuthPresent: false,
      sameAccount: false,
      desktopNewer: false,
    };
  }

  const bridge = bridgeAuthIdentity(bridgeRaw);
  const desktop = bridgeAuthIdentity(desktopRaw);
  if (!bridge.accountId) {
    return {
      replaced: false,
      reason: "bridge_account_unknown",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: false,
      desktopNewer: false,
    };
  }
  if (!desktop.accountId) {
    return {
      replaced: false,
      reason: "desktop_account_unknown",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: false,
      desktopNewer: false,
    };
  }
  const sameAccount = bridge.accountId === desktop.accountId;
  if (!sameAccount) {
    return {
      replaced: false,
      reason: "different_account",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: false,
      desktopNewer: false,
    };
  }
  if (!desktop.refreshedAt) {
    return {
      replaced: false,
      reason: "desktop_refresh_unknown",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: true,
      desktopNewer: false,
    };
  }
  const desktopMs = Date.parse(desktop.refreshedAt);
  if (!Number.isFinite(desktopMs)) {
    return {
      replaced: false,
      reason: "desktop_refresh_unknown",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: true,
      desktopNewer: false,
    };
  }
  if (bridge.refreshedAt) {
    const bridgeMs = Date.parse(bridge.refreshedAt);
    if (!Number.isFinite(bridgeMs)) {
      return {
        replaced: false,
        reason: "desktop_auth_not_newer",
        bridgeAuthPresent: true,
        desktopAuthPresent: true,
        sameAccount: true,
        desktopNewer: false,
      };
    }
    if (desktopMs <= bridgeMs) {
      return {
        replaced: false,
        reason: "desktop_auth_not_newer",
        bridgeAuthPresent: true,
        desktopAuthPresent: true,
        sameAccount: true,
        desktopNewer: false,
      };
    }
  }
  try {
    fsImpl.writeFileSync(link, desktopRaw, { mode: 0o600 });
    return {
      replaced: true,
      reason: "replaced_same_account_newer_desktop_auth",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: true,
      desktopNewer: true,
    };
  } catch {
    return {
      replaced: false,
      reason: "write_failed",
      bridgeAuthPresent: true,
      desktopAuthPresent: true,
      sameAccount: true,
      desktopNewer: true,
    };
  }
}

/** Refresh the bridge-owned auth.json from the desktop file when, and only
 * when, they are the same account and the desktop login is newer. */
export function refreshBridgeOwnedAuthFromDesktop(
  opts: { env?: Env; home?: string; fsImpl?: typeof fs } = {},
): boolean {
  const fsImpl = opts.fsImpl ?? fs;
  const home = opts.home ?? os.homedir();
  return refreshBridgeOwnedAuthFromDesktopDetailed({
    fsImpl,
    realCodex: path.join(home, ".codex"),
    bridgeHome: bridgeCodexHomeDir({ env: opts.env, home }),
  }).replaced;
}

/** The managed runtime signs in as the official Codex App does:
 * <bridgeHome>/auth.json is a symlink to ~/.codex/auth.json, the file the
 * Desktop app-server (default CODEX_HOME) reads and refreshes. One file keeps
 * one refresh-token chain; separate copies of a rotating refresh token
 * invalidate each other ("refresh token was already used"). A real file left
 * by the removed account center (or any other copy) is retired by rename,
 * never deleted, and never used again. Without a desktop login nothing is
 * linked, so the managed runtime reports a sign-in failure instead of running
 * as a historical account. Where a symlink cannot be created (Windows without
 * the privilege), a copy follows the desktop whenever it names another account
 * or holds a newer login. */
function shareDesktopAuthJson(
  fsImpl: typeof fs,
  realCodex: string,
  bridgeHome: string,
): void {
  const link = path.join(bridgeHome, "auth.json");
  const desktopAuth = path.join(realCodex, "auth.json");
  let current: fs.Stats | null = null;
  try {
    current = fsImpl.lstatSync(link);
  } catch {
    current = null;
  }
  try {
    if (current?.isSymbolicLink()) {
      if (fsImpl.readlinkSync(link) === desktopAuth && fsImpl.existsSync(desktopAuth)) return;
      fsImpl.rmSync(link, { force: true });
    } else if (current) {
      if (!fsImpl.existsSync(desktopAuth)) {
        retireBridgeAuthCopy(fsImpl, link);
        return;
      }
      if (copyFollowsDesktop(fsImpl, link, desktopAuth)) return;
      retireBridgeAuthCopy(fsImpl, link);
    }
  } catch {
    return; // leave the file alone rather than guess; the next spawn retries
  }
  if (!fsImpl.existsSync(desktopAuth)) return;
  try {
    fsImpl.symlinkSync(desktopAuth, link);
  } catch {
    try {
      fsImpl.copyFileSync(desktopAuth, link);
      fsImpl.chmodSync(link, 0o600);
      fsImpl.writeFileSync(`${link}.copy-of-desktop`, "", { mode: 0o600 });
    } catch {
      /* raced or perms — non-fatal; the next spawn retries */
    }
  }
}

/** True when this regular file is the desktop-following copy written by the
 * no-symlink fallback; refreshes it in place when the desktop moved on. */
function copyFollowsDesktop(fsImpl: typeof fs, link: string, desktopAuth: string): boolean {
  if (!fsImpl.existsSync(`${link}.copy-of-desktop`)) return false;
  const desktopRaw = fsImpl.readFileSync(desktopAuth, "utf8");
  const bridgeRaw = fsImpl.readFileSync(link, "utf8");
  const otherAccount = bridgeAuthIdentity(bridgeRaw).accountId !== bridgeAuthIdentity(desktopRaw).accountId;
  if (otherAccount || bridgeAuthShouldReplace(bridgeRaw, desktopRaw)) {
    fsImpl.writeFileSync(link, desktopRaw, { mode: 0o600 });
  }
  return true;
}

function retireBridgeAuthCopy(fsImpl: typeof fs, link: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  fsImpl.renameSync(link, `${link}.retired-${stamp}`);
}

/**
 * The installed Codex CLI expects its daemon entry point at
 * <CODEX_HOME>/packages/standalone/current/codex, even when the optional
 * standalone package is not installed. Keep that contract true in the bridge
 * home by linking the entry point to the official installed CLI fallback.
 * The packages directory is intentionally shared with the desktop when it
 * exists, matching the existing runtime package sharing contract.
 */
function ensureBridgeManagedDaemonRuntimeShim(
  fsImpl: typeof fs,
  bridgeHome: string,
  env: Env,
  home: string,
): void {
  if (process.platform === "win32") return;
  const shim = path.join(
    bridgeHome,
    "packages",
    "standalone",
    "current",
    "codex",
  );
  if (fsImpl.existsSync(shim)) return;
  const fallback = resolveCodexManagedDaemonPathFrom({
    env,
    home,
    platform: process.platform,
    exists: fsImpl.existsSync.bind(fsImpl),
  });
  if (fallback === "codex" || !fsImpl.existsSync(fallback)) return;
  try {
    if (lpExists(fsImpl, shim)) fsImpl.rmSync(shim, { force: true });
    fsImpl.mkdirSync(path.dirname(shim), { recursive: true });
    fsImpl.symlinkSync(fallback, shim);
  } catch {
    /* non-fatal — stdio fallback still serves the current turn */
  }
}

/** Ensure the isolated bridge CODEX_HOME exists and mirror the real ~/.codex
 * auth/config/sessions into it via symlink (each created only if missing, and
 * only when the real target exists). Returns the home dir. Side-effectful — call
 * it at spawn/bootstrap time, NOT during pure path resolution. */
export function resolveBridgeCodexHome(
  opts: { env?: Env; home?: string; fsImpl?: typeof fs; externalAuth?: boolean } = {},
): string {
  const fsImpl = opts.fsImpl ?? fs;
  const home = opts.home ?? os.homedir();
  // Proxy/locale overlays cannot switch a running selfhost process back into
  // the official namespace by omitting or blanking the profile setting.
  const requestedEnv = opts.env ?? process.env;
  const env = selfHostedProfileEnabled() && !selfHostedProfileEnabled(requestedEnv)
    ? { ...process.env, ...requestedEnv, [SELF_HOSTED_STATE_ENV]: process.env[SELF_HOSTED_STATE_ENV], NEXTING_CODEX_HOME: process.env.NEXTING_CODEX_HOME }
    : requestedEnv;
  const dir = bridgeCodexHomeDir({ env, home });
  fsImpl.mkdirSync(dir, { recursive: true });
  const realCodex = path.join(home, ".codex");
  const standalone = selfHostedProfileEnabled(env);
  // Selfhost uses only an owned stdio app-server. Sharing packages and
  // preparing the daemon shim could write through to the native package tree,
  // and unnecessarily discovers a native CLI before config admission.
  if (standalone) {
    const packages = path.join(dir, "packages");
    if (lpExists(fsImpl, packages) && fsImpl.lstatSync(packages).isSymbolicLink()) {
      fsImpl.unlinkSync(packages); // Remove only the private profile's alias.
    }
  }
  for (const name of standalone ? ["sessions"] : BRIDGE_HOME_SYMLINKS) {
    const link = path.join(dir, name);
    if (lpExists(fsImpl, link)) continue; // already linked (or a real file)
    const target = path.join(realCodex, name);
    if (!fsImpl.existsSync(target)) continue; // nothing to mirror yet
    try {
      fsImpl.symlinkSync(target, link);
    } catch {
      /* raced with another process, or perms — non-fatal */
    }
  }
  if (!standalone) ensureBridgeManagedDaemonRuntimeShim(fsImpl, dir, env, home);
  // auth.json is the official desktop login itself — see shareDesktopAuthJson.
  if (!opts.externalAuth) shareDesktopAuthJson(fsImpl, realCodex, dir);
  // config.toml is a plugin-STRIPPED real copy, not a symlink (regenerated each
  // setup so it tracks the desktop's model/mcp settings but never the plugins).
  writeStrippedBridgeConfig(fsImpl, realCodex, dir, env);
  return dir;
}

export function resolveCodexControlSocketPathFrom(opts: {
  env?: Env;
  home?: string;
}): string {
  const env = opts.env ?? process.env;
  if (env.NEXTING_CODEX_APP_SERVER_SOCKET) {
    return env.NEXTING_CODEX_APP_SERVER_SOCKET;
  }
  if (env.CODEX_APP_SERVER_CONTROL_SOCKET) {
    return env.CODEX_APP_SERVER_CONTROL_SOCKET;
  }
  // Prefer an explicit CODEX_HOME, else the isolated bridge home (never the
  // desktop's ~/.codex) so the bridge dials ITS OWN managed daemon socket.
  const codexHome =
    env.CODEX_HOME ?? bridgeCodexHomeDir({ env, home: opts.home });
  return path.join(codexHome, "app-server-control", "app-server-control.sock");
}

export function resolveCodexControlSocketPath(): string {
  return resolveCodexControlSocketPathFrom({});
}

export function resolveCodexStandalonePathFrom(opts: {
  env?: Env;
  home?: string;
  platform?: NodeJS.Platform;
}): string {
  const env = opts.env ?? process.env;
  if (env.NEXTING_CODEX_STANDALONE_BIN) {
    return env.NEXTING_CODEX_STANDALONE_BIN;
  }
  const platform = opts.platform ?? process.platform;
  return path.join(
    opts.home ?? os.homedir(),
    ".codex",
    "packages",
    "standalone",
    "current",
    platform === "win32" ? "codex.exe" : "codex",
  );
}

export function resolveCodexStandalonePath(): string {
  return resolveCodexStandalonePathFrom({});
}

/**
 * Resolve the executable that can own the bridge's managed daemon. The
 * standalone package is preferred, but ChatGPT.app also ships the official
 * app-server CLI. When the optional standalone package is absent, using that
 * installed CLI for `daemon start` keeps the control-socket path alive instead
 * of silently falling back to a per-turn stdio child forever.
 */
export function resolveCodexManagedDaemonPathFrom(opts: {
  env?: Env;
  home?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  fallbackCodexBin?: string;
} = {}): string {
  const cliCtx = { home: opts.home, env: opts.env, platform: opts.platform };
  if (customCliPath("codex", cliCtx)) return resolveCliForLaunch("codex", cliCtx);
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? fs.existsSync;
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const standalone = resolveCodexStandalonePathFrom({ env, home, platform });
  if (exists(standalone)) return standalone;
  const fallback =
    opts.fallbackCodexBin ?? env.NEXTING_CODEX_BIN ?? resolveCodexBin();
  return fallback !== "codex" && exists(fallback) ? fallback : standalone;
}

export function resolveCodexManagedDaemonPath(): string {
  return resolveCodexManagedDaemonPathFrom({});
}

/** Single switch for "may we dial the official managed-daemon control socket?".
 * False on native Windows: openai/codex#24090 — the daemon creates a zero-byte
 * regular file there, not a socket, so existsSync passes and net.connect then
 * fails on every turn. Flip this one predicate when upstream fixes it (cli.ts
 * remote-control bootstrap and the spawn closure both consume it). */
export function codexManagedSocketSupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== "win32";
}

/** `existsSync` is not liveness. A crash or reboot leaves the unix socket
 * inode behind; connect() then returns ECONNREFUSED and every phone-created
 * Codex thread times out as 未送达. Probe by connecting. */
export function probeUnixSocketLive(
  socketPath: string,
  timeoutMs = 1000,
): boolean {
  try {
    if (!fs.existsSync(socketPath) || !fs.statSync(socketPath).isSocket()) {
      return false;
    }
  } catch {
    return false;
  }
  const script = `const n=require("net");const s=n.connect(${JSON.stringify(socketPath)},()=>process.exit(0));s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),${timeoutMs});`;
  try {
    return (
      spawnSync(process.execPath, ["-e", script], {
        stdio: "ignore",
        timeout: timeoutMs + 400,
      }).status === 0
    );
  } catch {
    return false;
  }
}

/** The watchdog's probe must never spawn a child on the bridge event loop:
 * `node -e` startup under machine load (or a busy daemon accept queue)
 * false-negatives, and a chain of spawnSyncs freezes the loop past the 10s
 * heartbeat ack window — the bridge then kills its own healthy cloud
 * connection (every reap sat ~15s before a heartbeat-timeout reconnect).
 * In-process async connect is both cheaper
 * and starvation-free. */
export function probeUnixSocketLiveAsync(
  socketPath: string,
  timeoutMs = 1000,
): Promise<boolean> {
  return new Promise((resolve) => {
    let sock: net.Socket;
    try {
      sock = net.createConnection(socketPath);
    } catch {
      resolve(false);
      return;
    }
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
    sock.setTimeout(timeoutMs, () => finish(false));
  });
}

/** Async counterpart of controlSocketIsLive, with a gap between attempts so
 * a momentarily busy accept queue does not eat all three probes inside the
 * same 200ms window. */
async function controlSocketIsLiveAsync(opts: {
  socketPath: string;
  exists: (path: string) => boolean;
  removeStaleSocket: (path: string) => void;
  socketLiveAsync?: (path: string) => Promise<boolean>;
  liveAttempts?: number;
  attemptGapMs?: number;
}): Promise<boolean> {
  if (!opts.exists(opts.socketPath)) return false;
  const live = opts.socketLiveAsync ?? probeUnixSocketLiveAsync;
  const attempts = opts.liveAttempts ?? 3;
  const gap = opts.attemptGapMs ?? 500;
  for (let i = 0; i < attempts; i++) {
    if (await live(opts.socketPath)) return true;
    if (i + 1 < attempts) {
      await new Promise((r) => setTimeout(r, gap));
    }
  }
  opts.removeStaleSocket(opts.socketPath);
  return false;
}

function unlinkStaleSocket(socketPath: string): void {
  try {
    fs.unlinkSync(socketPath);
  } catch {
    /* already gone, or not ours */
  }
}

/** Official Nexting leftover: `codex app-server --remote-control --listen`.
 * ChatGPT.app's bundled app-server (`--analytics-default-enabled`) is a
 * different process and must never be treated as a leftover to reap. */
export function isManagedRemoteControlCommand(command: string): boolean {
  return (
    /\bapp-server\b/.test(command) &&
    /--remote-control(?:\s|$)/.test(command) &&
    /--listen(?:\s|$|=)/.test(command)
  );
}

export function parseLsofPnHolders(
  raw: string,
  socketPath: string,
): Array<{ pid: number; path: string }> {
  const holders: Array<{ pid: number; path: string }> = [];
  let pid: number | undefined;
  for (const line of raw.split("\n")) {
    if (line.startsWith("p")) {
      const next = Number(line.slice(1));
      pid = Number.isFinite(next) ? next : undefined;
      continue;
    }
    if (line.startsWith("n") && pid != null) {
      const holderPath = line.slice(1);
      if (holderPath === socketPath) {
        holders.push({ pid, path: holderPath });
      }
    }
  }
  return holders;
}

function defaultManagedDaemonProcs(): Array<{ pid: number; command: string }> {
  try {
    const list = spawnSync("ps", ["-axww", "-o", "pid,ppid,command"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (list.status !== 0 || !list.stdout) return [];
    return parsePsOutput(list.stdout);
  } catch {
    return [];
  }
}

/** PIDs holding the control socket path, or null when lsof could not answer
 * (timeout/missing). Null is "unknown", never "nobody holds it". */
export function defaultControlSocketHolders(
  socketPath: string,
): Array<{ pid: number; path: string }> | null {
  try {
    const dump = spawnSync("lsof", ["-F", "pn", "--", socketPath], {
      encoding: "utf8",
      timeout: 3000,
    });
    // lsof exits 1 with no output when nothing holds the path.
    if (dump.error || dump.signal || (dump.status !== 0 && dump.status !== 1)) {
      return null;
    }
    return parseLsofPnHolders(dump.stdout ?? "", socketPath);
  } catch {
    return null;
  }
}

/** The managed listener that owns OUR control socket: an lsof holder of this
 * exact path that is also an `app-server --remote-control --listen` process.
 * Listeners under another CODEX_HOME (the user's own official Codex daemon)
 * never hold this path, and clients connected to it (this bridge) are not
 * listeners — neither is ever returned. */
export function listManagedDaemonListenerPids(opts: {
  socketPath: string;
  procs?: Array<{ pid: number; command: string }>;
  socketHolders?: Array<{ pid: number; path: string }> | null;
  selfPid?: number;
}): number[] {
  const holders =
    opts.socketHolders === undefined
      ? defaultControlSocketHolders(opts.socketPath)
      : opts.socketHolders;
  if (!holders || holders.length === 0) return [];
  const procs = opts.procs ?? defaultManagedDaemonProcs();
  const listeners = new Set(
    procs
      .filter((proc) => isManagedRemoteControlCommand(proc.command))
      .map((proc) => proc.pid),
  );
  const selfPid = opts.selfPid ?? process.pid;
  const ids = holders
    .filter((h) => h.path === opts.socketPath && h.pid !== selfPid && listeners.has(h.pid))
    .map((h) => h.pid);
  return [...new Set(ids)].sort((a, b) => a - b);
}

const removeSocketIfUnheld = (socketPath: string): void => {
  unlinkSocketIfUnheld(socketPath);
};

/** Unlink a socket file only when lsof positively reports no holder. A held
 * socket (slow but alive daemon) is never unlinked: an unlinked unix socket
 * is never rebound, so that would manufacture an outage. */
export function unlinkSocketIfUnheld(
  socketPath: string,
  deps: {
    holders?: (socketPath: string) => Array<{ pid: number; path: string }> | null;
    unlink?: (socketPath: string) => void;
  } = {},
): boolean {
  const holders = (deps.holders ?? defaultControlSocketHolders)(socketPath);
  if (!holders || holders.length > 0) return false;
  (deps.unlink ?? unlinkStaleSocket)(socketPath);
  return true;
}

/** True only when something is actually accepting on the control socket.
 * A leftover inode is deleted so `daemon start` can bind again. */
function controlSocketIsLive(opts: {
  socketPath: string;
  exists: (path: string) => boolean;
  socketLive: (path: string) => boolean;
  removeStaleSocket: (path: string) => void;
  liveAttempts?: number;
}): boolean {
  if (!opts.exists(opts.socketPath)) return false;
  // One 200ms spawnSync probe can false-negative while the official daemon
  // is accepting (bundled node -e startup, or a busy accept queue). Unlinking
  // then reaps the healthy listener and the next send falls back to stdio.
  const attempts = opts.liveAttempts ?? 3;
  for (let i = 0; i < attempts; i++) {
    if (opts.socketLive(opts.socketPath)) return true;
  }
  opts.removeStaleSocket(opts.socketPath);
  return false;
}

export function codexDaemonUnavailableMessage(
  codexPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const installHint =
    platform === "win32"
      ? '  powershell -ExecutionPolicy Bypass -c "irm https://chatgpt.com/codex/install.ps1 | iex"'
      : "  curl -fsSL https://chatgpt.com/codex/install.sh | sh";
  return [
    "Codex is not available on this machine.",
    `Missing Codex binary: ${codexPath}`,
    "Install Codex, then sign in (`codex login`):",
    installHint,
    "Then restart the Nexting Codex bridge:",
    "  nexting-cc-bridge codex-start",
  ].join("\n");
}

export function withProxyEnvAliases(env: Env): Env {
  const out: Env = { ...env };
  for (const [lower, upper] of [
    ["https_proxy", "HTTPS_PROXY"],
    ["http_proxy", "HTTP_PROXY"],
    ["all_proxy", "ALL_PROXY"],
    ["no_proxy", "NO_PROXY"],
  ] as const) {
    if (out[lower] && !out[upper]) out[upper] = out[lower];
    if (out[upper] && !out[lower]) out[lower] = out[upper];
  }
  return out;
}

const DAEMON_START_TIMEOUT_MS = 10_000;

/** In-flight `daemon start` child. Module-scoped so a send and the watchdog
 * cannot stack two blocking restorers. */
let daemonStartChild: ChildProcess | null = null;
let daemonStartPending = false;

function clearDaemonStartChild(child: ChildProcess): void {
  if (daemonStartChild === child) daemonStartChild = null;
}

/**
 * Kick `codex app-server daemon start` and return immediately.
 *
 * Must never `spawnSync` on the bridge event loop: a hung start (10s) starves
 * Cloud `heartbeat_ack`, the Mac suicides, and the in-flight phone send
 * becomes 未送达. Callers attach via the control socket only when it is
 * already live; otherwise they fall back to stdio and let this kick finish
 * in the background.
 *
 * Always returns false — socket liveness is the caller's job. A true return
 * used to mean "the daemon answered this call"; that required spawnSync.
 */
export function startCodexManagedDaemon(
  codexPath: string,
  env?: Env,
  deps: {
    resolveDesktopProxy?: (env: Env) => Promise<Env>;
    spawn?: (
      command: string,
      args: string[],
      options: { stdio: "ignore"; env: NodeJS.ProcessEnv },
    ) => ChildProcess;
    /** Category-only log line (never a proxy URL). */
    log?: (line: string) => void;
    /** An unknown egress refused the start. The phone sees the refusal on
     * the next send: its stdio fallback resolves and refuses the same way. */
    onEgressRefused?: (egress: UnknownEngineEgress) => void;
  } = {},
): boolean {
  // Managed daemon startup can resume old turns before initialize/config/read.
  // Standalone selfhost owns a stdio child and admits every new/resumed thread.
  if (selfHostedProfileEnabled() || selfHostedProfileEnabled(env)) return false;
  if (daemonStartPending || (daemonStartChild && !daemonStartChild.killed)) {
    return false;
  }
  daemonStartPending = true;
  const baseEnv = { ...process.env, ...(env ?? {}) };
  void (async () => {
    try {
      // The bridge deliberately owns an isolated CODEX_HOME. Keep the watchdog
      // on that same daemon; inheriting the launchd environment here would make
      // `daemon start` target the desktop's ~/.codex daemon while we continue
      // probing ~/.nexting/codex-home, producing a permanent false failure.
      // The warm daemon needs the same proxy as a cold stdio child. Resolve it
      // asynchronously: slow process inspection must not block bridge heartbeats.
      const resolveProxy = deps.resolveDesktopProxy ?? resolveDesktopCodexProxyAsync;
      const desktopProxy = await resolveProxy(baseEnv);
      const startEnv = withDesktopCodexProxy(baseEnv, desktopProxy);
      // Materialize the bridge home before `daemon start`: the installed Codex
      // CLI refuses to launch unless this home has its standalone runtime entry
      // point, even when the daemon executable itself is the official fallback.
      startEnv.CODEX_HOME ??= resolveBridgeCodexHome({ env: startEnv });
      const selectedPath = deps.spawn ? codexPath : customCliPath("codex") ? resolveCliForLaunch("codex") : codexPath;
      const child = (deps.spawn ?? spawnEngine)(selectedPath, ["app-server", "daemon", "start"], {
        stdio: "ignore",
        env: startEnv as NodeJS.ProcessEnv,
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, DAEMON_START_TIMEOUT_MS);
      timer.unref?.();
      daemonStartChild = child;
      child.once("exit", () => {
        clearTimeout(timer);
        clearDaemonStartChild(child);
      });
      child.once("error", () => {
        clearTimeout(timer);
        clearDaemonStartChild(child);
      });
    } catch (error) {
      daemonStartChild = null;
      if (error instanceof EngineEgressUnknownError) {
        deps.log?.(`[codex-bridge] managed daemon not started: ${describeEngineEgress(error.egress)}`);
        deps.onEgressRefused?.(error.egress);
      } else {
        deps.log?.(
          `[codex-bridge] managed daemon start failed (${error instanceof Error ? error.name : typeof error})`,
        );
      }
    } finally {
      daemonStartPending = false;
    }
  })();
  return false;
}


/** `codex app-server daemon start` — never blocks the caller. */
function runCodexDaemonStart(
  codexPath: string,
  env?: Env,
  log?: (line: string) => void,
  onEgressRefused?: (egress: UnknownEngineEgress) => void,
): boolean {
  return startCodexManagedDaemon(codexPath, env, { log, onEgressRefused });
}

/**
 * Bridge-side liveness guard for the official managed daemon. The daemon is
 * pid-backed (not launchd-durable), so a reboot or Codex.app update kills it
 * silently — and nobody tells the bridge. The guard keeps it warm WITHOUT a
 * patrol timer:
 *
 * - Checks happen only at real moments: the bridge (re)connecting to Cloud
 *   (`ensureLive("cloud-connect")`) plus the send/session paths' own
 *   self-heal. A daemon nobody needs is nobody's problem; a daemon serving
 *   traffic is alive by definition (`isBusy` skips the check entirely).
 * - A failed probe is not proof of process ownership or inactivity. Never
 *   kill or unlink a held socket, even after repeated failed probes. A legacy
 *   new-session send can use its admitted isolated stdio runtime instead.
 */
export function startCodexDaemonWatchdog(opts: {
  codexPath?: string;
  socketPath?: string;
  exists?: (path: string) => boolean;
  socketLive?: (path: string) => boolean;
  removeStaleSocket?: (path: string) => void;
  env?: Env;
  platform?: NodeJS.Platform;
  startDaemon?: () => boolean;
  log?: (msg: string) => void;
  /** The background `daemon start` was refused for an unknown egress. */
  onEgressRefused?: (egress: UnknownEngineEgress) => void;
  /** Diagnostic only: a holder is never a target for automatic termination. */
  listLeftoverPids?: () => number[];
  now?: () => number;
  /** Async liveness probe (defaults to the in-process net.connect probe).
   * Tests may keep injecting the synchronous `socketLive`; it is wrapped. */
  socketLiveAsync?: (path: string) => Promise<boolean>;
  /** True while a managed turn/session is running — running turns are proof
   * of life, so no check runs at all. */
  isBusy?: () => boolean;
  /** Gap between the async probe attempts (default 500ms). */
  attemptGapMs?: number;
  /** Per-attempt connect timeout of the default async probe (default
   * 8000ms). A refused/missing socket still fails instantly; only a hung
   * connect waits. */
  probeTimeoutMs?: number;
  /** Min gap between checks (default 30s) so a flapping cloud connection
   * cannot turn into a probe storm. */
  debounceMs?: number;
  /** Delay between a `daemon start` kick and the liveness re-check
   * (default 10s — binding takes ~1s). */
  verifyDelayMs?: number;
} = {}): { ensureLive: (reason: string) => void; stop: () => void } {
  const noop = { ensureLive: () => {}, stop: () => {} };
  if (selfHostedProfileEnabled() || selfHostedProfileEnabled(opts.env)) return noop;
  const platform = opts.platform ?? process.platform;
  if (!codexManagedSocketSupported(platform)) {
    return noop;
  }
  const daemonPath = () => customCliPath("codex") ? resolveCliForLaunch("codex") : opts.codexPath ?? resolveCodexManagedDaemonPath();
  const socketPath = opts.socketPath ?? resolveCodexControlSocketPath();
  const exists = opts.exists ?? fs.existsSync;
  const socketLive = opts.socketLive ?? probeUnixSocketLive;
  const log = opts.log ?? (() => {});
  const startDaemon =
    opts.startDaemon ?? (() => runCodexDaemonStart(daemonPath(), opts.env, log, opts.onEgressRefused));
  const now = opts.now ?? Date.now;
  const probeTimeoutMs = opts.probeTimeoutMs ?? 8_000;
  const debounceMs = opts.debounceMs ?? 30_000;
  const verifyDelayMs = opts.verifyDelayMs ?? 10_000;
  const socketLiveAsync =
    opts.socketLiveAsync ??
    (opts.socketLive
      ? async (p: string) => socketLive(p)
      : (p: string) => probeUnixSocketLiveAsync(p, probeTimeoutMs));
  // Observation never removes an endpoint that could still serve a user.
  const probe = () =>
    controlSocketIsLiveAsync({
      socketPath,
      exists,
      removeStaleSocket: () => {},
      socketLiveAsync,
      attemptGapMs: opts.attemptGapMs,
    });

  let stopped = false;
  let checking = false;
  let healing = false;
  let lastCheckAt = Number.NEGATIVE_INFINITY;
  let verifyTimer: ReturnType<typeof setTimeout> | null = null;

  const recover = (reason: string): void => {
    if (healing || stopped || opts.isBusy?.()) return;
    healing = true;
    log(
      `[codex-bridge] watchdog: managed daemon control socket dead (${reason}); running \`codex app-server daemon start\``,
    );
    try { startDaemon(); } // idempotent — a healthy daemon ignores the kick
    catch (error) {
      healing = false;
      log(`[codex-bridge] CLI selection prevents new daemon start: ${error instanceof Error ? error.message : "cli_probe_failed"}`);
      return;
    }
    verifyTimer = setTimeout(() => {
      verifyTimer = null;
      void (async () => {
        try {
          if (stopped || opts.isBusy?.()) return;
          if (await probe()) {
            log("[codex-bridge] watchdog: official managed daemon restored");
            return;
          }
          log(`[codex-bridge] watchdog: daemon still unreachable; preserving processes and held sockets (holders=${opts.listLeftoverPids?.().length ?? "unknown"})`);
        } finally {
          healing = false;
        }
      })();
    }, verifyDelayMs);
    verifyTimer.unref?.();
  };

  const ensureLive = (reason: string): void => {
    if (stopped || checking || healing) return;
    try { if (!exists(daemonPath())) return; }
    catch (error) { log(`[codex-bridge] CLI selection prevents new daemon start: ${error instanceof Error ? error.message : "cli_probe_failed"}`); return; }
    if (opts.isBusy?.()) return; // running turns are proof of life
    const t = now();
    if (t - lastCheckAt < debounceMs) return;
    checking = true;
    lastCheckAt = t;
    void (async () => {
      try {
        if (!await probe()) recover(reason);
      } finally {
        checking = false;
      }
    })();
  };

  return {
    ensureLive,
    stop: () => {
      stopped = true;
      if (verifyTimer) {
        clearTimeout(verifyTimer);
        verifyTimer = null;
      }
    },
  };
}

const PROXY_KEYS = [
  "https_proxy",
  "http_proxy",
  "all_proxy",
  "no_proxy",
] as const;

function withDesktopCodexProxy(base: Env, proxy: Env): Env {
  const env = { ...base };
  for (const key of PROXY_KEYS) {
    delete env[key];
    delete env[key.toUpperCase()];
  }
  // Marked like every gated child: never mistaken for the user's own Codex.
  env[ENGINE_EGRESS_MARKER] =
    proxy.https_proxy || proxy.http_proxy || proxy.all_proxy ? "proxied" : "direct";
  return withProxyEnvAliases({ ...env, ...proxy });
}

/** Same policy as the stdio path, without synchronous ps on the event loop.
 * Throws `EngineEgressUnknownError` (the daemon is then not started). */
async function resolveDesktopCodexProxyAsync(_env: Env): Promise<Env> {
  if (process.platform !== "darwin") return resolveDesktopCodexProxy({ psEnvDump: null });
  const ps = (args: string[]) => new Promise<string>((resolve, reject) => {
    execFile("ps", args, { encoding: "utf8", timeout: 5000 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
  let dump: string | null = null;
  try {
    const list = await ps(["-axww", "-o", "pid,ppid,command"]);
    const pid = findDesktopAppServerPid(parsePsOutput(list));
    if (pid !== null) dump = await ps(["eww", "-o", "pid,ppid,command", String(pid)]);
  } catch {
    dump = null;
  }
  return resolveDesktopCodexProxy({ psEnvDump: dump });
}

/** Pull the proxy vars (any case) out of a source env into lower-case keys. */
function proxyEnvFrom(source: Env): Env {
  const out: Env = {};
  for (const key of PROXY_KEYS) {
    const val = source[key] ?? source[key.toUpperCase()];
    if (val) out[key] = val;
  }
  return withProxyEnvAliases(out);
}

/** Extract proxy vars from a `ps eww` line (env appended after the command). */
function extractProxyEnvFromPs(text: string): Env {
  const out: Env = {};
  for (const key of PROXY_KEYS) {
    const m = text.match(new RegExp(`\\b${key}=(\\S+)`, "i"));
    if (m) out[key] = m[1];
  }
  return withProxyEnvAliases(out);
}

/** `ps eww` dump of the desktop Codex app-server (command + its env on one
 * line), or null if the desktop app-server is not running / not macOS. */
function defaultDesktopCodexPsEnvDump(
  platform: NodeJS.Platform,
): string | null {
  if (platform !== "darwin") return null; // desktop Codex.app is macOS-only
  try {
    const list = spawnSync("ps", ["-axww", "-o", "pid,ppid,command"], {
      encoding: "utf8",
      timeout: 5000,
    });
    if (list.status !== 0 || !list.stdout) return null;
    const pid = findDesktopAppServerPid(parsePsOutput(list.stdout));
    if (pid == null) return null;
    // `ps eww <pid>` appends the process env after the command column.
    const dump = spawnSync(
      "ps",
      ["eww", "-o", "pid,ppid,command", String(pid)],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    if (dump.status !== 0 || !dump.stdout) return null;
    return dump.stdout;
  } catch {
    return null;
  }
}

/** INVARIANT: the Codex daemon egress MUST equal the desktop Codex egress (same
 * exit IP) — a mismatched IP risks an account ban. Resolve the proxy the user's
 * desktop Codex app-server actually runs under (read from its live env via
 * `ps eww`) and hand it to the bridge's daemon + every codex spawn so they exit
 * through the SAME proxy. If the desktop app-server isn't running, resolve the
 * user's Codex egress from the same evidence as every engine (engine-egress.ts:
 * codex-app-link launcher, rc `codex` wrapper, engineEnv, rc export, Windows
 * env; none = direct). The bridge's own inherited proxy is never used. */
export function resolveCodexEngineEgress(
  opts: {
    platform?: NodeJS.Platform;
    /** Test seam: pre-captured `ps eww` output (undefined → run ps for real). */
    psEnvDump?: string | null;
    policy?: EngineEgressPolicy;
    /** Test seam for the no-desktop evidence probe. */
    probe?: (policy: EngineEgressPolicy) => EngineEgress;
  } = {},
): EngineEgress {
  const platform = opts.platform ?? process.platform;
  const dump =
    opts.psEnvDump !== undefined
      ? opts.psEnvDump
      : defaultDesktopCodexPsEnvDump(platform);
  if (dump && findDesktopAppServerPid(parsePsOutput(dump)) != null) {
    // Desktop alive: mirror it exactly — even "no proxy" (direct egress) so the
    // bridge's exit IP matches. Never fall back to a different proxy here.
    const proxy = extractProxyEnvFromPs(dump);
    return {
      ok: true,
      engine: "codex",
      source: "live-agent",
      category: proxy.https_proxy || proxy.http_proxy || proxy.all_proxy ? "proxied" : "direct",
      env: proxy as Record<string, string>,
    };
  }
  const policy = opts.policy ?? {};
  return opts.probe
    ? opts.probe(policy)
    : probeEngineEgress("codex", policy, { platform });
}

/** Proxy env for a Codex child; throws `EngineEgressUnknownError` when the
 * user's Codex egress cannot be determined (the child must not start). */
export function resolveDesktopCodexProxy(
  opts: Parameters<typeof resolveCodexEngineEgress>[0] = {},
): Env {
  const egress = resolveCodexEngineEgress(opts);
  if (!egress.ok) throw new EngineEgressUnknownError(egress);
  return proxyEnvFrom(egress.env);
}

export function createCodexDaemonSpawn(
  opts: {
    /** Execution workers have private in-memory auth; never share a daemon's account. */
    externalAuth?: boolean;
    codexPath?: string;
    socketPath?: string;
    exists?: (path: string) => boolean;
    socketLive?: (path: string) => boolean;
    removeStaleSocket?: (path: string) => void;
    env?: Env;
    spawn?: SpawnFn;
    createManagedSocketChild?: (socketPath: string) => ChildLike;
    platform?: NodeJS.Platform;
    /** Installed official App/CLI executable when the optional standalone package is absent. */
    fallbackCodexBin?: string;
    /**
     * Restarts the official managed daemon (`codex app-server daemon start`).
     * Returns true when the command exited 0. Injectable for tests.
     */
    startDaemon?: () => boolean;
    log?: (msg: string) => void;
    /** A Codex start (daemon kick or stdio child) was refused for an unknown
     * egress; the stdio child itself carries the message to the phone. */
    onEgressRefused?: (egress: UnknownEngineEgress) => void;
    /** Min gap between daemon restart attempts (default 30s). */
    healIntervalMs?: number;
    now?: () => number;
    /** After a heal kick, true means attach via the control socket. */
    waitForSocket?: () => boolean;
  } = {},
): SpawnFn {
  const platform = opts.platform ?? process.platform;
  const exists = opts.exists ?? fs.existsSync;
  const configuredCodexPath = opts.codexPath;
  const resolveManagedCodexPath = (): string => {
    if (customCliPath("codex")) return resolveCliForLaunch("codex");
    if (configuredCodexPath && exists(configuredCodexPath)) {
      return configuredCodexPath;
    }
    if (opts.fallbackCodexBin && exists(opts.fallbackCodexBin)) {
      return opts.fallbackCodexBin;
    }
    const managed = resolveCodexManagedDaemonPathFrom({
      env: opts.env,
      home: os.homedir(),
      platform,
      exists,
      fallbackCodexBin: opts.fallbackCodexBin,
    });
    // Preserve an explicitly supplied missing path for the actionable ENOENT
    // error; only substitute a discovered fallback when it is real.
    return configuredCodexPath && !exists(managed)
      ? configuredCodexPath
      : managed;
  };
  const socketPath = opts.socketPath ?? resolveCodexControlSocketPath();
  const socketLive = opts.socketLive ?? probeUnixSocketLive;
  // The send path never kills and never unlinks a socket something still
  // holds: a slow daemon (machine load, post network switch) is not dead.
  // Repeated failed probes do not grant authority to kill a holder.
  const removeStaleSocket = opts.removeStaleSocket ?? removeSocketIfUnheld;
  const spawnImpl =
    opts.spawn ??
    ((command, args, spawnOpts) => {
      // Isolated home: every app-server/proxy the bridge spawns runs under
      // CODEX_HOME=~/.nexting/codex-home so it uses its OWN state_5.sqlite and
      // can never write/lock the desktop's ~/.codex/state_5.sqlite. Setup
      // (mkdir + symlinks) runs here (lazily) so unit tests that inject a spawn
      // never touch the real filesystem.
      const codexHome = resolveBridgeCodexHome({ env: opts.env, externalAuth: opts.externalAuth });
      // Egress must match the desktop Codex app-server's exit IP (ban-risk
      // invariant) — inject the SAME proxy the desktop runs under. Desktop-proxy
      // wins over the ambient process proxy.
      let desktopProxy: Env;
      try {
        desktopProxy = resolveDesktopCodexProxy();
      } catch (error) {
        if (!(error instanceof EngineEgressUnknownError)) throw error;
        opts.log?.(describeEngineEgress(error.egress));
        opts.onEgressRefused?.(error.egress);
        return egressRefusedChild(error.egress);
      }
      const runtimeEnv = withDesktopCodexProxy({ ...process.env, ...(opts.env ?? {}), CODEX_HOME: codexHome }, desktopProxy) as NodeJS.ProcessEnv;
      if (opts.externalAuth) {
        // Ambient API credentials must not select a different authentication mode.
        delete runtimeEnv.OPENAI_API_KEY;
        delete runtimeEnv.CODEX_API_KEY;
        delete runtimeEnv.OPENAI_ACCESS_TOKEN;
      }
      return spawnEngine(command, args, {
        cwd: spawnOpts.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env: runtimeEnv,
      }) as unknown as ChildLike;
    });
  const managedSocketChild =
    opts.createManagedSocketChild ?? createCodexManagedSocketChild;
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const healIntervalMs = opts.healIntervalMs ?? 30_000;
  const startDaemon = opts.startDaemon ?? (() =>
    runCodexDaemonStart(resolveManagedCodexPath(), opts.env, log, opts.onEgressRefused));
  // Backoff memo so a burst of session spawns doesn't hammer `daemon start`.
  let lastHealAttempt = 0;

  return (_command, _args, _spawnOpts): ChildLike => {
    const codexPath = resolveManagedCodexPath();
    if (opts.externalAuth || selfHostedProfileEnabled() || selfHostedProfileEnabled(opts.env)) {
      // The account handshake completes before thread/start or thread/resume.
      // No refresh tokens are read/written by this runtime, including on Windows.
      if (!exists(codexPath)) return errorChild(Object.assign(new Error(codexDaemonUnavailableMessage(codexPath, platform)), { code: "ENOENT" }));
      const authArgs = opts.externalAuth ? ["-c", 'cli_auth_credentials_store="ephemeral"'] : [];
      return coldStartChild(spawnImpl(codexPath, [...authArgs, "app-server", "--stdio"], _spawnOpts));
    }
    if (_spawnOpts.preferStdio && exists(codexPath)) {
      log(
        "[codex-bridge] create-turn retry using standalone app-server (stdio)",
      );
      return coldStartChild(spawnImpl(codexPath, ["app-server", "--stdio"], _spawnOpts));
    }
    if (codexManagedSocketSupported(platform)) {
      if (
        controlSocketIsLive({
          socketPath,
          exists,
          socketLive,
          // The unlink check (lsof) is sync; run it only inside the
          // backoff-gated heal below, never on every send.
          removeStaleSocket: () => {},
        })
      ) {
        return managedSocketChild(socketPath);
      }
      // Self-heal: the official managed daemon is pid-backed (not
      // launchd-durable), so a reboot or Codex.app update kills it and the
      // leftover socket inode still exists. Remove that inode only when
      // nothing holds it, kick `daemon start`, and otherwise fall through to
      // a stdio app-server. A held socket may be a slow daemon: never kill it.
      if (exists(codexPath) && now() - lastHealAttempt >= healIntervalMs) {
        lastHealAttempt = now();
        log(
          `[codex-bridge] managed daemon control socket missing or stale at ${socketPath}; running \`codex app-server daemon start\``,
        );
        if (exists(socketPath)) removeStaleSocket(socketPath);
        // Idempotent kick: a running (merely slow) daemon ignores it.
        const started = startDaemon();
        const ready = opts.waitForSocket
          ? opts.waitForSocket()
          : started && exists(socketPath);
        if (ready) {
          log(
            "[codex-bridge] official managed daemon restored; attaching via control socket",
          );
          return managedSocketChild(socketPath);
        }
        log(
          "[codex-bridge] WARNING: could not restore the managed daemon; falling back to a standalone app-server — sessions will NOT appear in the Codex app until the daemon is back",
        );
      }
    }

    if (exists(codexPath)) {
      // Fallback for fresh installs before `codex app-server daemon start` has
      // created the managed control socket. Normal production traffic (darwin)
      // should use the socket branch above so all Codex work goes through the
      // official managed daemon instead of an isolated shadow app-server.
      return coldStartChild(spawnImpl(codexPath, ["app-server", "--stdio"], _spawnOpts));
    }

    // The optional standalone package is not the only official executable.
    // An admitted, unhosted thread can use the installed App/CLI binary in the
    // SAME isolated managed home. This selects before dispatch; it never takes
    // a live Desktop owner or replays a turn after an uncertain transport error.
    // Resolve again on each launch so App updates cannot leave a cached dead path.
    const fallbackBin = opts.fallbackCodexBin ?? resolveCodexBin();
    if (fallbackBin !== "codex" && exists(fallbackBin)) {
      log(`[codex-bridge] standalone package absent; using installed Codex app-server: ${fallbackBin}`);
      return coldStartChild(spawnImpl(fallbackBin, ["app-server", "--stdio"], _spawnOpts));
    }

    return errorChild(
      Object.assign(new Error(codexDaemonUnavailableMessage(codexPath, platform)), { code: "ENOENT" }),
    );
  };
}

export function createCodexManagedSocketChild(socketPath: string): ChildLike {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const lifecycle = new EventEmitter();
  let closed = false;
  const pending: string[] = [];
  const pendingErrors: Error[] = [];
  const pendingExits: Array<[number | null, string | null]> = [];

  const ws = new WebSocket("ws://localhost/", {
    perMessageDeflate: false,
    createConnection: () => net.connect(socketPath),
  });

  function emitExit(code: number | null, signal: string | null = null) {
    if (closed) return;
    closed = true;
    if (lifecycle.listenerCount("exit") > 0) {
      lifecycle.emit("exit", code, signal);
    } else {
      pendingExits.push([code, signal]);
    }
  }

  function emitError(err: Error) {
    if (lifecycle.listenerCount("error") > 0) {
      lifecycle.emit("error", err);
    } else {
      pendingErrors.push(err);
    }
  }

  function flushPending() {
    while (ws.readyState === WebSocket.OPEN && pending.length > 0) {
      ws.send(pending.shift()!);
    }
  }

  const canWriteGuarded = () => !closed && ws.readyState === WebSocket.OPEN;
  ws.on("open", flushPending);
  ws.on("message", (data) => {
    const text =
      typeof data === "string"
        ? data
        : Buffer.isBuffer(data)
          ? data.toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : Buffer.from(data).toString("utf8");
    stdout.emit("data", `${text}\n`);
  });
  ws.on("error", (err) => {
    stderr.emit("data", `${(err as Error).message}\n`);
    emitError(err as Error);
  });
  ws.on("close", (code) => {
    // WS close codes (e.g. 1006 = abnormal closure, RFC 6455) are not process
    // exit codes; passing them through made the app show a scary
    // "意外退出（code 1006）" for a transport drop the daemon survives.
    // Keep the code visible in stderr for diagnostics, but report a neutral
    // exit so downstream messaging stays accurate (session auto-resumes).
    if (code === 1000) {
      emitExit(0);
      return;
    }
    stderr.emit("data", `codex app-server socket closed (ws code ${code})\n`);
    emitExit(null);
  });

  return {
    stdin: {
      canWriteGuarded,
      writeQueued(s) {
        const line = s.trim();
        if (!line || line.includes("\n") || !canWriteGuarded()) return "failed_unsent";
        try {
          ws.send(line);
          return "sent";
        } catch { return "uncertain"; }
      },
      writeGuarded: async (s, guard) => {
        const line = s.trim();
        if (!line || line.includes("\n") || !canWriteGuarded() || !guard() || !canWriteGuarded()) return false;
        ws.send(line);
        return true;
      },
      write: (s: string) => {
        for (const raw of s.split("\n")) {
          const line = raw.trim();
          if (!line) continue;
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(line);
          } else if (
            ws.readyState === WebSocket.CONNECTING ||
            ws.readyState === WebSocket.CLOSING
          ) {
            pending.push(line);
          }
        }
      },
    },
    stdout: { on: (ev, cb) => stdout.on(ev, cb) },
    stderr: { on: (ev, cb) => stderr.on(ev, cb) },
    on: (ev, cb) => {
      lifecycle.on(ev, cb);
      if (ev === "error") {
        while (pendingErrors.length > 0) cb(pendingErrors.shift());
      } else if (ev === "exit") {
        while (pendingExits.length > 0) cb(...pendingExits.shift()!);
      }
    },
    kill: () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close(1000, "client closed");
      } else {
        ws.terminate();
        emitExit(null, "SIGTERM");
      }
    },
  };
}

/** A stdio app-server starts fresh (MCP startup included), unlike the warm
 * managed daemon; the adapter widens its new-session ready budget. */
function coldStartChild(child: ChildLike): ChildLike {
  child.coldStart = true;
  const stdin = child.stdin;
  stdin.writeQueued ??= line => writeQueuedStdio(stdin, line);
  return child;
}

function errorChild(error: Error): ChildLike {
  const events = new EventEmitter();
  queueMicrotask(() => events.emit("child:error", error));
  return {
    stdin: { write: () => {} },
    stdout: { on: () => {} },
    stderr: { on: () => {} },
    on: (ev, cb) => {
      if (ev === "error") {
        events.on("child:error", cb);
      } else if (ev === "exit") {
        events.on("child:exit", cb);
      } else {
        events.on(ev, cb);
      }
    },
    kill: () => {},
  };
}
