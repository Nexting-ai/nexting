import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Native Windows (`win32`) read-only OS probes for process enumeration and
 * Restart Manager open-file holder detection.
 *
 * All probes are strictly asynchronous (non-blocking), single-flight coalesced,
 * read-only, require no administrator privileges (scoped to same-user processes),
 * pass file paths via UTF-8 stdin JSON rather than interpolating into scripts,
 * avoid `-WindowStyle Hidden` + detached `[Console]` crashes in GUI hosts, and
 * fail closed (`ok: false`) on errors or timeouts.
 */

export const WIN32_PROCESS_PROBE_TIMEOUT_MS = 6000;
export const WIN32_OPEN_FILE_PROBE_TIMEOUT_MS = 8000;
const WIN32_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_ROLLOUT_WALK_DEPTH = 5;
const DEFAULT_RECENT_ROLLOUT_MAX_FILES = 32;
const DEFAULT_RECENT_ROLLOUT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const ROLLOUT_UUID_FILENAME_RE =
  /^rollout-.*-([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\.jsonl$/i;

export interface Win32ProcessEntry {
  pid: number;
  ppid: number;
  start?: string;
  name?: string;
  command: string;
  commandLineHidden?: boolean;
}

export interface Win32OpenFileHolder {
  pid: number;
  command: string;
  path: string;
}

export interface Win32ProbeStatus<T> {
  ok: boolean;
  entries: T[];
}

export interface Win32ExecOptions {
  input?: string;
  encoding: "utf8";
  timeout: number;
  maxBuffer: number;
  windowsHide: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface Win32ExecResult {
  status: number | null;
  stdout?: string;
  stderr?: string;
  error?: Error;
}

export type Win32ExecFn = (
  file: string,
  args: readonly string[],
  options: Win32ExecOptions,
) => Win32ExecResult | Promise<Win32ExecResult>;

export interface Win32ProcessProbeOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  exec?: Win32ExecFn;
  env?: NodeJS.ProcessEnv;
}

export interface Win32OpenFileProbeOptions {
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  exec?: Win32ExecFn;
  env?: NodeJS.ProcessEnv;
}

export interface FindCodexRolloutFilesOptions {
  nativeSessionId?: string;
  codexHomeDir?: string;
  maxFiles?: number;
  maxAgeMs?: number;
  nowMs?: number;
}

export const WIN32_PROCESS_SNAPSHOT_SCRIPT = [
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
  "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
  "$ErrorActionPreference = 'Stop'",
  "$items = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine | Where-Object { $_.ProcessId -ne $PID } | ForEach-Object {",
  "  $start = if ($null -ne $_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }",
  "  $name = if ($null -ne $_.Name) { [string]$_.Name } else { '' }",
  "  $hasCmd = $null -ne $_.CommandLine -and $_.CommandLine.Length -gt 0",
  "  $cmd = if ($hasCmd) { [string]$_.CommandLine } else { $name }",
  "  [PSCustomObject]@{",
  "    pid = [int]$_.ProcessId",
  "    ppid = [int]$_.ParentProcessId",
  "    start = $start",
  "    name = $name",
  "    command = $cmd",
  "    commandLineHidden = (-not $hasCmd)",
  "  }",
  "})",
  "$json = ConvertTo-Json -InputObject $items -Compress -Depth 3",
  "if ($null -eq $json) { $json = '[]' }",
  "$sw = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))",
  "$sw.Write($json)",
  "$sw.Flush()",
].join("\n");

export const WIN32_RESTART_MANAGER_CSHARP = `
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class NextingWin32RestartManager {
  private const int ERROR_SUCCESS = 0;
  private const int ERROR_MORE_DATA = 234;
  private const int CCH_RM_MAX_APP_NAME = 255;
  private const int CCH_RM_MAX_SVC_NAME = 63;
  private const int CCH_RM_SESSION_KEY = 32;

  [StructLayout(LayoutKind.Sequential)]
  private struct RM_UNIQUE_PROCESS {
    public int dwProcessId;
    public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime;
  }

  private enum RM_APP_TYPE {
    RmUnknownApp = 0,
    RmMainWindow = 1,
    RmOtherWindow = 2,
    RmService = 3,
    RmExplorer = 4,
    RmConsole = 5,
    RmCritical = 1000
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_APP_NAME + 1)]
    public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = CCH_RM_MAX_SVC_NAME + 1)]
    public string strServiceShortName;
    public RM_APP_TYPE ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)]
    public bool bRestartable;
  }

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmStartSession(
    out uint pSessionHandle,
    int dwSessionFlags,
    StringBuilder strSessionKey
  );

  [DllImport("rstrtmgr.dll")]
  private static extern int RmEndSession(uint pSessionHandle);

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmRegisterResources(
    uint pSessionHandle,
    uint nFiles,
    string[] rgsFileNames,
    uint nApplications,
    IntPtr rgApplications,
    uint nServices,
    string[] rgsServiceNames
  );

  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
  private static extern int RmGetList(
    uint dwSessionHandle,
    out uint pnProcInfoNeeded,
    ref uint pnProcInfo,
    [In, Out] RM_PROCESS_INFO[] rgAffectedApps,
    ref uint lpdwRebootReasons
  );

  public sealed class Holder {
    public int pid;
    public string command;
    public string path;
  }

  public sealed class ProbeResult {
    public bool ok;
    public List<Holder> entries = new List<Holder>();
  }

  public static ProbeResult ProbeFiles(string[] paths) {
    var result = new ProbeResult { ok = true };
    if (paths == null || paths.Length == 0) return result;
    foreach (var filePath in paths) {
      if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath)) continue;
      uint handle = 0;
      var key = new StringBuilder(CCH_RM_SESSION_KEY + 1);
      int startRes = RmStartSession(out handle, 0, key);
      if (startRes != ERROR_SUCCESS) {
        result.ok = false;
        return result;
      }
      try {
        int regRes = RmRegisterResources(handle, 1, new[] { filePath }, 0, IntPtr.Zero, 0, null);
        if (regRes != ERROR_SUCCESS) {
          if (!File.Exists(filePath)) continue;
          result.ok = false;
          return result;
        }
        uint needed = 0;
        uint count = 0;
        uint reasons = 0;
        int listRes = RmGetList(handle, out needed, ref count, null, ref reasons);
        if (listRes == ERROR_SUCCESS) continue;
        if (listRes != ERROR_MORE_DATA) {
          result.ok = false;
          return result;
        }
        RM_PROCESS_INFO[] infos = null;
        for (int attempt = 0; attempt < 3 && listRes == ERROR_MORE_DATA; attempt++) {
          count = needed;
          infos = new RM_PROCESS_INFO[count];
          reasons = 0;
          listRes = RmGetList(handle, out needed, ref count, infos, ref reasons);
        }
        if (listRes != ERROR_SUCCESS || infos == null) {
          result.ok = false;
          return result;
        }
        for (int i = 0; i < count; i++) {
          int pid = infos[i].Process.dwProcessId;
          if (pid <= 0) continue;
          string cmd = infos[i].strAppName ?? "";
          try {
            using (var p = System.Diagnostics.Process.GetProcessById(pid)) {
              if (!string.IsNullOrWhiteSpace(p.ProcessName)) cmd = p.ProcessName;
            }
          } catch {
            // Keep strAppName when process metadata is unavailable
          }
          result.entries.Add(new Holder { pid = pid, command = cmd, path = filePath });
        }
      } finally {
        RmEndSession(handle);
      }
    }
    return result;
  }
}
`;

export const WIN32_OPEN_FILE_PROBE_SCRIPT = [
  "$OutputEncoding = [System.Text.Encoding]::UTF8",
  "try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
  "try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}",
  "$ErrorActionPreference = 'Stop'",
  "$sr = [System.IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)",
  "try { $raw = $sr.ReadToEnd() } finally { $sr.Dispose() }",
  "$sw = [System.IO.StreamWriter]::new([Console]::OpenStandardOutput(), [System.Text.UTF8Encoding]::new($false))",
  "if ([string]::IsNullOrWhiteSpace($raw)) { $sw.Write('{\"ok\":true,\"entries\":[]}'); $sw.Flush(); exit 0 }",
  "$parsed = $raw | ConvertFrom-Json",
  "[string[]]$paths = @($parsed | ForEach-Object { [string]$_ })",
  "if ($paths.Length -eq 0) { $sw.Write('{\"ok\":true,\"entries\":[]}'); $sw.Flush(); exit 0 }",
  "if (-not ('NextingWin32RestartManager' -as [type])) {",
  `  Add-Type -TypeDefinition @'\n${WIN32_RESTART_MANAGER_CSHARP}\n'@`,
  "}",
  "$res = [NextingWin32RestartManager]::ProbeFiles($paths)",
  "$out = [PSCustomObject]@{ ok = [bool]$res.ok; entries = @($res.entries) }",
  "$json = ConvertTo-Json -InputObject $out -Compress -Depth 4",
  "$sw.Write($json)",
  "$sw.Flush()",
].join("\n");

const CODEX_DIRECT_HOLDER_NAMES = new Set<string>(["codex", "chatgpt"]);
const CODEX_EXCLUDED_BINARY_NAMES = new Set<string>([
  "codex-app-link",
  "codex-app-link.js",
  "codex-app-link.mjs",
  "codex-app-link.cjs",
  "nexting-codex-app-link",
  "cc-bridge",
  "nexting-cc-bridge",
  "nexting",
]);
const CODEX_WRAPPER_RUNTIMES = new Set<string>([
  "node",
  "nodejs",
  "bun",
  "deno",
  "tsx",
  "ts-node",
  "npx",
  "pnpx",
  "cmd",
]);
const HOLDER_CMD_PRE_EXEC_FLAGS = new Set<string>(["/d", "/s", "/q"]);
const HOLDER_CMD_EXEC_FLAGS = new Set<string>(["/c", "/k"]);
const HOLDER_ENV_VALUE_FLAGS = new Set<string>(["-u", "-C"]);
const HOLDER_RUNTIME_INLINE_FLAGS = new Set<string>(["-e", "--eval", "-p", "--print", "-c", "--test"]);
const HOLDER_RUNTIME_VALUE_FLAGS = new Set<string>([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--title",
]);
const HOLDER_SHELL_METACHAR_RE = /[&|;><]/;
const HOLDER_TEST_RUNNER_BINS = new Set<string>(["vitest", "jest", "mocha", "ava", "tap", "pytest"]);
const HOLDER_TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const WIN32_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const WIN32_PATH_TERMINATOR_RE = /\.(?:exe|cmd|bat|com|[cm]?[jt]s|py)$/i;

const inFlightProcessSnapshots = new Map<
  Win32ExecFn,
  Map<string, Promise<Win32ProbeStatus<Win32ProcessEntry>>>
>();
const inFlightOpenFileProbes = new Map<
  Win32ExecFn,
  Map<string, Promise<Win32ProbeStatus<Win32OpenFileHolder>>>
>();

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripOuterQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
      return token.slice(1, -1);
    }
  }
  return token;
}

export function tokenizeProcessCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return coalesceUnquotedWin32PathTokens(tokens);
}

// Some process listings lose the quotes around an executable. Reconstruct
// only program positions, including a wrapper's child. Nothing beyond the
// target program can turn a directory, prompt or session id into a filename.
const PATH_WRAPPERS = new Set([
  ...CODEX_WRAPPER_RUNTIMES, "env", "sudo", "uv", "python", "python3", "py", "pnpm",
]);
const VALUE_OPTIONS = new Set([...HOLDER_RUNTIME_VALUE_FLAGS, ...HOLDER_ENV_VALUE_FLAGS,
  "--project", "--chdir", "--unset", "--directory", "--cwd", "--workspace", "--add-dir", "--env-file-if-exists"]);

export function coalesceUnquotedWin32PathTokens(tokens: readonly string[]): string[] {
  if (!tokens.some(token => WIN32_DRIVE_PREFIX_RE.test(token))) return [...tokens];
  const result: string[] = [];
  let wrapper = "";
  let pos = 0;
  while (pos < tokens.length) {
    let word = tokens[pos++]!;
    if (wrapper && VALUE_OPTIONS.has(word)) {
      result.push(word);
      if (pos < tokens.length) result.push(tokens[pos++]!);
      continue;
    }
    if (wrapper && HOLDER_RUNTIME_INLINE_FLAGS.has(word)) {
      result.push(word);
      break;
    }
    if (/^[a-z_]\w*=/i.test(word) || (wrapper && word.startsWith("-")) ||
        (wrapper === "cmd" && /^\/[dsqck]$/i.test(word)) ||
        (word === "run" && ["deno", "bun", "uv"].includes(wrapper))) {
      result.push(word);
      continue;
    }
    if (WIN32_DRIVE_PREFIX_RE.test(word) && !WIN32_PATH_TERMINATOR_RE.test(word)) {
      // Never cross another absolute path, a shell operator, a switch or a
      // command boundary when guessing where a program name might end.
      const stop = Math.min(tokens.length, pos + 7);
      for (let i = pos; i < stop; i++) {
        const part = tokens[i]!;
        if (/^[-/'"\\]|^[a-z]:|^[a-z_]\w*=|^(?:resume|continue|exec|run|fork)$/i.test(part)
            || HOLDER_SHELL_METACHAR_RE.test(part)) break;
        if (WIN32_PATH_TERMINATOR_RE.test(part)) {
          word += " " + tokens.slice(pos, i + 1).join(" ");
          pos = i + 1;
          break;
        }
      }
    }
    result.push(word);
    wrapper = normalizeHolderBinaryBase(word);
    if (!PATH_WRAPPERS.has(wrapper)) break;
  }
  return result.concat(tokens.slice(pos));
}

function normalizeHolderBinaryBase(rawToken: string): string {
  const clean = stripOuterQuotes(rawToken).replace(/\\/g, "/");
  const base = path.posix
    .basename(clean)
    .toLowerCase()
    .replace(/@[^/]+$/, "");
  return base.replace(/\.(?:exe|cmd|bat)$/i, "");
}

function isHolderTestTarget(rawToken: string): boolean {
  const tok = stripOuterQuotes(rawToken);
  if (!tok) return false;
  if (tok === "test" || HOLDER_TEST_FILE_RE.test(tok)) return true;
  return HOLDER_TEST_RUNNER_BINS.has(normalizeHolderBinaryBase(tok));
}

function resolveHolderTargetToken(command: string): string | null {
  let tokens: readonly string[] = tokenizeProcessCommand(command);
  if (tokens.length === 0) return null;
  let idx = 0;
  let cmdUnwraps = 0;

  while (idx < tokens.length) {
    const leadingBase = normalizeHolderBinaryBase(tokens[idx]!);
    if (leadingBase === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const tok = stripOuterQuotes(tokens[idx]!);
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (HOLDER_ENV_VALUE_FLAGS.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-") || (tok.includes("=") && !tok.startsWith("/") && !tok.startsWith("."))) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (leadingBase === "cmd") {
      if (cmdUnwraps >= 2) return null;
      let scan = idx + 1;
      let hasExecFlag = false;
      while (scan < tokens.length) {
        const lower = stripOuterQuotes(tokens[scan]!).toLowerCase();
        if (HOLDER_CMD_PRE_EXEC_FLAGS.has(lower)) {
          scan += 1;
          continue;
        }
        if (HOLDER_CMD_EXEC_FLAGS.has(lower)) {
          hasExecFlag = true;
          scan += 1;
          break;
        }
        break;
      }
      if (!hasExecFlag || scan >= tokens.length) return null;
      const remaining = tokens.slice(scan);
      if (remaining.some((tok) => HOLDER_SHELL_METACHAR_RE.test(tok))) return null;
      if (remaining.length === 1) {
        const single = remaining[0]!;
        const unwrapped = stripOuterQuotes(single);
        tokens = unwrapped !== single && /\s/.test(unwrapped)
          ? tokenizeProcessCommand(unwrapped)
          : remaining;
      } else if (remaining[0]!.startsWith("\"\"") && remaining[remaining.length - 1]!.endsWith("\"")) {
        tokens = tokenizeProcessCommand(remaining.join(" ").slice(1, -1));
      } else {
        tokens = remaining;
      }
      idx = 0;
      cmdUnwraps += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  const base = normalizeHolderBinaryBase(tokens[idx]!);
  if (!base || HOLDER_TEST_RUNNER_BINS.has(base)) return null;
  if (!CODEX_WRAPPER_RUNTIMES.has(base)) return tokens[idx]!;

  let scan = idx + 1;
  while (scan < tokens.length) {
    const tok = stripOuterQuotes(tokens[scan]!);
    if (!tok) {
      scan += 1;
      continue;
    }
    if (tok === "--") {
      scan += 1;
      break;
    }
    if (HOLDER_RUNTIME_INLINE_FLAGS.has(tok)) return null;
    if ((base === "bun" || base === "deno") && tok === "run") {
      scan += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      scan += tok.includes("=") ? 1 : HOLDER_RUNTIME_VALUE_FLAGS.has(tok) ? 2 : 1;
      continue;
    }
    if (isHolderTestTarget(tok)) return null;
    return tokens[scan]!;
  }
  if (scan < tokens.length && !isHolderTestTarget(tokens[scan]!)) {
    return tokens[scan]!;
  }
  return null;
}

export function isCodexWrapperRuntimeName(name?: string): boolean {
  if (!name?.trim()) return false;
  return CODEX_WRAPPER_RUNTIMES.has(normalizeHolderBinaryBase(name));
}

function matchesCodexTargetToken(rawToken: string): boolean {
  const normalized = stripOuterQuotes(rawToken).replace(/\\/g, "/").toLowerCase();
  const base = normalizeHolderBinaryBase(rawToken);
  if (!base) return false;
  if (
    CODEX_EXCLUDED_BINARY_NAMES.has(base) ||
    base.startsWith("codex-app-link") ||
    normalized.includes("/cc-bridge/") ||
    normalized.includes("/nexting-cc-bridge/") ||
    normalized.includes("/programs/nexting/") ||
    normalized.includes("/sidecar-runtime/")
  ) {
    return false;
  }
  if (
    CODEX_DIRECT_HOLDER_NAMES.has(base) ||
    base === "openai codex" ||
    base === "codex.js" ||
    base === "codex.mjs" ||
    base === "codex.cjs" ||
    base.startsWith("codex-") ||
    normalized.includes("/@openai/codex/")
  ) {
    return true;
  }
  return false;
}

/**
 * Positive whitelist matching POSIX `lsof -c codex -c ChatGPT -c Codex` for
 * Windows Restart Manager rollout holders.
 *
 * Accepts genuine `codex`/`codex.exe`/`ChatGPT`/`Codex` binaries and
 * `node.exe`/`cmd.exe` wrappers invoking `@openai/codex`/`codex.js`/`codex.cmd`.
 * Excludes background readers (`cc-bridge`, `codex-app-link`, `Nexting.exe`,
 * editors, Windows Search, arbitrary `node.exe` scripts) so they never cause
 * false `external_occupied`, false `dual_conflict`, or wrong reconciler bindings.
 */
export function isCodexRolloutHolderProcess(
  holderCommand: string,
  fullCommand?: string,
  processName?: string,
): boolean {
  const trimmedFull = fullCommand?.trim();
  if (trimmedFull) {
    const target = resolveHolderTargetToken(trimmedFull);
    if (!target) return false;
    return matchesCodexTargetToken(target);
  }

  const candidate = processName?.trim() || holderCommand.trim();
  if (!candidate) return false;
  const base = normalizeHolderBinaryBase(candidate);
  if (CODEX_WRAPPER_RUNTIMES.has(base)) {
    return false;
  }
  if (CODEX_EXCLUDED_BINARY_NAMES.has(base) || base.startsWith("codex-app-link")) {
    return false;
  }
  if (
    CODEX_DIRECT_HOLDER_NAMES.has(base) ||
    base.startsWith("codex-") ||
    candidate.toLowerCase() === "openai codex"
  ) {
    return true;
  }
  return false;
}

/**
 * Pin PowerShell 5.1 built-in modules to prevent inherited PowerShell 7
 * `PSModulePath` entries from breaking CIM/WinRT cmdlets.
 */
export function buildWin32PowerShellEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const systemRoot = (
    baseEnv.SystemRoot ||
    baseEnv.SYSTEMROOT ||
    baseEnv.WINDIR ||
    "C:\\Windows"
  ).trim();
  const powershellHome = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0");
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (key.toLowerCase() === "psmodulepath") continue;
    env[key] = value;
  }
  env.PSModulePath = path.win32.join(powershellHome, "Modules");
  return env;
}

function defaultExecAsync(
  file: string,
  args: readonly string[],
  options: Win32ExecOptions,
): Promise<Win32ExecResult> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let maxBufferExceeded = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

    const clearKillEscalation = () => {
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = undefined;
      }
    };

    const finish = (res: Win32ExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      resolve(res);
    };

    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: options.windowsHide,
        ...(options.env ? { env: options.env } : {}),
      });
    } catch (err) {
      finish({
        status: null,
        error: err instanceof Error ? err : new Error(String(err)),
      });
      return;
    }

    const terminateChild = () => {
      try {
        child.kill();
      } catch {
        // Already exited
      }
      killEscalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited
        }
      }, 500);
      killEscalationTimer.unref();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateChild();
      finish({
        status: null,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        error: Object.assign(new Error(`Win32 probe timed out after ${options.timeout}ms`), {
          code: "ETIMEDOUT",
        }),
      });
    }, options.timeout);
    timeoutTimer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxBuffer) {
        maxBufferExceeded = true;
        terminateChild();
        finish({
          status: null,
          error: Object.assign(new Error("Win32 probe stdout maxBuffer exceeded"), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          }),
        });
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      if (stderrBytes < options.maxBuffer) {
        const remaining = options.maxBuffer - stderrBytes;
        stderrChunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
        stderrBytes += Math.min(chunk.length, remaining);
      }
    });

    child.once("exit", clearKillEscalation);

    child.once("error", (err) => {
      clearKillEscalation();
      finish({ status: null, error: err });
    });

    child.once("close", (code) => {
      clearKillEscalation();
      if (timedOut || maxBufferExceeded) return;
      finish({
        status: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });

    if (options.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin
      });
      child.stdin.end(options.input, "utf8");
    }
  });
}

export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function resolveWin32PowerShellBin(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (p: string) => boolean = existsSync,
): string {
  const root = (env.SystemRoot || env.SYSTEMROOT || env.WINDIR || "").trim();
  if (root) {
    const candidate = path.win32.join(
      root,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    if (fileExists(candidate)) return candidate;
  }
  return "powershell.exe";
}

function stripBomAndTrim(raw: string): string {
  return raw.replace(/^\uFEFF/, "").trim();
}

/**
 * Parse compact JSON emitted by the `Win32_Process` CIM probe.
 * Returns `{ ok: false, entries: [] }` if stdout is empty, malformed, or yields zero
 * valid processes (a live Windows host always has running processes).
 * Preserves `commandLineHidden: true` when `CommandLine` was null/empty (e.g., elevated
 * Administrator process invisible to an unelevated caller).
 */
export function parseWin32ProcessesJson(stdout: string): Win32ProbeStatus<Win32ProcessEntry> {
  const clean = stripBomAndTrim(stdout);
  if (!clean) return { ok: false, entries: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    return { ok: false, entries: [] };
  }

  const rawItems: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed]
      : [];

  if (rawItems.length === 0) {
    return { ok: false, entries: [] };
  }

  const byPid = new Map<number, Win32ProcessEntry>();
  for (const item of rawItems) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const pid = Number(obj.pid ?? obj.ProcessId);
    const ppid = Number(obj.ppid ?? obj.ParentProcessId);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ppid) || ppid < 0) {
      continue;
    }

    const rawName = obj.name ?? obj.Name;
    const name = typeof rawName === "string" && rawName.trim() ? rawName.trim() : undefined;
    const rawCommand = obj.command ?? obj.CommandLine;
    const hasExplicitCommand = typeof rawCommand === "string" && rawCommand.trim().length > 0;
    const command = hasExplicitCommand ? rawCommand.trim() : (name ?? "");
    if (!command) continue;

    const commandLineHidden =
      typeof obj.commandLineHidden === "boolean"
        ? obj.commandLineHidden
        : !hasExplicitCommand;

    const rawStart = obj.start ?? obj.CreationDate;
    const start = typeof rawStart === "string" && rawStart.trim() ? rawStart.trim() : undefined;

    byPid.set(pid, {
      pid,
      ppid,
      ...(start ? { start } : {}),
      ...(name ? { name } : {}),
      command,
      ...(commandLineHidden ? { commandLineHidden: true } : {}),
    });
  }

  const entries = [...byPid.values()];
  return { ok: entries.length > 0, entries };
}

/**
 * Snapshot running Windows processes (`pid`, `ppid`, `start`, `name`, `command`,
 * `commandLineHidden`) asynchronously via `Get-CimInstance Win32_Process`.
 * Coalesces concurrent calls (single-flight), omits `-WindowStyle Hidden`
 * (using `windowsHide: true` only), pins PowerShell 5.1 `PSModulePath`, and
 * never throws.
 */
export function snapshotWin32ProcessesWithStatus(
  options?: Win32ProcessProbeOptions,
): Promise<Win32ProbeStatus<Win32ProcessEntry>> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32" && !options?.exec) {
    return Promise.resolve({ ok: true, entries: [] });
  }

  const exec = options?.exec ?? defaultExecAsync;
  const timeout = Math.min(
    Math.max(500, options?.timeoutMs ?? WIN32_PROCESS_PROBE_TIMEOUT_MS),
    15_000,
  );
  const psBin = resolveWin32PowerShellBin(options?.env);
  const env = buildWin32PowerShellEnv(options?.env);
  const cacheKey = `${psBin}\0${env.PSModulePath ?? ""}`;

  let bucket = inFlightProcessSnapshots.get(exec);
  const existing = bucket?.get(cacheKey);
  if (existing) return existing;

  const encoded = encodePowerShellCommand(WIN32_PROCESS_SNAPSHOT_SCRIPT);
  const work = (async (): Promise<Win32ProbeStatus<Win32ProcessEntry>> => {
    try {
      const res = await exec(
        psBin,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          encoding: "utf8",
          timeout,
          maxBuffer: WIN32_MAX_BUFFER_BYTES,
          windowsHide: true,
          env,
        },
      );
      if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
        return { ok: false, entries: [] };
      }
      return parseWin32ProcessesJson(res.stdout);
    } catch {
      return { ok: false, entries: [] };
    }
  })().finally(() => {
    const currentBucket = inFlightProcessSnapshots.get(exec);
    if (currentBucket?.get(cacheKey) === work) {
      currentBucket.delete(cacheKey);
      if (currentBucket.size === 0) {
        inFlightProcessSnapshots.delete(exec);
      }
    }
  });

  if (!bucket) {
    bucket = new Map();
    inFlightProcessSnapshots.set(exec, bucket);
  }
  bucket.set(cacheKey, work);
  return work;
}

/**
 * Parse JSON output emitted by the Windows Restart Manager probe.
 * Fails closed (`ok: false`) if malformed or if the helper reported `ok: false`.
 */
export function parseWin32OpenFileHoldersJson(
  stdout: string,
): Win32ProbeStatus<Win32OpenFileHolder> {
  const clean = stripBomAndTrim(stdout);
  if (!clean) return { ok: false, entries: [] };

  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    return { ok: false, entries: [] };
  }

  let rawEntries: unknown[];
  if (Array.isArray(parsed)) {
    rawEntries = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as Record<string, unknown>;
    if (obj.ok === false) {
      return { ok: false, entries: [] };
    }
    if (obj.entries === null || obj.entries === undefined) {
      rawEntries = [];
    } else if (Array.isArray(obj.entries)) {
      rawEntries = obj.entries;
    } else if (typeof obj.entries === "object") {
      rawEntries = [obj.entries];
    } else {
      return { ok: false, entries: [] };
    }
  } else {
    return { ok: false, entries: [] };
  }

  const seen = new Set<string>();
  const entries: Win32OpenFileHolder[] = [];
  for (const item of rawEntries) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const pid = Number(obj.pid);
    const filePath = typeof obj.path === "string" ? obj.path.trim() : "";
    const command = typeof obj.command === "string" ? obj.command.trim() : "";
    if (!Number.isSafeInteger(pid) || pid <= 0 || !filePath) continue;

    const dedupeKey = `${pid}\0${filePath.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    entries.push({ pid, command, path: filePath });
  }

  return { ok: true, entries };
}

/**
 * Query same-user processes holding open handles to any of `filePaths`
 * asynchronously via the official Windows Restart Manager API (`rstrtmgr.dll`).
 *
 * Short-circuits with `{ ok: true, entries: [] }` when `filePaths` is empty,
 * coalesces concurrent probes for the same canonical path set (single-flight),
 * and fails closed (`ok: false`) on error or timeout.
 */
export function probeWin32OpenFileHoldersWithStatus(
  filePaths: readonly string[],
  options?: Win32OpenFileProbeOptions,
): Promise<Win32ProbeStatus<Win32OpenFileHolder>> {
  const uniqueByLower = new Map<string, string>();
  for (const raw of filePaths) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!uniqueByLower.has(key)) uniqueByLower.set(key, trimmed);
  }
  const uniquePaths = [...uniqueByLower.values()];
  if (uniquePaths.length === 0) {
    return Promise.resolve({ ok: true, entries: [] });
  }

  const platform = options?.platform ?? process.platform;
  if (platform !== "win32" && !options?.exec) {
    return Promise.resolve({ ok: true, entries: [] });
  }

  const exec = options?.exec ?? defaultExecAsync;
  const timeout = Math.min(
    Math.max(1000, options?.timeoutMs ?? WIN32_OPEN_FILE_PROBE_TIMEOUT_MS),
    20_000,
  );
  const psBin = resolveWin32PowerShellBin(options?.env);
  const env = buildWin32PowerShellEnv(options?.env);
  const canonicalPathsKey = [...uniqueByLower.keys()].sort().join("\0");
  const cacheKey = `${psBin}\0${env.PSModulePath ?? ""}\0${canonicalPathsKey}`;

  let bucket = inFlightOpenFileProbes.get(exec);
  const existing = bucket?.get(cacheKey);
  if (existing) return existing;

  const encoded = encodePowerShellCommand(WIN32_OPEN_FILE_PROBE_SCRIPT);
  const work = (async (): Promise<Win32ProbeStatus<Win32OpenFileHolder>> => {
    try {
      const res = await exec(
        psBin,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        {
          input: JSON.stringify(uniquePaths),
          encoding: "utf8",
          timeout,
          maxBuffer: WIN32_MAX_BUFFER_BYTES,
          windowsHide: true,
          env,
        },
      );
      if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
        return { ok: false, entries: [] };
      }
      return parseWin32OpenFileHoldersJson(res.stdout);
    } catch {
      return { ok: false, entries: [] };
    }
  })().finally(() => {
    const currentBucket = inFlightOpenFileProbes.get(exec);
    if (currentBucket?.get(cacheKey) === work) {
      currentBucket.delete(cacheKey);
      if (currentBucket.size === 0) {
        inFlightOpenFileProbes.delete(exec);
      }
    }
  });

  if (!bucket) {
    bucket = new Map();
    inFlightOpenFileProbes.set(exec, bucket);
  }
  bucket.set(cacheKey, work);
  return work;
}

export function collectCodexSessionRoots(codexHomeDir?: string): string[] {
  const roots = new Map<string, string>();
  const addCandidate = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const resolved = path.resolve(trimmed);
    let canonical = resolved;
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      // Directory may not exist on disk
    }
    const key = canonical.toLowerCase();
    if (!roots.has(key)) roots.set(key, canonical);
  };
  if (codexHomeDir?.trim()) {
    addCandidate(codexHomeDir);
    return [...roots.values()];
  }
  addCandidate(process.env.CODEX_HOME);
  addCandidate(path.join(os.homedir(), ".codex"));
  return [...roots.values()];
}

/**
 * Pure read-only directory scan locating Codex rollout `.jsonl` files under
 * `<codexHome>/sessions`.
 *
 * - When `nativeSessionId` is provided, returns all rollout files matching that ID.
 * - When omitted, returns the newest `maxFiles` rollout files modified within
 *   `maxAgeMs` (used by `session-reconciler` on Windows).
 */
export function scanCodexRolloutFiles(options?: FindCodexRolloutFilesOptions): Win32ProbeStatus<string> {
  const targetId = options?.nativeSessionId?.trim();
  const boundaryRe = targetId
    ? new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(targetId)}(?![A-Za-z0-9])`, "i")
    : null;
  const maxFiles = options?.maxFiles ?? DEFAULT_RECENT_ROLLOUT_MAX_FILES;
  const maxAgeMs = options?.maxAgeMs ?? DEFAULT_RECENT_ROLLOUT_MAX_AGE_MS;
  const nowMs = options?.nowMs ?? Date.now();
  const minMtimeMs = targetId ? 0 : nowMs - maxAgeMs;

  const seenPaths = new Set<string>();
  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];

  let complete = true;
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_ROLLOUT_WALK_DEPTH) {
      complete = false;
      return;
    }
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      // A fresh profile may have no sessions directory. Losing access to an
      // existing subtree, even after a partial match, cannot prove it is idle.
      if (depth !== 0 || (error as NodeJS.ErrnoException).code !== "ENOENT") complete = false;
      return;
    }
    for (const dirent of dirents) {
      if (dirent.isSymbolicLink()) {
        complete = false;
        continue;
      }
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(fullPath, depth + 1);
        continue;
      }
      if (!dirent.isFile() || !dirent.name.toLowerCase().endsWith(".jsonl")) continue;

      if (boundaryRe) {
        if (!boundaryRe.test(dirent.name)) continue;
      } else if (!ROLLOUT_UUID_FILENAME_RE.test(dirent.name)) {
        continue;
      }

      const dedupeKey = fullPath.toLowerCase();
      if (seenPaths.has(dedupeKey)) continue;
      seenPaths.add(dedupeKey);

      let mtimeMs = 0;
      if (!targetId) {
        try {
          mtimeMs = statSync(fullPath).mtimeMs;
        } catch {
          complete = false;
          continue;
        }
        if (mtimeMs < minMtimeMs) continue;
      }
      candidates.push({ filePath: fullPath, mtimeMs });
    }
  };

  for (const root of collectCodexSessionRoots(options?.codexHomeDir)) {
    walk(path.join(root, "sessions"), 0);
  }

  if (!targetId) {
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { ok: complete, entries: candidates.slice(0, maxFiles).map((c) => c.filePath) };
  }

  return { ok: complete, entries: candidates.map((c) => c.filePath) };
}

// Only use a complete scan to reconcile an owner. Admission checks below the
// daemon boundary must distinguish an incomplete scan from an empty result.
export function findCodexRolloutFiles(options?: FindCodexRolloutFilesOptions): string[] {
  const result = scanCodexRolloutFiles(options);
  return result.ok ? result.entries : [];
}
