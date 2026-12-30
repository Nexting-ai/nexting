import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hasOccupancyProbeFailure,
  isOccupancyProbeFailureNote,
} from "@nexting/managed-pty";
import {
  isCodexCliManagedDaemonCommand,
  probeCodexManagedDaemonThreadStatus,
  type CodexManagedDaemonThreadStatus,
} from "./codex-daemon-probe.js";
import { isProcessAlive } from "./endpoint.js";
import { loadReadOnlyClaudeSessions } from "./session-reconciler.js";
import {
  scanCodexRolloutFiles,
  isCodexRolloutHolderProcess,
  probeWin32OpenFileHoldersWithStatus,
  snapshotWin32ProcessesWithStatus,
  type Win32ExecFn,
} from "./win32-probes.js";

export { hasOccupancyProbeFailure, isOccupancyProbeFailureNote };

/**
 * Pure read-only session occupancy detector.
 *
 * Determines whether a native Agent session is currently held by a hosted PTY in
 * this daemon, held by an external CLI/app process, held by multiple live owners
 * concurrently, or idle on disk. Never kills processes and never writes external
 * configuration files.
 */

export type SessionOccupancyState =
  | "managed_here"
  | "idle_static"
  | "external_occupied"
  | "dual_conflict";

export interface OccupancyHolder {
  kind: "managed_pty" | "external_cli" | "external_app";
  pid?: number;
  ptyId?: string;
  command?: string;
  source: string;
}

export interface SessionOccupancyReport {
  engine: string;
  nativeSessionId: string;
  state: SessionOccupancyState;
  holders: OccupancyHolder[];
  checkedAt: number;
  notes?: string[];
}

export interface ManagedPtySnapshotForOccupancy {
  ptyId: string;
  pid?: number;
  state: "running" | "exited";
  metadata: {
    engine?: string;
    nativeSessionId?: string;
    resumeSpec?: { pid: number; argv: string[] };
  };
}

export interface ProcessCommandEntry {
  pid: number;
  ppid: number;
  name?: string;
  command: string;
  commandLineHidden?: boolean;
}

export interface OpenFileHolderEntry {
  pid: number;
  command: string;
  path: string;
}

export interface SessionOccupancyDeps {
  platform?: NodeJS.Platform;
  clock?: () => number;
  isAlive?: (pid: number) => boolean;
  loadClaudeSessions?: () => Array<{ pid: number; sessionId: string; cwd?: string }>;
  listProcesses?: () => ProcessCommandEntry[] | Promise<ProcessCommandEntry[]>;
  listCodexOpenFiles?: (
    nativeSessionId: string,
  ) => OpenFileHolderEntry[] | Promise<OpenFileHolderEntry[]>;
  probeCodexDaemonThread?: (
    nativeSessionId: string,
  ) => CodexManagedDaemonThreadStatus | Promise<CodexManagedDaemonThreadStatus>;
  codexHomeDir?: string;
  win32Exec?: Win32ExecFn;
}

const PROBE_TIMEOUT_MS = 2000;
const PROBE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_DESCENDANT_HOPS = 8;

const PS_COMMAND_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{4,128}$/;
const SIMPLE_ENGINE_NAME_RE = /^[a-z0-9._-]+$/;

const IGNORED_UTILITY_BINS = new Set<string>([
  "ps",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "ag",
  "ack",
  "awk",
  "gawk",
  "sed",
  "pgrep",
  "pkill",
  "lsof",
  "top",
  "htop",
  "watch",
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "echo",
  "printf",
]);

const TEST_RUNNER_BINS = new Set<string>([
  "vitest",
  "jest",
  "mocha",
  "ava",
  "tap",
  "pytest",
]);

const SCRIPT_RUNTIMES = new Set<string>([
  "node",
  "nodejs",
  "bun",
  "deno",
  "tsx",
  "ts-node",
  "python",
  "python3",
  "npx",
  "pnpx",
  "uv",
  "uvx",
]);

const RUNTIME_INLINE_FLAGS = new Set<string>([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-c",
  "--test",
]);

const RUNTIME_VALUE_FLAGS = new Set<string>([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--title",
  "--from",
  "--with",
  "--directory",
  "--project",
]);

const ENV_VALUE_FLAGS = new Set<string>(["-u", "-C"]);
const CMD_PRE_EXEC_FLAGS = new Set<string>(["/d", "/s", "/q"]);
const CMD_EXEC_FLAGS = new Set<string>(["/c", "/k"]);
const SHELL_METACHAR_RE = /[&|;><]/;
const WINDOWS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/\/|\\\\)/;
const WIN32_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const WIN32_PATH_TERMINATOR_RE = /\.(?:exe|cmd|bat|com|mjs|cjs|js|ts|py)$/i;

const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

interface EngineMatcher {
  exactNames: ReadonlySet<string>;
  prefixes: readonly string[];
  pathSegments: readonly string[];
}

const KNOWN_ENGINE_MATCHERS: Readonly<Record<string, EngineMatcher>> = Object.freeze({
  claude: {
    exactNames: new Set(["claude", "claude-code", "claude.js", "claude.mjs", "claude.cjs"]),
    prefixes: ["claude-"],
    pathSegments: ["/@anthropic-ai/claude-code/", "/claude-code/"],
  },
  codex: {
    exactNames: new Set(["codex", "codex.js", "codex.mjs", "codex.cjs"]),
    prefixes: ["codex-"],
    pathSegments: ["/@openai/codex/", "/codex/"],
  },
  pi: {
    exactNames: new Set(["pi", "pi-coding-agent", "pi.js", "pi.mjs", "pi.cjs"]),
    prefixes: ["pi-coding-agent"],
    pathSegments: ["/@mariozechner/pi-coding-agent/", "/pi-coding-agent/"],
  },
  kimi: {
    exactNames: new Set(["kimi", "kimi-cli", "kimi_cli", "kimi.py"]),
    prefixes: ["kimi-"],
    pathSegments: ["/kimi-cli/", "/kimi_cli/"],
  },
  opencode: {
    exactNames: new Set(["opencode", "opencode.js", "opencode.mjs", "opencode.cjs"]),
    prefixes: ["opencode-"],
    pathSegments: ["/opencode/"],
  },
  gemini: {
    exactNames: new Set(["gemini", "gemini-cli", "gemini.js", "gemini.mjs", "gemini.cjs"]),
    prefixes: ["gemini-"],
    pathSegments: ["/@google/gemini-cli/", "/gemini-cli/"],
  },
});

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

function tokenizeCommandLine(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: "\"" | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) {
        quote = null;
      }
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

  if (current.length > 0) {
    tokens.push(current);
  }

  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (
      !tok.startsWith("\"") &&
      !tok.startsWith("'") &&
      WIN32_DRIVE_PREFIX_RE.test(tok) &&
      !WIN32_PATH_TERMINATOR_RE.test(tok)
    ) {
      let end = -1;
      for (let j = i + 1; j < Math.min(tokens.length, i + 8); j++) {
        const next = tokens[j]!;
        if (next.startsWith("\"") || next.startsWith("'") || next.startsWith("-")) break;
        if (WIN32_PATH_TERMINATOR_RE.test(next)) {
          end = j;
          break;
        }
      }
      if (end !== -1) {
        out.push(tokens.slice(i, end + 1).join(" "));
        i = end;
        continue;
      }
    }
    out.push(tok);
  }
  return out;
}

function normalizeBinaryBase(rawToken: string): string {
  const clean = stripOuterQuotes(rawToken).replace(/\\/g, "/");
  const base = path.posix
    .basename(clean)
    .toLowerCase()
    .replace(/@[^/]+$/, "");
  return base.replace(/\.(?:exe|cmd|bat)$/i, "");
}

function matchesEngineTarget(engine: string, rawToken: string): boolean {
  const normalizedToken = stripOuterQuotes(rawToken).replace(/\\/g, "/");
  const lowerToken = normalizedToken.toLowerCase();
  const base = normalizeBinaryBase(normalizedToken);
  if (!base) return false;

  const matcher = KNOWN_ENGINE_MATCHERS[engine];
  if (matcher) {
    if (matcher.exactNames.has(base)) return true;
    for (const prefix of matcher.prefixes) {
      if (base.startsWith(prefix)) return true;
    }
    for (const segment of matcher.pathSegments) {
      if (lowerToken.includes(segment)) return true;
    }
    return false;
  }

  if (!SIMPLE_ENGINE_NAME_RE.test(engine)) return false;
  return (
    base === engine ||
    base === `${engine}.js` ||
    base === `${engine}.mjs` ||
    base === `${engine}.cjs` ||
    base === `${engine}.py`
  );
}

function matchesSessionArgToken(rawArg: string, nativeSessionId: string): boolean {
  const unquoted = stripOuterQuotes(rawArg);
  if (unquoted === nativeSessionId) {
    return true;
  }

  const eqIdx = rawArg.indexOf("=");
  if (eqIdx > 0) {
    const rhs = stripOuterQuotes(rawArg.slice(eqIdx + 1));
    if (rhs === nativeSessionId) {
      return true;
    }
  }

  if (unquoted !== rawArg) {
    const innerEqIdx = unquoted.indexOf("=");
    if (innerEqIdx > 0) {
      const rhs = stripOuterQuotes(unquoted.slice(innerEqIdx + 1));
      if (rhs === nativeSessionId) {
        return true;
      }
    }
  }

  return false;
}

function isTestRunnerTarget(rawToken: string): boolean {
  const tok = stripOuterQuotes(rawToken);
  if (!tok) return false;
  if (tok === "test") return true;
  if (TEST_FILE_RE.test(tok)) return true;
  const base = normalizeBinaryBase(tok);
  return TEST_RUNNER_BINS.has(base);
}

/**
 * Resolve the invoked target CLI token index and argument start index, unwrapping
 * benign launchers such as `env`, Windows `cmd`/`cmd.exe` shim wrappers, `node`,
 * `bun`, `python3`, `npx`, and `uv run`.
 * Returns `null` for ignored utilities, test runners, inline eval commands, or
 * shell-chained/redirected `cmd` invocations.
 */
function resolveInvokedTarget(
  initialTokens: readonly string[],
): { tokens: readonly string[]; targetIndex: number; argStartIndex: number } | null {
  if (initialTokens.length === 0) return null;

  let tokens: readonly string[] = initialTokens;
  let idx = 0;
  let cmdUnwraps = 0;

  while (idx < tokens.length) {
    const leadingBase = normalizeBinaryBase(tokens[idx]!);

    // Unwrap leading `env` invocations (`env FOO=1 -u BAR claude ...`).
    if (leadingBase === "env") {
      idx += 1;
      while (idx < tokens.length) {
        const tok = stripOuterQuotes(tokens[idx]!);
        if (tok === "--") {
          idx += 1;
          break;
        }
        if (ENV_VALUE_FLAGS.has(tok)) {
          idx += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          idx += 1;
          continue;
        }
        if (tok.includes("=") && !tok.startsWith("/") && !tok.startsWith(".")) {
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }

    // Safely unwrap Windows `cmd` / `cmd.exe` shim wrappers (`/d`, `/s`, `/q`, `/c`, `/k`)
    // only when no shell chaining or redirection metacharacters appear in remaining tokens.
    if (leadingBase === "cmd") {
      if (cmdUnwraps >= 2) return null;
      let scan = idx + 1;
      let hasExecFlag = false;
      while (scan < tokens.length) {
        const lower = stripOuterQuotes(tokens[scan]!).toLowerCase();
        if (CMD_PRE_EXEC_FLAGS.has(lower)) {
          scan += 1;
          continue;
        }
        if (CMD_EXEC_FLAGS.has(lower)) {
          hasExecFlag = true;
          scan += 1;
          break;
        }
        break;
      }
      if (!hasExecFlag || scan >= tokens.length) {
        return null;
      }
      const remaining = tokens.slice(scan);
      if (remaining.some((tok) => SHELL_METACHAR_RE.test(tok))) {
        return null;
      }
      if (remaining.length === 1) {
        const single = remaining[0]!;
        const unwrapped = stripOuterQuotes(single);
        if (unwrapped !== single && /\s/.test(unwrapped)) {
          tokens = tokenizeCommandLine(unwrapped);
        } else {
          tokens = remaining;
        }
      } else if (
        remaining[0]!.startsWith("\"\"") &&
        remaining[remaining.length - 1]!.endsWith("\"")
      ) {
        const joined = remaining.join(" ");
        tokens = tokenizeCommandLine(joined.slice(1, -1));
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

  const base = normalizeBinaryBase(tokens[idx]!);
  if (!base || IGNORED_UTILITY_BINS.has(base) || TEST_RUNNER_BINS.has(base)) {
    return null;
  }

  if (!SCRIPT_RUNTIMES.has(base)) {
    return { tokens, targetIndex: idx, argStartIndex: idx + 1 };
  }

  // Unwrap script runtime flags to locate the actual CLI script / module / package.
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
    if (RUNTIME_INLINE_FLAGS.has(tok)) {
      return null;
    }
    if ((base === "python" || base === "python3") && tok === "-m") {
      if (scan + 1 < tokens.length) {
        const modTok = tokens[scan + 1]!;
        if (isTestRunnerTarget(modTok)) return null;
        return { tokens, targetIndex: scan + 1, argStartIndex: scan + 2 };
      }
      return null;
    }
    if ((base === "bun" || base === "uv" || base === "deno") && tok === "run") {
      scan += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      if (tok.includes("=")) {
        scan += 1;
      } else if (RUNTIME_VALUE_FLAGS.has(tok)) {
        scan += 2;
      } else {
        scan += 1;
      }
      continue;
    }
    if (isTestRunnerTarget(tok)) {
      return null;
    }
    return { tokens, targetIndex: scan, argStartIndex: scan + 1 };
  }

  if (scan < tokens.length) {
    const targetTok = tokens[scan]!;
    if (isTestRunnerTarget(targetTok)) return null;
    return { tokens, targetIndex: scan, argStartIndex: scan + 1 };
  }
  return null;
}

/**
 * Parse output of `ps -axo pid=,ppid=,command=` (POSIX / macOS / Linux).
 */
export function parsePosixProcessCommands(stdout: string): ProcessCommandEntry[] {
  const entries: ProcessCommandEntry[] = [];
  if (!stdout) return entries;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = PS_COMMAND_LINE_RE.exec(rawLine);
    if (!match) continue;

    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const command = match[3]?.trim() ?? "";

    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0 ||
      !command
    ) {
      continue;
    }

    entries.push({ pid, ppid, command });
  }

  return entries;
}

function resolvePosixBinary(name: "ps" | "lsof", platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    const abs = name === "lsof" ? "/usr/sbin/lsof" : "/bin/ps";
    if (existsSync(abs)) return abs;
  }
  return name;
}

function snapshotPosixProcessCommandsWithStatus(
  platform: NodeJS.Platform = process.platform,
  timeoutMs = PROBE_TIMEOUT_MS,
): { ok: boolean; entries: ProcessCommandEntry[] } {
  if (platform === "win32") return { ok: true, entries: [] };

  try {
    const res = spawnSync(resolvePosixBinary("ps", platform), ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      timeout: Math.min(Math.max(100, timeoutMs), PROBE_TIMEOUT_MS),
      maxBuffer: PROBE_MAX_BUFFER_BYTES,
      env: { ...process.env, LC_ALL: "C" },
    });

    if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
      return { ok: false, entries: [] };
    }

    return { ok: true, entries: parsePosixProcessCommands(res.stdout) };
  } catch {
    return { ok: false, entries: [] };
  }
}

/**
 * Capture a point-in-time POSIX process table (`pid`, `ppid`, full `command`).
 * Best-effort, bounded timeout (<= 2000ms), never throws.
 */
export function snapshotPosixProcessCommands(
  platform: NodeJS.Platform = process.platform,
  timeoutMs = PROBE_TIMEOUT_MS,
): ProcessCommandEntry[] {
  return snapshotPosixProcessCommandsWithStatus(platform, timeoutMs).entries;
}

function normalizeSlashPath(rawPath: string): string {
  const slashed = rawPath.replace(/\\/g, "/");
  if (slashed.startsWith("//?/UNC/")) {
    return `//${slashed.slice("//?/UNC/".length)}`;
  }
  if (slashed.startsWith("//?/")) {
    return slashed.slice("//?/".length);
  }
  return slashed;
}

function collectCodexHomeRoots(codexHomeDir?: string): string[] {
  const roots = new Set<string>();
  const addCandidate = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const isWinDir = WINDOWS_PATH_RE.test(trimmed);
    const resolved = isWinDir ? path.win32.resolve(trimmed) : path.resolve(trimmed);
    const normResolved = normalizeSlashPath(resolved).replace(/\/+$/, "");
    if (normResolved) roots.add(normResolved);
    try {
      const real = realpathSync.native(resolved);
      const normReal = normalizeSlashPath(real).replace(/\/+$/, "");
      if (normReal) roots.add(normReal);
    } catch {
      // Directory may not exist on disk (e.g. synthetic test paths)
    }
  };
  addCandidate(codexHomeDir);
  addCandidate(process.env.CODEX_HOME);
  addCandidate(path.join(os.homedir(), ".codex"));
  return [...roots];
}

function isCodexRolloutPathForSession(
  filePath: string,
  nativeSessionId: string,
  codexHomeRoots: readonly string[],
): boolean {
  if (!filePath || !filePath.toLowerCase().endsWith(".jsonl")) return false;

  const normalizedPath = normalizeSlashPath(filePath);
  const isWinPath = WINDOWS_PATH_RE.test(normalizedPath);
  const pathLower = normalizedPath.toLowerCase();

  let insideCodexDir = isWinPath
    ? pathLower.includes("/.codex/")
    : normalizedPath.includes("/.codex/");

  if (!insideCodexDir) {
    for (const root of codexHomeRoots) {
      const compareCaseInsensitive = isWinPath || WINDOWS_PATH_RE.test(root);
      const lhs = compareCaseInsensitive ? pathLower : normalizedPath;
      const rhs = compareCaseInsensitive ? root.toLowerCase() : root;
      if (lhs.startsWith(`${rhs}/`)) {
        insideCodexDir = true;
        break;
      }
    }
  }

  if (!insideCodexDir) return false;

  const boundaryRe = new RegExp(
    `(?<![A-Za-z0-9])${escapeRegExp(nativeSessionId)}(?![A-Za-z0-9])`,
    isWinPath ? "i" : "",
  );
  return boundaryRe.test(normalizedPath);
}

/**
 * Parse machine-readable `lsof -nP -F pcn` output and filter for Codex rollout `.jsonl`
 * files belonging to `nativeSessionId`.
 */
export function parseLsofCodexRolloutHolders(
  stdout: string,
  nativeSessionId: string,
  codexHomeDir?: string,
): OpenFileHolderEntry[] {
  if (!stdout || !SAFE_SESSION_ID_RE.test(nativeSessionId)) return [];

  const codexHomeRoots = collectCodexHomeRoots(codexHomeDir);
  const results: OpenFileHolderEntry[] = [];
  const seen = new Set<string>();
  let currentPid: number | null = null;
  let currentCommand = "";

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 2) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);

    if (tag === "p") {
      const parsed = Number(value);
      currentPid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
      currentCommand = "";
      continue;
    }

    if (tag === "c") {
      currentCommand = value;
      continue;
    }

    if (tag === "n" && currentPid !== null) {
      if (!isCodexRolloutPathForSession(value, nativeSessionId, codexHomeRoots)) {
        continue;
      }
      const dedupePath = WINDOWS_PATH_RE.test(value) ? value.toLowerCase() : value;
      const dedupeKey = `${currentPid}\0${dedupePath}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      results.push({
        pid: currentPid,
        command: currentCommand,
        path: value,
      });
    }
  }

  return results;
}

async function probeCodexOpenRolloutHoldersWithStatus(
  nativeSessionId: string,
  codexHomeDir?: string,
  platform: NodeJS.Platform = process.platform,
  timeoutMs?: number,
  win32Exec?: Win32ExecFn,
): Promise<{ ok: boolean; entries: OpenFileHolderEntry[] }> {
  const trimmedId = nativeSessionId.trim();
  if (!SAFE_SESSION_ID_RE.test(trimmedId)) return { ok: true, entries: [] };

  if (platform === "win32") {
    const scan = scanCodexRolloutFiles({
      nativeSessionId: trimmedId,
      codexHomeDir,
    });
    if (!scan.ok) return { ok: false, entries: [] };
    const files = scan.entries;
    if (files.length === 0) {
      return { ok: true, entries: [] };
    }
    const win32Probe = await probeWin32OpenFileHoldersWithStatus(files, {
      platform: "win32",
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(win32Exec ? { exec: win32Exec } : {}),
    });
    if (!win32Probe.ok) {
      return { ok: false, entries: [] };
    }
    return {
      ok: true,
      entries: win32Probe.entries,
    };
  }

  const posixTimeoutMs = timeoutMs ?? PROBE_TIMEOUT_MS;
  try {
    const res = spawnSync(
      resolvePosixBinary("lsof", platform),
      ["-nP", "-F", "pcn", "-c", "codex", "-c", "ChatGPT", "-c", "Codex"],
      {
        encoding: "utf8",
        timeout: Math.min(Math.max(100, posixTimeoutMs), PROBE_TIMEOUT_MS),
        maxBuffer: PROBE_MAX_BUFFER_BYTES,
        env: { ...process.env, LC_ALL: "C" },
      },
    );

    // Note: lsof exits with status 1 when no matching processes exist; only treat
    // spawn errors or unexpected exit status (> 1 / null) as probe failure.
    if (res.error || (res.status !== 0 && res.status !== 1)) {
      return { ok: false, entries: [] };
    }
    if (typeof res.stdout !== "string" || !res.stdout) {
      return { ok: true, entries: [] };
    }

    return {
      ok: true,
      entries: parseLsofCodexRolloutHolders(res.stdout, trimmedId, codexHomeDir),
    };
  } catch {
    return { ok: false, entries: [] };
  }
}

/**
 * Surgical, read-only probe for open Codex rollout `.jsonl` handles held by
 * `codex`, `ChatGPT`, or `Codex` processes (`lsof` on POSIX, Restart Manager on
 * Windows). Bounded timeout, never throws.
 */
export async function probeCodexOpenRolloutHolders(
  nativeSessionId: string,
  codexHomeDir?: string,
  platform: NodeJS.Platform = process.platform,
  timeoutMs?: number,
): Promise<OpenFileHolderEntry[]> {
  const res = await probeCodexOpenRolloutHoldersWithStatus(
    nativeSessionId,
    codexHomeDir,
    platform,
    timeoutMs,
  );
  return res.entries;
}

/**
 * Build a cycle-safe ancestor walker (up to 8 hops) over a process snapshot.
 * Returns `true` when `pid` has a parent chain reaching any PID in `ancestorPids`.
 */
export function buildDescendantChecker(
  processes: readonly ProcessCommandEntry[],
): (pid: number, ancestorPids: ReadonlySet<number>) => boolean {
  const parentByPid = new Map<number, number>();
  for (const proc of processes) {
    if (
      Number.isSafeInteger(proc.pid) &&
      proc.pid > 0 &&
      Number.isSafeInteger(proc.ppid) &&
      proc.ppid >= 0
    ) {
      parentByPid.set(proc.pid, proc.ppid);
    }
  }

  return (pid: number, ancestorPids: ReadonlySet<number>): boolean => {
    if (ancestorPids.size === 0 || !Number.isSafeInteger(pid) || pid <= 0) {
      return false;
    }

    const visited = new Set<number>([pid]);
    let current: number | undefined = pid;

    for (let hop = 0; hop < MAX_DESCENDANT_HOPS; hop++) {
      const parent = parentByPid.get(current);
      if (parent === undefined || parent <= 0) {
        return false;
      }
      if (ancestorPids.has(parent)) {
        return true;
      }
      if (visited.has(parent)) {
        return false;
      }
      visited.add(parent);
      current = parent;
    }

    return false;
  };
}

/**
 * Verify that `command` belongs to the target Agent CLI binary (excluding `ps`, `grep`,
 * test runners, and unrelated binaries) AND carries `nativeSessionId` as a standalone
 * argument token (delimited by whitespace, `=`, or quotes).
 */
export function matchesExternalCliCommand(
  engine: string,
  command: string,
  nativeSessionId: string,
): boolean {
  const normalizedEngine = engine.trim().toLowerCase();
  const trimmedSessionId = nativeSessionId.trim();
  const trimmedCommand = command.trim();

  if (
    !normalizedEngine ||
    normalizedEngine === "shell" ||
    !trimmedSessionId ||
    !trimmedCommand
  ) {
    return false;
  }

  const tokens = tokenizeCommandLine(trimmedCommand);
  const resolved = resolveInvokedTarget(tokens);
  if (!resolved) return false;

  const targetToken = resolved.tokens[resolved.targetIndex];
  if (!targetToken || !matchesEngineTarget(normalizedEngine, targetToken)) {
    return false;
  }

  for (let i = resolved.argStartIndex; i < resolved.tokens.length; i++) {
    if (matchesSessionArgToken(resolved.tokens[i]!, trimmedSessionId)) {
      return true;
    }
  }

  return false;
}

function classifyCodexHolderKind(
  lsofCommand: string,
  fullCommand?: string,
): "external_app" | "external_cli" {
  const candidates = [lsofCommand, fullCommand].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );

  for (const candidate of candidates) {
    const trimmed = stripOuterQuotes(candidate.trim());
    if (
      /chatgpt/i.test(trimmed) ||
      /codex\.app/i.test(trimmed) ||
      /\bapp-server(?:-daemon)?\b/i.test(trimmed) ||
      /^Codex(?:\b|$)/.test(trimmed)
    ) {
      return "external_app";
    }
  }

  return "external_cli";
}

function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

async function safeCallAsync<T>(fn: () => T | Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

export async function probeSessionOccupancy(opts: {
  engine: string;
  nativeSessionId: string;
  managedPtys: readonly ManagedPtySnapshotForOccupancy[];
  deps?: SessionOccupancyDeps;
}): Promise<SessionOccupancyReport> {
  const deps = opts.deps;
  const platform = deps?.platform ?? process.platform;
  const clock = deps?.clock ?? (() => Date.now());
  const isAlive = deps?.isAlive ?? isProcessAlive;

  const engine = opts.engine.trim();
  const normalizedEngine = engine.toLowerCase();
  const nativeSessionId = opts.nativeSessionId.trim();
  const checkedAt = clock();
  const notes: string[] = [];

  if (!nativeSessionId) {
    notes.push("empty_native_session_id");
    return {
      engine,
      nativeSessionId,
      state: "idle_static",
      holders: [],
      checkedAt,
      notes,
    };
  }

  const managedHoldersByPtyId = new Map<string, OccupancyHolder>();
  const managedRootToPty = new Map<number, ManagedPtySnapshotForOccupancy>();

  for (const pty of opts.managedPtys) {
    if (pty.state !== "running") continue;

    if (typeof pty.pid === "number" && Number.isSafeInteger(pty.pid) && pty.pid > 0) {
      managedRootToPty.set(pty.pid, pty);
    }
    const resumePid = pty.metadata.resumeSpec?.pid;
    if (typeof resumePid === "number" && Number.isSafeInteger(resumePid) && resumePid > 0) {
      managedRootToPty.set(resumePid, pty);
    }

    const ptyEngine = pty.metadata.engine?.trim().toLowerCase();
    if (ptyEngine && normalizedEngine && ptyEngine !== normalizedEngine) {
      continue;
    }

    const directMatch = pty.metadata.nativeSessionId === nativeSessionId;
    const resumeArgv = pty.metadata.resumeSpec?.argv;
    const resumeArgvMatch =
      Array.isArray(resumeArgv) &&
      resumeArgv.some((arg) => typeof arg === "string" && matchesSessionArgToken(arg, nativeSessionId));

    if (!directMatch && !resumeArgvMatch) {
      continue;
    }

    const command =
      Array.isArray(resumeArgv) && resumeArgv.length > 0 ? resumeArgv.join(" ") : undefined;
    managedHoldersByPtyId.set(pty.ptyId, {
      kind: "managed_pty",
      ptyId: pty.ptyId,
      ...(pty.pid !== undefined ? { pid: pty.pid } : {}),
      ...(command ? { command } : {}),
      source: directMatch ? "managed_pty_metadata" : "managed_pty_resume_spec",
    });
  }

  const externalByPid = new Map<number, OccupancyHolder>();

  if (normalizedEngine && normalizedEngine !== "shell") {
    const processesPromise: Promise<{
      entries: ProcessCommandEntry[];
      failedNote?: string;
    }> = deps?.listProcesses
      ? safeCallAsync(() => deps.listProcesses!(), []).then((entries) => ({ entries }))
      : platform === "win32"
        ? snapshotWin32ProcessesWithStatus({
            platform: "win32",
            ...(deps?.win32Exec ? { exec: deps.win32Exec } : {}),
          }).then((res) => ({
            entries: res.entries,
            ...(!res.ok ? { failedNote: "win32_process_probe_failed" } : {}),
          }))
        : Promise.resolve(snapshotPosixProcessCommandsWithStatus(platform)).then((res) => ({
            entries: res.entries,
            ...(!res.ok ? { failedNote: "ps_probe_failed" } : {}),
          }));

    const openFilesPromise: Promise<{
      entries: OpenFileHolderEntry[];
      failedNote?: string;
    }> =
      normalizedEngine === "codex"
        ? deps?.listCodexOpenFiles
          ? safeCallAsync(() => deps.listCodexOpenFiles!(nativeSessionId), []).then((entries) => ({
              entries,
            }))
          : probeCodexOpenRolloutHoldersWithStatus(
              nativeSessionId,
              deps?.codexHomeDir,
              platform,
              undefined,
              deps?.win32Exec,
            ).then((res) => ({
              entries: res.entries,
              ...(!res.ok
                ? {
                    failedNote:
                      platform === "win32" ? "win32_open_file_probe_failed" : "lsof_probe_failed",
                  }
                : {}),
            }))
        : Promise.resolve({ entries: [] });

    const [procProbe, openFileProbe] = await Promise.all([processesPromise, openFilesPromise]);
    const processes = procProbe.entries;
    if (procProbe.failedNote) {
      notes.push(procProbe.failedNote);
    }

    const parentByPid = new Map<number, number>();
    const procByPid = new Map<number, ProcessCommandEntry>();
    for (const proc of processes) {
      procByPid.set(proc.pid, proc);
      if (
        Number.isSafeInteger(proc.pid) &&
        proc.pid > 0 &&
        Number.isSafeInteger(proc.ppid) &&
        proc.ppid >= 0
      ) {
        parentByPid.set(proc.pid, proc.ppid);
      }
    }

    const findOwningManagedPty = (pid: number): ManagedPtySnapshotForOccupancy | null => {
      if (managedRootToPty.size === 0 || !Number.isSafeInteger(pid) || pid <= 0) {
        return null;
      }
      const direct = managedRootToPty.get(pid);
      if (direct) return direct;
      const visited = new Set<number>([pid]);
      let current: number | undefined = pid;
      for (let hop = 0; hop < MAX_DESCENDANT_HOPS; hop++) {
        const parent = parentByPid.get(current);
        if (parent === undefined || parent <= 0) return null;
        const owner = managedRootToPty.get(parent);
        if (owner) return owner;
        if (visited.has(parent)) return null;
        visited.add(parent);
        current = parent;
      }
      return null;
    };

    const isCompatibleManagedOwner = (owner: ManagedPtySnapshotForOccupancy): boolean => {
      const ptyEngine = owner.metadata.engine?.trim().toLowerCase();
      const ownerSessionId = owner.metadata.nativeSessionId?.trim();
      const engineMatches = !ptyEngine || !normalizedEngine || ptyEngine === normalizedEngine;
      const sessionCompatible = !ownerSessionId || ownerSessionId === nativeSessionId;
      return engineMatches && sessionCompatible;
    };

    const attributeManagedDescendant = (
      owner: ManagedPtySnapshotForOccupancy,
      pid: number,
      command?: string,
    ): void => {
      if (managedHoldersByPtyId.has(owner.ptyId)) return;
      if (!isCompatibleManagedOwner(owner)) return;
      if (!safeCall(() => isAlive(pid), false)) return;
      managedHoldersByPtyId.set(owner.ptyId, {
        kind: "managed_pty",
        ptyId: owner.ptyId,
        ...(owner.pid !== undefined ? { pid: owner.pid } : { pid }),
        ...(command ? { command } : {}),
        source: "managed_pty_descendant",
      });
    };

    const classifyLivePid = (pid: number, command?: string): boolean => {
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      const owner = findOwningManagedPty(pid);
      if (owner && isCompatibleManagedOwner(owner)) {
        // Only treat the PID as owned by this managed PTY when its engine matches
        // (or is unspecified) AND it is not already bound to a different nativeSessionId.
        // If a user manually ran `claude`/`codex` inside a plain `shell` managed PTY, or
        // a nested child holds a different session ID under another agent PTY, classify
        // that child as external so we never misattribute it or drop it into idle_static!
        attributeManagedDescendant(owner, pid, command);
        return false;
      }
      return safeCall(() => isAlive(pid), false);
    };

    // 1. Read-only Claude session files (`~/.claude/sessions/<pid>.json`)
    if (normalizedEngine === "claude") {
      const claudeSessions = safeCall(
        () =>
          deps?.loadClaudeSessions
            ? deps.loadClaudeSessions()
            : loadReadOnlyClaudeSessions(undefined, isAlive),
        [],
      );
      for (const rec of claudeSessions) {
        if (rec.sessionId !== nativeSessionId) continue;
        const cmd = procByPid.get(rec.pid)?.command;
        if (!classifyLivePid(rec.pid, cmd)) continue;
        if (externalByPid.has(rec.pid)) continue;

        externalByPid.set(rec.pid, {
          kind: "external_cli",
          pid: rec.pid,
          ...(cmd ? { command: cmd } : {}),
          source: "claude_session_file",
        });
      }
    }

    // 2. Read-only Codex open rollout file descriptors (`lsof` on POSIX, Restart Manager on Windows)
    if (normalizedEngine === "codex") {
      if (openFileProbe.failedNote) {
        notes.push(openFileProbe.failedNote);
      }
      let cachedDaemonStatus: Promise<CodexManagedDaemonThreadStatus> | null = null;
      const getDaemonStatus = (): Promise<CodexManagedDaemonThreadStatus> => {
        if (!cachedDaemonStatus) {
          cachedDaemonStatus = safeCallAsync(
            () =>
              deps?.probeCodexDaemonThread
                ? deps.probeCodexDaemonThread(nativeSessionId)
                : probeCodexManagedDaemonThreadStatus(nativeSessionId, {
                    codexHomeDir: deps?.codexHomeDir,
                    platform,
                  }),
            "unknown",
          );
        }
        return cachedDaemonStatus;
      };

      for (const entry of openFileProbe.entries) {
        const proc = procByPid.get(entry.pid);
        const fullCmd = proc?.command;
        if (
          platform === "win32" &&
          !isCodexRolloutHolderProcess(entry.command, fullCmd, proc?.name)
        ) {
          continue;
        }
        const command = fullCmd || entry.command || undefined;
        if (!classifyLivePid(entry.pid, command)) continue;
        if (externalByPid.has(entry.pid)) continue;

        // Codex CLI 0.180+ runs a shared CLI background daemon (`codex app-server ... --managed-daemon`)
        // that caches rollout FDs for ~60s after a TUI disconnects AND holds the FD during our own
        // managed PTY's active turns. Query read-only `thread/read` status so idle cache or our own
        // active managed PTY turn is not misclassified as an external occupant, while still failing
        // closed when an external turn is active or status cannot be confirmed.
        if (isCodexCliManagedDaemonCommand(command)) {
          const daemonStatus = await getDaemonStatus();
          if (daemonStatus === "idle" || daemonStatus === "notLoaded") {
            continue;
          }
          if (daemonStatus === "active" && managedHoldersByPtyId.size > 0) {
            continue;
          }
        }

        const kind = classifyCodexHolderKind(entry.command, fullCmd);
        externalByPid.set(entry.pid, {
          kind,
          pid: entry.pid,
          ...(command ? { command } : {}),
          source: "codex_open_fd",
        });
      }
    }

    // 3. Process argv scan across supported CLI engines (+ elevated hidden-cmdline check)
    let sawHiddenTargetCmdline = false;
    for (const proc of processes) {
      if (externalByPid.has(proc.pid)) continue;
      if (matchesExternalCliCommand(normalizedEngine, proc.command, nativeSessionId)) {
        if (!classifyLivePid(proc.pid, proc.command)) continue;
        externalByPid.set(proc.pid, {
          kind: "external_cli",
          pid: proc.pid,
          command: proc.command,
          source: "process_argv",
        });
        continue;
      }
      if (proc.commandLineHidden === true) {
        const targetCandidate = proc.name || proc.command;
        const owner = findOwningManagedPty(proc.pid);
        if (
          targetCandidate &&
          matchesEngineTarget(normalizedEngine, targetCandidate) &&
          !(owner && isCompatibleManagedOwner(owner)) &&
          safeCall(() => isAlive(proc.pid), false)
        ) {
          sawHiddenTargetCmdline = true;
        }
      }
    }
    if (sawHiddenTargetCmdline) {
      notes.push("win32_elevated_target_cmdline_hidden");
    }
  }

  const managedHolders = [...managedHoldersByPtyId.values()];
  const externalHolders = [...externalByPid.values()];
  const holders: OccupancyHolder[] = [...managedHolders, ...externalHolders];

  let state: SessionOccupancyState;
  if (
    (managedHolders.length > 0 && externalHolders.length > 0) ||
    managedHolders.length > 1 ||
    externalHolders.length > 1
  ) {
    state = "dual_conflict";
  } else if (managedHolders.length === 1) {
    state = "managed_here";
  } else if (externalHolders.length === 1) {
    state = "external_occupied";
  } else {
    state = "idle_static";
  }

  return {
    engine,
    nativeSessionId,
    state,
    holders,
    checkedAt,
    ...(notes.length > 0 ? { notes } : {}),
  };
}
