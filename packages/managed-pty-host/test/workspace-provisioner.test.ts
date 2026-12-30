import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import { WorkspaceProvisioner } from "../src/workspace-provisioner.js";

function makeTempDir(label: string): string {
  const dir = path.join(tmpdir(), `wsiso-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return realpathSync.native(dir);
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Nexting Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Nexting Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function createSampleRepo(baseDir: string): { repoDir: string; subdir: string; initialSha: string } {
  const repoDir = path.join(baseDir, "repo");
  const subdir = path.join(repoDir, "packages", "app");
  mkdirSync(subdir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  writeFileSync(path.join(repoDir, "README.md"), "hello root\n", "utf8");
  writeFileSync(path.join(subdir, "index.ts"), "export const v = 1;\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "initial commit"]);
  const initialSha = git(repoDir, ["rev-parse", "HEAD"]);
  return { repoDir, subdir, initialSha };
}

test("inherit mode requires zero git calls, works on non-git dirs, and cleanup never touches user directory", async () => {
  const root = makeTempDir("inherit");
  const stateDir = path.join(root, "state");
  const nonGitDir = path.join(root, "plain-folder");
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(path.join(nonGitDir, "important.txt"), "do not delete", "utf8");

  try {
    // Pass a deliberately nonexistent gitBin to prove zero git calls occur in inherit mode.
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      gitBin: "/nonexistent/git-binary-for-test",
    });

    const ws = await provisioner.provision(nonGitDir, { mode: "inherit" });
    assert.equal(ws.mode, "inherit");
    assert.equal(ws.requestedCwd, nonGitDir);
    assert.equal(ws.resolvedCwd, nonGitDir);
    assert.equal(ws.isolatedPath, undefined);
    assert.equal(ws.status, "active");

    // Cleanup with force: true must STILL never touch user's directory.
    const res = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      force: true,
      isPtyRunning: () => false,
    });
    assert.equal(res.ok, true);
    assert.equal(res.cleaned, false);
    assert.equal(res.mode, "inherit");
    assert.equal(res.status, "retained");
    assert.equal(res.reason, "inherit_not_owned");
    assert.equal(readFileSync(path.join(nonGitDir, "important.txt"), "utf8"), "do not delete");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("share and branch modes fail closed on non-git directories and invalid refs", async () => {
  const root = makeTempDir("nongit");
  const stateDir = path.join(root, "state");
  const nonGitDir = path.join(root, "not-a-repo");
  mkdirSync(nonGitDir, { recursive: true });

  try {
    const provisioner = new WorkspaceProvisioner({ stateDir });

    for (const mode of ["share", "branch"] as const) {
      await assert.rejects(
        () => provisioner.provision(nonGitDir, { mode }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_not_git_repo",
      );
      await assert.rejects(
        () => provisioner.provision(path.join(root, "does-not-exist"), { mode }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_cwd",
      );
      await assert.rejects(
        () => provisioner.provision(nonGitDir, { mode, baseRef: "--evil" }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_ref",
      );
      await assert.rejects(
        () => provisioner.provision(nonGitDir, { mode, branchName: "bad..branch" }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_workspace_branch",
      );
    }
    assert.deepEqual(provisioner.list(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("share mode isolates edits, shares .git object store, preserves subdir, guards unlanded work, and cleans merged commits", async () => {
  const root = makeTempDir("share");
  const stateDir = path.join(root, "state");
  const { repoDir, subdir } = createSampleRepo(root);

  try {
    const provisioner = new WorkspaceProvisioner({ stateDir });

    // Provision from a subdirectory of the git repo
    const ws = await provisioner.provision(subdir, {
      mode: "share",
      label: "worker-alpha",
    });

    assert.equal(ws.mode, "share");
    assert.equal(ws.repoRoot, repoDir);
    assert.equal(ws.requestedCwd, subdir);
    assert.ok(ws.isolatedPath && ws.isolatedPath.startsWith(path.join(stateDir, "workspaces")));
    assert.equal(ws.resolvedCwd, path.join(ws.isolatedPath, "packages", "app"));
    assert.ok(ws.branchName?.startsWith("nexting/ws-worker-alpha-"));
    assert.equal(ws.status, "active");

    // Verify shared .git object store: .git in worktree is a file pointing to parent .git
    assert.equal(lstatSync(path.join(ws.isolatedPath, ".git")).isFile(), true);
    const commonDir = realpathSync.native(
      path.resolve(ws.isolatedPath, git(ws.isolatedPath, ["rev-parse", "--git-common-dir"])),
    );
    assert.equal(commonDir, path.join(repoDir, ".git"));

    // Isolated edit does not modify parent repo
    writeFileSync(path.join(ws.resolvedCwd, "index.ts"), "export const v = 2;\n", "utf8");
    writeFileSync(path.join(ws.isolatedPath, "untracked.txt"), "scratch\n", "utf8");
    assert.equal(readFileSync(path.join(subdir, "index.ts"), "utf8"), "export const v = 1;\n");

    // Bind owning PTY and verify cleanup refuses while PTY is running (even with force: true)
    provisioner.bindOwnerPty(ws.workspaceIsolationId, "pty_live_1");
    await assert.rejects(
      () =>
        provisioner.cleanup({
          workspaceIsolationId: ws.workspaceIsolationId,
          force: true,
          isPtyRunning: (id) => id === "pty_live_1",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_pty_still_running",
    );

    // PTY exits -> status transitions to retained
    const retained = provisioner.markPtyExited("pty_live_1");
    assert.equal(retained?.status, "retained");

    // Cleanup refuses dirty + untracked files
    const dirtyRefusal = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(dirtyRefusal.ok, false);
    assert.equal(dirtyRefusal.cleaned, false);
    assert.equal(dirtyRefusal.status, "retained");
    assert.equal(dirtyRefusal.reason, "workspace_unlanded_changes");
    assert.equal(dirtyRefusal.unlanded?.dirtyFiles, 2);
    assert.equal(dirtyRefusal.unlanded?.unmergedCommits, 0);
    assert.equal(existsSync(ws.isolatedPath), true);

    // Commit the changes in worktree -> working tree clean, but 1 unmerged commit!
    git(ws.isolatedPath, ["add", "."]);
    git(ws.isolatedPath, ["commit", "-m", "isolated work"]);

    const unmergedRefusal = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(unmergedRefusal.ok, false);
    assert.equal(unmergedRefusal.cleaned, false);
    assert.equal(unmergedRefusal.status, "retained");
    assert.equal(unmergedRefusal.reason, "workspace_unlanded_changes");
    assert.equal(unmergedRefusal.unlanded?.dirtyFiles, 0);
    assert.equal(unmergedRefusal.unlanded?.unmergedCommits, 1);
    assert.equal(existsSync(ws.isolatedPath), true);

    // Merge the worktree branch into parent repo (non-FF merge commit) -> now landed!
    git(repoDir, ["merge", "--no-ff", ws.branchName!, "-m", "land isolated work"]);

    const cleanResult = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(cleanResult.ok, true);
    assert.equal(cleanResult.cleaned, true);
    assert.equal(cleanResult.status, "cleaned");
    assert.equal(existsSync(ws.isolatedPath), false);

    // Idempotent second cleanup
    const repeat = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(repeat.ok, true);
    assert.equal(repeat.cleaned, true);
    assert.equal(repeat.reason, "already_cleaned");

    // Verify worktree list is clean
    const worktreeList = git(repoDir, ["worktree", "list"]);
    assert.ok(!worktreeList.includes(ws.workspaceIsolationId));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("share mode supports force cleanup and rollback on spawn failure", async () => {
  const root = makeTempDir("share-force");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);

  try {
    const provisioner = new WorkspaceProvisioner({ stateDir });

    // 1. Force cleanup removes dirty + unmerged worktree
    const ws1 = await provisioner.provision(repoDir, {
      mode: "share",
      branchName: "feat/force-clean-test",
    });
    writeFileSync(path.join(ws1.isolatedPath!, "dirty.txt"), "x\n", "utf8");
    git(ws1.isolatedPath!, ["add", "dirty.txt"]);
    git(ws1.isolatedPath!, ["commit", "-m", "unmerged"]);
    writeFileSync(path.join(ws1.isolatedPath!, "still-dirty.txt"), "y\n", "utf8");

    const forced = await provisioner.cleanup({
      workspaceIsolationId: ws1.workspaceIsolationId,
      force: true,
      isPtyRunning: () => false,
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.cleaned, true);
    assert.equal(existsSync(ws1.isolatedPath!), false);

    // 2. Rollback removes newly provisioned worktree, auto-branch, and persisted record
    const ws2 = await provisioner.provision(repoDir, { mode: "share" });
    assert.equal(existsSync(ws2.isolatedPath!), true);
    await provisioner.rollback(ws2.workspaceIsolationId);
    assert.equal(existsSync(ws2.isolatedPath!), false);
    assert.equal(provisioner.get(ws2.workspaceIsolationId), null);
    const branches = git(repoDir, ["branch", "--list", ws2.branchName!]);
    assert.equal(branches, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branch mode creates independent .git clone, isolates commits from parent, guards unlanded work, and cleans with force", async () => {
  const root = makeTempDir("branch");
  const stateDir = path.join(root, "state");
  const { repoDir, subdir } = createSampleRepo(root);

  // Create a secondary branch in parent to verify baseRef checkout
  git(repoDir, ["checkout", "-b", "release/v1"]);
  writeFileSync(path.join(repoDir, "RELEASE.txt"), "v1\n", "utf8");
  git(repoDir, ["add", "RELEASE.txt"]);
  git(repoDir, ["commit", "-m", "release v1"]);
  const releaseSha = git(repoDir, ["rev-parse", "HEAD"]);
  git(repoDir, ["checkout", "main"]);

  try {
    const provisioner = new WorkspaceProvisioner({ stateDir });
    const ws = await provisioner.provision(subdir, {
      mode: "branch",
      baseRef: "release/v1",
      branchName: "exp/isolated-clone",
    });

    assert.equal(ws.mode, "branch");
    assert.equal(ws.repoRoot, repoDir);
    assert.equal(ws.baseRef, "release/v1");
    assert.equal(ws.branchName, "exp/isolated-clone");
    assert.equal(ws.resolvedCwd, path.join(ws.isolatedPath!, "packages", "app"));
    assert.equal(statSync(path.join(ws.isolatedPath!, ".git")).isDirectory(), true);
    assert.equal(git(ws.isolatedPath!, ["rev-parse", "HEAD"]), releaseSha);
    assert.equal(git(ws.isolatedPath!, ["rev-parse", "--abbrev-ref", "HEAD"]), "exp/isolated-clone");
    assert.equal(readFileSync(path.join(ws.isolatedPath!, "RELEASE.txt"), "utf8"), "v1\n");

    // Make an isolated commit in clone — parent repo must NOT contain this commit object!
    writeFileSync(path.join(ws.isolatedPath!, "clone-only.txt"), "isolated\n", "utf8");
    git(ws.isolatedPath!, ["add", "clone-only.txt"]);
    git(ws.isolatedPath!, ["commit", "-m", "clone only commit"]);
    const cloneCommitSha = git(ws.isolatedPath!, ["rev-parse", "HEAD"]);

    assert.throws(() => git(repoDir, ["cat-file", "-e", `${cloneCommitSha}^{commit}`]));

    // Unlanded refusal without force
    const refused = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.cleaned, false);
    assert.equal(refused.reason, "workspace_unlanded_changes");
    assert.equal(refused.unlanded?.dirtyFiles, 0);
    assert.equal(refused.unlanded?.unmergedCommits, 1);
    assert.equal(existsSync(ws.isolatedPath!), true);

    // Force cleanup succeeds
    const cleaned = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      force: true,
      isPtyRunning: () => false,
    });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.cleaned, true);
    assert.equal(cleaned.status, "cleaned");
    assert.equal(existsSync(ws.isolatedPath!), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("path confinement hard guard blocks escaped isolatedPath and symlinks during cleanup", async () => {
  const root = makeTempDir("confinement");
  const stateDir = path.join(root, "state");
  const victimDir = path.join(root, "victim-user-data");
  mkdirSync(victimDir, { recursive: true });
  writeFileSync(path.join(victimDir, "precious.txt"), "keep me", "utf8");
  const { repoDir } = createSampleRepo(root);

  try {
    const provisioner = new WorkspaceProvisioner({ stateDir });
    const ws = await provisioner.provision(repoDir, { mode: "branch" });

    // 1. Direct assertion checks
    assert.throws(
      () => provisioner.assertStrictlyInsideWorkspacesRoot(provisioner.workspacesRoot),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_path_escaped",
    );
    assert.throws(
      () => provisioner.assertStrictlyInsideWorkspacesRoot(victimDir),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_path_escaped",
    );
    assert.throws(
      () =>
        provisioner.assertStrictlyInsideWorkspacesRoot(
          path.join(provisioner.workspacesRoot, "..", "workspaces-evil", ws.workspaceIsolationId),
        ),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_path_escaped",
    );

    // 2. Tamper workspaces.json to point isolatedPath at victimDir -> reloaded provisioner MUST refuse!
    const rawStore = JSON.parse(readFileSync(provisioner.storePath, "utf8")) as {
      version: number;
      workspaces: Array<Record<string, unknown>>;
    };
    rawStore.workspaces[0]!.isolatedPath = victimDir;
    writeFileSync(provisioner.storePath, JSON.stringify(rawStore, null, 2), { mode: 0o600 });

    const reloaded = new WorkspaceProvisioner({ stateDir });
    await assert.rejects(
      () =>
        reloaded.cleanup({
          workspaceIsolationId: ws.workspaceIsolationId,
          force: true,
          isPtyRunning: () => false,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_path_escaped",
    );
    assert.equal(readFileSync(path.join(victimDir, "precious.txt"), "utf8"), "keep me");

    // 3. Replace legitimate isolatedPath with a symlink pointing to victimDir -> MUST refuse!
    rmSync(ws.isolatedPath!, { recursive: true, force: true });
    symlinkSync(victimDir, ws.isolatedPath!);
    rawStore.workspaces[0]!.isolatedPath = ws.isolatedPath!;
    writeFileSync(provisioner.storePath, JSON.stringify(rawStore, null, 2), { mode: 0o600 });

    const reloaded2 = new WorkspaceProvisioner({ stateDir });
    await assert.rejects(
      () =>
        reloaded2.cleanup({
          workspaceIsolationId: ws.workspaceIsolationId,
          force: true,
          isPtyRunning: () => false,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_path_escaped",
    );
    assert.equal(readFileSync(path.join(victimDir, "precious.txt"), "utf8"), "keep me");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspaces.json persists with 0600 permissions and reconciles active -> retained on restart", async () => {
  const root = makeTempDir("persist");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);

  try {
    const p1 = new WorkspaceProvisioner({ stateDir });
    const ws = await p1.provision(repoDir, { mode: "share" });
    p1.bindOwnerPty(ws.workspaceIsolationId, "pty_prev_daemon");

    if (process.platform !== "win32") {
      const mode = statSync(p1.storePath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Simulate daemon restart by instantiating a fresh provisioner against the same stateDir
    const p2 = new WorkspaceProvisioner({ stateDir });
    const listed = p2.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.workspaceIsolationId, ws.workspaceIsolationId);
    assert.equal(listed[0]!.ownerPtyId, "pty_prev_daemon");
    assert.equal(listed[0]!.status, "retained");

    const cleaned = await p2.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.cleaned, true);
    assert.equal(existsSync(ws.isolatedPath!), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweepRetained skips inherit, running PTYs, unbound active, and recent (< TTL) retained workspaces", async () => {
  const root = makeTempDir("gc-skip");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);
  const nonGitDir = path.join(root, "user-folder");
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(path.join(nonGitDir, "keep.txt"), "safe", "utf8");

  let now = 1_700_000_000_000;
  const ttlMs = 60_000;

  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: ttlMs,
      clock: () => now,
    });

    const inheritWs = await provisioner.provision(nonGitDir, { mode: "inherit" });
    provisioner.bindOwnerPty(inheritWs.workspaceIsolationId, "pty_inherit");
    provisioner.markPtyExited("pty_inherit");

    const runningWs = await provisioner.provision(repoDir, { mode: "share", label: "running" });
    provisioner.bindOwnerPty(runningWs.workspaceIsolationId, "pty_running");

    const unboundActiveWs = await provisioner.provision(repoDir, { mode: "share", label: "midspawn" });

    const recentWs = await provisioner.provision(repoDir, { mode: "share", label: "recent" });
    provisioner.bindOwnerPty(recentWs.workspaceIsolationId, "pty_recent");

    // PTY runs for 50s, then exits at t+50s -> retainedAt = t+50s
    now += 50_000;
    provisioner.markPtyExited("pty_recent");

    // Verify retainedAt was persisted to workspaces.json
    const persisted = JSON.parse(readFileSync(provisioner.storePath, "utf8")) as {
      workspaces: Array<{ workspaceIsolationId: string; retainedAt?: number }>;
    };
    const recentPersisted = persisted.workspaces.find(
      (w) => w.workspaceIsolationId === recentWs.workspaceIsolationId,
    );
    assert.equal(recentPersisted?.retainedAt, now);

    // Advance 30s after exit (< 60s TTL, even though provisionedAt was 80s ago!)
    now += 30_000;
    const sweep1 = await provisioner.sweepRetained({
      isPtyRunning: (id) => id === "pty_running",
      now,
    });
    assert.deepEqual(sweep1.cleanedIds, []);
    assert.deepEqual(sweep1.skippedUnlandedIds, []);
    assert.ok(sweep1.skippedRunningIds.includes(runningWs.workspaceIsolationId));
    assert.ok(sweep1.skippedRunningIds.includes(unboundActiveWs.workspaceIsolationId));
    assert.deepEqual(sweep1.skippedRecentIds, [recentWs.workspaceIsolationId]);
    assert.equal(existsSync(recentWs.isolatedPath!), true);
    assert.equal(existsSync(runningWs.isolatedPath!), true);
    assert.equal(existsSync(unboundActiveWs.isolatedPath!), true);
    assert.equal(readFileSync(path.join(nonGitDir, "keep.txt"), "utf8"), "safe");

    // Advance another 30s (60s since retainedAt >= TTL) -> only recentWs is cleaned
    now += 30_000;
    const sweep2 = await provisioner.sweepRetained({
      isPtyRunning: (id) => id === "pty_running",
      now,
    });
    assert.deepEqual(sweep2.cleanedIds, [recentWs.workspaceIsolationId]);
    assert.ok(sweep2.skippedRunningIds.includes(runningWs.workspaceIsolationId));
    assert.ok(sweep2.skippedRunningIds.includes(unboundActiveWs.workspaceIsolationId));
    assert.equal(existsSync(recentWs.isolatedPath!), false);
    assert.equal(existsSync(runningWs.isolatedPath!), true);
    assert.equal(existsSync(unboundActiveWs.isolatedPath!), true);
    assert.equal(readFileSync(path.join(nonGitDir, "keep.txt"), "utf8"), "safe");

    // Older persisted record without retainedAt falls back to provisionedAt
    const legacyWs = await provisioner.provision(repoDir, { mode: "branch", label: "legacy" });
    const rawStore = JSON.parse(readFileSync(provisioner.storePath, "utf8")) as {
      workspaces: Array<Record<string, unknown>>;
    };
    const legacyEntry = rawStore.workspaces.find(
      (w) => w.workspaceIsolationId === legacyWs.workspaceIsolationId,
    )!;
    legacyEntry.status = "retained";
    delete legacyEntry.retainedAt;
    legacyEntry.provisionedAt = now - ttlMs - 5_000;
    writeFileSync(provisioner.storePath, JSON.stringify(rawStore, null, 2), { mode: 0o600 });

    const reloaded = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: ttlMs,
      clock: () => now,
    });
    const sweepLegacy = await reloaded.sweepRetained({
      isPtyRunning: (id) => id === "pty_running",
      now,
    });
    assert.ok(sweepLegacy.cleanedIds.includes(legacyWs.workspaceIsolationId));
    assert.equal(existsSync(legacyWs.isolatedPath!), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweepRetained NEVER deletes expired retained workspaces with dirty files or unmerged commits", async () => {
  const root = makeTempDir("gc-unlanded");
  const stateDir = path.join(root, "state");
  const victimDir = path.join(root, "victim");
  mkdirSync(victimDir, { recursive: true });
  writeFileSync(path.join(victimDir, "precious.txt"), "never touch", "utf8");
  const { repoDir } = createSampleRepo(root);

  let now = 1_700_000_000_000;
  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      clock: () => now,
    });

    const shareDirty = await provisioner.provision(repoDir, { mode: "share", label: "s-dirty" });
    writeFileSync(path.join(shareDirty.isolatedPath!, "wip.txt"), "unsaved work\n", "utf8");
    provisioner.bindOwnerPty(shareDirty.workspaceIsolationId, "pty_sd");
    provisioner.markPtyExited("pty_sd");

    const shareUnmerged = await provisioner.provision(repoDir, { mode: "share", label: "s-commit" });
    writeFileSync(path.join(shareUnmerged.isolatedPath!, "feat.ts"), "export const x = 1;\n", "utf8");
    git(shareUnmerged.isolatedPath!, ["add", "."]);
    git(shareUnmerged.isolatedPath!, ["commit", "-m", "unmerged share work"]);
    provisioner.bindOwnerPty(shareUnmerged.workspaceIsolationId, "pty_su");
    provisioner.markPtyExited("pty_su");

    const branchDirty = await provisioner.provision(repoDir, { mode: "branch", label: "b-dirty" });
    writeFileSync(path.join(branchDirty.isolatedPath!, "README.md"), "modified\n", "utf8");
    provisioner.bindOwnerPty(branchDirty.workspaceIsolationId, "pty_bd");
    provisioner.markPtyExited("pty_bd");

    const branchUnmerged = await provisioner.provision(repoDir, { mode: "branch", label: "b-commit" });
    writeFileSync(path.join(branchUnmerged.isolatedPath!, "exp.ts"), "export const y = 2;\n", "utf8");
    git(branchUnmerged.isolatedPath!, ["add", "."]);
    git(branchUnmerged.isolatedPath!, ["commit", "-m", "unmerged clone work"]);
    provisioner.bindOwnerPty(branchUnmerged.workspaceIsolationId, "pty_bu");
    provisioner.markPtyExited("pty_bu");

    // Advance far past TTL
    now += 48 * 60 * 60_000;
    const sweep = await provisioner.sweepRetained({ isPtyRunning: () => false, now });

    assert.equal(sweep.checked, 4);
    assert.deepEqual(sweep.cleanedIds, []);
    assert.equal(sweep.skippedUnlandedIds.length, 4);
    for (const ws of [shareDirty, shareUnmerged, branchDirty, branchUnmerged]) {
      assert.ok(sweep.skippedUnlandedIds.includes(ws.workspaceIsolationId));
      assert.equal(existsSync(ws.isolatedPath!), true);
      assert.equal(provisioner.get(ws.workspaceIsolationId)?.status, "retained");
    }
    assert.equal(readFileSync(path.join(shareDirty.isolatedPath!, "wip.txt"), "utf8"), "unsaved work\n");
    assert.equal(readFileSync(path.join(shareUnmerged.isolatedPath!, "feat.ts"), "utf8"), "export const x = 1;\n");
    assert.equal(readFileSync(path.join(branchDirty.isolatedPath!, "README.md"), "utf8"), "modified\n");
    assert.equal(readFileSync(path.join(branchUnmerged.isolatedPath!, "exp.ts"), "utf8"), "export const y = 2;\n");

    // Also verify an escaped/tampered path fails closed during sweep without blocking a clean sibling
    const cleanSibling = await provisioner.provision(repoDir, { mode: "share", label: "clean" });
    provisioner.bindOwnerPty(cleanSibling.workspaceIsolationId, "pty_clean");
    provisioner.markPtyExited("pty_clean");

    const tampered = await provisioner.provision(repoDir, { mode: "branch", label: "tampered" });
    const rawStore = JSON.parse(readFileSync(provisioner.storePath, "utf8")) as {
      workspaces: Array<Record<string, unknown>>;
    };
    const tamperedEntry = rawStore.workspaces.find(
      (w) => w.workspaceIsolationId === tampered.workspaceIsolationId,
    )!;
    tamperedEntry.status = "retained";
    tamperedEntry.retainedAt = now;
    tamperedEntry.isolatedPath = victimDir;
    writeFileSync(provisioner.storePath, JSON.stringify(rawStore, null, 2), { mode: 0o600 });

    const reloaded = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      clock: () => now,
    });
    now += 10_000;
    const sweep2 = await reloaded.sweepRetained({ isPtyRunning: () => false, now });
    assert.deepEqual(sweep2.cleanedIds, [cleanSibling.workspaceIsolationId]);
    assert.equal(existsSync(cleanSibling.isolatedPath!), false);
    assert.equal(readFileSync(path.join(victimDir, "precious.txt"), "utf8"), "never touch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweepRetained cleanly removes expired retained share and branch workspaces that are clean, merged, or already missing", async () => {
  const root = makeTempDir("gc-clean");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);

  let now = 1_700_000_000_000;
  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 5_000,
      clock: () => now,
    });

    // 1. Untouched clean share worktree
    const shareUntouched = await provisioner.provision(repoDir, { mode: "share", label: "s-clean" });
    provisioner.bindOwnerPty(shareUntouched.workspaceIsolationId, "pty_1");
    provisioner.markPtyExited("pty_1");

    // 2. Share worktree with commit merged into main
    const shareMerged = await provisioner.provision(repoDir, { mode: "share", label: "s-merged" });
    writeFileSync(path.join(shareMerged.isolatedPath!, "landed-share.txt"), "merged\n", "utf8");
    git(shareMerged.isolatedPath!, ["add", "."]);
    git(shareMerged.isolatedPath!, ["commit", "-m", "share landed"]);
    git(repoDir, ["merge", "--no-ff", shareMerged.branchName!, "-m", "merge share"]);
    provisioner.bindOwnerPty(shareMerged.workspaceIsolationId, "pty_2");
    provisioner.markPtyExited("pty_2");

    // 3. Untouched clean branch clone
    const branchUntouched = await provisioner.provision(repoDir, { mode: "branch", label: "b-clean" });
    provisioner.bindOwnerPty(branchUntouched.workspaceIsolationId, "pty_3");
    provisioner.markPtyExited("pty_3");

    // 4. Branch clone with commit fetched & merged into parent repo HEAD
    const branchMerged = await provisioner.provision(repoDir, { mode: "branch", label: "b-merged" });
    writeFileSync(path.join(branchMerged.isolatedPath!, "landed-branch.txt"), "merged\n", "utf8");
    git(branchMerged.isolatedPath!, ["add", "."]);
    git(branchMerged.isolatedPath!, ["commit", "-m", "branch landed"]);
    git(repoDir, ["fetch", branchMerged.isolatedPath!, branchMerged.branchName!]);
    git(repoDir, ["merge", "--no-ff", "FETCH_HEAD", "-m", "merge branch"]);
    provisioner.bindOwnerPty(branchMerged.workspaceIsolationId, "pty_4");
    provisioner.markPtyExited("pty_4");

    // 5. Already-missing directory on disk
    const shareMissing = await provisioner.provision(repoDir, { mode: "share", label: "s-missing" });
    provisioner.bindOwnerPty(shareMissing.workspaceIsolationId, "pty_5");
    provisioner.markPtyExited("pty_5");
    rmSync(shareMissing.isolatedPath!, { recursive: true, force: true });

    now += 10_000;
    const sweep = await provisioner.sweepRetained({ isPtyRunning: () => false, now });

    assert.equal(sweep.checked, 5);
    assert.equal(sweep.cleanedIds.length, 5);
    assert.deepEqual(sweep.skippedUnlandedIds, []);
    assert.deepEqual(sweep.skippedRecentIds, []);
    assert.deepEqual(sweep.skippedRunningIds, []);

    for (const ws of [shareUntouched, shareMerged, branchUntouched, branchMerged, shareMissing]) {
      assert.ok(sweep.cleanedIds.includes(ws.workspaceIsolationId));
      assert.equal(existsSync(ws.isolatedPath!), false);
      const state = provisioner.get(ws.workspaceIsolationId);
      assert.equal(state?.status, "cleaned");
      assert.equal(state?.cleanedAt, now);
    }

    // Parent git worktree registry has no stale entries left
    const wtList = git(repoDir, ["worktree", "list"]);
    assert.ok(!wtList.includes(shareUntouched.workspaceIsolationId));
    assert.ok(!wtList.includes(shareMerged.workspaceIsolationId));
    assert.ok(!wtList.includes(shareMissing.workspaceIsolationId));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweepRetained conservatively prunes clean expired untracked orphan dirs and fails closed on dirty/unmerged/unknown/symlinks", async () => {
  const root = makeTempDir("gc-orphan");
  const stateDir = path.join(root, "state");
  const victimDir = path.join(root, "victim");
  mkdirSync(victimDir, { recursive: true });
  writeFileSync(path.join(victimDir, "keep.txt"), "do not touch", "utf8");
  const { repoDir } = createSampleRepo(root);

  const now = Date.now();
  const ttlMs = 60_000;
  const oldDate = new Date(now - ttlMs - 30_000);

  try {
    const p1 = new WorkspaceProvisioner({ stateDir, retainedCleanTtlMs: ttlMs });
    const orphanShareClean = await p1.provision(repoDir, { mode: "share" });
    const orphanBranchClean = await p1.provision(repoDir, { mode: "branch" });
    const orphanShareDirty = await p1.provision(repoDir, { mode: "share" });
    const orphanShareUnmerged = await p1.provision(repoDir, { mode: "share" });
    const orphanBranchUnmerged = await p1.provision(repoDir, { mode: "branch" });
    const orphanRecent = await p1.provision(repoDir, { mode: "share" });

    writeFileSync(path.join(orphanShareDirty.isolatedPath!, "dirty.txt"), "keep\n", "utf8");
    writeFileSync(path.join(orphanShareUnmerged.isolatedPath!, "wt-commit.txt"), "keep\n", "utf8");
    git(orphanShareUnmerged.isolatedPath!, ["add", "."]);
    git(orphanShareUnmerged.isolatedPath!, ["commit", "-m", "orphan share unmerged commit"]);
    writeFileSync(path.join(orphanBranchUnmerged.isolatedPath!, "unmerged.txt"), "keep\n", "utf8");
    git(orphanBranchUnmerged.isolatedPath!, ["add", "."]);
    git(orphanBranchUnmerged.isolatedPath!, ["commit", "-m", "orphan unmerged commit"]);

    // Wipe workspaces.json so all 6 directories become untracked orphans
    writeFileSync(p1.storePath, JSON.stringify({ version: 1, workspaces: [] }, null, 2), { mode: 0o600 });

    // Backdate mtime of the 5 expired orphans; keep orphanRecent fresh
    for (const ws of [
      orphanShareClean,
      orphanBranchClean,
      orphanShareDirty,
      orphanShareUnmerged,
      orphanBranchUnmerged,
    ]) {
      utimesSync(ws.isolatedPath!, oldDate, oldDate);
    }

    // Add an expired unknown non-git ws_* dir, a symlink ws_* entry, and an unrelated folder
    const unknownDir = path.join(p1.workspacesRoot, "ws_aaaaaaaaaaaaaaaa");
    mkdirSync(unknownDir, { recursive: true });
    writeFileSync(path.join(unknownDir, "notes.txt"), "keep unknown", "utf8");
    utimesSync(unknownDir, oldDate, oldDate);

    const symlinkEntry = path.join(p1.workspacesRoot, "ws_bbbbbbbbbbbbbbbb");
    symlinkSync(victimDir, symlinkEntry);

    const unrelatedDir = path.join(p1.workspacesRoot, "custom-dir");
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(path.join(unrelatedDir, "keep.txt"), "unrelated", "utf8");

    const p2 = new WorkspaceProvisioner({ stateDir, retainedCleanTtlMs: ttlMs });
    const sweep = await p2.sweepRetained({ isPtyRunning: () => false, now });

    assert.ok(sweep.cleanedIds.includes(orphanShareClean.workspaceIsolationId));
    assert.ok(sweep.cleanedIds.includes(orphanBranchClean.workspaceIsolationId));
    assert.equal(sweep.cleanedIds.length, 2);
    assert.equal(existsSync(orphanShareClean.isolatedPath!), false);
    assert.equal(existsSync(orphanBranchClean.isolatedPath!), false);
    assert.ok(!git(repoDir, ["worktree", "list"]).includes(orphanShareClean.workspaceIsolationId));

    assert.ok(sweep.skippedUnlandedIds.includes(orphanShareDirty.workspaceIsolationId));
    assert.ok(sweep.skippedUnlandedIds.includes(orphanShareUnmerged.workspaceIsolationId));
    assert.ok(sweep.skippedUnlandedIds.includes(orphanBranchUnmerged.workspaceIsolationId));
    assert.equal(existsSync(orphanShareDirty.isolatedPath!), true);
    assert.equal(existsSync(orphanShareUnmerged.isolatedPath!), true);
    assert.equal(existsSync(orphanBranchUnmerged.isolatedPath!), true);

    assert.ok(sweep.skippedRecentIds.includes(orphanRecent.workspaceIsolationId));
    assert.equal(existsSync(orphanRecent.isolatedPath!), true);

    // Unknown non-git dir, symlink target, and unrelated folder are untouched
    assert.equal(readFileSync(path.join(unknownDir, "notes.txt"), "utf8"), "keep unknown");
    assert.equal(readFileSync(path.join(victimDir, "keep.txt"), "utf8"), "do not touch");
    assert.equal(readFileSync(path.join(unrelatedDir, "keep.txt"), "utf8"), "unrelated");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("maxCleanedHistory caps cleaned records on cleanup, sweepRetained, and startup load without evicting active or retained records", async () => {
  const root = makeTempDir("gc-cap");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);

  let now = 1_700_000_000_000;
  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      maxCleanedHistory: 2,
      clock: () => now,
    });

    const activeWs = await provisioner.provision(repoDir, { mode: "share", label: "active" });
    provisioner.bindOwnerPty(activeWs.workspaceIsolationId, "pty_active");

    const retainedDirtyWs = await provisioner.provision(repoDir, { mode: "share", label: "dirty" });
    writeFileSync(path.join(retainedDirtyWs.isolatedPath!, "keep.txt"), "dirty\n", "utf8");
    provisioner.bindOwnerPty(retainedDirtyWs.workspaceIsolationId, "pty_dirty");
    provisioner.markPtyExited("pty_dirty");

    const clean1 = await provisioner.provision(repoDir, { mode: "share", label: "c1" });
    const clean2 = await provisioner.provision(repoDir, { mode: "share", label: "c2" });
    const clean3 = await provisioner.provision(repoDir, { mode: "share", label: "c3" });
    const clean4 = await provisioner.provision(repoDir, { mode: "branch", label: "c4" });
    provisioner.bindOwnerPty(clean4.workspaceIsolationId, "pty_c4");
    provisioner.markPtyExited("pty_c4");

    // Clean c1, c2, c3 sequentially with increasing cleanedAt -> c1 must be evicted!
    now += 1_000;
    await provisioner.cleanup({ workspaceIsolationId: clean1.workspaceIsolationId, isPtyRunning: () => false });
    now += 1_000;
    await provisioner.cleanup({ workspaceIsolationId: clean2.workspaceIsolationId, isPtyRunning: () => false });
    now += 1_000;
    await provisioner.cleanup({ workspaceIsolationId: clean3.workspaceIsolationId, isPtyRunning: () => false });

    const afterCleanup = provisioner.list({ includeCleaned: true });
    const cleanedIdsAfterCleanup = afterCleanup
      .filter((w) => w.status === "cleaned")
      .map((w) => w.workspaceIsolationId);
    assert.equal(cleanedIdsAfterCleanup.length, 2);
    assert.ok(!cleanedIdsAfterCleanup.includes(clean1.workspaceIsolationId));
    assert.ok(cleanedIdsAfterCleanup.includes(clean2.workspaceIsolationId));
    assert.ok(cleanedIdsAfterCleanup.includes(clean3.workspaceIsolationId));
    assert.ok(provisioner.get(activeWs.workspaceIsolationId));
    assert.ok(provisioner.get(retainedDirtyWs.workspaceIsolationId));

    // Sweep cleans clean4 and evicts clean2 -> prunedHistoryCount === 1
    now += 5_000;
    const sweep = await provisioner.sweepRetained({
      isPtyRunning: (id) => id === "pty_active",
      now,
    });
    assert.deepEqual(sweep.cleanedIds, [clean4.workspaceIsolationId]);
    assert.equal(sweep.prunedHistoryCount, 1);

    const diskStore = JSON.parse(readFileSync(provisioner.storePath, "utf8")) as {
      workspaces: Array<{ workspaceIsolationId: string; status: string }>;
    };
    const diskCleaned = diskStore.workspaces.filter((w) => w.status === "cleaned");
    assert.equal(diskCleaned.length, 2);
    assert.ok(diskCleaned.some((w) => w.workspaceIsolationId === clean3.workspaceIsolationId));
    assert.ok(diskCleaned.some((w) => w.workspaceIsolationId === clean4.workspaceIsolationId));
    assert.ok(diskStore.workspaces.some((w) => w.workspaceIsolationId === activeWs.workspaceIsolationId));
    assert.ok(diskStore.workspaces.some((w) => w.workspaceIsolationId === retainedDirtyWs.workspaceIsolationId));

    // Startup load also enforces maxCleanedHistory when reading a larger workspaces.json
    const inflatedStore = {
      version: 1,
      workspaces: [
        {
          workspaceIsolationId: "ws_0000000000000001",
          mode: "share",
          requestedCwd: repoDir,
          resolvedCwd: repoDir,
          provisionedAt: 100,
          cleanedAt: 101,
          status: "cleaned",
        },
        {
          workspaceIsolationId: "ws_0000000000000002",
          mode: "share",
          requestedCwd: repoDir,
          resolvedCwd: repoDir,
          provisionedAt: 200,
          cleanedAt: 201,
          status: "cleaned",
        },
        {
          workspaceIsolationId: "ws_0000000000000003",
          mode: "share",
          requestedCwd: repoDir,
          resolvedCwd: repoDir,
          provisionedAt: 300,
          cleanedAt: 301,
          status: "cleaned",
        },
        {
          workspaceIsolationId: "ws_0000000000000004",
          mode: "branch",
          requestedCwd: repoDir,
          resolvedCwd: repoDir,
          provisionedAt: 400,
          cleanedAt: 401,
          status: "cleaned",
        },
        {
          workspaceIsolationId: "ws_0000000000000005",
          mode: "share",
          requestedCwd: repoDir,
          resolvedCwd: repoDir,
          provisionedAt: 50,
          retainedAt: 60,
          status: "retained",
        },
      ],
    };
    writeFileSync(provisioner.storePath, JSON.stringify(inflatedStore, null, 2), { mode: 0o600 });

    const reloaded = new WorkspaceProvisioner({
      stateDir,
      maxCleanedHistory: 2,
    });
    const reloadedAll = reloaded.list({ includeCleaned: true });
    assert.equal(reloadedAll.length, 3);
    assert.ok(reloaded.get("ws_0000000000000005"));
    assert.ok(reloaded.get("ws_0000000000000003"));
    assert.ok(reloaded.get("ws_0000000000000004"));
    assert.equal(reloaded.get("ws_0000000000000001"), null);
    assert.equal(reloaded.get("ws_0000000000000002"), null);

    // Persisted file on disk was also pruned on startup
    const persistedAfterStartup = JSON.parse(readFileSync(provisioner.storePath, "utf8")) as {
      workspaces: Array<{ workspaceIsolationId: string }>;
    };
    assert.equal(persistedAfterStartup.workspaces.length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("countDirtyFiles overrides status.showUntrackedFiles=no in share and branch modes for both cleanup and sweepRetained", async () => {
  const root = makeTempDir("show-untracked-no");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);

  // Configure parent repo to hide untracked files (inherited by share worktrees).
  git(repoDir, ["config", "status.showUntrackedFiles", "no"]);

  let now = 1_700_000_000_000;
  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      clock: () => now,
    });

    const shareWs = await provisioner.provision(repoDir, { mode: "share", label: "s-untracked" });
    const branchWs = await provisioner.provision(repoDir, { mode: "branch", label: "b-untracked" });
    // Also set status.showUntrackedFiles=no directly inside the independent branch clone.
    git(branchWs.isolatedPath!, ["config", "status.showUntrackedFiles", "no"]);

    writeFileSync(path.join(shareWs.isolatedPath!, "brand-new.txt"), "do not lose share\n", "utf8");
    writeFileSync(path.join(branchWs.isolatedPath!, "brand-new.txt"), "do not lose branch\n", "utf8");

    // Verify bare `git status --porcelain` really returns empty under this config.
    assert.equal(git(shareWs.isolatedPath!, ["status", "--porcelain"]), "");
    assert.equal(git(branchWs.isolatedPath!, ["status", "--porcelain"]), "");

    provisioner.bindOwnerPty(shareWs.workspaceIsolationId, "pty_s");
    provisioner.markPtyExited("pty_s");
    provisioner.bindOwnerPty(branchWs.workspaceIsolationId, "pty_b");
    provisioner.markPtyExited("pty_b");

    // Non-force cleanup MUST block both share and branch workspaces!
    for (const ws of [shareWs, branchWs]) {
      const res = await provisioner.cleanup({
        workspaceIsolationId: ws.workspaceIsolationId,
        isPtyRunning: () => false,
      });
      assert.equal(res.ok, false);
      assert.equal(res.cleaned, false);
      assert.equal(res.reason, "workspace_unlanded_changes");
      assert.equal(res.unlanded?.dirtyFiles, 1);
      assert.equal(existsSync(ws.isolatedPath!), true);
    }

    // Background sweepRetained after TTL MUST also keep both workspaces intact!
    now += 60_000;
    const sweep = await provisioner.sweepRetained({ isPtyRunning: () => false, now });
    assert.deepEqual(sweep.cleanedIds, []);
    assert.ok(sweep.skippedUnlandedIds.includes(shareWs.workspaceIsolationId));
    assert.ok(sweep.skippedUnlandedIds.includes(branchWs.workspaceIsolationId));
    assert.equal(
      readFileSync(path.join(shareWs.isolatedPath!, "brand-new.txt"), "utf8"),
      "do not lose share\n",
    );
    assert.equal(
      readFileSync(path.join(branchWs.isolatedPath!, "brand-new.txt"), "utf8"),
      "do not lose branch\n",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("manual cleanup, expiry and orphan sweeps protect ignored files and clone-only tags", async () => {
  const root = makeTempDir("local-only");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);
  const now = Date.now() + 60_000;
  const options = { stateDir, retainedCleanTtlMs: 1_000 };
  const isPtyRunning = () => false;

  try {
    writeFileSync(path.join(repoDir, ".gitignore"), "private/\n");
    git(repoDir, ["add", ".gitignore"]);
    git(repoDir, ["commit", "-m", "ignore local data"]);
    git(repoDir, ["tag", "inherited"]);
    const p = new WorkspaceProvisioner(options);
    const share = await p.provision(repoDir, { mode: "share" });
    const clone = await p.provision(repoDir, { mode: "branch" });
    const tagged = await p.provision(repoDir, { mode: "branch" });
    const annotated = await p.provision(repoDir, { mode: "branch" });
    for (const ws of [share, clone]) {
      const dir = path.join(ws.isolatedPath!, "private");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "draft.txt"), "only copy");
      assert.equal(git(ws.isolatedPath!, ["status", "--porcelain"]), "");
    }
    const cwd = tagged.isolatedPath!;
    const branch = git(cwd, ["branch", "--show-current"]);
    git(cwd, ["checkout", "--detach"]);
    writeFileSync(path.join(cwd, "draft.txt"), "tagged draft");
    git(cwd, ["add", "draft.txt"]);
    git(cwd, ["commit", "-m", "draft"]);
    git(cwd, ["tag", "draft"]);
    git(cwd, ["checkout", branch]);
    assert.equal(git(cwd, ["rev-list", "--count", "HEAD..refs/tags/draft"]), "1");
    // The target commit is in the source, but the annotation exists only here.
    git(annotated.isolatedPath!, ["tag", "-fa", "inherited", "-m", "local note"]);

    const workspaces = [share, clone, tagged, annotated];
    for (const ws of workspaces) {
      const workspaceIsolationId = ws.workspaceIsolationId;
      p.bindOwnerPty(workspaceIsolationId, workspaceIsolationId);
      p.markPtyExited(workspaceIsolationId);
      const refusal = await p.cleanup({ workspaceIsolationId, isPtyRunning });
      assert.equal(refusal.reason, "workspace_unlanded_changes");
      assert.equal(refusal.cleaned, false);
    }
    const expired = await p.sweepRetained({ isPtyRunning, now });
    for (const ws of workspaces) {
      assert.ok(expired.skippedUnlandedIds.includes(ws.workspaceIsolationId));
    }
    // The registry can be lost. Remote-tracking branches cannot prove that tags were saved.
    writeFileSync(p.storePath, JSON.stringify({ version: 1, workspaces: [] }));
    const orphans = new WorkspaceProvisioner(options);
    const swept = await orphans.sweepRetained({ isPtyRunning, now });
    for (const ws of workspaces) {
      assert.ok(swept.skippedUnlandedIds.includes(ws.workspaceIsolationId));
    }
    for (const ws of [share, clone]) {
      assert.equal(readFileSync(path.join(ws.isolatedPath!, "private", "draft.txt"), "utf8"), "only copy");
    }
    assert.equal(git(cwd, ["show", "refs/tags/draft:draft.txt"]), "tagged draft");
    assert.match(git(annotated.isolatedPath!, ["tag", "-n", "inherited"]), /local note/);

    git(repoDir, ["fetch", cwd, "refs/tags/draft:refs/tags/draft"]);
    const saved = await orphans.sweepRetained({ isPtyRunning, now });
    assert.deepEqual(saved.cleanedIds, [tagged.workspaceIsolationId]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branch clone with unmerged commits on non-HEAD branch while HEAD === baseSha is blocked in cleanup and sweepRetained", async () => {
  const root = makeTempDir("branch-nonhead");
  const stateDir = path.join(root, "state");
  const { repoDir, initialSha } = createSampleRepo(root);

  let now = 1_700_000_000_000;
  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      clock: () => now,
    });

    const ws = await provisioner.provision(repoDir, {
      mode: "branch",
      branchName: "feat/isolated-work",
    });
    provisioner.bindOwnerPty(ws.workspaceIsolationId, "pty_b_nonhead");

    // Commit work on isolated branch, then switch HEAD back to `main` (HEAD === baseSha)
    writeFileSync(path.join(ws.isolatedPath!, "side-work.ts"), "export const saved = 42;\n", "utf8");
    git(ws.isolatedPath!, ["add", "side-work.ts"]);
    git(ws.isolatedPath!, ["commit", "-m", "unmerged work on non-HEAD branch"]);
    git(ws.isolatedPath!, ["checkout", "main"]);

    // Sanity check: HEAD === baseSha and working tree is clean
    assert.equal(git(ws.isolatedPath!, ["rev-parse", "HEAD"]), initialSha);
    assert.equal(git(ws.isolatedPath!, ["status", "--porcelain", "--untracked-files=normal"]), "");

    provisioner.markPtyExited("pty_b_nonhead");

    // Non-force cleanup MUST refuse!
    const refused = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.cleaned, false);
    assert.equal(refused.reason, "workspace_unlanded_changes");
    assert.equal(refused.unlanded?.dirtyFiles, 0);
    assert.equal(refused.unlanded?.unmergedCommits, 1);
    assert.equal(existsSync(ws.isolatedPath!), true);

    // sweepRetained after TTL MUST also refuse and preserve the clone!
    now += 60_000;
    const sweep = await provisioner.sweepRetained({ isPtyRunning: () => false, now });
    assert.deepEqual(sweep.cleanedIds, []);
    assert.deepEqual(sweep.skippedUnlandedIds, [ws.workspaceIsolationId]);
    assert.equal(existsSync(ws.isolatedPath!), true);

    // Once that non-HEAD branch is fetched and merged into parent repo, cleanup succeeds!
    git(repoDir, ["fetch", ws.isolatedPath!, "feat/isolated-work"]);
    git(repoDir, ["merge", "--no-ff", "FETCH_HEAD", "-m", "land non-HEAD branch"]);

    const cleaned = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.cleaned, true);
    assert.equal(existsSync(ws.isolatedPath!), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("branch clone with git stash entry while HEAD === baseSha is blocked in cleanup and sweepRetained", async () => {
  const root = makeTempDir("branch-stash");
  const stateDir = path.join(root, "state");
  const { repoDir, initialSha } = createSampleRepo(root);

  let now = 1_700_000_000_000;
  try {
    const provisioner = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      clock: () => now,
    });

    const ws = await provisioner.provision(repoDir, { mode: "branch", label: "stash-guard" });
    provisioner.bindOwnerPty(ws.workspaceIsolationId, "pty_b_stash");

    // Edit tracked file and stash it -> working tree clean, HEAD === baseSha, stash present
    writeFileSync(path.join(ws.isolatedPath!, "README.md"), "stashed wip\n", "utf8");
    git(ws.isolatedPath!, ["stash", "push", "-m", "wip-stash"]);
    assert.equal(git(ws.isolatedPath!, ["rev-parse", "HEAD"]), initialSha);
    assert.equal(git(ws.isolatedPath!, ["status", "--porcelain", "--untracked-files=normal"]), "");
    assert.ok(git(ws.isolatedPath!, ["stash", "list"]).includes("wip-stash"));

    provisioner.markPtyExited("pty_b_stash");

    // Non-force cleanup MUST refuse!
    const refused = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.cleaned, false);
    assert.equal(refused.reason, "workspace_unlanded_changes");
    assert.equal(refused.unlanded?.dirtyFiles, 0);
    assert.ok((refused.unlanded?.unmergedCommits ?? 0) >= 1);
    assert.equal(existsSync(ws.isolatedPath!), true);

    // sweepRetained after TTL MUST also refuse and preserve the stash!
    now += 60_000;
    const sweep = await provisioner.sweepRetained({ isPtyRunning: () => false, now });
    assert.deepEqual(sweep.cleanedIds, []);
    assert.deepEqual(sweep.skippedUnlandedIds, [ws.workspaceIsolationId]);
    assert.ok(git(ws.isolatedPath!, ["stash", "list"]).includes("wip-stash"));

    // After dropping the stash, non-force cleanup succeeds
    git(ws.isolatedPath!, ["stash", "drop"]);
    const cleaned = await provisioner.cleanup({
      workspaceIsolationId: ws.workspaceIsolationId,
      isPtyRunning: () => false,
    });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.cleaned, true);
    assert.equal(existsSync(ws.isolatedPath!), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ownerWorkspaceId persists and validates fail-closed on reload; inherit does not echo unused baseRef/branchName; sweepRetained respects AbortSignal", async () => {
  const root = makeTempDir("owner-ws-abort");
  const stateDir = path.join(root, "state");
  const { repoDir } = createSampleRepo(root);

  let now = 1_700_000_000_000;
  try {
    const p1 = new WorkspaceProvisioner({
      stateDir,
      retainedCleanTtlMs: 1_000,
      clock: () => now,
    });

    // Inherit mode must NOT echo unused baseRef/branchName
    const inheritWs = await p1.provision(
      repoDir,
      { mode: "inherit", baseRef: "main", branchName: "feat/ignored", label: "keep" },
      { ownerWorkspaceId: "bench-owner-1" },
    );
    assert.equal(inheritWs.baseRef, undefined);
    assert.equal(inheritWs.branchName, undefined);
    assert.equal(inheritWs.ownerWorkspaceId, "bench-owner-1");

    // Share mode persists ownerWorkspaceId across reload
    const ws = await p1.provision(
      repoDir,
      { mode: "share", label: "owned" },
      { ownerWorkspaceId: "bench-owner-1" },
    );
    assert.equal(ws.ownerWorkspaceId, "bench-owner-1");
    const bound = p1.bindOwnerPty(ws.workspaceIsolationId, "pty_owned_1", "bench-owner-1");
    assert.equal(bound?.ownerWorkspaceId, "bench-owner-1");
    p1.markPtyExited("pty_owned_1");

    // Pre-aborted signal returns cleanly without deleting expired workspace
    now += 60_000;
    const ac = new AbortController();
    ac.abort();
    const abortedSweep = await p1.sweepRetained({
      isPtyRunning: () => false,
      now,
      signal: ac.signal,
    });
    assert.deepEqual(abortedSweep.cleanedIds, []);
    assert.equal(existsSync(ws.isolatedPath!), true);

    // Reloading preserves valid ownerWorkspaceId and drops records with malformed ownerWorkspaceId
    const rawStore = JSON.parse(readFileSync(p1.storePath, "utf8")) as {
      version: number;
      workspaces: Array<Record<string, unknown>>;
    };
    rawStore.workspaces.push({
      workspaceIsolationId: "ws_1234567890abcdef",
      mode: "share",
      requestedCwd: repoDir,
      resolvedCwd: repoDir,
      provisionedAt: 100,
      status: "retained",
      ownerWorkspaceId: "bad\x00workspace",
    });
    writeFileSync(p1.storePath, JSON.stringify(rawStore, null, 2), { mode: 0o600 });

    const p2 = new WorkspaceProvisioner({ stateDir, clock: () => now });
    assert.equal(p2.get(ws.workspaceIsolationId)?.ownerWorkspaceId, "bench-owner-1");
    assert.equal(p2.get("ws_1234567890abcdef"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
