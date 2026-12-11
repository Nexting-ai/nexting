import { bridgeStateDir } from "./bridge-profile.js";
// How this session was harnessed on the Mac. The phone resume bar shows
// the same token the user typed (`claude-kimi --resume <id>`), even when
// that token is a custom shell function.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultHarnessSessionsDir,
  loadLiveHarnessSessions,
} from "./harness-sessions.js";
import {
  claudeProviderLaunchForNewSession,
  launchFromLiveHarness,
  loadProviderLaunches,
  providerFromSettingsPath,
  rememberProviderLaunch,
  settingsArgsFromCommand,
} from "./harness-env.js";
import type { ClaudeProviderLaunch } from "./harness-env.js";

const STORE = path.join(bridgeStateDir(os.homedir()), "cc-harness-commands.json");

/** One parser for shell-rc function bodies, shared by both lookup directions
 * (settings path → wrapper name, wrapper name → settings path). */
const RC_FUNCTION_RE =
  /(?:^|\n)(?:function\s+)?([A-Za-z_][A-Za-z0-9_-]*)\s*\(\s*\)\s*\{([\s\S]*?)\n\}/g;

export function wrapperNameForSettingsPath(
  settingsPath: string,
  rcText: string,
): string | null {
  if (!settingsPath) return null;
  const file = path.basename(settingsPath);
  const needles = [settingsPath, file].filter(Boolean);
  for (const match of rcText.matchAll(RC_FUNCTION_RE)) {
    const body = match[2] ?? "";
    if (needles.some((n) => body.includes(n))) return match[1];
  }
  return null;
}

export function readShellRc(home = os.homedir()): string {
  const names = [".zshrc", ".zprofile", ".zshenv", ".bashrc", ".bash_profile"];
  return names
    .map((name) => {
      try {
        return readFileSync(path.join(home, name), "utf8");
      } catch {
        return "";
      }
    })
    .join("\n");
}

function commandForPid(pid: number): string {
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

export function harnessCommandFromArgv(
  command: string,
  rcText: string,
): string {
  const settings = settingsArgsFromCommand(command)[1];
  if (settings) {
    const wrapper = wrapperNameForSettingsPath(settings, rcText);
    if (wrapper) return wrapper;
    return `claude --settings ${settings}`;
  }
  return "claude";
}

export function loadHarnessCommands(
  filePath = STORE,
): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === "string" && value.trim()) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export function rememberHarnessCommand(
  sessionId: string,
  command: string,
  filePath = STORE,
): void {
  if (!sessionId || sessionId === "new" || !command.trim()) return;
  const all = loadHarnessCommands(filePath);
  if (all[sessionId] === command) return;
  all[sessionId] = command;
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(all));
}

export function harnessCommandForSession(
  sessionId: string,
  opts?: {
    sessionsDir?: string;
    isPidAlive?: (pid: number) => boolean;
    readCommand?: (pid: number) => string;
    readEnv?: (pid: number) => string;
    rcText?: string;
    store?: Record<string, string>;
    providerStorePath?: string;
  },
): string {
  const stored = opts?.store ?? loadHarnessCommands();
  if (stored[sessionId]) return stored[sessionId];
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
  const rec = live.find((row) => row.sessionId === sessionId);
  const readCommand = opts?.readCommand ?? commandForPid;
  const rc = opts?.rcText ?? readShellRc();
  if (rec) {
    const name = harnessCommandFromArgv(readCommand(rec.pid), rc);
    rememberHarnessCommand(sessionId, name);
    // The TUI is alive right now — capture its provider launch so a later
    // `--print --resume` (after this window closes) still authenticates the
    // same way instead of falling back to a bare official-OAuth claude. Skip
    // the ps eww when the session already has a remembered launch: a session
    // keeps its birth provider by design, so re-capture would only churn.
    if (!loadProviderLaunches(opts?.providerStorePath)[sessionId]) {
      launchFromLiveHarness(rec, {
        readEnv: opts?.readEnv,
        readCommand,
        providerStorePath: opts?.providerStorePath,
      });
    }
    return name;
  }
  const official = live.find(
    (row) => !/--print(?:\s|$)/.test(readCommand(row.pid)),
  );
  if (official) return harnessCommandFromArgv(readCommand(official.pid), rc);
  const kimi = path.join(
    os.homedir(),
    ".config/claude-provider-routing/kimi-settings.json",
  );
  if (existsSync(kimi)) {
    return wrapperNameForSettingsPath(kimi, rc) ?? `claude --settings ${kimi}`;
  }
  return "claude";
}

function expandHomeToken(token: string, home: string): string {
  return token
    .replace(/^~(?=\/|$)/, home)
    .replace(/\$HOME|\$\{HOME\}/g, home);
}

/** Resolve `$var` / `${var}` tokens from simple `local var="…"` assignments in
 * the wrapper body (claude-kimi keeps its settings path in a shell local). */
function resolveShellVars(token: string, body: string): string {
  let out = token;
  for (let depth = 0; depth < 4; depth++) {
    const match = out.match(/\$(?:\{(\w+)\}|(\w+))/);
    if (!match) break;
    const name = match[1] ?? match[2];
    if (name === "HOME") break; // left for expandHomeToken
    const assign = body.match(
      new RegExp(`(?:^|\\n)\\s*(?:local\\s+)?${name}=("?)([^"\\n]+)\\1`),
    );
    if (!assign) break;
    out = out.replace(match[0], assign[2]);
  }
  return out;
}

/** Reverse of wrapperNameForSettingsPath: given the remembered launch token
 * for a session (`claude-kimi`, or `claude --settings <path>`), recover the
 * settings file it used — so a dead TUI's provider routing can be rebuilt. */
export function settingsPathForWrapper(
  wrapper: string | null | undefined,
  rcText: string,
  home = os.homedir(),
): string | null {
  if (!wrapper) return null;
  const direct = settingsArgsFromCommand(wrapper)[1];
  if (direct) return expandHomeToken(direct, home);
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(wrapper) || wrapper === "claude")
    return null;
  for (const match of rcText.matchAll(RC_FUNCTION_RE)) {
    if (match[1] !== wrapper) continue;
    const body = match[2] ?? "";
    const settings = body.match(/--settings(?:=|\s+)"?([^"\s]+)"?/);
    if (!settings) return null;
    return expandHomeToken(resolveShellVars(settings[1], body), home);
  }
  return null;
}

/** Provider launch for a `--print --resume` inject child or a phone PTY
 * resume: the session keeps the provider it was born with.
 *  1. live TUI for this session → copy its env + --settings (and remember it)
 *  2. remembered per-session launch → revive it, refreshing file/keychain
 *     secrets from the remembered settings path
 *  3. remembered wrapper name (`claude-kimi`, pre-feature sessions) → resolve
 *     its settings path from the shell rc, rebuild from the file + keychain,
 *     and graduate the session into layer 2 so the rc parse happens once
 *  4. this Mac's current provider default (new/unknown sessions) */
export function providerLaunchForResume(
  sessionId: string | undefined,
  opts?: {
    sessionsDir?: string;
    isPidAlive?: (pid: number) => boolean;
    readEnv?: (pid: number) => string;
    readCommand?: (pid: number) => string;
    rcText?: string;
    home?: string;
    commandStore?: Record<string, string>;
    providerStorePath?: string;
  },
): ClaudeProviderLaunch {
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
  const readCommand = opts?.readCommand ?? commandForPid;
  if (sessionId && sessionId !== "new") {
    const live = loadLiveHarnessSessions(
      opts?.sessionsDir ?? defaultHarnessSessionsDir(),
      isAlive,
    );
    const rec = live.find((row) => row.sessionId === sessionId);
    if (rec) {
      return launchFromLiveHarness(rec, {
        readEnv: opts?.readEnv,
        readCommand,
        providerStorePath: opts?.providerStorePath,
      });
    }
    const stored = loadProviderLaunches(opts?.providerStorePath)[sessionId];
    if (stored) {
      if (stored.settingsPath && existsSync(stored.settingsPath)) {
        const fresh = providerFromSettingsPath(
          stored.settingsPath,
          "session-store",
        );
        return {
          // Fresh settings-file env (and its keychain secret) wins over the
          // captured copy so a rotated key / edited file is picked up.
          extraEnv: { ...stored.env, ...fresh.extraEnv },
          settingsArgs: fresh.settingsArgs,
          source: "session-store",
        };
      }
      return { extraEnv: stored.env, settingsArgs: [], source: "session-store" };
    }
    const wrapper = (opts?.commandStore ?? loadHarnessCommands())[sessionId];
    const settingsPath = settingsPathForWrapper(
      wrapper,
      opts?.rcText ?? readShellRc(),
      opts?.home,
    );
    if (settingsPath && existsSync(settingsPath)) {
      const launch = providerFromSettingsPath(settingsPath, "wrapper-rc");
      rememberProviderLaunch(
        sessionId,
        { env: launch.extraEnv, settingsPath },
        opts?.providerStorePath,
      );
      return launch;
    }
  }
  return claudeProviderLaunchForNewSession({
    sessionsDir: opts?.sessionsDir,
    isPidAlive: opts?.isPidAlive,
    readEnv: opts?.readEnv,
    readCommand: opts?.readCommand,
    home: opts?.home,
  });
}
