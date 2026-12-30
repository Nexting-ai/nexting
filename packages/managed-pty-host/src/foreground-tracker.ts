import { spawnSync } from "node:child_process";
import { snapshotWin32ProcessesWithStatus } from "./win32-probes.js";

/**
 * Foreground process-group (`pgid`) / child-process and owning-PID liveness tracker.
 *
 * Addresses two classes of stale terminal metadata while the host PTY remains open:
 * 1. OSC 7501 status auto-clear: a child program (e.g. `claude`/`codex`/`pi`) launched
 *    inside an interactive shell emits `working` / `blocked` / `idle` and then exits via
 *    Ctrl+C or crash without emitting `state=clear`. On POSIX, once its foreground `pgid`
 *    dies, the latched transient status is cleared. On Windows (`win32`), where ConPTY
 *    lacks POSIX `tpgid`, only interactive shell root PTYs (`powershell.exe`/`pwsh.exe`/
 *    `cmd.exe`/`bash`/`zsh`/`sh`) track their launched non-shell foreground child PID +
 *    `CreationDate` (never descending into an agent's short-lived tool child processes
 *    such as `git.exe`/`rg.exe`, and never tracking children under direct agent PTYs).
 *    Per OSC 7501 rev 0.4, `done` and `error` survive process exit so the user can see
 *    the terminal outcome badge.
 * 2. OSC 7577 owning-PID lifetime: a resume record bound to an owning PID is invalidated
 *    once that PID exits OR its process start timestamp (`lstart` on POSIX, ISO
 *    `CreationDate` on Windows) changes (PID reuse).
 */

const PS_TIMEOUT_MS = 2000;
const PS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const PS_LINE_RE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)(?:\s+(.*?))?\s*$/;
const MAX_WIN32_DESCENDANT_HOPS = 16;

const SURVIVES_EXIT_OSC_STATES = new Set<string>(["done", "error"]);
const WIN32_INFRA_PROCESS_NAMES = new Set<string>([
  "conhost.exe",
  "openconsole.exe",
]);
const SHELL_PROCESS_BASENAMES = new Set<string>([
  "powershell",
  "pwsh",
  "cmd",
  "bash",
  "zsh",
  "sh",
]);

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  tpgid: number;
  start?: string;
  name?: string;
}

export interface OscStatusReporterRecord {
  readonly pgid: number;
  readonly rootPtyPid: number;
  readonly state: string;
  readonly recordedAt: number;
  readonly start?: string;
  readonly trackByProcessSnapshot?: boolean;
}

export interface OscReporterRootMeta {
  readonly engine?: string;
  readonly command?: string;
}

export interface ResumeOwnerRecord {
  readonly ownerPid: number;
  readonly start?: string;
  readonly recordedAt: number;
}

export interface StaleResumeSpec {
  readonly ptyId: string;
  readonly ownerPid: number;
}

export interface ForegroundSweepResult {
  staleOscStatusPtyIds: string[];
  staleResumeSpecs: StaleResumeSpec[];
}

export interface ForegroundStatusGuardDeps {
  platform?: NodeJS.Platform;
  snapshotProcesses?: () => Map<number, ProcessEntry> | null | Promise<Map<number, ProcessEntry> | null>;
  isGroupAlive?: (pgid: number) => boolean;
  now?: () => number;
}

/**
 * Check whether a process name or command path identifies an interactive shell
 * (`powershell.exe`, `pwsh.exe`, `cmd.exe`, `bash`, `zsh`, `sh`) rather than a
 * direct agent binary (`claude.exe`, `codex.exe`, `node.exe`, etc.).
 */
export function isShellProcessName(name?: string): boolean {
  if (!name) return false;
  const trimmed = name.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return false;
  const normalized = trimmed.replace(/\\/g, "/");
  const base = normalized
    .slice(normalized.lastIndexOf("/") + 1)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, "");
  return SHELL_PROCESS_BASENAMES.has(base);
}

/**
 * Parse output of `ps -axo pid=,ppid=,pgid=,tpgid=,lstart=` (POSIX / macOS / Linux).
 * Gracefully handles multi-word `lstart` values (e.g. `Tue Dec 22 15:30:01 2026`),
 * negative `tpgid` values (`-1` on Linux when detached from a TTY), trailing column
 * whitespace, and malformed lines.
 */
export function parsePosixPsTable(stdout: string): Map<number, ProcessEntry> {
  const table = new Map<number, ProcessEntry>();
  if (!stdout) return table;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = PS_LINE_RE.exec(rawLine);
    if (!match) continue;

    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    const tpgid = Number(match[4]);

    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(ppid) ||
      ppid < 0 ||
      !Number.isSafeInteger(pgid) ||
      pgid < 0 ||
      !Number.isSafeInteger(tpgid)
    ) {
      continue;
    }

    const start = match[5]?.trim();
    table.set(pid, {
      pid,
      ppid,
      pgid,
      tpgid,
      ...(start ? { start } : {}),
    });
  }

  return table;
}

/**
 * Capture a point-in-time snapshot of POSIX processes via `ps`.
 * Returns `null` on `win32` or if `ps` fails, times out, or produces no entries.
 * Never throws.
 */
export function snapshotPosixProcesses(
  platform: NodeJS.Platform = process.platform,
  timeoutMs = PS_TIMEOUT_MS,
): Map<number, ProcessEntry> | null {
  if (platform === "win32") return null;

  try {
    const res = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,lstart="], {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: PS_MAX_BUFFER_BYTES,
      env: { ...process.env, LC_ALL: "C" },
    });

    if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
      return null;
    }

    const table = parsePosixPsTable(res.stdout);
    return table.size > 0 ? table : null;
  } catch {
    return null;
  }
}

/**
 * Capture a point-in-time cross-platform snapshot of running processes asynchronously.
 *
 * - On POSIX (`platform !== "win32"`): delegates to `snapshotPosixProcesses`.
 * - On Windows (`platform === "win32"`): delegates to async `snapshotWin32ProcessesWithStatus`,
 *   mapping each entry to `{ pid, ppid, pgid: pid, tpgid: -1, start?, name? }`.
 *
 * Returns `null` if the OS probe fails, times out, or produces no entries. Never throws.
 */
export async function snapshotProcesses(
  platform: NodeJS.Platform = process.platform,
  timeoutMs?: number,
): Promise<Map<number, ProcessEntry> | null> {
  if (platform !== "win32") {
    return snapshotPosixProcesses(platform, timeoutMs);
  }

  const res = await snapshotWin32ProcessesWithStatus({
    platform: "win32",
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  if (!res.ok || res.entries.length === 0) {
    return null;
  }

  const table = new Map<number, ProcessEntry>();
  for (const entry of res.entries) {
    table.set(entry.pid, {
      pid: entry.pid,
      ppid: entry.ppid,
      pgid: entry.pid,
      tpgid: -1,
      ...(entry.start ? { start: entry.start } : {}),
      ...(entry.name ? { name: entry.name } : {}),
    });
  }
  return table.size > 0 ? table : null;
}

/**
 * Check whether a POSIX process group (`pgid`) still has at least one live member.
 *
 * - On `win32`: returns `true` (conservative — never falsely clears without OS group tracking).
 * - On Unix: uses `process.kill(-pgid, 0)` for `pgid > 1`, returning `true` on success or
 *   `EPERM` and `false` on `ESRCH`. Rejects `pgid <= 1` because POSIX `kill(0, 0)` targets
 *   the caller's own group and `kill(-1, 0)` targets all processes rather than group 1.
 */
export function isProcessGroupAlive(
  pgid: number,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return true;
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false;

  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    // Conservative fallback for unexpected OS errors.
    return true;
  }
}

/**
 * Resolve the current foreground terminal process group ID (`tpgid`) for a hosted PTY root PID.
 * Prefers `rootPtyPid`'s own positive `tpgid`, falling back to a breadth-first search across
 * live descendants when the root entry lacks a positive `tpgid` (e.g. wrapper process).
 */
export function resolveForegroundPgid(
  rootPtyPid: number,
  table: Map<number, ProcessEntry>,
): number | null {
  if (!Number.isSafeInteger(rootPtyPid) || rootPtyPid <= 0) {
    return null;
  }

  const root = table.get(rootPtyPid);
  if (root && Number.isSafeInteger(root.tpgid) && root.tpgid > 0) {
    return root.tpgid;
  }

  const childrenByParent = new Map<number, ProcessEntry[]>();
  for (const entry of table.values()) {
    if (entry.pid === entry.ppid) continue;
    let list = childrenByParent.get(entry.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(entry.ppid, list);
    }
    list.push(entry);
  }

  const visited = new Set<number>([rootPtyPid]);
  const queue: number[] = [rootPtyPid];
  let head = 0;

  while (head < queue.length) {
    const parentPid = queue[head++]!;
    const children = childrenByParent.get(parentPid);
    if (!children) continue;

    for (const child of children) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      if (Number.isSafeInteger(child.tpgid) && child.tpgid > 0) {
        return child.tpgid;
      }
      queue.push(child.pid);
    }
  }

  return null;
}

function isWin32InfraProcess(entry: ProcessEntry): boolean {
  const normalized = entry.name?.trim().toLowerCase();
  return normalized !== undefined && WIN32_INFRA_PROCESS_NAMES.has(normalized);
}

/**
 * Resolve the foreground child process launched inside a Windows shell PTY root PID.
 *
 * - Returns `null` immediately when `rootPtyPid` is NOT an interactive shell
 *   (`powershell.exe`, `pwsh.exe`, `cmd.exe`, `bash`, `zsh`, `sh`), so direct agent
 *   PTYs (`claude.exe`, `codex.exe`, etc.) never lock onto short-lived tool child
 *   processes (`git.exe`, `rg.exe`) and prematurely clear `working`/`blocked` status!
 * - Walks through nested shell wrappers beneath a shell root (bounded hops, cycle-safe),
 *   ignoring Windows ConPTY helper processes (`conhost.exe`, `openconsole.exe`), and
 *   stops descending once a non-shell foreground child (`claude.exe`, `codex.exe`, etc.)
 *   is reached so its own tool children (`git.exe`, `rg.exe`) are never selected instead.
 * - Returns `null` if the shell root has no non-infrastructure child, matching POSIX
 *   `tpgid === rootPtyPid` semantics.
 */
export function resolveWin32ForegroundChild(
  rootPtyPid: number,
  table: ReadonlyMap<number, ProcessEntry>,
): ProcessEntry | null {
  if (!Number.isSafeInteger(rootPtyPid) || rootPtyPid <= 0) {
    return null;
  }

  const root = table.get(rootPtyPid);
  if (!root || !isShellProcessName(root.name)) {
    return null;
  }

  const childrenByParent = new Map<number, ProcessEntry[]>();
  for (const entry of table.values()) {
    if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0 || entry.pid === entry.ppid) {
      continue;
    }
    let list = childrenByParent.get(entry.ppid);
    if (!list) {
      list = [];
      childrenByParent.set(entry.ppid, list);
    }
    list.push(entry);
  }

  const visited = new Set<number>([rootPtyPid]);
  const queue: Array<{ pid: number; depth: number }> = [{ pid: rootPtyPid, depth: 0 }];
  let head = 0;

  let bestNonShell: ProcessEntry | null = null;
  let bestNonShellDepth = 0;
  let bestShell: ProcessEntry | null = null;
  let bestShellDepth = 0;

  while (head < queue.length) {
    const current = queue[head++]!;
    if (current.depth >= MAX_WIN32_DESCENDANT_HOPS) continue;

    const children = childrenByParent.get(current.pid);
    if (!children) continue;

    const nextDepth = current.depth + 1;
    for (const child of children) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);

      if (isWin32InfraProcess(child)) {
        continue;
      }

      if (isShellProcessName(child.name)) {
        if (
          bestShell === null ||
          nextDepth > bestShellDepth ||
          (nextDepth === bestShellDepth && child.pid > bestShell.pid)
        ) {
          bestShell = child;
          bestShellDepth = nextDepth;
        }
        queue.push({ pid: child.pid, depth: nextDepth });
      } else {
        // Non-shell foreground child (e.g. `claude.exe`, `codex.exe`, `node.exe`):
        // select it, and do NOT descend into its short-lived tool child processes!
        if (
          bestNonShell === null ||
          nextDepth > bestNonShellDepth ||
          (nextDepth === bestNonShellDepth && child.pid > bestNonShell.pid)
        ) {
          bestNonShell = child;
          bestNonShellDepth = nextDepth;
        }
      }
    }
  }

  return bestNonShell ?? bestShell;
}

export class ForegroundStatusGuard {
  private readonly platform: NodeJS.Platform;
  private readonly snapshotProcesses: () =>
    | Map<number, ProcessEntry>
    | null
    | Promise<Map<number, ProcessEntry> | null>;
  private readonly isGroupAlive: (pgid: number) => boolean;
  private readonly now: () => number;

  private readonly oscReporters = new Map<string, OscStatusReporterRecord>();
  private readonly resumeOwners = new Map<string, ResumeOwnerRecord>();
  private readonly oscGeneration = new Map<string, number>();
  private readonly resumeGeneration = new Map<string, number>();

  constructor(deps: ForegroundStatusGuardDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.snapshotProcesses =
      deps.snapshotProcesses ?? (() => snapshotProcesses(this.platform));
    this.isGroupAlive =
      deps.isGroupAlive ?? ((pgid) => isProcessGroupAlive(pgid, this.platform));
    this.now = deps.now ?? (() => Date.now());
  }

  private bumpOscGen(ptyId: string): number {
    const next = (this.oscGeneration.get(ptyId) ?? 0) + 1;
    this.oscGeneration.set(ptyId, next);
    return next;
  }

  private bumpResumeGen(ptyId: string): number {
    const next = (this.resumeGeneration.get(ptyId) ?? 0) + 1;
    this.resumeGeneration.set(ptyId, next);
    return next;
  }

  /**
   * Record the foreground child process group (POSIX) or shell child process (Windows)
   * that reported a non-clear OSC 7501 status.
   *
   * - `working`, `blocked`, `idle` (and other transient states) reported by a child
   *   foreground `pgid` (`tpgid > 1 && tpgid !== rootPtyPid` on POSIX) or foreground
   *   child launched inside an interactive shell (`win32`) are tracked and auto-cleared
   *   once that child exits (or its PID is recycled on `win32`).
   * - Direct agent PTYs on Windows (non-shell `rootMeta.engine`, non-shell
   *   `rootMeta.command`, or non-shell root process in the snapshot) are never tracked
   *   against short-lived tool child processes (`git.exe`/`rg.exe`).
   * - `done` and `error` survive normal process exit per OSC 7501 rev 0.4, so any prior
   *   transient reporter entry for `ptyId` is cleared without registering auto-clear.
   */
  async recordOscStatusReporter(
    ptyId: string,
    rootPtyPid: number | undefined,
    state: string,
    rootMeta?: OscReporterRootMeta,
  ): Promise<void> {
    const normalizedState = state.trim().toLowerCase();
    const gen = this.bumpOscGen(ptyId);

    // Always drop any stale reporter synchronously before any async snapshot so a prior
    // `working`/`blocked` child can never clear a newer `done`/`error`/shell status.
    this.oscReporters.delete(ptyId);

    if (
      !normalizedState ||
      normalizedState === "clear" ||
      SURVIVES_EXIT_OSC_STATES.has(normalizedState)
    ) {
      return;
    }

    if (
      rootPtyPid === undefined ||
      !Number.isSafeInteger(rootPtyPid) ||
      rootPtyPid <= 0
    ) {
      return;
    }

    if (this.platform === "win32" && rootMeta) {
      const normalizedEngine = rootMeta.engine?.trim().toLowerCase();
      if (normalizedEngine && normalizedEngine !== "shell") {
        return;
      }
      if (rootMeta.command && !isShellProcessName(rootMeta.command)) {
        return;
      }
    }

    const table = await this.safeSnapshotProcesses();
    if (!table || this.oscGeneration.get(ptyId) !== gen) return;

    if (this.platform === "win32") {
      const child = resolveWin32ForegroundChild(rootPtyPid, table);
      if (child && child.pid !== rootPtyPid) {
        this.oscReporters.set(ptyId, {
          pgid: child.pid,
          rootPtyPid,
          state: normalizedState,
          recordedAt: this.now(),
          ...(child.start ? { start: child.start } : {}),
          trackByProcessSnapshot: true,
        });
      }
      return;
    }

    const tpgid = resolveForegroundPgid(rootPtyPid, table);
    if (tpgid !== null && tpgid > 1 && tpgid !== rootPtyPid) {
      this.oscReporters.set(ptyId, {
        pgid: tpgid,
        rootPtyPid,
        state: normalizedState,
        recordedAt: this.now(),
      });
    }
  }

  clearOscStatusReporter(ptyId: string): void {
    this.bumpOscGen(ptyId);
    this.oscReporters.delete(ptyId);
  }

  /**
   * Record the owning PID of an OSC 7577 resume record together with its process start
   * timestamp (`lstart` on POSIX, ISO `CreationDate` on Windows) when observable,
   * enabling PID-reuse detection on later sweeps.
   */
  async recordResumeOwner(ptyId: string, ownerPid: number): Promise<void> {
    const gen = this.bumpResumeGen(ptyId);
    if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) {
      this.resumeOwners.delete(ptyId);
      return;
    }

    const recordedAt = this.now();
    this.resumeOwners.set(ptyId, { ownerPid, recordedAt });

    const table = await this.safeSnapshotProcesses();
    if (this.resumeGeneration.get(ptyId) !== gen) return;

    const start = table?.get(ownerPid)?.start;
    if (start) {
      this.resumeOwners.set(ptyId, { ownerPid, start, recordedAt });
    }
  }

  clearResumeOwner(ptyId: string): void {
    this.bumpResumeGen(ptyId);
    this.resumeOwners.delete(ptyId);
  }

  removePty(ptyId: string): void {
    this.bumpOscGen(ptyId);
    this.bumpResumeGen(ptyId);
    this.oscReporters.delete(ptyId);
    this.resumeOwners.delete(ptyId);
  }

  /**
   * Prune exited PTYs and detect:
   * - Running PTYs whose child OSC 7501 reporter `pgid`/child has died (excluding `done`/`error`).
   * - Running PTYs whose OSC 7577 owning PID has exited or been recycled (different `start`).
   *
   * Never throws; remains conservative when the OS process table is unavailable (`null`).
   */
  async sweep(runningPtyIds: ReadonlySet<string>): Promise<ForegroundSweepResult> {
    const staleOscStatusPtyIds: string[] = [];
    const staleResumeSpecs: StaleResumeSpec[] = [];

    for (const ptyId of [...this.oscReporters.keys()]) {
      if (!runningPtyIds.has(ptyId)) {
        this.oscReporters.delete(ptyId);
      }
    }
    for (const ptyId of [...this.resumeOwners.keys()]) {
      if (!runningPtyIds.has(ptyId)) {
        this.resumeOwners.delete(ptyId);
      }
    }

    let needsSnapshot = this.resumeOwners.size > 0;
    if (!needsSnapshot) {
      for (const record of this.oscReporters.values()) {
        if (
          record.trackByProcessSnapshot === true &&
          !SURVIVES_EXIT_OSC_STATES.has(record.state)
        ) {
          needsSnapshot = true;
          break;
        }
      }
    }

    const oscSnapshot = [...this.oscReporters.entries()];
    const resumeSnapshot = [...this.resumeOwners.entries()];
    const table = needsSnapshot ? await this.safeSnapshotProcesses() : null;

    for (const [ptyId, record] of oscSnapshot) {
      if (this.oscReporters.get(ptyId) !== record) {
        continue;
      }
      if (SURVIVES_EXIT_OSC_STATES.has(record.state)) {
        continue;
      }

      if (record.trackByProcessSnapshot === true) {
        if (!table) {
          continue;
        }

        const entry = table.get(record.pgid);
        if (!entry) {
          this.oscReporters.delete(ptyId);
          staleOscStatusPtyIds.push(ptyId);
          continue;
        }

        if (record.start && entry.start && entry.start !== record.start) {
          this.oscReporters.delete(ptyId);
          staleOscStatusPtyIds.push(ptyId);
          continue;
        }

        if (!record.start && entry.start) {
          this.oscReporters.set(ptyId, {
            ...record,
            start: entry.start,
          });
        }
        continue;
      }

      if (!this.safeIsGroupAlive(record.pgid)) {
        this.oscReporters.delete(ptyId);
        staleOscStatusPtyIds.push(ptyId);
      }
    }

    if (resumeSnapshot.length > 0 && table) {
      for (const [ptyId, record] of resumeSnapshot) {
        if (this.resumeOwners.get(ptyId) !== record) {
          continue;
        }
        const entry = table.get(record.ownerPid);
        if (!entry) {
          this.resumeOwners.delete(ptyId);
          staleResumeSpecs.push({ ptyId, ownerPid: record.ownerPid });
          continue;
        }

        if (record.start && entry.start && entry.start !== record.start) {
          this.resumeOwners.delete(ptyId);
          staleResumeSpecs.push({ ptyId, ownerPid: record.ownerPid });
          continue;
        }

        // If `recordResumeOwner` ran during a transient snapshot miss, latch `start`
        // once observable so future PID recycling can still be detected.
        if (!record.start && entry.start) {
          this.resumeOwners.set(ptyId, {
            ...record,
            start: entry.start,
          });
        }
      }
    }

    return { staleOscStatusPtyIds, staleResumeSpecs };
  }

  private async safeSnapshotProcesses(): Promise<Map<number, ProcessEntry> | null> {
    try {
      return await this.snapshotProcesses();
    } catch {
      return null;
    }
  }

  private safeIsGroupAlive(pgid: number): boolean {
    try {
      return this.isGroupAlive(pgid);
    } catch {
      // Conservative on unexpected probe error.
      return true;
    }
  }
}
