import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isManagedCliEngine,
  isNonInteractiveCliArgv,
  MANAGED_CLI_ENGINES,
  MANAGED_ENGINE_PROFILES,
  resolveManagedCliEngineByBinary,
  type ManagedCliEngine,
  type ManagedEngineResumeSpec,
  type ObservedAgentSession,
  type OscResumeSpec,
  type PtySummary,
} from "@nexting/managed-pty";
import type { ManagedPtyManager } from "@nexting/managed-pty/host";
import { isCodexCliManagedDaemonCommand } from "./codex-daemon-probe.js";
import { isProcessAlive } from "./endpoint.js";
import {
  findCodexRolloutFiles,
  isCodexRolloutHolderProcess,
  isCodexWrapperRuntimeName,
  probeWin32OpenFileHoldersWithStatus,
  scanCodexRolloutFiles,
  snapshotWin32ProcessesWithStatus,
  type Win32ExecFn,
  type Win32ProcessEntry,
} from "./win32-probes.js";

/**
 * Read-only, zero-global-hook live session identity reconciler.
 *
 * Inspects `~/.claude/sessions/<pid>.json` (never writes any external Agent
 * config or installs hooks) and matches descendant PIDs under each hosted PTY,
 * keeping `ptyId <-> nativeSessionId` accurate across in-TUI `/resume` or `/clear`.
 */

const MAX_ANCESTOR_HOPS = 6;

export interface LiveSessionRecord {
  pid: number;
  sessionId: string;
  cwd?: string;
}

const CODEX_ROLLOUT_LSOF_LINE_RE =
  /^n.*[\\/]rollout-[^\\/]*-([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\.jsonl$/i;
const CODEX_ROLLOUT_PATH_RE =
  /(?:^|[\\/])rollout-[^\\/]*-([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\.jsonl$/i;
const CODEX_UUID_RE =
  MANAGED_ENGINE_PROFILES.codex.resume.kind === "subcommand" &&
  MANAGED_ENGINE_PROFILES.codex.resume.idPattern
    ? MANAGED_ENGINE_PROFILES.codex.resume.idPattern
    : /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const EXIT_FOOTER_HEADER_RE =
  /^(?:To reconnect, run:|To continue this session, run:|Resume this session with:|To resume this session, run:)\s*$/i;
const CODEX_EXIT_FOOTER_HEADER_RE = /^(?:To reconnect, run:|To continue this session, run:)\s*$/i;
const EXIT_FOOTER_TAIL_LINES = 12;
const SAFE_RESUME_SESSION_ID_RE = /^[A-Za-z0-9._:@/-]{1,256}$/;
const RESUME_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

export interface LoadCodexSessionsOptions {
  codexHomeDir?: string;
  maxFiles?: number;
  maxAgeMs?: number;
  nowMs?: number;
  win32Exec?: Win32ExecFn;
  processes?: readonly Win32ProcessEntry[];
}

export interface CreateParentPidLookupOptions {
  win32Exec?: Win32ExecFn;
  timeoutMs?: number;
  processes?: readonly Win32ProcessEntry[];
}

export function extractCodexSessionIdFromPath(filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  const match = CODEX_ROLLOUT_PATH_RE.exec(trimmed);
  return match ? match[1]! : null;
}

// Codex chooses the thread UUID after launch. Match an open rollout on the
// exact process tree, never the newest file in a shared working directory.
export function codexOpenSessions(output: string): LiveSessionRecord[] {
  const records: LiveSessionRecord[] = [];
  let pid = 0;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    const match = CODEX_ROLLOUT_LSOF_LINE_RE.exec(line);
    if (pid > 0 && match) records.push({ pid, sessionId: match[1]! });
  }
  return records;
}

export async function loadCodexSessions(
  platform: NodeJS.Platform = process.platform,
  options?: LoadCodexSessionsOptions,
): Promise<LiveSessionRecord[]> {
  if (platform === "win32") {
    const files = findCodexRolloutFiles({
      codexHomeDir: options?.codexHomeDir,
      maxFiles: options?.maxFiles ?? 32,
      maxAgeMs: options?.maxAgeMs ?? 24 * 60 * 60 * 1000,
      ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
    if (files.length === 0) return [];
    const probe = await probeWin32OpenFileHoldersWithStatus(files, {
      platform: "win32",
      ...(options?.win32Exec ? { exec: options.win32Exec } : {}),
    });
    if (!probe.ok || probe.entries.length === 0) return [];

    let processes = options?.processes;
    if (
      !processes &&
      probe.entries.some((holder) => isCodexWrapperRuntimeName(holder.command))
    ) {
      const procSnapshot = await snapshotWin32ProcessesWithStatus({
        platform: "win32",
        ...(options?.win32Exec ? { exec: options.win32Exec } : {}),
      });
      if (procSnapshot.ok) {
        processes = procSnapshot.entries;
      }
    }

    const procByPid = new Map<number, Win32ProcessEntry>();
    if (processes) {
      for (const proc of processes) {
        procByPid.set(proc.pid, proc);
      }
    }

    const records: LiveSessionRecord[] = [];
    const seen = new Set<string>();
    for (const holder of probe.entries) {
      const proc = procByPid.get(holder.pid);
      if (!isCodexRolloutHolderProcess(holder.command, proc?.command, proc?.name)) {
        continue;
      }
      const sessionId = extractCodexSessionIdFromPath(holder.path);
      if (holder.pid > 0 && sessionId) {
        const key = `${holder.pid}\0${sessionId.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        records.push({ pid: holder.pid, sessionId });
      }
    }
    return records;
  }
  const lsofBin = platform === "darwin" && existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
  const files = spawnSync(lsofBin, ["-nP", "-Fpn", "-c", "codex", "-c", "Codex"], {
    timeout: 1500, maxBuffer: 8 * 1024 * 1024, encoding: "utf8",
  });
  return (files.status === 0 || files.status === 1) && !files.error ? codexOpenSessions(files.stdout) : [];
}

function defaultClaudeSessionsDir(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    return path.join(path.resolve(configDir), "sessions");
  }
  return path.join(os.homedir(), ".claude", "sessions");
}

export function loadReadOnlyClaudeSessions(
  sessionsDir = defaultClaudeSessionsDir(),
  isAlive: (pid: number) => boolean = isProcessAlive,
): LiveSessionRecord[] {
  let entries: string[];
  try {
    entries = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const out: LiveSessionRecord[] = [];
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(readFileSync(path.join(sessionsDir, name), "utf8")) as Record<
        string,
        unknown
      >;
      const pid = Number(raw.pid);
      const sessionId = typeof raw.sessionId === "string" ? raw.sessionId.trim() : "";
      if (!Number.isInteger(pid) || pid <= 0 || !sessionId) continue;
      if (typeof raw.kind === "string" && raw.kind && raw.kind !== "interactive") continue;
      if (!isAlive(pid)) continue;
      out.push({
        pid,
        sessionId,
        ...(typeof raw.cwd === "string" && raw.cwd ? { cwd: raw.cwd } : {}),
      });
    } catch {
      // Skip unreadable or partial file
    }
  }
  return out;
}

export async function createParentPidLookup(
  platform: NodeJS.Platform = process.platform,
  options?: CreateParentPidLookupOptions,
): Promise<(pid: number) => number | null> {
  if (platform === "win32") {
    const table = new Map<number, number>();
    const entries =
      options?.processes ??
      (
        await snapshotWin32ProcessesWithStatus({
          platform: "win32",
          ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(options?.win32Exec ? { exec: options.win32Exec } : {}),
        })
      ).entries;
    for (const proc of entries) {
      if (Number.isInteger(proc.pid) && Number.isInteger(proc.ppid)) {
        table.set(proc.pid, proc.ppid);
      }
    }
    return (pid) => table.get(pid) ?? null;
  }

  let table: Map<number, number> | null = null;
  return (pid) => {
    if (!table) {
      table = new Map();
      try {
        const psBin = platform === "darwin" && existsSync("/bin/ps") ? "/bin/ps" : "ps";
        const res = spawnSync(psBin, ["-axo", "pid=,ppid="], {
          encoding: "utf8",
          timeout: 2000,
        });
        for (const line of String(res.stdout ?? "").split("\n")) {
          const parts = line.trim().split(/\s+/);
          const child = Number(parts[0]);
          const parent = Number(parts[1]);
          if (Number.isInteger(child) && Number.isInteger(parent)) {
            table.set(child, parent);
          }
        }
      } catch {
        // Leave empty
      }
    }
    return table.get(pid) ?? null;
  };
}

function descendsFrom(
  pid: number,
  ancestor: number,
  parentOf: (pid: number) => number | null,
): boolean {
  let cur: number | null = pid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS && cur && cur > 1; hop++) {
    cur = parentOf(cur);
    if (cur === ancestor) return true;
  }
  return false;
}

export function resolveSessionForPtyPid(
  ptyPid: number | undefined,
  live: LiveSessionRecord[],
  parentOf: (pid: number) => number | null,
): { state: "verified"; sessionId: string } | { state: "unknown" | "ambiguous" } {
  if (!ptyPid) return { state: "unknown" };
  const direct = live.filter((rec) => rec.pid === ptyPid);
  const owned =
    direct.length > 0
      ? direct
      : live.filter((rec) => descendsFrom(rec.pid, ptyPid, parentOf));
  const ids = new Set(owned.map((r) => r.sessionId));
  if (ids.size === 0) return { state: "unknown" };
  if (ids.size > 1) return { state: "ambiguous" };
  return { state: "verified", sessionId: [...ids][0]! };
}

export interface ShellProcessEntry {
  pid: number;
  ppid: number;
  command: string;
  name?: string;
}

export interface ObservedAgentCommandMatch {
  engine: ManagedCliEngine;
  sessionId?: string;
}

export interface ReconcileManagedSessionsOptions {
  platform?: NodeJS.Platform;
  sessionsDir?: string;
  codexHomeDir?: string;
  loadSessions?: () => LiveSessionRecord[] | Promise<LiveSessionRecord[]>;
  loadCodexSessions?: () => LiveSessionRecord[] | Promise<LiveSessionRecord[]>;
  listProcesses?: () => ShellProcessEntry[] | Promise<ShellProcessEntry[]>;
  parentOf?: (pid: number) => number | null;
  now?: () => number;
  verifyCodexRollout?: (sessionId: string) => boolean;
  win32Exec?: Win32ExecFn;
  /** The one session a managed terminal has open right now, and those of Codex elsewhere. */
  onLiveSessions?: LiveSessionsListener;
}

export type LiveSessionsListener = (
  ptyId: string,
  own: string | undefined,
  elsewhere: readonly string[],
) => void;

const PS_PROCESS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/;
const WIN32_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;
const WIN32_PATH_TERMINATOR_RE = /\.(?:exe|cmd|bat|com|mjs|cjs|js|ts|mts|cts|py)$/i;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const ENV_VALUE_FLAGS = new Set<string>(["-u", "-C", "--unset", "--chdir"]);
const WRAPPER_RUNTIMES = new Set<string>([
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
const JS_RUNTIME_INLINE_FLAGS = new Set<string>(["-e", "--eval", "-p", "--print", "--test"]);
const JS_RUNTIME_VALUE_FLAGS = new Set<string>([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--title",
  "--max-old-space-size",
  "--inspect-port",
  "--tsconfig",
  "--config",
  "--preload",
  "--cwd",
]);
const PYTHON_VALUE_FLAGS = new Set<string>(["-W", "-X"]);
const NPX_INLINE_FLAGS = new Set<string>(["-c", "--call"]);
const NPX_VALUE_FLAGS = new Set<string>(["-p", "--package", "--node-options"]);
const UV_VALUE_FLAGS = new Set<string>([
  "--from",
  "--with",
  "--with-editable",
  "--directory",
  "--project",
  "--python",
  "--group",
  "--extra",
  "--index-url",
  "--extra-index-url",
]);
const IGNORED_COMMAND_BINS = new Set<string>([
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
  "vitest",
  "jest",
  "mocha",
  "ava",
  "tap",
  "pytest",
]);
const TEST_RUNNER_BINS = new Set<string>(["vitest", "jest", "mocha", "ava", "tap", "pytest"]);

interface ShellHistory {
  lastFooter?: string;
  liveLaunches?: Set<string>;
}

const shellHistoryByManager = new WeakMap<ManagedPtyManager, Map<string, ShellHistory>>();

function shellHistory(manager: ManagedPtyManager, ptyId: string): ShellHistory {
  let entries = shellHistoryByManager.get(manager);
  if (!entries) {
    entries = new Map();
    shellHistoryByManager.set(manager, entries);
  }
  const history = entries.get(ptyId) ?? {};
  entries.set(ptyId, history);
  return history;
}

function stripOuterQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return token.slice(1, -1);
    }
  }
  return token;
}

function unquoteArgToken(token: string): string {
  const unquoted = stripOuterQuotes(token);
  if (unquoted.startsWith("-")) {
    const eqIdx = unquoted.indexOf("=");
    if (eqIdx > 0) {
      return `${unquoted.slice(0, eqIdx + 1)}${stripOuterQuotes(unquoted.slice(eqIdx + 1))}`;
    }
  }
  return unquoted;
}

function tokenizeShellCommand(command: string): string[] {
  const rawTokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        rawTokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    rawTokens.push(current);
  }

  // Rejoin unquoted Windows drive paths containing spaces (e.g. `C:\Program Files\nodejs\node.exe`).
  const out: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i]!;
    if (
      !tok.startsWith('"') &&
      !tok.startsWith("'") &&
      WIN32_DRIVE_PREFIX_RE.test(tok) &&
      !WIN32_PATH_TERMINATOR_RE.test(tok)
    ) {
      let end = -1;
      for (let j = i + 1; j < Math.min(rawTokens.length, i + 8); j++) {
        const next = rawTokens[j]!;
        if (next.startsWith('"') || next.startsWith("'") || next.startsWith("-")) break;
        if (WIN32_PATH_TERMINATOR_RE.test(next)) {
          end = j;
          break;
        }
      }
      if (end !== -1) {
        out.push(rawTokens.slice(i, end + 1).join(" "));
        i = end;
        continue;
      }
    }
    out.push(tok);
  }
  return out;
}

function normalizeCommandBase(rawToken: string): string {
  const clean = stripOuterQuotes(rawToken).trim().replace(/\\/g, "/");
  if (!clean) return "";
  return path.posix
    .basename(clean)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
}

function isTestTargetToken(rawToken: string): boolean {
  const tok = stripOuterQuotes(rawToken);
  if (!tok) return false;
  if (TEST_FILE_RE.test(tok)) return true;
  return TEST_RUNNER_BINS.has(normalizeCommandBase(tok));
}

function resolveEngineFromCommandTarget(
  rawToken: string,
  wrappedByRuntime: boolean,
): ManagedCliEngine | null {
  const clean = stripOuterQuotes(rawToken).trim();
  if (!clean) return null;

  const direct = resolveManagedCliEngineByBinary(clean);
  if (direct) return direct;

  const normalized = clean.replace(/\\/g, "/");
  const strippedScript = normalized.replace(/\.(?:js|mjs|cjs|ts|mts|cts|py)$/i, "");
  if (strippedScript !== normalized) {
    const fromScript = resolveManagedCliEngineByBinary(strippedScript);
    if (fromScript) return fromScript;
  }

  if (wrappedByRuntime) {
    const lower = normalized.toLowerCase();
    if (lower === "kimi_cli") return "kimi";
    if (
      /(?:^|\/)node_modules\/@anthropic-ai\/claude-code\/(?:(?:bin|dist)\/)?(?:cli|index|main)\.[cm]?[jt]s$/.test(
        lower,
      )
    ) {
      return "claude";
    }
    if (
      /(?:^|\/)node_modules\/@openai\/codex\/(?:(?:bin|dist)\/)?(?:cli|index|main)\.[cm]?[jt]s$/.test(
        lower,
      )
    ) {
      return "codex";
    }
    if (
      /(?:^|\/)node_modules\/@google\/gemini-cli\/(?:(?:bin|dist)\/)?(?:cli|index|main)\.[cm]?[jt]s$/.test(
        lower,
      )
    ) {
      return "gemini";
    }
    if (
      /(?:^|\/)node_modules\/@mariozechner\/pi-coding-agent\/(?:(?:bin|dist)\/)?(?:cli|index|main)\.[cm]?[jt]s$/.test(
        lower,
      )
    ) {
      return "pi";
    }
  }

  return null;
}

/**
 * Inspect a POSIX or Windows process command line to detect an interactive
 * managed Agent CLI invocation, peeling benign wrappers (`env`, `node`, `bun`,
 * `deno`, `tsx`, `python`/`python3`, `npx`, `uv`, `uvx`) while excluding
 * non-interactive one-shot commands (`-p`, `exec`, `run`, `--help`, `--version`,
 * etc.) and privilege wrappers like `sudo`.
 */
export function extractObservedAgentFromCommand(
  command: string,
): ObservedAgentCommandMatch | null {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (isCodexCliManagedDaemonCommand(trimmed)) return null;

  const tokens = tokenizeShellCommand(trimmed);
  if (tokens.length === 0) return null;

  let idx = 0;
  // Peel leading `env` wrapper(s) (`env FOO=1 -u BAR -- ...`), never `sudo`.
  while (idx < tokens.length && normalizeCommandBase(tokens[idx]!) === "env") {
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
      if (
        tok.includes("=") &&
        !tok.startsWith("/") &&
        !tok.startsWith(".") &&
        !WIN32_DRIVE_PREFIX_RE.test(tok)
      ) {
        idx += 1;
        continue;
      }
      break;
    }
  }

  if (idx >= tokens.length) return null;
  const leadingBase = normalizeCommandBase(tokens[idx]!);
  if (!leadingBase || IGNORED_COMMAND_BINS.has(leadingBase)) return null;

  let targetToken = tokens[idx]!;
  let argStart = idx + 1;
  let wrappedByRuntime = false;

  if (WRAPPER_RUNTIMES.has(leadingBase)) {
    wrappedByRuntime = true;
    const isPython = leadingBase === "python" || leadingBase === "python3";
    const isNpx = leadingBase === "npx" || leadingBase === "pnpx";
    const isUv = leadingBase === "uv" || leadingBase === "uvx";
    let scan = idx + 1;
    let foundTarget = false;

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
      if (isPython) {
        if (tok === "-c") return null;
        if (tok === "-m") {
          if (scan + 1 >= tokens.length) return null;
          targetToken = tokens[scan + 1]!;
          argStart = scan + 2;
          foundTarget = true;
          break;
        }
        if (tok.startsWith("-")) {
          if (!tok.includes("=") && PYTHON_VALUE_FLAGS.has(tok)) {
            scan += 2;
          } else {
            scan += 1;
          }
          continue;
        }
      } else if (isNpx) {
        if (NPX_INLINE_FLAGS.has(tok)) return null;
        if (tok.startsWith("-")) {
          if (!tok.includes("=") && NPX_VALUE_FLAGS.has(tok)) {
            scan += 2;
          } else {
            scan += 1;
          }
          continue;
        }
      } else if (isUv) {
        if (leadingBase === "uv" && tok === "run") {
          scan += 1;
          continue;
        }
        if (
          leadingBase === "uv" &&
          tok === "tool" &&
          scan + 1 < tokens.length &&
          stripOuterQuotes(tokens[scan + 1]!) === "run"
        ) {
          scan += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          if (!tok.includes("=") && UV_VALUE_FLAGS.has(tok)) {
            scan += 2;
          } else {
            scan += 1;
          }
          continue;
        }
      } else {
        // node / nodejs / bun / deno / tsx / ts-node
        if (JS_RUNTIME_INLINE_FLAGS.has(tok)) return null;
        if ((leadingBase === "bun" || leadingBase === "deno") && tok === "run") {
          scan += 1;
          continue;
        }
        if (leadingBase === "bun" && tok === "x") {
          scan += 1;
          continue;
        }
        if (tok.startsWith("-")) {
          if (!tok.includes("=") && JS_RUNTIME_VALUE_FLAGS.has(tok)) {
            scan += 2;
          } else {
            scan += 1;
          }
          continue;
        }
      }

      targetToken = tokens[scan]!;
      argStart = scan + 1;
      foundTarget = true;
      break;
    }

    if (!foundTarget) {
      if (scan >= tokens.length) return null;
      targetToken = tokens[scan]!;
      argStart = scan + 1;
    }
    if (isTestTargetToken(targetToken)) return null;
  }

  const engine = resolveEngineFromCommandTarget(targetToken, wrappedByRuntime);
  if (!engine) return null;

  const args = tokens.slice(argStart).map(unquoteArgToken);
  const effectiveArgv = [MANAGED_ENGINE_PROFILES[engine].command, ...args];

  if (isNonInteractiveCliArgv(engine, effectiveArgv)) return null;

  const sessionId = extractNativeSessionIdFromResumeArgv(engine, effectiveArgv);
  return sessionId ? { engine, sessionId } : { engine };
}

function snapshotPosixShellProcesses(platform: NodeJS.Platform): ShellProcessEntry[] {
  if (platform === "win32") return [];
  try {
    const psBin = platform === "darwin" && existsSync("/bin/ps") ? "/bin/ps" : "ps";
    const res = spawnSync(psBin, ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      timeout: 2000,
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, LC_ALL: "C" },
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
      return [];
    }
    const entries: ShellProcessEntry[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      const match = PS_PROCESS_LINE_RE.exec(line);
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
  } catch {
    return [];
  }
}

function applyObservedAgentUpdate(
  manager: ManagedPtyManager,
  summary: PtySummary,
  engine: ManagedCliEngine,
  sessionId: string,
  verifyCodexRollout: (sessionId: string) => boolean,
  now: () => number,
): boolean {
  const current = summary.metadata.observedAgent;
  if (
    current &&
    current.engine === engine &&
    current.nativeSessionId === sessionId &&
    current.verified === true
  ) {
    return false;
  }
  if (engine === "codex" && !verifyCodexRollout(sessionId)) {
    return false;
  }
  if (isSessionClaimedByOtherRunningPty(manager, summary.ptyId, engine, sessionId)) {
    return false;
  }
  const observedAgent: ObservedAgentSession = {
    engine,
    nativeSessionId: sessionId,
    verified: true,
    observedAt: now(),
  };
  manager.updateMetadata(summary.ptyId, { observedAgent });
  return true;
}

export async function reconcileManagedSessions(
  manager: ManagedPtyManager,
  options?: ReconcileManagedSessionsOptions,
): Promise<void> {
  const running = manager.list({ includeExited: false });
  if (running.length === 0) {
    shellHistoryByManager.get(manager)?.clear();
    return;
  }

  const platform = options?.platform ?? process.platform;
  const now = options?.now ?? Date.now;
  const verifyCodexRollout =
    options?.verifyCodexRollout ??
    ((id: string) => verifyCodexRolloutExists(id, options?.codexHomeDir));

  const shellPtys = running.filter((s) => s.metadata.engine?.trim().toLowerCase() === "shell");
  const hasRunningShell = shellPtys.length > 0;
  const hasNonShellCodex = running.some(
    (s) => s.metadata.engine?.trim().toLowerCase() === "codex",
  );
  const hasNonShellClaude = running.some((s) => {
    const engine = s.metadata.engine?.trim().toLowerCase();
    return !engine || engine === "claude";
  });

  // 1. Collect process table once when any running `shell` PTY exists, and reuse it
  //    for `parentOf` (and Win32 Codex probing) to avoid redundant OS snapshots.
  let shellProcesses: ShellProcessEntry[] | undefined;
  let sharedWin32Processes: Win32ProcessEntry[] | undefined;
  let processParentOf: ((pid: number) => number | null) | undefined;

  if (hasRunningShell) {
    if (options?.listProcesses) {
      shellProcesses = await options.listProcesses();
    } else if (platform === "win32") {
      const procSnap = await snapshotWin32ProcessesWithStatus({
        platform: "win32",
        ...(options?.win32Exec ? { exec: options.win32Exec } : {}),
      });
      if (procSnap.ok) {
        sharedWin32Processes = procSnap.entries;
        shellProcesses = procSnap.entries;
      } else {
        shellProcesses = [];
      }
    } else {
      shellProcesses = snapshotPosixShellProcesses(platform);
    }

    const parentTable = new Map<number, number>();
    for (const proc of shellProcesses) {
      if (Number.isInteger(proc.pid) && Number.isInteger(proc.ppid)) {
        parentTable.set(proc.pid, proc.ppid);
      }
    }
    processParentOf = (pid) => parentTable.get(pid) ?? null;
  }

  const shellParentOf = options?.parentOf ?? processParentOf;
  const shellMatchedByPtyId = new Map<
    string,
    Array<{ proc: ShellProcessEntry; match: ObservedAgentCommandMatch }>
  >();
  let shellNeedsClaude = false;
  let shellNeedsCodex = false;

  if (hasRunningShell && shellProcesses && shellParentOf) {
    const parsedProcs: Array<{ proc: ShellProcessEntry; match: ObservedAgentCommandMatch }> = [];
    for (const proc of shellProcesses) {
      const match = extractObservedAgentFromCommand(proc.command);
      if (match) parsedProcs.push({ proc, match });
    }

    for (const shellSummary of shellPtys) {
      if (!shellSummary.pid) {
        shellMatchedByPtyId.set(shellSummary.ptyId, []);
        continue;
      }
      const owned = parsedProcs.filter(
        ({ proc }) =>
          proc.pid === shellSummary.pid ||
          descendsFrom(proc.pid, shellSummary.pid!, shellParentOf),
      );
      shellMatchedByPtyId.set(shellSummary.ptyId, owned);
      for (const { match } of owned) {
        if (match.engine === "claude") {
          shellNeedsClaude = true;
        } else if (match.engine === "codex") {
          // A launch ID can go stale on the very first in-TUI /resume.
          shellNeedsCodex = true;
        }
      }
    }
  }

  const needsClaude = hasNonShellClaude || shellNeedsClaude;
  const live: LiveSessionRecord[] = needsClaude
    ? options?.loadSessions
      ? await options.loadSessions()
      : loadReadOnlyClaudeSessions(options?.sessionsDir)
    : [];

  const needsCodex = hasNonShellCodex || shellNeedsCodex;
  let codex: LiveSessionRecord[] = [];
  if (needsCodex) {
    if (options?.loadCodexSessions) {
      codex = await options.loadCodexSessions();
    } else if (platform === "win32") {
      // Share a single Win32 process snapshot between Codex holder filtering and parent lookup.
      const rolloutFiles = findCodexRolloutFiles({
        codexHomeDir: options?.codexHomeDir,
      });
      if (rolloutFiles.length > 0) {
        const [procSnap, openSnap] = await Promise.all([
          sharedWin32Processes
            ? Promise.resolve({ ok: true, entries: sharedWin32Processes })
            : snapshotWin32ProcessesWithStatus({
                platform: "win32",
                ...(options?.win32Exec ? { exec: options.win32Exec } : {}),
              }),
          probeWin32OpenFileHoldersWithStatus(rolloutFiles, {
            platform: "win32",
            ...(options?.win32Exec ? { exec: options.win32Exec } : {}),
          }),
        ]);
        if (procSnap.ok) sharedWin32Processes = procSnap.entries;
        if (openSnap.ok && openSnap.entries.length > 0) {
          const procByPid = new Map<number, Win32ProcessEntry>();
          for (const proc of sharedWin32Processes ?? []) {
            procByPid.set(proc.pid, proc);
          }
          const seen = new Set<string>();
          for (const holder of openSnap.entries) {
            const proc = procByPid.get(holder.pid);
            if (!isCodexRolloutHolderProcess(holder.command, proc?.command, proc?.name)) {
              continue;
            }
            const sessionId = extractCodexSessionIdFromPath(holder.path);
            if (holder.pid > 0 && sessionId) {
              const key = `${holder.pid}\0${sessionId.toLowerCase()}`;
              if (seen.has(key)) continue;
              seen.add(key);
              codex.push({ pid: holder.pid, sessionId });
            }
          }
        }
      }
    } else {
      codex = await loadCodexSessions(platform, {
        codexHomeDir: options?.codexHomeDir,
      });
    }
  }

  if (live.length === 0 && codex.length === 0 && !hasRunningShell) return;

  const parentOf =
    options?.parentOf ??
    processParentOf ??
    (await createParentPidLookup(platform, {
      ...(sharedWin32Processes ? { processes: sharedWin32Processes } : {}),
      ...(options?.win32Exec ? { win32Exec: options.win32Exec } : {}),
    }));

  // Re-check currently running PTYs after async awaits so exited PTYs are skipped cleanly.
  const activeById = new Map(
    manager.list({ includeExited: false }).map((summary) => [summary.ptyId, summary]),
  );

  // Prune tracked observations for exited/removed or non-shell PTYs.
  const existingHistory = shellHistoryByManager.get(manager);
  if (existingHistory) {
    for (const trackedPtyId of existingHistory.keys()) {
      const active = activeById.get(trackedPtyId);
      if (!active || active.metadata.engine?.trim().toLowerCase() !== "shell") {
        existingHistory.delete(trackedPtyId);
      }
    }
  }

  for (const initial of running) {
    const summary = activeById.get(initial.ptyId);
    if (!summary) continue;
    const engine = summary.metadata.engine?.trim().toLowerCase();

    if (engine === "shell") {
      const matched = shellMatchedByPtyId.get(summary.ptyId) ?? [];
      if (matched.length > 0) {
        const matchedEngines = new Set<ManagedCliEngine>();
        const candidates = new Map<string, { engine: ManagedCliEngine; sessionId: string }>();

        const history = shellHistory(manager, summary.ptyId);
        const liveLaunches = new Set<string>();
        let ambiguous = false;
        for (const { proc, match } of matched) {
          matchedEngines.add(match.engine);
          let resolvedId: string | null = null;

          // The native child reports the session for its launcher as well. A
          // sibling process or a different engine cannot override this command.
          const liveResume = summary.metadata.resumeSpec;
          if (
            liveResume &&
            (liveResume.pid === proc.pid || descendsFrom(liveResume.pid, proc.pid, parentOf)) &&
            !isNonInteractiveCliArgv(match.engine, liveResume.argv)
          ) {
            resolvedId = extractNativeSessionIdFromResumeArgv(match.engine, liveResume.argv);
          }

          // A live file confirms an in-TUI switch. Multiple live IDs are a
          // conflict, not permission to use the stale launch argument.
          const records = match.engine === "claude" ? live : match.engine === "codex" ? codex : [];
          if (!resolvedId && records.length > 0) {
            const found = resolveSessionForPtyPid(proc.pid, records, parentOf);
            if (found.state === "ambiguous") {
              ambiguous = true;
              break;
            }
            if (found.state === "verified") resolvedId = found.sessionId;
          }

          // Once this process has reported a live ID, a missed probe must not
          // revert the session to its original argv. A new launch gets a new PID.
          const launch = JSON.stringify([proc.pid, match.engine, match.sessionId]);
          if (resolvedId) {
            liveLaunches.add(launch);
          } else if (match.sessionId && !history.liveLaunches?.has(launch)) {
            resolvedId = match.sessionId;
          }

          if (resolvedId) {
            const key = `${match.engine}\0${resolvedId}`;
            candidates.set(key, { engine: match.engine, sessionId: resolvedId });
          }
        }

        if (!ambiguous && matchedEngines.size === 1 && candidates.size === 1) {
          const only = [...candidates.values()][0]!;
          history.liveLaunches = liveLaunches;
          applyObservedAgentUpdate(
            manager,
            summary,
            only.engine,
            only.sessionId,
            verifyCodexRollout,
            now,
          );
        }
        continue;
      }

      // No active interactive CLI descendant: capture newly appeared tail-12-line exit footers
      // (e.g. bare Codex 0.180+ exiting back to a still-running zsh prompt).
      let lines: string[];
      try {
        lines = await manager.readScreen(summary.ptyId, Math.max(200, summary.rows + 32), {
          unwrapWrapped: true,
        });
      } catch {
        continue;
      }
      let latest: PtySummary;
      try {
        latest = manager.inspect(summary.ptyId);
      } catch {
        continue;
      }
      if (latest.state !== "running") continue;

      const history = shellHistory(manager, summary.ptyId);
      const footer = extractAnyEngineExitFooter(lines);
      if (!footer) {
        delete history.lastFooter;
        continue;
      }

      const footerKey = `${footer.engine}\0${footer.sessionId}`;
      if (history.lastFooter === footerKey) {
        continue;
      }

      history.lastFooter = footerKey;
      applyObservedAgentUpdate(
        manager,
        latest,
        footer.engine,
        footer.sessionId,
        verifyCodexRollout,
        now,
      );
      continue;
    }

    const isCodex = engine === "codex";
    if (!isCodex && engine && engine !== "claude") continue;
    const records = isCodex ? codex : live;
    if (records.length === 0) continue;

    const found = resolveSessionForPtyPid(summary.pid, records, parentOf);
    const pid = summary.pid;
    options?.onLiveSessions?.(
      summary.ptyId,
      found.state === "verified" ? found.sessionId : undefined,
      isCodex && pid
        ? records.filter((rec) => rec.pid !== pid && !descendsFrom(rec.pid, pid, parentOf)).map((rec) => rec.sessionId)
        : [],
    );
    if (found.state === "verified") {
      if (
        summary.metadata.nativeSessionId !== found.sessionId ||
        summary.metadata.nativeSessionVerified !== true
      ) {
        if (
          !isSessionClaimedByOtherRunningPty(
            manager,
            summary.ptyId,
            isCodex ? "codex" : "claude",
            found.sessionId,
          )
        ) {
          manager.updateMetadata(summary.ptyId, {
            nativeSessionId: found.sessionId,
            nativeSessionVerified: true,
          });
        }
      }
    } else if (found.state === "ambiguous" && summary.metadata.nativeSessionVerified) {
      manager.updateMetadata(summary.ptyId, {
        nativeSessionVerified: false,
      });
    }
  }
}

function splitSimpleResumeTokens(line: string): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length < 2 || tokens.length > 4) return null;
  if (tokens.some((tok) => /[`$&|;<>()'"]/.test(tok))) return null;
  return tokens;
}

function matchesExitFooterShape(
  tokens: readonly string[],
  resume: ManagedEngineResumeSpec,
): boolean {
  if (resume.kind === "subcommand") {
    return tokens.length === 3 && tokens[1] === resume.keyword;
  }
  if (tokens.length === 3) {
    return resume.acceptedFlags.includes(tokens[1]!);
  }
  if (tokens.length === 2) {
    return resume.acceptedFlags.some((flag) => tokens[1]!.startsWith(`${flag}=`));
  }
  return false;
}

// The VT has already unwrapped soft wraps. Never append an unrelated hard line.
function matchExitFooter(engine: ManagedCliEngine, line: string): string | null {
  const tokens = splitSimpleResumeTokens(line);
  if (!tokens || !matchesExitFooterShape(tokens, MANAGED_ENGINE_PROFILES[engine].resume)) return null;
  return extractNativeSessionIdFromResumeArgv(engine, tokens);
}

function extractEngineExitFooterSessionId(
  engine: ManagedCliEngine,
  lines: readonly string[],
  headerRe: RegExp,
): string | null {
  const nonEmpty: string[] = [];
  for (const rawLine of lines) {
    if (typeof rawLine !== "string") continue;
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) nonEmpty.push(trimmed);
  }
  if (nonEmpty.length < 2) return null;

  const tail = nonEmpty.slice(-EXIT_FOOTER_TAIL_LINES);
  for (let i = tail.length - 1; i >= 1; i--) {
    const header = tail[i - 1]!;
    if (!headerRe.test(header)) continue;
    const extracted = matchExitFooter(engine, tail[i]!);
    if (extracted) return extracted;
  }
  return null;
}

/**
 * Extract the authoritative session UUID from Codex CLI's own exit footer
 * (`To reconnect, run:\n  codex resume <uuid>` or `To continue this session, run:\n  codex resume <uuid>`).
 *
 * Strictly inspects only the last 12 non-empty lines of the PTY's terminal
 * buffer and requires the exact adjacent header + command lines so ordinary
 * conversation text or code snippets in scrollback cannot spoof a session ID.
 */
export function extractCodexExitFooterSessionId(lines: readonly string[]): string | null {
  return extractEngineExitFooterSessionId("codex", lines, CODEX_EXIT_FOOTER_HEADER_RE);
}

/**
 * Engine-general exit-footer session ID extractor for managed Agent CLIs
 * driven by `MANAGED_ENGINE_PROFILES`.
 *
 * Strictly inspects only the last 12 non-empty lines of the PTY buffer and
 * requires an adjacent official resume-footer header (`To reconnect, run:`,
 * `To continue this session, run:`, `Resume this session with:`, or
 * `To resume this session, run:`) followed immediately by a clean resume command
 * matching `engine`.
 */
export function extractExitFooterSessionId(
  engine: string | undefined,
  lines: readonly string[],
): string | null {
  const normalizedEngine = engine?.trim().toLowerCase();
  if (!normalizedEngine || !isManagedCliEngine(normalizedEngine)) return null;
  if (normalizedEngine === "codex") {
    return extractCodexExitFooterSessionId(lines);
  }
  return extractEngineExitFooterSessionId(normalizedEngine, lines, EXIT_FOOTER_HEADER_RE);
}

/**
 * Scan the last 12 non-empty terminal lines for any managed Agent CLI's official
 * exit footer, returning the most recent (bottom-most) `{ engine, sessionId }`
 * while preserving each engine's strict header and command-shape validation.
 */
export function extractAnyEngineExitFooter(
  lines: readonly string[],
): { engine: ManagedCliEngine; sessionId: string } | null {
  const nonEmpty: string[] = [];
  for (const rawLine of lines) {
    if (typeof rawLine !== "string") continue;
    const trimmed = rawLine.trim();
    if (trimmed.length > 0) nonEmpty.push(trimmed);
  }
  if (nonEmpty.length < 2) return null;

  const tail = nonEmpty.slice(-EXIT_FOOTER_TAIL_LINES);
  for (let i = tail.length - 1; i >= 1; i--) {
    const header = tail[i - 1]!;
    if (!EXIT_FOOTER_HEADER_RE.test(header)) continue;
    for (const engine of MANAGED_CLI_ENGINES) {
      if (engine === "codex" && !CODEX_EXIT_FOOTER_HEADER_RE.test(header)) continue;
      const sessionId = matchExitFooter(engine, tail[i]!);
      if (sessionId) {
        return { engine, sessionId };
      }
    }
  }
  return null;
}

/**
 * Verify that a Codex rollout `.jsonl` file for `sessionId` actually exists on
 * disk under `<codexHome>/sessions`. Zero-turn Codex sessions print a resume
 * footer on exit without persisting a rollout file and fail if resumed.
 */
export function verifyCodexRolloutExists(sessionId: string, codexHomeDir?: string): boolean {
  const trimmed = sessionId.trim();
  if (!CODEX_UUID_RE.test(trimmed)) return false;
  const targetLower = trimmed.toLowerCase();
  const scan = scanCodexRolloutFiles({
    nativeSessionId: trimmed,
    codexHomeDir,
  });
  return scan.entries.some(
    (filePath) => extractCodexSessionIdFromPath(filePath)?.toLowerCase() === targetLower,
  );
}

function normalizeResumeCmdBase(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, "/");
  const base = path.posix.basename(normalized).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat)$/i, "");
}

function sanitizeExtractedSessionId(raw: string | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    RESUME_CONTROL_CHAR_RE.test(trimmed) ||
    !SAFE_RESUME_SESSION_ID_RE.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function extractFlagValue(argv: readonly string[], flags: readonly string[]): string | null {
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    for (const flag of flags) {
      if (token === flag && i + 1 < argv.length) {
        return sanitizeExtractedSessionId(argv[i + 1]);
      }
      if (token.startsWith(`${flag}=`)) {
        return sanitizeExtractedSessionId(token.slice(flag.length + 1));
      }
    }
  }
  return null;
}

/**
 * Extract a verified native session ID from an authenticated OSC 7577 resume
 * `argv` array, strictly validating the invoked binary and resume syntax
 * against `MANAGED_ENGINE_PROFILES`.
 */
export function extractNativeSessionIdFromResumeArgv(
  engine: string | undefined,
  argv: readonly string[],
): string | null {
  const normalizedEngine = engine?.trim().toLowerCase();
  if (!normalizedEngine || !isManagedCliEngine(normalizedEngine) || argv.length < 2) return null;
  const profile = MANAGED_ENGINE_PROFILES[normalizedEngine];
  const cmdBase = normalizeResumeCmdBase(argv[0]!);
  if (!cmdBase || !profile.binaryAliases.includes(cmdBase)) return null;

  const resume = profile.resume;
  if (resume.kind === "subcommand") {
    const resumeIdx = argv.indexOf(resume.keyword, 1);
    if (resumeIdx === -1 || resumeIdx + 1 >= argv.length) return null;
    const candidate = sanitizeExtractedSessionId(argv[resumeIdx + 1]);
    if (!candidate) return null;
    if (resume.idPattern && !resume.idPattern.test(candidate)) return null;
    return resume.normalizeLowercase ? candidate.toLowerCase() : candidate;
  }

  return extractFlagValue(argv, resume.acceptedFlags);
}

function isSessionClaimedByOtherRunningPty(
  manager: ManagedPtyManager,
  excludePtyId: string,
  engine: string,
  sessionId: string,
): boolean {
  const targetEngine = engine.trim().toLowerCase();
  const targetId = sessionId.trim().toLowerCase();
  for (const other of manager.list({ includeExited: false })) {
    if (other.ptyId === excludePtyId) continue;
    const otherEngine = other.metadata.engine?.trim().toLowerCase();
    const otherId = other.metadata.nativeSessionId?.trim().toLowerCase();
    if (otherEngine === targetEngine && otherId === targetId) {
      return true;
    }
  }
  return false;
}

export interface ReconcileSessionIdentityOptions {
  codexHomeDir?: string;
  verifyCodexRollout?: (sessionId: string) => boolean;
  now?: () => number;
}

/**
 * Promote or update a verified native session ID (or `observedAgent` for a
 * temporary `shell` PTY) from an authenticated OSC 7577 resume specification
 * while the PTY is live. For Codex, also requires the rollout file to exist on
 * disk so 0-turn unpersisted sessions are never promoted.
 */
export function reconcileOscResumeSpec(
  manager: ManagedPtyManager,
  ptyId: string,
  resume: Pick<OscResumeSpec, "argv">,
  options?: ReconcileSessionIdentityOptions,
): string | null {
  const summary = manager.inspect(ptyId);
  const engine = summary.metadata.engine?.trim().toLowerCase();
  if (!engine) return null;

  const verifyCodexRollout =
    options?.verifyCodexRollout ??
    ((id: string) => verifyCodexRolloutExists(id, options?.codexHomeDir));
  const now = options?.now ?? Date.now;

  if (engine === "shell") {
    const detectedEngine = resolveManagedCliEngineByBinary(resume.argv[0] ?? "");
    if (!detectedEngine || isNonInteractiveCliArgv(detectedEngine, resume.argv)) {
      return null;
    }
    const candidate = extractNativeSessionIdFromResumeArgv(detectedEngine, resume.argv);
    if (!candidate) return null;
    return applyObservedAgentUpdate(
      manager,
      summary,
      detectedEngine,
      candidate,
      verifyCodexRollout,
      now,
    )
      ? candidate
      : null;
  }

  if (!isManagedCliEngine(engine)) return null;

  const candidate = extractNativeSessionIdFromResumeArgv(engine, resume.argv);
  if (!candidate) return null;
  if (
    summary.metadata.nativeSessionId === candidate &&
    summary.metadata.nativeSessionVerified === true
  ) {
    return null;
  }

  if (engine === "codex" && !verifyCodexRollout(candidate)) {
    return null;
  }

  if (isSessionClaimedByOtherRunningPty(manager, ptyId, engine, candidate)) {
    return null;
  }

  manager.updateMetadata(ptyId, {
    nativeSessionId: candidate,
    nativeSessionVerified: true,
  });
  return candidate;
}

/**
 * Rescue or update the authoritative native session ID of any exiting managed
 * Agent PTY (or `observedAgent` for a temporary `shell` PTY), covering exit
 * footers and OSC 7577 resume specs across all managed CLIs.
 *
 * Tail-12-line exit footers take precedence over earlier OSC 7577 `resumeSpec`
 * so in-TUI session switches (`/resume`, `/new`, `/clear`) win over stale
 * startup session IDs.
 *
 * Runs strictly before `pty.exited` is emitted so subscribers receive
 * `pty.meta_updated` ahead of `pty.exited`.
 */
export async function reconcileExitedPtySession(
  manager: ManagedPtyManager,
  ptyId: string,
  options?: ReconcileSessionIdentityOptions,
): Promise<string | null> {
  const summary = manager.inspect(ptyId);
  const engine = summary.metadata.engine?.trim().toLowerCase();
  if (!engine) return null;

  const verifyCodexRollout =
    options?.verifyCodexRollout ??
    ((id: string) => verifyCodexRolloutExists(id, options?.codexHomeDir));
  const now = options?.now ?? Date.now;

  if (engine !== "shell" && !isManagedCliEngine(engine)) return null;
  const lines = await manager.readScreen(ptyId, Math.max(200, summary.rows + 32), {
    unwrapWrapped: true,
  });
  if (engine === "shell") {
    const histories = shellHistoryByManager.get(manager);
    const lastSeenFooterKey = histories?.get(ptyId)?.lastFooter;
    histories?.delete(ptyId);

    let detectedEngine: ManagedCliEngine | null = null;
    let candidate: string | null = null;

    const footer = extractAnyEngineExitFooter(lines);
    if (footer) {
      const footerKey = `${footer.engine}\0${footer.sessionId}`;
      if (footerKey !== lastSeenFooterKey) {
        detectedEngine = footer.engine;
        candidate = footer.sessionId;
      }
    }

    // An earlier OSC may still be present after a later live probe or
    // footer has identified a new CLI. Never restore that stale launch ID.
    if ((!detectedEngine || !candidate) && !summary.metadata.observedAgent?.verified) {
      const resumeArgv = summary.metadata.resumeSpec?.argv;
      if (resumeArgv && resumeArgv.length > 0) {
        const resumeEngine = resolveManagedCliEngineByBinary(resumeArgv[0] ?? "");
        if (resumeEngine && !isNonInteractiveCliArgv(resumeEngine, resumeArgv)) {
          const resumeId = extractNativeSessionIdFromResumeArgv(resumeEngine, resumeArgv);
          if (resumeId) {
            detectedEngine = resumeEngine;
            candidate = resumeId;
          }
        }
      }
    }

    if (!detectedEngine || !candidate) return null;

    return applyObservedAgentUpdate(
      manager,
      summary,
      detectedEngine,
      candidate,
      verifyCodexRollout,
      now,
    )
      ? candidate
      : null;
  }

  let candidate = extractExitFooterSessionId(engine, lines);
  if (!candidate && !summary.metadata.nativeSessionId && summary.metadata.resumeSpec?.argv?.length) {
    candidate = extractNativeSessionIdFromResumeArgv(engine, summary.metadata.resumeSpec.argv);
  }
  if (!candidate) return null;

  if (
    candidate === summary.metadata.nativeSessionId &&
    summary.metadata.nativeSessionVerified === true
  ) {
    return null;
  }

  if (engine === "codex" && !verifyCodexRollout(candidate)) {
    return null;
  }

  if (isSessionClaimedByOtherRunningPty(manager, ptyId, engine, candidate)) {
    return null;
  }

  manager.updateMetadata(ptyId, {
    nativeSessionId: candidate,
    nativeSessionVerified: true,
  });
  return candidate;
}
