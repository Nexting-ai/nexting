import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { BenchMode, BenchReplicaConfig, BenchTask } from "./tasks.js";

export type PreparedReplica = {
  workspaceDir: string;
  isReplica: boolean;
  repoDir: string | null;
  baseSha: string | null;
  groupKey: string | null;
};

export type ReplicaDiffSummary = {
  changedFiles: string[];
  diffText: string;
  statText: string;
};

function runGit(args: string[], cwd?: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "default";
}

function symlinkSharedNodeModules(repoDir: string, replicaDir: string, relDirs: readonly string[]): void {
  for (const rel of relDirs) {
    const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!cleanRel || cleanRel.split("/").includes("..")) continue;
    const src = path.join(repoDir, cleanRel);
    const dst = path.join(replicaDir, cleanRel);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.symlinkSync(src, dst, "dir");
  }
}

/**
 * Manages isolated git worktree replicas for benchmark modes so `fresh` and `next` start from the
 * exact same base commit and never touch the user's live working tree or each other's edits.
 */
export class ReplicaManager {
  private readonly replicasRoot: string;
  private readonly defaultRepoDir: string | null;
  private readonly defaultBaseRef: string | null;
  private readonly sharedLinks: readonly string[];
  private readonly keepReplicas: boolean;
  private readonly created = new Map<string, { repoDir: string; worktreeDir: string; baseSha: string }>();

  constructor(options: {
    replicasRoot: string;
    defaultRepoDir?: string | null;
    defaultBaseRef?: string | null;
    sharedLinks?: readonly string[];
    keepReplicas?: boolean;
  }) {
    this.replicasRoot = path.resolve(options.replicasRoot);
    this.defaultRepoDir = options.defaultRepoDir ? path.resolve(options.defaultRepoDir) : null;
    this.defaultBaseRef = options.defaultBaseRef?.trim() || null;
    this.sharedLinks = options.sharedLinks ?? ["packages/harness/node_modules"];
    this.keepReplicas = options.keepReplicas ?? false;
  }

  resolveRepoDir(task: BenchTask, setReplica?: BenchReplicaConfig, taskSetDir?: string): string | null {
    const raw = task.replica?.repoDir ?? setReplica?.repoDir;
    if (raw) {
      return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(taskSetDir ?? process.cwd(), raw);
    }
    return this.defaultRepoDir;
  }

  resolveBaseRef(task: BenchTask, setReplica?: BenchReplicaConfig): string | null {
    return task.replica?.baseRef ?? setReplica?.baseRef ?? this.defaultBaseRef;
  }

  prepare(
    mode: BenchMode,
    task: BenchTask,
    options: { setReplica?: BenchReplicaConfig; taskSetDir?: string } = {},
  ): PreparedReplica {
    const repoDir = this.resolveRepoDir(task, options.setReplica, options.taskSetDir);
    const baseRef = this.resolveBaseRef(task, options.setReplica);
    const usesReplica = Boolean(task.replica || options.setReplica || (repoDir && baseRef));
    if (!usesReplica || !repoDir) {
      return { workspaceDir: task.workspaceDir, isReplica: false, repoDir: null, baseSha: null, groupKey: null };
    }
    const ref = baseRef || "HEAD";
    const group = task.replica?.group ?? `task-${task.id}`;
    const groupKey = `${mode}:${group}`;
    const existing = this.created.get(groupKey);
    if (existing) {
      return {
        workspaceDir: existing.worktreeDir,
        isReplica: true,
        repoDir: existing.repoDir,
        baseSha: existing.baseSha,
        groupKey,
      };
    }

    const baseSha = runGit(["rev-parse", ref], repoDir);
    fs.mkdirSync(path.join(this.replicasRoot, mode), { recursive: true, mode: 0o700 });
    const worktreeDir = path.join(this.replicasRoot, mode, safeSegment(group));
    if (fs.existsSync(worktreeDir)) {
      throw new Error(`replica directory already exists: ${worktreeDir}`);
    }
    runGit(["worktree", "add", "--detach", worktreeDir, baseSha], repoDir);
    const realWorktreeDir = fs.realpathSync.native(worktreeDir);
    const links = task.replica?.sharedLinks ?? options.setReplica?.sharedLinks ?? this.sharedLinks;
    symlinkSharedNodeModules(repoDir, realWorktreeDir, links);
    this.created.set(groupKey, { repoDir, worktreeDir: realWorktreeDir, baseSha });
    return {
      workspaceDir: realWorktreeDir,
      isReplica: true,
      repoDir,
      baseSha,
      groupKey,
    };
  }

  /** Lists modified and untracked non-ignored files in a git replica, plus the patch and diffstat. */
  captureDiff(workspaceDir: string, ignorePaths: readonly string[] = this.sharedLinks): ReplicaDiffSummary | null {
    if (!fs.existsSync(path.join(workspaceDir, ".git"))) return null;
    const ignored = new Set(ignorePaths.map(p => p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")));
    const statusOut = runGit(["status", "--porcelain=v1", "-uall"], workspaceDir);
    const changedFiles: string[] = [];
    for (const line of statusOut.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const body = line.slice(3).trim();
      const renamed = body.includes(" -> ") ? body.split(" -> ").pop()! : body;
      const clean = renamed.replace(/^"|"$/g, "").replace(/\\/g, "/").replace(/\/+$/, "");
      if (ignored.has(clean)) continue;
      if (clean && !changedFiles.includes(clean)) changedFiles.push(clean);
    }
    const diffText = runGit(["diff", "HEAD"], workspaceDir);
    const statText = runGit(["diff", "--stat", "HEAD"], workspaceDir);
    return { changedFiles, diffText, statText };
  }

  /** Lists every distinct physical replica directory created so far. */
  createdRoots(): string[] {
    return [...new Set([...this.created.values()].map(c => c.worktreeDir))];
  }

  /** Removes temporary worktrees created by this run unless `keepReplicas` was requested. */
  cleanup(): void {
    if (this.keepReplicas) return;
    for (const { repoDir, worktreeDir } of this.created.values()) {
      try {
        runGit(["worktree", "remove", "--force", worktreeDir], repoDir);
      } catch {
        try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* ignore */ }
        try { runGit(["worktree", "prune"], repoDir); } catch { /* ignore */ }
      }
    }
    this.created.clear();
  }
}

export function readGitHeadSha(repoDir: string): string | null {
  try {
    return runGit(["rev-parse", "HEAD"], repoDir);
  } catch {
    return null;
  }
}
