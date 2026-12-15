import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { BenchMode, BenchReplicaConfig, BenchTask, BenchTaskSet } from "./tasks.js";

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
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

const DEFAULT_LINKS = ["packages/harness/node_modules"];

function resolveRepo(task: BenchTask, set: BenchReplicaConfig | undefined, dir: string, override?: string | null) {
  if (override) return path.resolve(override);
  const repo = task.replica?.repoDir ?? set?.repoDir;
  return repo ? path.resolve(dir, repo) : null;
}

function resolveRef(task: BenchTask, set?: BenchReplicaConfig, override?: string | null) {
  return override?.trim() || task.replica?.baseRef || set?.baseRef || null;
}

function resolveCommit(repo: string, ref: string): string {
  return runGit(["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`], repo);
}

function isRepoRoot(repo: string): boolean {
  try {
    return fs.realpathSync.native(runGit(["rev-parse", "--show-toplevel"], repo)) === fs.realpathSync.native(repo);
  } catch {
    return false;
  }
}

function missingCommit(repo: string, ref: string): string {
  const git = `git -C ${/^[\w./-]+$/.test(repo) ? repo : "'" + repo.replaceAll("'", "'\\''") + "'"}`;
  if (runGit(["rev-parse", "--is-shallow-repository"], repo) === "true") {
    const fetch = /^[a-f0-9]{40}$/i.test(ref) ? `${git} fetch --depth 1 origin ${ref} or ` : "";
    return `Shallow clone lacks pinned commit ${ref}. Run ${fetch}${git} fetch --unshallow`;
  }
  return `Commit ${ref} is missing from local history in ${repo}. Fetch it or pass --base-ref <commit>.`;
}

function groupOf(task: BenchTask): string {
  return task.replica?.group ?? `task-${task.id}`;
}

function validReplicaPath(value: string): boolean {
  return !path.win32.isAbsolute(value) && !value.split(/[\\/]/).includes("..");
}

function normalizeRelPosix(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, "/")).replace(/^\/+|\/+$/g, "");
}

function isUnderSharedLink(targetRel: string, linkRel: string): boolean {
  const target = normalizeRelPosix(targetRel);
  const link = normalizeRelPosix(linkRel);
  return Boolean(link) && (target === link || target.startsWith(`${link}/`));
}

function isExcludedByRedaction(cwdRel: string): boolean {
  const cwd = normalizeRelPosix(cwdRel);
  return cwd === "bench"
    || cwd.startsWith("bench/")
    || cwd === "docs/reference/benchmarks.md"
    || cwd === "packages/harness/test/fixtures/bench-tasks/verifiers"
    || cwd.startsWith("packages/harness/test/fixtures/bench-tasks/verifiers/");
}

function isNodeCommand(command: string): boolean {
  const base = path.basename(command).toLowerCase();
  return base === "node" || base === "node.exe";
}

function isScriptArg(command: string, args: readonly string[], index: number): boolean {
  const arg = args[index]!;
  if (/\.(?:[cm]?js|[cm]?ts)$/i.test(arg)) return true;
  if (!isNodeCommand(command)) return false;
  for (let i = 0; i < index; i++) {
    const prev = args[i]!;
    if (!prev.startsWith("-")) return false;
    if (prev === "-e" || prev === "--eval" || prev === "-p" || prev === "--print") return false;
  }
  return true;
}

export type BenchPreflight = {
  ok: boolean;
  errors: string[];
  resolvedGroupCommits: ReadonlyMap<string, string>;
};

/** Inspect local inputs without creating worktrees, probing engines or fetching objects. */
export function preflightBenchRun(opts: {
  set: BenchTaskSet; taskSetFile: string; repoDir?: string | null; baseRef?: string | null;
}): BenchPreflight {
  const dir = path.dirname(path.resolve(opts.taskSetFile));
  const errors = new Set<string>();
  const commits = new Map<string, string | null>();
  const groupConfigs = new Map<string, { repo: string; ref: string; redact: boolean; config: string }>();
  const resolvedGroupCommits = new Map<string, string>();
  const checkedDirs = new Set<string>();
  const set = opts.set.replica;
  for (const task of opts.set.tasks) {
    const verify = task.verify?.type === "command" ? task.verify : undefined;
    for (const copy of verify?.copyFiles ?? []) {
      const file = path.resolve(dir, copy.from);
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) errors.add(`Missing verify.copyFiles source: ${file}`);
    }
    if (!task.replica && !set && !(opts.repoDir && opts.baseRef)) continue;
    const repo = resolveRepo(task, set, dir, opts.repoDir);
    if (!repo) {
      errors.add("Missing replica.repoDir. Pass --repo <dir>.");
      continue;
    }
    const ref = resolveRef(task, set, opts.baseRef) ?? "HEAD";
    const group = groupOf(task);
    const links = task.replica?.sharedLinks ?? set?.sharedLinks ?? DEFAULT_LINKS;
    const redact = task.replica?.redactBenchFixtures ?? set?.redactBenchFixtures ?? false;
    const config = JSON.stringify([repo, ref, [...links].sort(), redact]);
    const first = groupConfigs.get(group) ?? { repo, ref, redact, config };
    groupConfigs.set(group, first);
    if (first.config !== config) {
      errors.add(`Replica group ${group} has inconsistent repoDir, baseRef, sharedLinks or redactBenchFixtures (task ${task.id}).`);
    }
    for (const copy of verify?.copyFiles ?? []) {
      if (!validReplicaPath(copy.to)) {
        errors.add(`Invalid verify.copyFiles[].to in ${task.id}: ${copy.to} must stay inside the replica.`);
      } else if (links.some(link => validReplicaPath(link) && isUnderSharedLink(copy.to, link))) {
        errors.add(`Invalid verify.copyFiles[].to in ${task.id}: ${copy.to} must not write into sharedLinks.`);
      }
    }
    const key = JSON.stringify([first.repo, first.ref]);
    if (!commits.has(key)) {
      commits.set(key, null);
      if (!isRepoRoot(first.repo)) {
        errors.add(`Expected a Git repository root at ${first.repo}. Pass --repo <dir>.`);
      } else {
        try {
          commits.set(key, resolveCommit(first.repo, first.ref));
        } catch {
          errors.add(missingCommit(first.repo, first.ref));
        }
      }
    }
    const groupSha = commits.get(key);
    if (groupSha) resolvedGroupCommits.set(group, groupSha);
    const validCwd = !verify?.cwd || validReplicaPath(verify.cwd);
    if (!validCwd) errors.add(`Invalid verify.cwd in ${task.id}: ${verify?.cwd} must stay inside the replica.`);
    for (const link of links) {
      const rel = link.replace(/\\/g, "/");
      const dep = path.resolve(repo, rel);
      const hint = rel === DEFAULT_LINKS[0]
        ? " Run npm --prefix packages/harness ci && npm --prefix packages/harness run build" : "";
      if (!validReplicaPath(rel) || dep === repo || !fs.statSync(dep, { throwIfNoEntry: false })?.isDirectory()) {
        errors.add(`Missing or invalid sharedLinks directory ${link} under ${repo}.${hint}`);
        continue;
      }
      if (!validCwd) continue;
      if (verify?.command && /[\\/]/.test(verify.command) && !path.win32.isAbsolute(verify.command)) {
        const cmdFile = path.resolve(repo, verify.cwd ?? ".", verify.command);
        if (cmdFile.startsWith(dep + path.sep) && !fs.statSync(cmdFile, { throwIfNoEntry: false })?.isFile()) {
          errors.add(`Missing verify.command file ${cmdFile}.${hint || ` Reinstall dependencies under ${link}.`}`);
        }
      }
      const args = verify?.args ?? [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i]!;
        if (path.isAbsolute(arg) || arg.startsWith("-")) continue;
        if (!isScriptArg(verify!.command, args, i)) continue;
        const file = path.resolve(repo, verify?.cwd ?? ".", arg);
        if (file.startsWith(dep + path.sep) && !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
          errors.add(`Missing verify.args file ${file}.${hint || ` Reinstall dependencies under ${link}.`}`);
        }
      }
    }
    if (!groupSha || !validCwd || !verify?.cwd) continue;
    const cwd = normalizeRelPosix(verify.cwd);
    if (first.redact && isExcludedByRedaction(cwd)) {
      errors.add(`Invalid verify.cwd directory ${verify.cwd} in ${task.id}: excluded by redactBenchFixtures.`);
      continue;
    }
    const dirKey = JSON.stringify([first.repo, groupSha, cwd]);
    if (cwd === "." || !cwd || checkedDirs.has(dirKey)) continue;
    checkedDirs.add(dirKey);
    try {
      if (runGit(["--literal-pathspecs", "ls-tree", "-d", groupSha, "--", cwd], first.repo).startsWith("040000 tree ")) continue;
    } catch { /* Unavailable tree or invalid path. */ }
    errors.add(`Missing verify.cwd directory ${verify.cwd} in ${groupSha} (${first.repo}). Check the task path or --base-ref.`);
  }
  return { ok: errors.size === 0, errors: [...errors], resolvedGroupCommits };
}

export function formatBenchPreflight(result: BenchPreflight): string[] {
  return result.ok ? [] : ["Benchmark preflight failed:", ...result.errors.map(error => `- ${error}`)];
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

// Existing harness tests load these schemas and use prompt lengths for cost estimates.
function restoreFixtureSchemas(repo: string, sha: string, dir: string): void {
  const fixtures = "packages/harness/test/fixtures/bench-tasks";
  const names = ["demo-3.json", "acceptance-v2.json", "session-routing-v2.json", "session-routing-cold-60m.json"];
  const files = runGit(["ls-tree", "--name-only", sha, "--", ...names.map(name => `${fixtures}/${name}`)], repo);
  if (!files) return;
  fs.mkdirSync(path.join(dir, fixtures), { recursive: true });
  for (const file of files.split("\n")) {
    const raw = runGit(["show", `${sha}:${file}`], repo);
    const dest = path.join(dir, file);
    if (file.endsWith("/demo-3.json")) {
      fs.writeFileSync(dest, raw + "\n");
      continue;
    }
    const suite = JSON.parse(raw);
    for (const task of suite.tasks) {
      task.prompt = "x".repeat(task.prompt.length);
      delete task.targetFiles;
      delete task.verify?.copyFiles;
      delete task.verify?.args;
    }
    fs.writeFileSync(dest, JSON.stringify(suite, null, 2) + "\n");
  }
}

// Exclude answers before staging anything so even unreachable Git objects cannot reveal them.
function createRedactedReplica(repo: string, sha: string, dir: string): void {
  fs.mkdirSync(dir, { mode: 0o700 });
  const temp = fs.mkdtempSync(path.join(path.dirname(dir), ".archive-"));
  try {
    const archive = path.join(temp, "base.tar");
    runGit(["archive", "--format=tar", "--output", archive, sha, "--", ".",
      ":(exclude)packages/harness/test/fixtures/bench-tasks", ":(exclude)bench", ":(exclude)docs/reference/benchmarks.md",
    ], repo);
    execFileSync("tar", ["-xf", archive, "-C", dir]);
    restoreFixtureSchemas(repo, sha, dir);
    runGit(["init", "-q", "--template="], dir);
    runGit(["add", "-f", "-A"], dir);
    // This one-commit repository can be removed immediately after a failed verifier.
    // Detached Git maintenance can otherwise recreate .git/objects during cleanup.
    runGit(["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "user.name=Bench", "-c", "user.email=bench@example.invalid",
      "-c", "core.hooksPath=/dev/null", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "bench replica"], dir);
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/** Give each mode and task group its own checkout of the requested source commit. */
export class ReplicaManager {
  private readonly replicasRoot: string;
  private readonly defaultRepoDir: string | null;
  private readonly defaultBaseRef: string | null;
  private readonly sharedLinks: readonly string[];
  private readonly keepReplicas: boolean;
  private readonly resolvedGroupCommits: ReadonlyMap<string, string>;
  private readonly created = new Map<string, { repoDir: string; worktreeDir: string; baseSha: string; standalone: boolean }>();
  private readonly isolatedDepsRoot: string;
  private readonly dependencyCopies: string[] = [];

  constructor(options: {
    replicasRoot: string;
    defaultRepoDir?: string | null;
    defaultBaseRef?: string | null;
    sharedLinks?: readonly string[];
    keepReplicas?: boolean;
    resolvedGroupCommits?: ReadonlyMap<string, string>;
  }) {
    this.replicasRoot = path.resolve(options.replicasRoot);
    this.isolatedDepsRoot = path.join(this.replicasRoot, ".shared-deps");
    this.defaultRepoDir = options.defaultRepoDir ? path.resolve(options.defaultRepoDir) : null;
    this.defaultBaseRef = options.defaultBaseRef?.trim() || null;
    this.sharedLinks = options.sharedLinks ?? DEFAULT_LINKS;
    this.resolvedGroupCommits = options.resolvedGroupCommits ?? new Map();
    this.keepReplicas = options.keepReplicas ?? false;
  }

  private linkIsolatedDependencies(repoDir: string, replicaDir: string, relDirs: readonly string[]): void {
    for (const rel of relDirs) {
      const cleanRel = rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!cleanRel || cleanRel.split("/").includes("..")) continue;
      const src = path.join(repoDir, cleanRel);
      const dst = path.join(replicaDir, cleanRel);
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      // Node resolves packages from the real path. Preserve the node_modules basename,
      // and never let a writable dependency tree cross replica groups or modes.
      fs.mkdirSync(this.isolatedDepsRoot, { recursive: true, mode: 0o700 });
      const copy = fs.mkdtempSync(path.join(this.isolatedDepsRoot, "replica-"));
      this.dependencyCopies.push(copy);
      const cached = path.join(copy, path.basename(cleanRel));
      fs.cpSync(src, cached, { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE });
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.symlinkSync(cached, dst, "dir");
    }
  }

  resolveRepoDir(task: BenchTask, setReplica?: BenchReplicaConfig, taskSetDir?: string): string | null {
    return resolveRepo(task, setReplica, taskSetDir ?? process.cwd(), this.defaultRepoDir);
  }

  resolveBaseRef(task: BenchTask, setReplica?: BenchReplicaConfig): string | null {
    return resolveRef(task, setReplica, this.defaultBaseRef);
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
    const group = groupOf(task);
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

    const baseSha = this.resolvedGroupCommits.get(group) ?? resolveCommit(repoDir, ref);
    fs.mkdirSync(path.join(this.replicasRoot, mode), { recursive: true, mode: 0o700 });
    const worktreeDir = path.join(this.replicasRoot, mode, safeSegment(group));
    if (fs.existsSync(worktreeDir)) {
      throw new Error(`replica directory already exists: ${worktreeDir}`);
    }
    const standalone = task.replica?.redactBenchFixtures ?? options.setReplica?.redactBenchFixtures ?? false;
    if (standalone) createRedactedReplica(repoDir, baseSha, worktreeDir);
    else runGit(["worktree", "add", "--detach", worktreeDir, baseSha], repoDir);
    const realWorktreeDir = fs.realpathSync.native(worktreeDir);
    const links = task.replica?.sharedLinks ?? options.setReplica?.sharedLinks ?? this.sharedLinks;
    this.created.set(groupKey, { repoDir, worktreeDir: realWorktreeDir, baseSha, standalone });
    if (standalone) this.linkIsolatedDependencies(repoDir, realWorktreeDir, links);
    else symlinkSharedNodeModules(repoDir, realWorktreeDir, links);
    if (standalone && links.length) {
      const info = path.join(realWorktreeDir, ".git", "info");
      fs.mkdirSync(info, { recursive: true });
      fs.writeFileSync(path.join(info, "exclude"), links.map(link => `/${link}\n`).join(""));
    }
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

  resolvedBaseShaSummary(): string | null {
    const shas = [...new Set([...this.created.values()].map(replica => replica.baseSha))].sort();
    return shas.length > 1 ? `mixed:${shas.join(",")}` : shas[0] ?? null;
  }

  /** Lists every distinct physical replica directory created so far. */
  createdRoots(): string[] {
    return [...new Set([...this.created.values()].map(c => c.worktreeDir))];
  }

  /** Removes temporary worktrees created by this run unless `keepReplicas` was requested. */
  cleanup(protectedDirs: readonly string[] = []): void {
    if (this.keepReplicas) return;
    const resolveDir = (dir: string): string => {
      try { return fs.realpathSync.native(dir); } catch { return path.resolve(dir); }
    };
    const resolvedProtected = protectedDirs.filter(Boolean).map(resolveDir);
    const isProtected = (worktreeDir: string): boolean => {
      const target = resolveDir(worktreeDir);
      return resolvedProtected.some(p =>
        target === p || target.startsWith(p + path.sep) || p.startsWith(target + path.sep),
      );
    };
    for (const [groupKey, { repoDir, worktreeDir, standalone }] of [...this.created.entries()]) {
      if (isProtected(worktreeDir)) continue;
      if (standalone) {
        fs.rmSync(worktreeDir, { recursive: true, force: true, maxRetries: 3 });
        this.created.delete(groupKey);
        continue;
      }
      try {
        runGit(["worktree", "remove", "--force", worktreeDir], repoDir);
      } catch {
        try { fs.rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* ignore */ }
        try { runGit(["worktree", "prune"], repoDir); } catch { /* ignore */ }
      }
      this.created.delete(groupKey);
    }
    if (this.created.size === 0) {
      for (const copy of this.dependencyCopies) fs.rmSync(copy, { recursive: true, force: true });
      if (this.dependencyCopies.length && fs.readdirSync(this.isolatedDepsRoot).length === 0) {
        fs.rmdirSync(this.isolatedDepsRoot);
      }
      this.dependencyCopies.length = 0;
    }
  }
}

export function readGitHeadSha(repoDir: string): string | null {
  try {
    return runGit(["rev-parse", "HEAD"], repoDir);
  } catch {
    return null;
  }
}
