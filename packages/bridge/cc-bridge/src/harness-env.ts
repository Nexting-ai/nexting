import { bridgeStateDir, selfHostedProfileEnabled } from "./bridge-profile.js";
// Copy the live Claude Code harness environment (Kimi / third-party
// provider / proxy) onto a session-inject (`--print --resume`) child
// and onto a phone-created PTY. Without this the child hits official
// Anthropic OAuth and dies "OAuth session expired and could not be
// refreshed" on Macs that only ever logged in via a provider wrapper.

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import type { HarnessSessionRecord } from "./harness-sessions.js";

const COPY_KEY =
  /^(ANTHROPIC_|CLAUDE_CODE_|HTTPS_PROXY|HTTP_PROXY|https_proxy|http_proxy|ALL_PROXY|all_proxy|NO_PROXY|no_proxy)/;

/** Keep only the provider/proxy keys a spawned claude child may inherit.
 * Keys are sorted so JSON.stringify comparisons of two filtered envs are
 * order-stable. */
function copyableEnv(raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(raw).sort()) {
    const value = raw[key];
    if (typeof value === "string" && COPY_KEY.test(key)) out[key] = value;
  }
  return out;
}

export function parseProcessEnvBlock(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  const parts = raw.includes("\0") ? raw.split("\0") : raw.split(/\s+/);
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (!COPY_KEY.test(key)) continue;
    out[key] = part.slice(eq + 1);
  }
  return out;
}

export function envFromPid(
  pid: number,
  readEnv: (pid: number) => string = defaultReadEnv,
): Record<string, string> {
  // A self-hosted bridge never copies another live process's environment
  // (API keys, provider routing): it launches with the user's own config.
  if (selfHostedProfileEnabled()) return {};
  try {
    return parseProcessEnvBlock(readEnv(pid));
  } catch {
    return {};
  }
}

function defaultReadEnv(pid: number): string {
  return execFileSync("ps", ["eww", "-p", String(pid)], {
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
}

/** Capture a live harness session's provider launch (env + --settings) and
 * remember it, so a later `--print --resume` — after this TUI window closes —
 * still authenticates the same way. The single capture choke point: both the
 * resume resolver and the harness-command name lookup funnel here. */
export function launchFromLiveHarness(
  rec: HarnessSessionRecord,
  opts?: {
    readEnv?: (pid: number) => string;
    readCommand?: (pid: number) => string;
    providerStorePath?: string;
  },
): ClaudeProviderLaunch {
  const command = (opts?.readCommand ?? commandForPid)(rec.pid);
  const launch: ClaudeProviderLaunch = {
    extraEnv: envFromPid(rec.pid, opts?.readEnv),
    settingsArgs: settingsArgsFromCommand(command),
    source: "live-tui",
  };
  rememberProviderLaunch(
    rec.sessionId,
    { env: launch.extraEnv, settingsPath: launch.settingsArgs[1] },
    opts?.providerStorePath,
  );
  return launch;
}

export function settingsArgsFromCommand(command: string): string[] {
  const match = command.match(/--settings(?:=|\s+)(\S+)/);
  return match ? ["--settings", match[1]] : [];
}

export type ClaudeProviderLaunch = {
  extraEnv: Record<string, string>;
  settingsArgs: string[];
  source: "live-tui" | "session-store" | "wrapper-rc" | "mac-default" | "none";
};

function commandForPid(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

export function envFromSettingsFile(filePath: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
      env?: Record<string, unknown>;
    };
    return copyableEnv(raw.env ?? {});
  } catch {
    return {};
  }
}

export function providerFromSettingsPath(
  settingsPath: string,
  source: ClaudeProviderLaunch["source"] = "mac-default",
): ClaudeProviderLaunch {
  // The settings file's own env is all a child inherits; this bridge never
  // reads provider keys from the Keychain.
  const extraEnv = envFromSettingsFile(settingsPath);
  return {
    extraEnv,
    settingsArgs: ["--settings", settingsPath],
    source,
  };
}

/** This Mac's live official TUI (claude-kimi --settings …), else the
 * local provider-routing default. New phone sessions must use this. */
export function claudeProviderLaunchForNewSession(opts?: {
  sessionsDir?: string;
  isPidAlive?: (pid: number) => boolean;
  readEnv?: (pid: number) => string;
  readCommand?: (pid: number) => string;
  home?: string;
}): ClaudeProviderLaunch {
  const isAlive =
    opts?.isPidAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  const live = loadLiveHarnessSessions(
    opts?.sessionsDir ?? defaultHarnessSessionsDir(),
    isAlive,
  );
  const readCommand = opts?.readCommand ?? commandForPid;
  let official: HarnessSessionRecord | undefined;
  let officialCommand = "";
  for (const row of live) {
    const command = readCommand(row.pid);
    if (!/--print(?:\s|$)/.test(command)) {
      official = row;
      officialCommand = command;
      break;
    }
  }
  if (official) {
    return {
      extraEnv: envFromPid(official.pid, opts?.readEnv),
      settingsArgs: settingsArgsFromCommand(officialCommand),
      source: "live-tui",
    };
  }
  const home = opts?.home ?? os.homedir();
  const kimi = path.join(
    home,
    ".config/claude-provider-routing/kimi-settings.json",
  );
  if (existsSync(kimi)) return providerFromSettingsPath(kimi);
  const fallback = path.join(
    home,
    ".config/claude-provider-routing/default-settings.json",
  );
  if (existsSync(fallback)) return providerFromSettingsPath(fallback);
  return { extraEnv: {}, settingsArgs: [], source: "none" };
}

// Per-session provider launch memory. A `--print --resume` inject child must
// authenticate the SAME way the session's original TUI did (Kimi / CC Switch /
// official OAuth) — "how it started is how it resumes". Capturing the live
// TUI's env (launchFromLiveHarness) only works while that TUI is alive; this
// store carries the captured launch past the TUI's death. The env can carry
// ANTHROPIC_API_KEY / AUTH_TOKEN captured from the user's own live process, so
// the file is 0600 — the same exposure class as `ps eww` on that process and
// CC Switch's plaintext provider configs.
export type StoredProviderLaunch = {
  env: Record<string, string>;
  settingsPath?: string;
};

const PROVIDER_STORE = path.join(bridgeStateDir(os.homedir()),
  "cc-provider-launch.json",
);

export function loadProviderLaunches(
  filePath = PROVIDER_STORE,
): Record<string, StoredProviderLaunch> {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, StoredProviderLaunch> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      const env = copyableEnv(
        (v.env && typeof v.env === "object" ? v.env : {}) as Record<
          string,
          unknown
        >,
      );
      const settingsPath =
        typeof v.settingsPath === "string" && v.settingsPath
          ? v.settingsPath
          : undefined;
      if (!Object.keys(env).length && !settingsPath) continue;
      out[key] = { env, ...(settingsPath ? { settingsPath } : {}) };
    }
    return out;
  } catch {
    return {};
  }
}

export function rememberProviderLaunch(
  sessionId: string,
  launch: StoredProviderLaunch,
  filePath = PROVIDER_STORE,
): void {
  if (!sessionId || sessionId === "new") return;
  const env = copyableEnv(launch.env ?? {});
  const settingsPath = launch.settingsPath;
  if (!Object.keys(env).length && !settingsPath) return;
  const all = loadProviderLaunches(filePath);
  const prev = all[sessionId];
  if (
    prev &&
    prev.settingsPath === settingsPath &&
    JSON.stringify(prev.env) === JSON.stringify(env)
  )
    return;
  all[sessionId] = { env, ...(settingsPath ? { settingsPath } : {}) };
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(all), { mode: 0o600 });
    chmodSync(filePath, 0o600);
  } catch {
    /* launch memory is best-effort — never block a send */
  }
}
