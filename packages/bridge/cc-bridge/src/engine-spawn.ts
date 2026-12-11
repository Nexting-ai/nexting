// Cross-platform engine spawning. Windows npm shims become Node + script argv
// through cliInvocation; user-selected paths never become shell command text.

import { spawn as nodeSpawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { cliInvocation } from "./cli-paths.js";

const isWindows = process.platform === "win32";

/** Is this a Windows batch shim that Node/node-pty refuse to spawn directly?
 * (child_process throws EINVAL since CVE-2024-27980; node-pty fails with
 * error 193.) Engine launches normalize supported shims via cliInvocation. */
export function isWinCmdShim(command: string): boolean {
  return /\.(cmd|bat)$/i.test(command);
}

/** Quote a single argument for cmd.exe so spaces / special chars survive the
 * shell. Wraps in double quotes and escapes embedded quotes and trailing
 * backslashes (the standard CommandLineToArgvW rules). Bare simple args are
 * left unquoted to keep command lines readable. */
export function quoteWinArg(arg: string): string {
  if (arg.length > 0 && !/[\s"^&|<>()%!]/.test(arg)) return arg;
  // Escape backslashes that precede a quote, then the quotes themselves.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  return `"${escaped}"`;
}

/** Spawn directly, preserving argv. Unsupported Windows shims fail explicitly. */
export function spawnEngine(
  bin: string,
  args: string[],
  opts: SpawnOptions,
): ChildProcess {
  const invocation = cliInvocation(bin, args, { env: opts.env });
  return nodeSpawn(invocation.command, invocation.args, { ...opts, ...(invocation.env ? { env: invocation.env } : {}), shell: false, ...(isWindows ? { windowsHide: true } : {}) });
}
