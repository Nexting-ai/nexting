import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import {
  ManagedPtyError,
  validateLaunchCwd,
  validateWorkspaceGitRef,
  validateWorkspaceIsolationId,
  validateWorkspaceIsolationRequest,
  type CleanupWorkspaceResult,
  type WorkspaceIsolationMode,
  type WorkspaceIsolationRequest,
  type WorkspaceIsolationState,
  type WorkspaceIsolationStatus,
} from "@nexting/managed-pty";
import { ensurePrivateDirectory, safeUnlink } from "./endpoint.js";

const WORKSPACES_STORE_VERSION = 1 as const;
const DEFAULT_GIT_QUERY_TIMEOUT_MS = 15_000;
const DEFAULT_GIT_MUTATION_TIMEOUT_MS = 60_000;
const MAX_EPHEMERAL_INHERIT_RECORDS = 512;
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const MANAGED_WORKSPACE_DIR_NAME_RE = /^ws_[a-f0-9]{16}$/;

export const DEFAULT_WORKSPACE_GC_INTERVAL_MS = 30 * 60_000;
export const DEFAULT_WORKSPACE_RETAINED_CLEAN_TTL_MS = 24 * 60 * 60_000;
export const DEFAULT_WORKSPACE_MAX_CLEANED_HISTORY = 200;

const SANITIZED_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

interface PersistedWorkspaceRecord extends WorkspaceIsolationState {
  baseCommitSha?: string;
  createdBranchOnProvision?: boolean;
  label?: string;
  retainedAt?: number;
}

interface PersistedWorkspacesFile {
  version: typeof WORKSPACES_STORE_VERSION;
  workspaces: PersistedWorkspaceRecord[];
}

export interface WorkspaceProvisionerOptions {
  stateDir: string;
  workspacesDir?: string;
  gitBin?: string;
  gitQueryTimeoutMs?: number;
  gitMutationTimeoutMs?: number;
  gcIntervalMs?: number;
  retainedCleanTtlMs?: number;
  maxCleanedHistory?: number;
  clock?: () => number;
}

export interface CleanupWorkspaceOptions {
  ptyId?: string;
  workspaceIsolationId?: string;
  force?: boolean;
  isPtyRunning: (ptyId: string) => boolean;
  hasManagedPty?: (ptyId: string) => boolean;
  signal?: AbortSignal;
}

export interface SweepRetainedWorkspacesOptions {
  isPtyRunning: (ptyId: string) => boolean;
  now?: number;
  signal?: AbortSignal;
}

export interface WorkspaceSweepResult {
  checked: number;
  cleanedIds: string[];
  skippedUnlandedIds: string[];
  skippedRecentIds: string[];
  skippedRunningIds: string[];
  prunedHistoryCount: number;
}

interface GitExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | string | null;
  enoent: boolean;
  error?: string;
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of SANITIZED_GIT_ENV_KEYS) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = "0";
  if (process.platform !== "win32") {
    env.LC_ALL = "C";
  }
  return env;
}

function isOwnedByCurrentUser(uid: number): boolean {
  if (process.platform === "win32") return true;
  const currentUid = process.getuid?.();
  return currentUid === undefined || uid === currentUid;
}

function canonicalPath(input: string): string {
  const resolved = path.resolve(input);
  try {
    return realpathSync.native(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(canonicalPath(parent), path.basename(resolved));
  }
}

function normalizeForCompare(p: string): string {
  return process.platform === "win32" ? p.toLowerCase() : p;
}

function computeRelativeSubdir(repoRoot: string, cwd: string): string {
  const rootCmp = normalizeForCompare(repoRoot);
  const cwdCmp = normalizeForCompare(cwd);
  if (rootCmp === cwdCmp) return "";
  const rel = path.relative(repoRoot, cwd);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    return "";
  }
  return rel;
}

function sanitizeLabelSlug(label?: string): string {
  if (!label) return "";
  return label
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
}

function toPublicState(record: PersistedWorkspaceRecord): WorkspaceIsolationState {
  return {
    workspaceIsolationId: record.workspaceIsolationId,
    mode: record.mode,
    requestedCwd: record.requestedCwd,
    resolvedCwd: record.resolvedCwd,
    ...(record.repoRoot !== undefined ? { repoRoot: record.repoRoot } : {}),
    ...(record.baseRef !== undefined ? { baseRef: record.baseRef } : {}),
    ...(record.branchName !== undefined ? { branchName: record.branchName } : {}),
    ...(record.isolatedPath !== undefined ? { isolatedPath: record.isolatedPath } : {}),
    provisionedAt: record.provisionedAt,
    ...(record.cleanedAt !== undefined ? { cleanedAt: record.cleanedAt } : {}),
    status: record.status,
    ...(record.ownerPtyId !== undefined ? { ownerPtyId: record.ownerPtyId } : {}),
    ...(record.ownerWorkspaceId !== undefined
      ? { ownerWorkspaceId: record.ownerWorkspaceId }
      : {}),
  };
}

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeOwnerWorkspaceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128 || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  return trimmed;
}

function parsePersistedRecord(
  raw: unknown,
  now: number,
): { record: PersistedWorkspaceRecord; reconciled: boolean } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.workspaceIsolationId === "string" ? obj.workspaceIsolationId : "";
  try {
    validateWorkspaceIsolationId(id);
  } catch {
    return null;
  }
  const mode = obj.mode;
  if (mode !== "inherit" && mode !== "share" && mode !== "branch") return null;
  const requestedCwd = optionalString(obj.requestedCwd);
  const resolvedCwd = optionalString(obj.resolvedCwd);
  if (!requestedCwd || !resolvedCwd) return null;
  if (CONTROL_CHAR_RE.test(requestedCwd) || CONTROL_CHAR_RE.test(resolvedCwd)) return null;
  if (typeof obj.provisionedAt !== "number" || !Number.isFinite(obj.provisionedAt)) return null;
  const status = obj.status;
  if (status !== "active" && status !== "retained" && status !== "cleaned") return null;

  let ownerWorkspaceId: string | undefined;
  if (obj.ownerWorkspaceId !== undefined) {
    ownerWorkspaceId = normalizeOwnerWorkspaceId(obj.ownerWorkspaceId);
    if (!ownerWorkspaceId) return null;
  }

  const repoRoot = optionalString(obj.repoRoot);
  const baseRef = optionalString(obj.baseRef);
  const baseCommitSha = optionalString(obj.baseCommitSha);
  const branchName = optionalString(obj.branchName);
  const isolatedPath = optionalString(obj.isolatedPath);
  const ownerPtyId = optionalString(obj.ownerPtyId);
  const label = optionalString(obj.label);
  const cleanedAt =
    typeof obj.cleanedAt === "number" && Number.isFinite(obj.cleanedAt)
      ? obj.cleanedAt
      : undefined;
  const parsedRetainedAt =
    typeof obj.retainedAt === "number" && Number.isFinite(obj.retainedAt)
      ? obj.retainedAt
      : undefined;

  // Reconcile stale "active" records from a previous daemon instance to "retained".
  const reconciled = status === "active";
  const retainedAt = reconciled ? (parsedRetainedAt ?? now) : parsedRetainedAt;

  return {
    reconciled,
    record: {
      workspaceIsolationId: id,
      mode,
      requestedCwd,
      resolvedCwd,
      ...(repoRoot ? { repoRoot } : {}),
      ...(baseRef ? { baseRef } : {}),
      ...(baseCommitSha ? { baseCommitSha } : {}),
      ...(branchName ? { branchName } : {}),
      ...(isolatedPath ? { isolatedPath } : {}),
      provisionedAt: obj.provisionedAt,
      ...(retainedAt !== undefined ? { retainedAt } : {}),
      ...(cleanedAt !== undefined ? { cleanedAt } : {}),
      status: reconciled ? "retained" : status,
      ...(ownerPtyId ? { ownerPtyId } : {}),
      ...(ownerWorkspaceId ? { ownerWorkspaceId } : {}),
      ...(typeof obj.createdBranchOnProvision === "boolean"
        ? { createdBranchOnProvision: obj.createdBranchOnProvision }
        : {}),
      ...(label ? { label } : {}),
    },
  };
}

export class WorkspaceProvisioner {
  readonly stateDir: string;
  readonly workspacesRoot: string;
  readonly storePath: string;
  readonly gcIntervalMs: number;
  readonly retainedCleanTtlMs: number;
  readonly maxCleanedHistory: number;

  private readonly gitBin: string;
  private readonly gitQueryTimeoutMs: number;
  private readonly gitMutationTimeoutMs: number;
  private readonly clock: () => number;

  private readonly records = new Map<string, PersistedWorkspaceRecord>();
  private readonly ephemeralInheritRecords = new Map<string, PersistedWorkspaceRecord>();
  private readonly workspaceLocks = new Map<string, Promise<void>>();
  private readonly provisioningIds = new Set<string>();

  constructor(options: WorkspaceProvisionerOptions) {
    this.stateDir = path.resolve(options.stateDir);
    this.workspacesRoot = options.workspacesDir
      ? path.resolve(options.workspacesDir)
      : path.join(this.stateDir, "workspaces");
    this.storePath = path.join(this.stateDir, "workspaces.json");
    this.gitBin = options.gitBin ?? "git";
    this.gitQueryTimeoutMs = options.gitQueryTimeoutMs ?? DEFAULT_GIT_QUERY_TIMEOUT_MS;
    this.gitMutationTimeoutMs = options.gitMutationTimeoutMs ?? DEFAULT_GIT_MUTATION_TIMEOUT_MS;
    this.gcIntervalMs =
      typeof options.gcIntervalMs === "number" &&
      Number.isFinite(options.gcIntervalMs) &&
      options.gcIntervalMs >= 0
        ? options.gcIntervalMs
        : DEFAULT_WORKSPACE_GC_INTERVAL_MS;
    this.retainedCleanTtlMs =
      typeof options.retainedCleanTtlMs === "number" &&
      Number.isFinite(options.retainedCleanTtlMs) &&
      options.retainedCleanTtlMs >= 0
        ? options.retainedCleanTtlMs
        : DEFAULT_WORKSPACE_RETAINED_CLEAN_TTL_MS;
    this.maxCleanedHistory =
      typeof options.maxCleanedHistory === "number" &&
      Number.isInteger(options.maxCleanedHistory) &&
      options.maxCleanedHistory >= 0
        ? options.maxCleanedHistory
        : DEFAULT_WORKSPACE_MAX_CLEANED_HISTORY;
    this.clock = options.clock ?? (() => Date.now());

    this.loadFromDisk();
  }

  async provision(
    requestedCwd: string,
    rawRequest: WorkspaceIsolationRequest,
    options?: { ownerWorkspaceId?: string },
  ): Promise<WorkspaceIsolationState> {
    const request = validateWorkspaceIsolationRequest(rawRequest);
    const validatedCwd = validateLaunchCwd(requestedCwd);
    const workspaceIsolationId = `ws_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const now = this.clock();
    const ownerWorkspaceId = normalizeOwnerWorkspaceId(options?.ownerWorkspaceId);

    if (request.mode === "inherit") {
      const record: PersistedWorkspaceRecord = {
        workspaceIsolationId,
        mode: "inherit",
        requestedCwd: validatedCwd,
        resolvedCwd: validatedCwd,
        ...(request.label ? { label: request.label } : {}),
        provisionedAt: now,
        status: "active",
        ...(ownerWorkspaceId ? { ownerWorkspaceId } : {}),
      };
      this.storeEphemeralInherit(record);
      return toPublicState(record);
    }

    // Both "share" and "branch" require an existing directory inside a git repository.
    let canonicalCwd: string;
    try {
      const st = statSync(validatedCwd);
      if (!st.isDirectory()) {
        throw new ManagedPtyError("invalid_cwd", `Working directory is not a directory: ${validatedCwd}`);
      }
      canonicalCwd = canonicalPath(validatedCwd);
    } catch (err) {
      if (err instanceof ManagedPtyError) throw err;
      throw new ManagedPtyError("invalid_cwd", `Working directory does not exist: ${validatedCwd}`);
    }

    const topRes = await this.runGit(
      ["-C", canonicalCwd, "rev-parse", "--show-toplevel"],
      this.gitQueryTimeoutMs,
    );
    if (!topRes.ok || !topRes.stdout.trim()) {
      if (topRes.enoent) {
        throw new ManagedPtyError("workspace_git_unavailable", "git executable is not available");
      }
      throw new ManagedPtyError(
        "workspace_not_git_repo",
        `Workspace isolation mode '${request.mode}' requires a git repository: ${validatedCwd}`,
      );
    }

    const repoRoot = canonicalPath(topRes.stdout.trim());
    const relSubdir = computeRelativeSubdir(repoRoot, canonicalCwd);
    const baseRef = request.baseRef ?? "HEAD";
    const baseCommitSha = await this.resolveCommitSha(repoRoot, baseRef);

    const shortId = workspaceIsolationId.slice("ws_".length, "ws_".length + 12);
    const slug = sanitizeLabelSlug(request.label);
    const branchName =
      request.branchName ?? (slug ? `nexting/ws-${slug}-${shortId}` : `nexting/ws-${shortId}`);
    validateWorkspaceGitRef(branchName, "branchName");

    ensurePrivateDirectory(this.stateDir);
    ensurePrivateDirectory(this.workspacesRoot);
    const workspacesRootReal = canonicalPath(this.workspacesRoot);
    const isolatedPath = path.join(workspacesRootReal, workspaceIsolationId);
    this.assertStrictlyInsideWorkspacesRoot(isolatedPath, workspaceIsolationId);

    this.provisioningIds.add(workspaceIsolationId);
    try {
      if (request.mode === "share") {
        const addRes = await this.runGit(
          ["-C", repoRoot, "worktree", "add", "-b", branchName, isolatedPath, baseCommitSha],
          this.gitMutationTimeoutMs,
        );
        if (!addRes.ok) {
          if (existsSync(isolatedPath)) {
            this.assertStrictlyInsideWorkspacesRoot(isolatedPath, workspaceIsolationId);
            await rm(isolatedPath, { recursive: true, force: true }).catch(() => undefined);
          }
          await this.runGit(["-C", repoRoot, "worktree", "prune"], this.gitQueryTimeoutMs).catch(
            () => undefined,
          );
          throw new ManagedPtyError(
            "workspace_provision_failed",
            `Failed to create git worktree: ${addRes.stderr || addRes.error || "unknown error"}`,
          );
        }
      } else {
        const cloneRes = await this.runGit(
          ["clone", "--local", "--no-hardlinks", repoRoot, isolatedPath],
          this.gitMutationTimeoutMs,
        );
        if (!cloneRes.ok) {
          if (existsSync(isolatedPath)) {
            this.assertStrictlyInsideWorkspacesRoot(isolatedPath, workspaceIsolationId);
            await rm(isolatedPath, { recursive: true, force: true }).catch(() => undefined);
          }
          throw new ManagedPtyError(
            "workspace_provision_failed",
            `Failed to create isolated git clone: ${cloneRes.stderr || cloneRes.error || "unknown error"}`,
          );
        }

        try {
          const hasCommit = await this.runGit(
            ["-C", isolatedPath, "cat-file", "-e", `${baseCommitSha}^{commit}`],
            this.gitQueryTimeoutMs,
          );
          if (!hasCommit.ok) {
            const fetchRes = await this.runGit(
              ["-C", isolatedPath, "fetch", repoRoot, baseCommitSha],
              this.gitMutationTimeoutMs,
            );
            if (!fetchRes.ok) {
              throw new ManagedPtyError(
                "workspace_provision_failed",
                `Failed to fetch baseRef '${baseRef}' into isolated clone: ${fetchRes.stderr || fetchRes.error}`,
              );
            }
          }
          const checkoutRes = await this.runGit(
            ["-C", isolatedPath, "checkout", "-B", branchName, baseCommitSha],
            this.gitMutationTimeoutMs,
          );
          if (!checkoutRes.ok) {
            throw new ManagedPtyError(
              "workspace_provision_failed",
              `Failed to checkout branch '${branchName}': ${checkoutRes.stderr || checkoutRes.error}`,
            );
          }
        } catch (err) {
          if (existsSync(isolatedPath)) {
            this.assertStrictlyInsideWorkspacesRoot(isolatedPath, workspaceIsolationId);
            await rm(isolatedPath, { recursive: true, force: true }).catch(() => undefined);
          }
          if (err instanceof ManagedPtyError) throw err;
          throw new ManagedPtyError(
            "workspace_provision_failed",
            err instanceof Error ? err.message : String(err),
          );
        }
      }

      let resolvedCwd = isolatedPath;
      if (relSubdir) {
        const candidateSubdir = path.join(isolatedPath, relSubdir);
        try {
          if (existsSync(candidateSubdir) && statSync(candidateSubdir).isDirectory()) {
            resolvedCwd = candidateSubdir;
          }
        } catch {
          resolvedCwd = isolatedPath;
        }
      }

      const record: PersistedWorkspaceRecord = {
        workspaceIsolationId,
        mode: request.mode,
        requestedCwd: canonicalCwd,
        resolvedCwd,
        repoRoot,
        baseRef,
        baseCommitSha,
        branchName,
        isolatedPath,
        provisionedAt: now,
        status: "active",
        ...(ownerWorkspaceId ? { ownerWorkspaceId } : {}),
        ...(request.mode === "share" ? { createdBranchOnProvision: true } : {}),
        ...(request.label ? { label: request.label } : {}),
      };

      this.records.set(workspaceIsolationId, record);
      this.persistToDisk();
      return toPublicState(record);
    } finally {
      this.provisioningIds.delete(workspaceIsolationId);
    }
  }

  bindOwnerPty(
    workspaceIsolationId: string,
    ptyId: string,
    ownerWorkspaceId?: string,
  ): WorkspaceIsolationState | null {
    const normalizedWsId = normalizeOwnerWorkspaceId(ownerWorkspaceId);
    const persisted = this.records.get(workspaceIsolationId);
    if (persisted) {
      persisted.ownerPtyId = ptyId;
      if (normalizedWsId !== undefined) {
        persisted.ownerWorkspaceId = normalizedWsId;
      }
      this.persistToDisk();
      return toPublicState(persisted);
    }
    const ephemeral = this.ephemeralInheritRecords.get(workspaceIsolationId);
    if (ephemeral) {
      ephemeral.ownerPtyId = ptyId;
      if (normalizedWsId !== undefined) {
        ephemeral.ownerWorkspaceId = normalizedWsId;
      }
      return toPublicState(ephemeral);
    }
    return null;
  }

  setOwnerWorkspaceId(ptyId: string, ownerWorkspaceId?: string): WorkspaceIsolationState | null {
    const normalizedWsId = normalizeOwnerWorkspaceId(ownerWorkspaceId);
    if (normalizedWsId === undefined) return null;
    for (const record of this.records.values()) {
      if (record.ownerPtyId === ptyId) {
        if (record.ownerWorkspaceId !== normalizedWsId) {
          record.ownerWorkspaceId = normalizedWsId;
          this.persistToDisk();
        }
        return toPublicState(record);
      }
    }
    for (const record of this.ephemeralInheritRecords.values()) {
      if (record.ownerPtyId === ptyId) {
        record.ownerWorkspaceId = normalizedWsId;
        return toPublicState(record);
      }
    }
    return null;
  }

  markPtyExited(ptyId: string): WorkspaceIsolationState | null {
    for (const record of this.records.values()) {
      if (record.ownerPtyId === ptyId) {
        if (record.status === "active") {
          record.status = "retained";
          record.retainedAt = this.clock();
          this.persistToDisk();
        }
        return toPublicState(record);
      }
    }
    for (const record of this.ephemeralInheritRecords.values()) {
      if (record.ownerPtyId === ptyId) {
        if (record.status === "active") {
          record.status = "retained";
          record.retainedAt = this.clock();
        }
        return toPublicState(record);
      }
    }
    return null;
  }

  /**
   * Immediately remove a freshly provisioned workspace when PTY spawn fails
   * so no orphan worktree, clone directory, or branch leaks.
   */
  async rollback(workspaceIsolationId: string): Promise<void> {
    if (this.ephemeralInheritRecords.has(workspaceIsolationId)) {
      this.ephemeralInheritRecords.delete(workspaceIsolationId);
      return;
    }

    const record = this.records.get(workspaceIsolationId);
    if (!record) return;

    await this.withWorkspaceLock(workspaceIsolationId, async () => {
      const current = this.records.get(workspaceIsolationId);
      if (!current) return;
      if (current.isolatedPath) {
        this.assertStrictlyInsideWorkspacesRoot(current.isolatedPath, current.workspaceIsolationId);
        await this.removeIsolatedDirectory(current);
      }
      if (
        current.mode === "share" &&
        current.createdBranchOnProvision &&
        current.repoRoot &&
        current.branchName &&
        existsSync(current.repoRoot)
      ) {
        await this.runGit(
          ["-C", current.repoRoot, "branch", "-D", current.branchName],
          this.gitQueryTimeoutMs,
        ).catch(() => undefined);
      }
      this.records.delete(workspaceIsolationId);
      this.persistToDisk();
    });
  }

  get(workspaceIsolationId: string): WorkspaceIsolationState | null {
    const rec =
      this.records.get(workspaceIsolationId) ??
      this.ephemeralInheritRecords.get(workspaceIsolationId);
    return rec ? toPublicState(rec) : null;
  }

  findByPtyId(ptyId: string): WorkspaceIsolationState | null {
    for (const rec of this.records.values()) {
      if (rec.ownerPtyId === ptyId) return toPublicState(rec);
    }
    for (const rec of this.ephemeralInheritRecords.values()) {
      if (rec.ownerPtyId === ptyId) return toPublicState(rec);
    }
    return null;
  }

  list(options?: { includeCleaned?: boolean }): WorkspaceIsolationState[] {
    const includeCleaned = options?.includeCleaned !== false;
    const out: WorkspaceIsolationState[] = [];
    for (const rec of this.records.values()) {
      if (!includeCleaned && rec.status === "cleaned") continue;
      out.push(toPublicState(rec));
    }
    out.sort((a, b) => b.provisionedAt - a.provisionedAt);
    return out;
  }

  async cleanup(options: CleanupWorkspaceOptions): Promise<CleanupWorkspaceResult> {
    const { result } = await this.cleanupInternal(options);
    return result;
  }

  /**
   * Conservatively garbage-collect expired, clean retained workspaces and cap
   * persisted `"cleaned"` history in `workspaces.json`.
   *
   * Safety invariant:
   * - Never touches `"inherit"` workspaces.
   * - Never touches any workspace whose owning PTY is still running.
   * - Never touches any retained workspace younger than `retainedCleanTtlMs`.
   * - Strictly uses `force: false` so workspaces with dirty files or unmerged
   *   commits are NEVER deleted.
   * - Fails closed on any git inspection or path-confinement error.
   */
  async sweepRetained(opts: SweepRetainedWorkspacesOptions): Promise<WorkspaceSweepResult> {
    const now =
      typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : this.clock();
    const isRunningSafe = (ptyId: string): boolean => {
      try {
        return opts.isPtyRunning(ptyId) === true;
      } catch {
        // Fail closed: if liveness check throws, treat PTY as still running.
        return true;
      }
    };
    const result: WorkspaceSweepResult = {
      checked: 0,
      cleanedIds: [],
      skippedUnlandedIds: [],
      skippedRecentIds: [],
      skippedRunningIds: [],
      prunedHistoryCount: 0,
    };

    const candidateIds = [...this.records.keys()];
    for (const id of candidateIds) {
      if (opts.signal?.aborted) {
        return result;
      }
      const record = this.records.get(id);
      if (!record || record.mode === "inherit" || record.status === "cleaned") {
        continue;
      }

      result.checked += 1;

      if (record.ownerPtyId && isRunningSafe(record.ownerPtyId)) {
        result.skippedRunningIds.push(id);
        continue;
      }

      if (record.status === "active") {
        if (!record.ownerPtyId) {
          // Freshly provisioned / mid-spawn active workspace: never touch.
          result.skippedRunningIds.push(id);
          continue;
        }
        // Owner PTY is no longer running (e.g. missed exit notification):
        // conservatively transition to "retained" and wait a full TTL window.
        record.status = "retained";
        record.retainedAt = record.retainedAt ?? now;
        try {
          this.persistToDisk();
        } catch {
          // Best-effort persistence; fail closed for this sweep
        }
        result.skippedRecentIds.push(id);
        continue;
      }

      const retainedSince = record.retainedAt ?? record.provisionedAt;
      if (now - retainedSince < this.retainedCleanTtlMs) {
        result.skippedRecentIds.push(id);
        continue;
      }

      if (opts.signal?.aborted) {
        return result;
      }

      try {
        const { result: cleanupResult, prunedHistoryCount } = await this.cleanupInternal(
          {
            workspaceIsolationId: id,
            force: false,
            isPtyRunning: isRunningSafe,
            ...(opts.signal ? { signal: opts.signal } : {}),
          },
          now,
        );
        result.prunedHistoryCount += prunedHistoryCount;
        if (cleanupResult.cleaned) {
          result.cleanedIds.push(id);
        } else if (cleanupResult.reason === "workspace_unlanded_changes") {
          result.skippedUnlandedIds.push(id);
        }
      } catch (err) {
        if (opts.signal?.aborted) {
          return result;
        }
        if (err instanceof ManagedPtyError && err.code === "workspace_pty_still_running") {
          result.skippedRunningIds.push(id);
        }
        // Fail closed on inspection/confinement errors without blocking other entries.
      }
    }

    if (opts.signal?.aborted) {
      return result;
    }

    await this.sweepUntrackedOrphanDirs(now, result, opts.signal);

    if (opts.signal?.aborted) {
      return result;
    }

    try {
      result.prunedHistoryCount += this.pruneCleanedHistory();
    } catch {
      // Best-effort history pruning
    }

    return result;
  }

  /**
   * Prune persisted `"cleaned"` records exceeding `maxCleanedHistory` (oldest
   * `cleanedAt` first), never evicting `"active"` or `"retained"` records.
   */
  pruneCleanedHistory(): number {
    const removed = this.pruneCleanedHistoryInMemory();
    if (removed > 0) {
      this.persistToDisk();
    }
    return removed;
  }

  private pruneCleanedHistoryInMemory(): number {
    const cleanedEntries: Array<{ id: string; sortTs: number; order: number }> = [];
    let order = 0;
    for (const [id, rec] of this.records.entries()) {
      if (rec.status === "cleaned") {
        cleanedEntries.push({
          id,
          sortTs: rec.cleanedAt ?? rec.provisionedAt,
          order,
        });
      }
      order += 1;
    }

    const excess = cleanedEntries.length - this.maxCleanedHistory;
    if (excess <= 0) return 0;

    cleanedEntries.sort((a, b) => a.sortTs - b.sortTs || a.order - b.order);
    for (let i = 0; i < excess; i++) {
      this.records.delete(cleanedEntries[i]!.id);
    }
    return excess;
  }

  private markRecordCleanedAndPersist(target: PersistedWorkspaceRecord, cleanedAt?: number): number {
    target.status = "cleaned";
    target.cleanedAt = cleanedAt ?? this.clock();
    if (this.records.has(target.workspaceIsolationId)) {
      // Refresh insertion order so tie-breaking on equal timestamps keeps the newest cleaned record.
      this.records.delete(target.workspaceIsolationId);
      this.records.set(target.workspaceIsolationId, target);
    }
    const pruned = this.pruneCleanedHistoryInMemory();
    this.persistToDisk();
    return pruned;
  }

  private async cleanupInternal(
    options: CleanupWorkspaceOptions,
    nowOverride?: number,
  ): Promise<{ result: CleanupWorkspaceResult; prunedHistoryCount: number }> {
    const rawWsId = options.workspaceIsolationId;
    const rawPtyId = options.ptyId;

    const wsId = rawWsId !== undefined ? validateWorkspaceIsolationId(rawWsId) : undefined;
    const ptyId =
      typeof rawPtyId === "string" && rawPtyId.trim()
        ? rawPtyId.trim()
        : rawPtyId !== undefined
          ? (() => {
              throw new ManagedPtyError("invalid_workspace_cleanup", "ptyId must be non-empty");
            })()
          : undefined;
    if (ptyId && CONTROL_CHAR_RE.test(ptyId)) {
      throw new ManagedPtyError("invalid_workspace_cleanup", "ptyId contains control characters");
    }
    if (!wsId && !ptyId) {
      throw new ManagedPtyError(
        "invalid_workspace_cleanup",
        "Either ptyId or workspaceIsolationId is required",
      );
    }

    let record: PersistedWorkspaceRecord | undefined;
    if (wsId) {
      record = this.records.get(wsId) ?? this.ephemeralInheritRecords.get(wsId);
      if (!record) {
        if (wsId.startsWith("inherit:")) {
          const derivedPtyId = wsId.slice("inherit:".length);
          if (options.hasManagedPty?.(derivedPtyId)) {
            return {
              result: {
                ok: true,
                workspaceIsolationId: wsId,
                mode: "inherit",
                cleaned: false,
                status: "retained",
                reason: "inherit_not_owned",
              },
              prunedHistoryCount: 0,
            };
          }
        }
        throw new ManagedPtyError("workspace_not_found", `Unknown workspace: ${wsId}`);
      }
      if (ptyId && record.ownerPtyId && record.ownerPtyId !== ptyId) {
        throw new ManagedPtyError(
          "workspace_owner_mismatch",
          `Workspace ${wsId} is not owned by PTY ${ptyId}`,
        );
      }
    } else if (ptyId) {
      for (const candidate of this.records.values()) {
        if (candidate.ownerPtyId === ptyId) {
          record = candidate;
          break;
        }
      }
      if (!record) {
        for (const candidate of this.ephemeralInheritRecords.values()) {
          if (candidate.ownerPtyId === ptyId) {
            record = candidate;
            break;
          }
        }
      }
      if (!record) {
        if (options.hasManagedPty?.(ptyId)) {
          return {
            result: {
              ok: true,
              workspaceIsolationId: `inherit:${ptyId}`,
              mode: "inherit",
              cleaned: false,
              status: "retained",
              reason: "inherit_not_owned",
            },
            prunedHistoryCount: 0,
          };
        }
        throw new ManagedPtyError("workspace_not_found", `No workspace found for PTY: ${ptyId}`);
      }
    }

    const target = record!;

    return this.withWorkspaceLock(target.workspaceIsolationId, async () => {
      const now = nowOverride ?? this.clock();

      if (target.mode === "inherit") {
        if (
          target.status === "active" &&
          (!target.ownerPtyId || !options.isPtyRunning(target.ownerPtyId))
        ) {
          target.status = "retained";
          target.retainedAt = target.retainedAt ?? now;
        }
        return {
          result: {
            ok: true,
            workspaceIsolationId: target.workspaceIsolationId,
            mode: "inherit",
            cleaned: false,
            status: "retained",
            reason: "inherit_not_owned",
          },
          prunedHistoryCount: 0,
        };
      }

      if (target.ownerPtyId && options.isPtyRunning(target.ownerPtyId)) {
        throw new ManagedPtyError(
          "workspace_pty_still_running",
          `Cannot clean up workspace ${target.workspaceIsolationId} while PTY ${target.ownerPtyId} is still running`,
        );
      }

      if (target.status === "cleaned") {
        return {
          result: {
            ok: true,
            workspaceIsolationId: target.workspaceIsolationId,
            mode: target.mode,
            cleaned: true,
            status: "cleaned",
            reason: "already_cleaned",
          },
          prunedHistoryCount: 0,
        };
      }

      if (!target.isolatedPath) {
        throw new ManagedPtyError(
          "workspace_path_escaped",
          `Workspace ${target.workspaceIsolationId} has no isolatedPath`,
        );
      }

      // Hard confinement guard BEFORE inspecting or removing anything on disk.
      this.assertStrictlyInsideWorkspacesRoot(target.isolatedPath, target.workspaceIsolationId);

      if (!existsSync(target.isolatedPath)) {
        if (target.mode === "share" && target.repoRoot && existsSync(target.repoRoot)) {
          await this.runGit(["-C", target.repoRoot, "worktree", "prune"], this.gitQueryTimeoutMs).catch(
            () => undefined,
          );
        }
        const prunedHistoryCount = this.markRecordCleanedAndPersist(target, now);
        return {
          result: {
            ok: true,
            workspaceIsolationId: target.workspaceIsolationId,
            mode: target.mode,
            cleaned: true,
            status: "cleaned",
          },
          prunedHistoryCount,
        };
      }

      if (options.signal?.aborted) {
        throw new ManagedPtyError("workspace_sweep_aborted", "Workspace cleanup aborted");
      }

      if (options.force !== true) {
        const dirtyFiles = await this.countDirtyFiles(target.isolatedPath, options.signal);
        const unmergedCommits = await this.countUnmergedCommits(target, options.signal);
        if (dirtyFiles > 0 || unmergedCommits > 0) {
          if (target.status !== "retained") {
            target.status = "retained";
            target.retainedAt = target.retainedAt ?? now;
            this.persistToDisk();
          }
          return {
            result: {
              ok: false,
              workspaceIsolationId: target.workspaceIsolationId,
              mode: target.mode,
              cleaned: false,
              status: "retained",
              reason: "workspace_unlanded_changes",
              unlanded: {
                dirtyFiles,
                unmergedCommits,
              },
            },
            prunedHistoryCount: 0,
          };
        }
      }

      if (options.signal?.aborted) {
        throw new ManagedPtyError("workspace_sweep_aborted", "Workspace cleanup aborted");
      }

      // Re-assert confinement immediately before deletion (TOCTOU defense).
      this.assertStrictlyInsideWorkspacesRoot(target.isolatedPath, target.workspaceIsolationId);
      await this.removeIsolatedDirectory(target);

      const prunedHistoryCount = this.markRecordCleanedAndPersist(target, now);

      return {
        result: {
          ok: true,
          workspaceIsolationId: target.workspaceIsolationId,
          mode: target.mode,
          cleaned: true,
          status: "cleaned",
        },
        prunedHistoryCount,
      };
    });
  }

  /**
   * Hard path-confinement guard: asserts that `targetPath` is not a symlink,
   * `<workspacesRoot>` is not a symlink, and the canonicalized `targetPath`
   * sits strictly inside `<workspacesRoot>`.
   */
  assertStrictlyInsideWorkspacesRoot(targetPath: string, expectedWorkspaceId?: string): void {
    if (typeof targetPath !== "string" || !targetPath.trim() || CONTROL_CHAR_RE.test(targetPath)) {
      throw new ManagedPtyError("workspace_path_escaped", "Invalid workspace target path");
    }

    try {
      const rootStat = lstatSync(this.workspacesRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new ManagedPtyError(
          "workspace_path_escaped",
          `Workspaces root is a symlink or non-directory: ${this.workspacesRoot}`,
        );
      }
      if (!isOwnedByCurrentUser(rootStat.uid)) {
        throw new ManagedPtyError(
          "workspace_path_escaped",
          `Workspaces root is not owned by current user`,
        );
      }
    } catch (err) {
      if (err instanceof ManagedPtyError) throw err;
      // workspacesRoot may not exist yet before first provision; canonicalPath handles ancestor resolution
    }

    const resolvedTarget = path.resolve(targetPath);
    try {
      const targetStat = lstatSync(resolvedTarget);
      if (targetStat.isSymbolicLink()) {
        throw new ManagedPtyError(
          "workspace_path_escaped",
          `Refusing symlinked workspace target: ${resolvedTarget}`,
        );
      }
    } catch (err) {
      if (err instanceof ManagedPtyError) throw err;
      // Target may not exist yet (pre-provision) or already removed
    }

    const rootReal = canonicalPath(this.workspacesRoot);
    const targetReal = canonicalPath(resolvedTarget);
    const rel = path.relative(normalizeForCompare(rootReal), normalizeForCompare(targetReal));

    if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new ManagedPtyError(
        "workspace_path_escaped",
        `Workspace path escapes workspacesRoot: ${resolvedTarget}`,
      );
    }

    // Require direct child directory under workspacesRoot (no nested escapes)
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    if (segments.length !== 1) {
      throw new ManagedPtyError(
        "workspace_path_escaped",
        `Workspace path must be a direct child of workspacesRoot: ${resolvedTarget}`,
      );
    }
    if (
      expectedWorkspaceId &&
      normalizeForCompare(segments[0]!) !== normalizeForCompare(expectedWorkspaceId)
    ) {
      throw new ManagedPtyError(
        "workspace_path_escaped",
        `Workspace path basename does not match workspaceIsolationId`,
      );
    }
  }

  private async removeIsolatedDirectory(record: PersistedWorkspaceRecord): Promise<void> {
    const isolatedPath = record.isolatedPath;
    if (!isolatedPath) return;

    this.assertStrictlyInsideWorkspacesRoot(isolatedPath, record.workspaceIsolationId);

    if (record.mode === "share" && record.repoRoot && existsSync(record.repoRoot)) {
      await this.runGit(
        ["-C", record.repoRoot, "worktree", "remove", "--force", isolatedPath],
        this.gitMutationTimeoutMs,
      ).catch(() => undefined);
      await this.runGit(
        ["-C", record.repoRoot, "worktree", "prune"],
        this.gitQueryTimeoutMs,
      ).catch(() => undefined);
    }

    if (existsSync(isolatedPath)) {
      this.assertStrictlyInsideWorkspacesRoot(isolatedPath, record.workspaceIsolationId);
      await rm(isolatedPath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
      if (record.mode === "share" && record.repoRoot && existsSync(record.repoRoot)) {
        await this.runGit(
          ["-C", record.repoRoot, "worktree", "prune"],
          this.gitQueryTimeoutMs,
        ).catch(() => undefined);
      }
    }
  }

  private async resolveCommitSha(repoRoot: string, ref: string): Promise<string> {
    validateWorkspaceGitRef(ref, "baseRef");
    const res = await this.runGit(
      ["-C", repoRoot, "rev-parse", "--verify", `${ref}^{commit}`],
      this.gitQueryTimeoutMs,
    );
    const sha = res.stdout.trim();
    if (!res.ok || !/^[0-9a-f]{40,64}$/i.test(sha)) {
      throw new ManagedPtyError(
        "workspace_invalid_base_ref",
        `Failed to resolve git baseRef '${ref}': ${res.stderr || res.error || "invalid commit"}`,
      );
    }
    return sha;
  }

  private async countDirtyFiles(isolatedPath: string, signal?: AbortSignal): Promise<number> {
    const res = await this.runGit(
      ["-C", isolatedPath, "status", "--porcelain", "--untracked-files=normal", "--ignored"],
      this.gitQueryTimeoutMs,
      signal,
    );
    if (!res.ok) {
      throw new ManagedPtyError(
        "workspace_inspect_failed",
        `Failed to inspect git status in isolated workspace: ${res.stderr || res.error}`,
      );
    }
    return res.stdout
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0).length;
  }

  private async isAncestorInRepo(
    repoRoot: string,
    candidateSha: string,
    targetRef: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const res = await this.runGit(
      ["-C", repoRoot, "merge-base", "--is-ancestor", candidateSha, targetRef],
      this.gitQueryTimeoutMs,
      signal,
    );
    return res.ok;
  }

  private async isCommitContainedInRepo(
    repoRoot: string,
    candidateSha: string,
    baseRef?: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const existsRes = await this.runGit(
      ["-C", repoRoot, "cat-file", "-e", `${candidateSha}^{commit}`],
      this.gitQueryTimeoutMs,
      signal,
    );
    if (!existsRes.ok) {
      return false;
    }
    if (await this.isAncestorInRepo(repoRoot, candidateSha, "HEAD", signal)) {
      return true;
    }
    if (baseRef && baseRef !== "HEAD") {
      if (await this.isAncestorInRepo(repoRoot, candidateSha, baseRef, signal)) {
        return true;
      }
    }
    const containsRes = await this.runGit(
      [
        "-C",
        repoRoot,
        "for-each-ref",
        "--format=%(refname)",
        "--contains",
        candidateSha,
        "refs/heads",
        "refs/tags",
      ],
      this.gitQueryTimeoutMs,
      signal,
    );
    return containsRes.ok && containsRes.stdout.trim().length > 0;
  }

  // Branch reachability cannot prove a tag was copied: an annotated tag can
  // hold unique data even when its target is already in the source repository.
  private async countUnsavedTags(
    isolatedPath: string,
    sourcePath: string | undefined,
    signal?: AbortSignal,
  ): Promise<number> {
    const listTags = async (dir: string): Promise<string[]> => {
      const result = await this.runGit(
        ["-C", dir, "for-each-ref", "--format=%(objectname) %(refname)", "refs/tags"],
        this.gitQueryTimeoutMs,
        signal,
      );
      // Git can warn about a broken ref and omit it while still exiting zero.
      if (!result.ok || result.stderr.trim()) {
        throw new ManagedPtyError(
          "workspace_inspect_failed",
          `Failed to inspect git tags: ${result.stderr || result.error}`,
        );
      }
      return result.stdout.split(/\r?\n/).filter(Boolean);
    };
    const tags = await listTags(isolatedPath);
    if (!tags.length || !sourcePath || !path.isAbsolute(sourcePath) || !existsSync(sourcePath)) {
      return tags.length;
    }
    const saved = new Set(await listTags(sourcePath));
    return tags.filter((tag) => !saved.has(tag)).length;
  }

  private async countUnmergedCommits(
    record: PersistedWorkspaceRecord,
    signal?: AbortSignal,
  ): Promise<number> {
    const isolatedPath = record.isolatedPath!;
    const baseSha = record.baseCommitSha;

    if (record.mode === "branch") {
      const stashRes = await this.runGit(
        ["-C", isolatedPath, "stash", "list"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!stashRes.ok) {
        throw new ManagedPtyError(
          "workspace_inspect_failed",
          `Failed to inspect git stash in isolated clone: ${stashRes.stderr || stashRes.error}`,
        );
      }
      let stashCount = stashRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0).length;
      if (stashCount === 0) {
        const stashRefRes = await this.runGit(
          ["-C", isolatedPath, "rev-parse", "--verify", "--quiet", "refs/stash"],
          this.gitQueryTimeoutMs,
          signal,
        );
        if (stashRefRes.ok && stashRefRes.stdout.trim()) {
          stashCount = 1;
        } else if (!stashRefRes.ok && stashRefRes.code !== 1) {
          throw new ManagedPtyError(
            "workspace_inspect_failed",
            `Failed to inspect refs/stash in isolated clone: ${stashRefRes.stderr || stashRefRes.error}`,
          );
        }
      }

      const unsavedRefs = stashCount + await this.countUnsavedTags(isolatedPath, record.repoRoot, signal);
      const tipsRes = await this.runGit(
        ["-C", isolatedPath, "rev-parse", "--branches", "HEAD"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!tipsRes.ok) {
        throw new ManagedPtyError(
          "workspace_inspect_failed",
          `Failed to enumerate branches in isolated clone: ${tipsRes.stderr || tipsRes.error}`,
        );
      }
      const rawLines = tipsRes.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (rawLines.length === 0 || rawLines.some((line) => !/^[0-9a-f]{40,64}$/i.test(line))) {
        throw new ManagedPtyError(
          "workspace_inspect_failed",
          "Unexpected git rev-parse output when enumerating isolated clone branches",
        );
      }
      const tips = [...new Set(rawLines)];
      const repoRootExists = Boolean(record.repoRoot && existsSync(record.repoRoot));

      const unmergedTips: string[] = [];
      for (const tip of tips) {
        if (signal?.aborted) {
          throw new ManagedPtyError("workspace_sweep_aborted", "Workspace inspection aborted");
        }
        if (baseSha) {
          if (tip === baseSha) continue;
          if (await this.isAncestorInRepo(isolatedPath, tip, baseSha, signal)) {
            continue;
          }
        }
        if (repoRootExists && record.repoRoot) {
          if (await this.isCommitContainedInRepo(record.repoRoot, tip, record.baseRef, signal)) {
            continue;
          }
        }
        unmergedTips.push(tip);
      }

      if (unmergedTips.length === 0) {
        return unsavedRefs;
      }

      if (!baseSha) {
        return unmergedTips.length + unsavedRefs;
      }

      const revList = await this.runGit(
        ["-C", isolatedPath, "rev-list", "--count", ...unmergedTips, "--not", baseSha],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!revList.ok) {
        throw new ManagedPtyError(
          "workspace_inspect_failed",
          `Failed to count unmerged commits across isolated clone branches: ${revList.stderr || revList.error}`,
        );
      }
      const commitCount = Number.parseInt(revList.stdout.trim(), 10);
      if (!Number.isFinite(commitCount) || commitCount < 0) {
        throw new ManagedPtyError("workspace_inspect_failed", "Unexpected git rev-list output");
      }
      return Math.max(1, commitCount) + unsavedRefs;
    }

    const headRes = await this.runGit(
      ["-C", isolatedPath, "rev-parse", "--verify", "HEAD^{commit}"],
      this.gitQueryTimeoutMs,
      signal,
    );
    if (!headRes.ok) {
      throw new ManagedPtyError(
        "workspace_inspect_failed",
        `Failed to resolve HEAD in isolated workspace: ${headRes.stderr || headRes.error}`,
      );
    }
    const headSha = headRes.stdout.trim();

    if (!baseSha) {
      if (record.repoRoot && existsSync(record.repoRoot)) {
        const merged = await this.isAncestorInRepo(record.repoRoot, headSha, "HEAD", signal);
        return merged ? 0 : 1;
      }
      return 1;
    }

    if (headSha === baseSha) {
      return 0;
    }

    // If the isolated workspace HEAD is already merged into repoRoot's HEAD (or baseRef),
    // treat all commits as landed (unmergedCommits === 0).
    if (record.repoRoot && existsSync(record.repoRoot)) {
      if (await this.isAncestorInRepo(record.repoRoot, headSha, "HEAD", signal)) {
        return 0;
      }
      if (record.baseRef && record.baseRef !== "HEAD") {
        if (await this.isAncestorInRepo(record.repoRoot, headSha, record.baseRef, signal)) {
          return 0;
        }
      }
    }

    const revList = await this.runGit(
      ["-C", isolatedPath, "rev-list", "--count", `${baseSha}..HEAD`],
      this.gitQueryTimeoutMs,
      signal,
    );
    if (!revList.ok) {
      throw new ManagedPtyError(
        "workspace_inspect_failed",
        `Failed to count unmerged commits: ${revList.stderr || revList.error}`,
      );
    }
    const count = Number.parseInt(revList.stdout.trim(), 10);
    if (!Number.isFinite(count) || count < 0) {
      throw new ManagedPtyError("workspace_inspect_failed", "Unexpected git rev-list output");
    }
    return count;
  }

  private runGit(
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<GitExecResult> {
    if (signal?.aborted) {
      return Promise.resolve({
        ok: false,
        stdout: "",
        stderr: "aborted",
        code: "ABORT_ERR",
        enoent: false,
        error: "aborted",
      });
    }
    return new Promise<GitExecResult>((resolve) => {
      execFile(
        this.gitBin,
        [...args],
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          encoding: "utf8",
          env: buildSanitizedGitEnv(),
          ...(signal ? { signal } : {}),
        },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({
              ok: true,
              stdout: typeof stdout === "string" ? stdout : "",
              stderr: typeof stderr === "string" ? stderr : "",
              code: 0,
              enoent: false,
            });
            return;
          }
          const errObj = error as NodeJS.ErrnoException & { code?: number | string };
          resolve({
            ok: false,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: (typeof stderr === "string" ? stderr : "").trim(),
            code: errObj.code ?? null,
            enoent: errObj.code === "ENOENT",
            error: error.message,
          });
        },
      );
    });
  }

  private storeEphemeralInherit(record: PersistedWorkspaceRecord): void {
    this.ephemeralInheritRecords.delete(record.workspaceIsolationId);
    this.ephemeralInheritRecords.set(record.workspaceIsolationId, record);
    while (this.ephemeralInheritRecords.size > MAX_EPHEMERAL_INHERIT_RECORDS) {
      const oldestKey = this.ephemeralInheritRecords.keys().next().value;
      if (!oldestKey) break;
      this.ephemeralInheritRecords.delete(oldestKey);
    }
  }

  private async withWorkspaceLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (this.workspaceLocks.has(key)) {
      await this.workspaceLocks.get(key);
    }
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.workspaceLocks.set(key, gate);
    try {
      return await fn();
    } finally {
      if (this.workspaceLocks.get(key) === gate) {
        this.workspaceLocks.delete(key);
      }
      release();
    }
  }

  private async sweepUntrackedOrphanDirs(
    now: number,
    result: WorkspaceSweepResult,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    let rootStat;
    try {
      rootStat = lstatSync(this.workspacesRoot);
    } catch {
      return;
    }
    if (
      rootStat.isSymbolicLink() ||
      !rootStat.isDirectory() ||
      !isOwnedByCurrentUser(rootStat.uid)
    ) {
      return;
    }

    let entries: string[];
    try {
      entries = readdirSync(this.workspacesRoot);
    } catch {
      return;
    }

    const workspacesRootReal = canonicalPath(this.workspacesRoot);

    for (const entryName of entries) {
      if (signal?.aborted) return;
      if (!MANAGED_WORKSPACE_DIR_NAME_RE.test(entryName)) continue;
      if (
        this.records.has(entryName) ||
        this.ephemeralInheritRecords.has(entryName) ||
        this.provisioningIds.has(entryName) ||
        this.workspaceLocks.has(entryName)
      ) {
        continue;
      }

      await this.withWorkspaceLock(entryName, async () => {
        if (signal?.aborted) return;
        if (
          this.records.has(entryName) ||
          this.ephemeralInheritRecords.has(entryName) ||
          this.provisioningIds.has(entryName)
        ) {
          return;
        }

        const candidatePath = path.join(workspacesRootReal, entryName);
        let entryStat;
        try {
          entryStat = lstatSync(candidatePath);
        } catch {
          return;
        }
        if (
          entryStat.isSymbolicLink() ||
          !entryStat.isDirectory() ||
          !isOwnedByCurrentUser(entryStat.uid)
        ) {
          return;
        }

        try {
          this.assertStrictlyInsideWorkspacesRoot(candidatePath, entryName);
        } catch {
          return;
        }

        result.checked += 1;

        if (now - entryStat.mtimeMs < this.retainedCleanTtlMs) {
          result.skippedRecentIds.push(entryName);
          return;
        }

        const inspection = await this.inspectOrphanWorkspaceDir(candidatePath, signal);
        if (signal?.aborted) return;
        if (inspection.verdict === "unlanded") {
          result.skippedUnlandedIds.push(entryName);
          return;
        }
        if (inspection.verdict !== "clean") {
          // Fail closed: leave unknown or uninspectable directories untouched.
          return;
        }

        // Re-assert confinement immediately before deletion (TOCTOU defense).
        try {
          this.assertStrictlyInsideWorkspacesRoot(candidatePath, entryName);
        } catch {
          return;
        }

        if (signal?.aborted) return;

        try {
          if (
            inspection.kind === "worktree" &&
            inspection.parentRepoRoot &&
            existsSync(inspection.parentRepoRoot)
          ) {
            await this.runGit(
              ["-C", inspection.parentRepoRoot, "worktree", "remove", "--force", candidatePath],
              this.gitMutationTimeoutMs,
            ).catch(() => undefined);
            await this.runGit(
              ["-C", inspection.parentRepoRoot, "worktree", "prune"],
              this.gitQueryTimeoutMs,
            ).catch(() => undefined);
          }

          if (existsSync(candidatePath)) {
            this.assertStrictlyInsideWorkspacesRoot(candidatePath, entryName);
            await rm(candidatePath, {
              recursive: true,
              force: true,
              maxRetries: 3,
              retryDelay: 100,
            });
            if (
              inspection.kind === "worktree" &&
              inspection.parentRepoRoot &&
              existsSync(inspection.parentRepoRoot)
            ) {
              await this.runGit(
                ["-C", inspection.parentRepoRoot, "worktree", "prune"],
                this.gitQueryTimeoutMs,
              ).catch(() => undefined);
            }
          }

          result.cleanedIds.push(entryName);
        } catch {
          // Fail closed on removal error
        }
      });
    }
  }

  private async inspectOrphanWorkspaceDir(
    candidatePath: string,
    signal?: AbortSignal,
  ): Promise<
    | { verdict: "clean"; kind: "worktree"; parentRepoRoot?: string }
    | { verdict: "clean"; kind: "clone" }
    | { verdict: "unlanded" }
    | { verdict: "unknown" }
  > {
    if (signal?.aborted) return { verdict: "unknown" };
    const dotGitPath = path.join(candidatePath, ".git");
    let dotGitStat;
    try {
      dotGitStat = lstatSync(dotGitPath);
    } catch {
      return { verdict: "unknown" };
    }
    if (dotGitStat.isSymbolicLink()) {
      return { verdict: "unknown" };
    }

    let dirtyFiles: number;
    try {
      dirtyFiles = await this.countDirtyFiles(candidatePath, signal);
    } catch {
      return { verdict: "unknown" };
    }
    if (dirtyFiles > 0) {
      return { verdict: "unlanded" };
    }

    const headRes = await this.runGit(
      ["-C", candidatePath, "rev-parse", "--verify", "HEAD^{commit}"],
      this.gitQueryTimeoutMs,
      signal,
    );
    if (!headRes.ok || !/^[0-9a-f]{40,64}$/i.test(headRes.stdout.trim())) {
      return { verdict: "unknown" };
    }
    const headSha = headRes.stdout.trim();

    if (dotGitStat.isFile()) {
      const gitDirRes = await this.runGit(
        ["-C", candidatePath, "rev-parse", "--git-dir"],
        this.gitQueryTimeoutMs,
        signal,
      );
      const commonDirRes = await this.runGit(
        ["-C", candidatePath, "rev-parse", "--git-common-dir"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!gitDirRes.ok || !commonDirRes.ok) {
        return { verdict: "unknown" };
      }
      const worktreeGitDir = canonicalPath(path.resolve(candidatePath, gitDirRes.stdout.trim()));
      const commonGitDir = canonicalPath(path.resolve(candidatePath, commonDirRes.stdout.trim()));
      if (normalizeForCompare(worktreeGitDir) === normalizeForCompare(commonGitDir)) {
        return { verdict: "unknown" };
      }

      const ancestorRes = await this.runGit(
        ["--git-dir", commonGitDir, "merge-base", "--is-ancestor", headSha, "HEAD"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!ancestorRes.ok) {
        return ancestorRes.code === 1 ? { verdict: "unlanded" } : { verdict: "unknown" };
      }

      let parentRepoRoot: string | undefined;
      if (path.basename(commonGitDir) === ".git") {
        const candidateParent = path.dirname(commonGitDir);
        if (existsSync(candidateParent)) {
          parentRepoRoot = candidateParent;
        }
      }
      return {
        verdict: "clean",
        kind: "worktree",
        ...(parentRepoRoot ? { parentRepoRoot } : {}),
      };
    }

    if (dotGitStat.isDirectory()) {
      const stashRes = await this.runGit(
        ["-C", candidatePath, "stash", "list"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!stashRes.ok) {
        return { verdict: "unknown" };
      }
      if (stashRes.stdout.trim().length > 0) {
        return { verdict: "unlanded" };
      }
      const stashRefRes = await this.runGit(
        ["-C", candidatePath, "rev-parse", "--verify", "--quiet", "refs/stash"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (stashRefRes.ok && stashRefRes.stdout.trim()) {
        return { verdict: "unlanded" };
      }
      if (!stashRefRes.ok && stashRefRes.code !== 1) {
        return { verdict: "unknown" };
      }

      const originUrlRes = await this.runGit(
        ["-C", candidatePath, "remote", "get-url", "origin"],
        this.gitQueryTimeoutMs,
        signal,
      );
      const originUrl = originUrlRes.ok ? originUrlRes.stdout.trim() : "";
      try {
        if (await this.countUnsavedTags(candidatePath, originUrl, signal)) {
          return { verdict: "unlanded" };
        }
      } catch {
        return { verdict: "unknown" };
      }

      const originRefsRes = await this.runGit(
        ["-C", candidatePath, "for-each-ref", "--format=%(objectname)", "refs/remotes/origin"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!originRefsRes.ok) {
        return { verdict: "unknown" };
      }
      if (originRefsRes.stdout.trim().length > 0) {
        const unpushedRes = await this.runGit(
          [
            "-C",
            candidatePath,
            "rev-list",
            "--count",
            "--branches",
            "HEAD",
            "--not",
            "--remotes=origin",
          ],
          this.gitQueryTimeoutMs,
          signal,
        );
        if (unpushedRes.ok && unpushedRes.stdout.trim() === "0") {
          return { verdict: "clean", kind: "clone" };
        }
      }

      if (!originUrl || !existsSync(originUrl)) {
        return { verdict: "unlanded" };
      }
      let originStat;
      try {
        originStat = statSync(originUrl);
      } catch {
        return { verdict: "unlanded" };
      }
      if (!originStat.isDirectory()) {
        return { verdict: "unlanded" };
      }

      const tipsRes = await this.runGit(
        ["-C", candidatePath, "rev-parse", "--branches", "HEAD"],
        this.gitQueryTimeoutMs,
        signal,
      );
      if (!tipsRes.ok) {
        return { verdict: "unknown" };
      }
      const tips = [
        ...new Set(
          tipsRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => /^[0-9a-f]{40,64}$/i.test(line)),
        ),
      ];
      if (tips.length === 0) {
        return { verdict: "unknown" };
      }

      for (const tip of tips) {
        const merged = await this.isCommitContainedInRepo(originUrl, tip, undefined, signal);
        if (!merged) {
          return { verdict: "unlanded" };
        }
      }
      return { verdict: "clean", kind: "clone" };
    }

    return { verdict: "unknown" };
  }

  private loadFromDisk(): void {
    try {
      const dirStat = lstatSync(this.stateDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !isOwnedByCurrentUser(dirStat.uid)) {
        return;
      }
    } catch {
      return;
    }

    let fileStat;
    try {
      fileStat = lstatSync(this.storePath);
    } catch {
      return;
    }

    if (fileStat.isSymbolicLink() || !fileStat.isFile() || !isOwnedByCurrentUser(fileStat.uid)) {
      return;
    }

    try {
      const parsed = JSON.parse(readFileSync(this.storePath, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const doc = parsed as Record<string, unknown>;
      if (doc.version !== WORKSPACES_STORE_VERSION || !Array.isArray(doc.workspaces)) return;

      const now = this.clock();
      let changed = false;
      for (const rawItem of doc.workspaces) {
        const parsedItem = parsePersistedRecord(rawItem, now);
        if (!parsedItem || parsedItem.record.mode === "inherit") continue;
        if (parsedItem.reconciled) {
          changed = true;
        }
        this.records.set(parsedItem.record.workspaceIsolationId, parsedItem.record);
      }

      if (this.pruneCleanedHistoryInMemory() > 0) {
        changed = true;
      }

      if (changed) {
        try {
          this.persistToDisk();
        } catch {
          // Best-effort persistence after startup reconciliation / history cap pruning
        }
      }
    } catch {
      // Recover gracefully from corrupt JSON
    }
  }

  private assertStorePathSafeIfExists(): void {
    let fileStat;
    try {
      fileStat = lstatSync(this.storePath);
    } catch {
      return;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new ManagedPtyError(
        "insecure_workspaces_store",
        `Refusing symlink or non-file workspaces store: ${this.storePath}`,
      );
    }
    if (!isOwnedByCurrentUser(fileStat.uid)) {
      throw new ManagedPtyError(
        "insecure_workspaces_store",
        `Workspaces store is not owned by current user`,
      );
    }
  }

  private persistToDisk(): void {
    ensurePrivateDirectory(this.stateDir);
    this.assertStorePathSafeIfExists();

    const payload: PersistedWorkspacesFile = {
      version: WORKSPACES_STORE_VERSION,
      workspaces: [...this.records.values()],
    };

    const tmpPath = path.join(
      this.stateDir,
      `.workspaces.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
    );

    try {
      writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      if (process.platform !== "win32") {
        chmodSync(tmpPath, 0o600);
      }
      renameSync(tmpPath, this.storePath);
    } catch (err) {
      safeUnlink(tmpPath);
      throw err;
    }
  }
}

export type { WorkspaceIsolationMode, WorkspaceIsolationStatus };
