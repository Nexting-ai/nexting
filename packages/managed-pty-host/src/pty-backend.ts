import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { PROTECTED_OWNERSHIP_ENV_KEYS } from "./ownership-auth.js";
import type {
  PtyProcessExit,
  PtyProcessHandle,
  PtyProcessSpawnOptions,
  PtySpawner,
} from "@nexting/managed-pty/host";

const require = createRequire(import.meta.url);

type NodePtyInstance = {
  pid: number;
  cols: number;
  rows: number;
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
};

type NodePtyModule = {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): NodePtyInstance;
};

const STRIP_ENV_KEYS = new Set([
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "WINDOWID",
  "TERMCAP",
  "COLUMNS",
  "LINES",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
  "OSC7577_TOKEN",
  ...PROTECTED_OWNERSHIP_ENV_KEYS,
]);

function resolveNodePtyDir(): string | undefined {
  try {
    return path.dirname(require.resolve("node-pty/package.json"));
  } catch {
    return undefined;
  }
}

export function ensureExecutable(filePath: string): void {
  try {
    if (!fs.existsSync(filePath)) return;
    const mode = fs.statSync(filePath).mode;
    if ((mode & 0o111) !== 0o111) {
      fs.chmodSync(filePath, mode | 0o111);
    }
  } catch {
    // Best effort
  }
}

function fixDarwinSpawnHelper(): void {
  if (process.platform !== "darwin") return;
  const dir = resolveNodePtyDir();
  if (!dir) return;
  for (const arch of ["darwin-arm64", "darwin-x64"]) {
    ensureExecutable(path.join(dir, "prebuilds", arch, "spawn-helper"));
  }
}

/**
 * macOS Gatekeeper / syspolicyd can cache a SIGKILL verdict per-inode for
 * `node-pty`'s `spawn-helper` binary. Rewriting the identical bytes to a new
 * temp file and atomically renaming refreshes the inode (and drops provenance
 * xattrs), matching `packages/bridge/cc-bridge/src/pty-spawn.ts`.
 */
export function refreshDarwinPtyInode(): boolean {
  if (process.platform !== "darwin") return false;
  const dir = resolveNodePtyDir();
  if (!dir) return false;
  const arch = process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  const targets = [
    path.join(dir, "prebuilds", arch, "spawn-helper"),
    path.join(dir, "prebuilds", arch, "pty.node"),
  ];
  let refreshed = false;
  for (const file of targets) {
    try {
      if (!fs.existsSync(file)) continue;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const bytes = fs.readFileSync(file);
      const tmp = `${file}.heal.${process.pid}`;
      fs.writeFileSync(tmp, bytes, { mode: stat.mode | 0o111 });
      fs.renameSync(tmp, file);
      refreshed = true;
    } catch {
      // Best effort
    }
  }
  return refreshed;
}

export function isWinCmdShim(command: string): boolean {
  return /\.(?:cmd|bat)$/i.test(command.trim());
}

export function resolveSpawnCommand(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[] } {
  if (platform === "win32" && isWinCmdShim(command)) {
    return { file: "cmd.exe", args: ["/c", command, ...args] };
  }
  return { file: command, args };
}

export function buildChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  overrides?: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined || !k || /[=\0]/.test(k)) continue;
    if (STRIP_ENV_KEYS.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  if (overrides) {
    for (const [k, v] of Object.entries(overrides)) {
      if (typeof v === "string" && k && !/[=\0]/.test(k)) env[k] = v;
    }
  }
  return env;
}

function signalCodeToName(signal?: number): string | null {
  if (signal === undefined || signal === 0) return null;
  const map: Record<number, string> = {
    1: "SIGHUP",
    2: "SIGINT",
    9: "SIGKILL",
    15: "SIGTERM",
  };
  return map[signal] ?? `SIG${signal}`;
}

export function createRealPtySpawner(): PtySpawner {
  fixDarwinSpawnHelper();
  const nodePty = require("node-pty") as NodePtyModule;

  return (opts: PtyProcessSpawnOptions): PtyProcessHandle => {
    const target = resolveSpawnCommand(opts.command, opts.args);
    const env = buildChildEnv(process.env, opts.envOverrides);

    let p: NodePtyInstance;
    try {
      p = nodePty.spawn(target.file, target.args, {
        name: "xterm-256color",
        cols: opts.cols,
        rows: opts.rows,
        cwd: opts.cwd,
        env,
      });
    } catch (firstErr) {
      if (process.platform === "darwin" && refreshDarwinPtyInode()) {
        p = nodePty.spawn(target.file, target.args, {
          name: "xterm-256color",
          cols: opts.cols,
          rows: opts.rows,
          cwd: opts.cwd,
          env,
        });
      } else {
        throw firstErr;
      }
    }

    let exited = false;
    const exitListeners: Array<(exit: PtyProcessExit) => void> = [];
    p.onExit((e) => {
      if (exited) return;
      exited = true;
      const exit: PtyProcessExit = {
        exitCode: typeof e.exitCode === "number" ? e.exitCode : null,
        signal: signalCodeToName(e.signal),
      };
      for (const listener of exitListeners) listener(exit);
    });

    return {
      pid: p.pid,
      onData: (cb) => {
        p.onData((data) => cb(data));
      },
      onExit: (cb) => {
        exitListeners.push(cb);
      },
      write: (data) => {
        if (exited) return;
        p.write(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      },
      resize: (cols, rows) => {
        if (exited) return;
        p.resize(cols, rows);
      },
      pause: () => {
        if (exited) return;
        p.pause();
      },
      resume: () => {
        if (exited) return;
        p.resume();
      },
      kill: async (signal?: string) => {
        if (exited) return;
        if (process.platform === "win32") {
          // node-pty throws on Windows when a signal argument is passed.
          try {
            p.kill();
          } catch {
            // Fall through to taskkill tree termination
          }
          if (!exited && p.pid > 0) {
            try {
              spawnSync("taskkill", ["/PID", String(p.pid), "/T", "/F"], {
                timeout: 3000,
                windowsHide: true,
              });
            } catch {
              // Best effort
            }
          }
          return;
        }

        const sig = (signal ?? "SIGTERM") as NodeJS.Signals;
        try {
          if (p.pid > 0) process.kill(-p.pid, sig);
        } catch {
          try {
            p.kill(sig);
          } catch {
            // Process may already have exited
          }
        }

        // Wait briefly for graceful exit; escalate to SIGKILL on process group if needed.
        if (sig !== "SIGKILL" && !exited) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              if (!exited) {
                try {
                  if (p.pid > 0) process.kill(-p.pid, "SIGKILL");
                } catch {
                  try {
                    p.kill("SIGKILL");
                  } catch {
                    // Already gone
                  }
                }
              }
              resolve();
            }, 1500);
            exitListeners.push(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
      },
    };
  };
}
