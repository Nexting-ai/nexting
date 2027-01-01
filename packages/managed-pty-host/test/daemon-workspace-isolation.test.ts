import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";

function makeTempDir(label: string): string {
  // Keep socket path short (< 103 bytes on macOS)
  const dir = path.join(tmpdir(), `dws-${label}-${randomUUID().slice(0, 8)}`);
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

function createRepo(root: string): { repoDir: string; subdir: string } {
  const repoDir = path.join(root, "repo");
  const subdir = path.join(repoDir, "src");
  mkdirSync(subdir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  writeFileSync(path.join(subdir, "app.txt"), "base\n", "utf8");
  git(repoDir, ["add", "."]);
  git(repoDir, ["commit", "-m", "init"]);
  return { repoDir, subdir };
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitForScreen(
  client: ManagedPtyClient,
  ptyId: string,
  pattern: string,
  timeoutMs = 5000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = await client.readScreen(ptyId, 200);
    if (lines.some((l) => l.includes(pattern))) return lines;
    await wait(40);
  }
  const last = await client.readScreen(ptyId, 200);
  throw new Error(`Timed out waiting for "${pattern}" in screen:\n${last.join("\n")}`);
}

const SHELL_CMD = process.platform === "win32" ? "cmd.exe" : "/bin/sh";

test("Daemon workspace isolation lifecycle: share/branch/inherit, stop safety, scrollback retention, and restart persistence", async () => {
  const daemonDir = makeTempDir("d1");
  const fixtureRoot = makeTempDir("r1");
  const { repoDir, subdir } = createRepo(fixtureRoot);
  const nonGitDir = path.join(fixtureRoot, "plain");
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(path.join(nonGitDir, "keep.txt"), "user-file", "utf8");

  const daemon1 = new ManagedPtyDaemon({
    dir: daemonDir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 10,
  });

  try {
    await daemon1.start();
    const client = await ManagedPtyClient.connect({
      dir: daemonDir,
      clientId: "test-client-1",
      clientKind: "desktop",
    });

    try {
      // Capability advertisement
      assert.ok(client.serverInfo?.capabilities?.includes("workspace_isolation"));
      const st = await client.status();
      assert.ok(st.capabilities?.includes("workspace_isolation"));

      // 1. Explicit inherit mode on non-git dir: works, cleanup never touches dir
      const inheritPty = await client.spawn({
        command: SHELL_CMD,
        args: process.platform === "win32" ? [] : ["-i"],
        cwd: nonGitDir,
        workspaceIsolation: { mode: "inherit" },
      });
      assert.equal(inheritPty.cwd, nonGitDir);
      assert.equal(inheritPty.metadata.workspaceIsolation?.mode, "inherit");
      assert.equal(inheritPty.metadata.workspaceIsolation?.ownerPtyId, inheritPty.ptyId);

      await client.stop(inheritPty.ptyId);
      const inheritCleanup = await client.cleanupWorkspace({ ptyId: inheritPty.ptyId, force: true });
      assert.equal(inheritCleanup.ok, true);
      assert.equal(inheritCleanup.cleaned, false);
      assert.equal(inheritCleanup.reason, "inherit_not_owned");
      assert.equal(readFileSync(path.join(nonGitDir, "keep.txt"), "utf8"), "user-file");

      // 2. Share mode from subdir: shell runs in isolated worktree subdir
      const sharePty = await client.spawn({
        command: SHELL_CMD,
        args: process.platform === "win32" ? [] : ["-i"],
        cwd: subdir,
        workspaceIsolation: { mode: "share", label: "iso" },
        ownership: { rootWorkspaceId: "ws-share", handle: "share-owner" },
        metadata: { engine: "shell", label: "share-shell" },
      });
      const shareIso = sharePty.metadata.workspaceIsolation;
      assert.ok(shareIso);
      assert.equal(sharePty.metadata.ownership?.handle, "share-owner");
      assert.equal(shareIso.ownerWorkspaceId, "ws-share");
      assert.equal(shareIso.mode, "share");
      assert.equal(shareIso.status, "active");
      assert.equal(shareIso.ownerPtyId, sharePty.ptyId);
      assert.equal(shareIso.requestedCwd, subdir);
      assert.equal(sharePty.cwd, shareIso.resolvedCwd);
      assert.ok(shareIso.isolatedPath);
      assert.equal(shareIso.resolvedCwd, path.join(shareIso.isolatedPath, "src"));

      // Write scrollback marker + create dirty file in isolated worktree via real shell
      const attached = await client.attach({ ptyId: sharePty.ptyId, mode: "control" });
      client.sendInput({
        ptyId: sharePty.ptyId,
        attachEpoch: attached.attachEpoch,
        seq: "1",
        data: "printf 'SCROLLBACK_%s_KEPT\\n' 'MARKER'; printf 'dirty' > dirty.txt\r",
      });
      await waitForScreen(client, sharePty.ptyId, "SCROLLBACK_MARKER_KEPT");

      // Verify dirty file exists ONLY inside isolated worktree, NOT parent repo
      assert.equal(existsSync(path.join(shareIso.resolvedCwd, "dirty.txt")), true);
      assert.equal(existsSync(path.join(subdir, "dirty.txt")), false);

      // Cleanup MUST reject while PTY is running
      await assert.rejects(
        () => client.cleanupWorkspace({ ptyId: sharePty.ptyId, force: true }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "workspace_pty_still_running",
      );

      // Seed a resume-journal entry for this PTY to verify cleanupWorkspace NEVER deletes resume logs
      daemon1.resumeJournal.record({
        ptyId: sharePty.ptyId,
        pid: sharePty.pid ?? 12345,
        argv: ["claude", "--resume", "sess-resume-kept"],
        cwd: shareIso.resolvedCwd,
        reportedAt: Date.now(),
        engine: "claude",
        nativeSessionId: "sess-resume-kept",
      });

      // Default pty.stop does NOT delete workspace!
      const stopped = await client.stop(sharePty.ptyId);
      assert.equal(stopped.state, "exited");
      assert.equal(stopped.workspaceCleanup, undefined);
      assert.equal(existsSync(shareIso.isolatedPath), true);
      assert.equal(
        (await client.inspect(sharePty.ptyId)).metadata.workspaceIsolation?.status,
        "retained",
      );

      // Re-record resume entry (since explicit pty.stop removes its own entry) to prove cleanupWorkspace itself never touches resume logs
      daemon1.resumeJournal.record({
        ptyId: sharePty.ptyId,
        pid: sharePty.pid ?? 12345,
        argv: ["claude", "--resume", "sess-resume-kept"],
        cwd: shareIso.resolvedCwd,
        reportedAt: Date.now(),
        engine: "claude",
        nativeSessionId: "sess-resume-kept",
      });

      // Cleanup without force refuses dirty file
      const refused = await client.cleanupWorkspace({ ptyId: sharePty.ptyId });
      assert.equal(refused.ok, false);
      assert.equal(refused.cleaned, false);
      assert.equal(refused.reason, "workspace_unlanded_changes");
      assert.equal(refused.unlanded?.dirtyFiles, 1);
      assert.equal(existsSync(shareIso.isolatedPath), true);

      // Cleanup with force deletes worktree while preserving PTY scrollback, resume logs & metadata!
      const forced = await client.cleanupWorkspace({ ptyId: sharePty.ptyId, force: true });
      assert.equal(forced.ok, true);
      assert.equal(forced.cleaned, true);
      assert.equal(forced.status, "cleaned");
      assert.equal(existsSync(shareIso.isolatedPath), false);

      // Verify scrollback, resume journal & metadata preserved after workspace cleanup
      const screenAfter = await client.readScreen(sharePty.ptyId, 200);
      assert.ok(screenAfter.some((line) => line.includes("SCROLLBACK_MARKER_KEPT")));
      const resumableAfter = await client.listResumable();
      assert.ok(resumableAfter.some((entry) => entry.ptyId === sharePty.ptyId));
      const inspectedAfter = await client.inspect(sharePty.ptyId);
      assert.equal(inspectedAfter.metadata.workspaceIsolation?.status, "cleaned");
      assert.ok(typeof inspectedAfter.metadata.workspaceIsolation?.cleanedAt === "number");

      // 3. pty.stop with cleanupWorkspace: true respects unlanded guard
      const stopGuardPty = await client.spawn({
        command: SHELL_CMD,
        args: process.platform === "win32" ? [] : ["-i"],
        cwd: repoDir,
        workspaceIsolation: { mode: "branch" },
      });
      const stopGuardIso = stopGuardPty.metadata.workspaceIsolation!;
      writeFileSync(path.join(stopGuardIso.isolatedPath!, "uncommitted.txt"), "keep", "utf8");

      const stoppedWithCleanup = await client.stop(stopGuardPty.ptyId, { cleanupWorkspace: true });
      assert.equal(stoppedWithCleanup.state, "exited");
      assert.equal(stoppedWithCleanup.workspaceCleanup?.ok, false);
      assert.equal(stoppedWithCleanup.workspaceCleanup?.cleaned, false);
      assert.equal(stoppedWithCleanup.workspaceCleanup?.reason, "workspace_unlanded_changes");
      assert.equal(existsSync(stopGuardIso.isolatedPath!), true);

      // Leave this branch workspace retained across daemon restart!
      client.close();
    } finally {
      await daemon1.stop();
    }

    // 4. Restart daemon on same dir -> persisted workspace stays visible and cleanable!
    const daemon2 = new ManagedPtyDaemon({
      dir: daemonDir,
      reconcileIntervalMs: 0,
      foregroundSweepIntervalMs: 0,
      attachmentSweepIntervalMs: 0,
    });
    try {
      await daemon2.start();
      const client2 = await ManagedPtyClient.connect({
        dir: daemonDir,
        clientId: "test-client-2",
        clientKind: "desktop",
      });
      try {
        const uncleaned = await client2.listWorkspaces(false);
        assert.equal(uncleaned.length, 1);
        assert.equal(uncleaned[0]!.mode, "branch");
        assert.equal(uncleaned[0]!.status, "retained");
        assert.equal(existsSync(uncleaned[0]!.isolatedPath!), true);

        const cleanedAfterRestart = await client2.cleanupWorkspace({
          workspaceIsolationId: uncleaned[0]!.workspaceIsolationId,
          force: true,
        });
        assert.equal(cleanedAfterRestart.ok, true);
        assert.equal(cleanedAfterRestart.cleaned, true);
        assert.equal(existsSync(uncleaned[0]!.isolatedPath!), false);
        assert.deepEqual(await client2.listWorkspaces(false), []);
        assert.equal((await client2.listWorkspaces(true)).length, 2);
      } finally {
        client2.close();
      }
    } finally {
      await daemon2.stop();
    }
  } finally {
    rmSync(daemonDir, { recursive: true, force: true });
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("launch_session reuseExisting never reuses an inherit PTY when share/branch is requested, and rolls back on spawn failure", async () => {
  const daemonDir = makeTempDir("d2");
  const fixtureRoot = makeTempDir("r2");
  const { repoDir } = createRepo(fixtureRoot);

  let failNextSpawn = false;
  let nextPid = 9000;
  const daemon = new ManagedPtyDaemon({
    dir: daemonDir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    spawnPty: (opts) => {
      if (failNextSpawn) {
        failNextSpawn = false;
        throw new Error("simulated_spawn_boom");
      }
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      const pid = ++nextPid;
      return {
        pid,
        onData() {},
        onExit(cb) {
          exitCb = cb;
        },
        write() {},
        resize() {},
        kill() {
          exitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir: daemonDir,
      clientId: "test-reuse",
      clientKind: "desktop",
    });

    try {
      // 1. Launch default (inherit) session with nativeSessionId
      const inheritRes = await client.launchSession({
        engine: "claude",
        cwd: repoDir,
        mode: "new",
        nativeSessionId: "sess-iso-1",
        reuseExisting: true,
        checkOccupancy: false,
      });
      assert.equal(inheritRes.created, true);
      assert.equal(inheritRes.reused, false);
      assert.equal(inheritRes.workspaceIsolation, undefined);

      // 2. Launching again with reuseExisting: true and NO isolation reuses the inherit PTY
      const reusedInherit = await client.launchSession({
        engine: "claude",
        cwd: repoDir,
        mode: "new",
        nativeSessionId: "sess-iso-1",
        reuseExisting: true,
        checkOccupancy: false,
      });
      assert.equal(reusedInherit.reused, true);
      assert.equal(reusedInherit.summary.ptyId, inheritRes.summary.ptyId);

      // 3. Launching with reuseExisting: true and workspaceIsolation: { mode: "share" } MUST NOT reuse the inherit PTY!
      const shareRes = await client.launchSession({
        engine: "claude",
        cwd: repoDir,
        mode: "new",
        nativeSessionId: "sess-iso-1",
        reuseExisting: true,
        checkOccupancy: false,
        workspaceIsolation: { mode: "share" },
      });
      assert.equal(shareRes.created, true);
      assert.equal(shareRes.reused, false);
      assert.notEqual(shareRes.summary.ptyId, inheritRes.summary.ptyId);
      assert.equal(shareRes.workspaceIsolation?.mode, "share");
      assert.equal(shareRes.summary.cwd, shareRes.workspaceIsolation?.resolvedCwd);

      // 4. Resume with checkOccupancy: true against an existing inherit PTY while demanding branch isolation fails closed!
      await assert.rejects(
        () =>
          client.launchSession({
            engine: "claude",
            cwd: repoDir,
            mode: "resume",
            nativeSessionId: "sess-iso-1",
            reuseExisting: true,
            checkOccupancy: true,
            workspaceIsolation: { mode: "branch" },
          }),
        (err: unknown) =>
          err instanceof ManagedPtyError &&
          (err.code === "workspace_isolation_mismatch" || err.code === "session_dual_conflict"),
      );

      // 5. Rollback on spawn failure leaves zero orphan directories or records
      const beforeWorkspaces = await client.listWorkspaces(true);
      failNextSpawn = true;
      await assert.rejects(
        () =>
          client.launchSession({
            engine: "claude",
            cwd: repoDir,
            mode: "new",
            reuseExisting: false,
            checkOccupancy: false,
            workspaceIsolation: { mode: "share", branchName: "feat/rollback-branch" },
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "pty_spawn_failed",
      );

      const afterWorkspaces = await client.listWorkspaces(true);
      assert.equal(afterWorkspaces.length, beforeWorkspaces.length);
      const wsDirEntries = readdirSync(path.join(daemonDir, "workspaces"));
      assert.equal(wsDirEntries.length, beforeWorkspaces.length);
      assert.equal(git(repoDir, ["branch", "--list", "feat/rollback-branch"]), "");

      // 6. Clean stop with cleanupWorkspace: true cleans clean worktree immediately
      const stopped = await client.stop(shareRes.summary.ptyId, { cleanupWorkspace: true });
      assert.equal(stopped.state, "exited");
      assert.equal(stopped.workspaceCleanup?.ok, true);
      assert.equal(stopped.workspaceCleanup?.cleaned, true);
      assert.equal(existsSync(shareRes.workspaceIsolation!.isolatedPath!), false);
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    rmSync(daemonDir, { recursive: true, force: true });
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("ManagedPtyDaemon periodic GC timer sweeps expired clean workspaces, preserves dirty/running workspaces and logs, caps history, and clears timer on stop", async () => {
  const daemonDir = makeTempDir("dgc");
  const fixtureRoot = makeTempDir("rgc");
  const { repoDir } = createRepo(fixtureRoot);

  let nextPid = 12000;
  const daemon = new ManagedPtyDaemon({
    dir: daemonDir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    workspaceGcIntervalMs: 60,
    workspaceRetainedCleanTtlMs: 40,
    workspaceMaxCleanedHistory: 2,
    spawnPty: () => {
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      const pid = ++nextPid;
      return {
        pid,
        onData() {},
        onExit(cb) {
          exitCb = cb;
        },
        write() {},
        resize() {},
        kill() {
          exitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  const origSweep = daemon.workspaceProvisioner.sweepRetained.bind(daemon.workspaceProvisioner);
  let sweepCalls = 0;
  daemon.workspaceProvisioner.sweepRetained = async (opts) => {
    sweepCalls += 1;
    return origSweep(opts);
  };

  async function waitUntil(pred: () => Promise<boolean> | boolean, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await pred()) return;
      await wait(30);
    }
    throw new Error("Timed out waiting for background workspace GC condition");
  }

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir: daemonDir,
      clientId: "test-gc",
      clientKind: "desktop",
    });

    try {
      // 1. Running workspace: must NEVER be touched by background GC
      const runningPty = await client.spawn({
        command: SHELL_CMD,
        cwd: repoDir,
        workspaceIsolation: { mode: "share", label: "running" },
      });
      const runningIso = runningPty.metadata.workspaceIsolation!;

      // 2. Dirty retained branch workspace: must NEVER be touched by background GC
      const dirtyPty = await client.spawn({
        command: SHELL_CMD,
        cwd: repoDir,
        workspaceIsolation: { mode: "branch", label: "dirty" },
      });
      const dirtyIso = dirtyPty.metadata.workspaceIsolation!;
      writeFileSync(path.join(dirtyIso.isolatedPath!, "unsaved.txt"), "user work\n", "utf8");
      await client.stop(dirtyPty.ptyId);

      // 3. Clean retained share workspace: SHOULD be swept automatically after TTL
      const clean1Pty = await client.spawn({
        command: SHELL_CMD,
        cwd: repoDir,
        workspaceIsolation: { mode: "share", label: "clean-1" },
      });
      const clean1Iso = clean1Pty.metadata.workspaceIsolation!;
      await client.stop(clean1Pty.ptyId);

      // Seed resume journal entry for clean1Pty after stop to prove background GC never deletes logs
      daemon.resumeJournal.record({
        ptyId: clean1Pty.ptyId,
        pid: clean1Pty.pid ?? 12003,
        argv: ["codex", "resume", "sess-gc-log-kept"],
        cwd: clean1Iso.resolvedCwd,
        reportedAt: Date.now(),
        engine: "codex",
        nativeSessionId: "sess-gc-log-kept",
      });

      // Wait for periodic GC timer to finish cleaning clean1Iso and syncing metadata
      await waitUntil(async () => {
        if (existsSync(clean1Iso.isolatedPath!)) return false;
        const inspected = await client.inspect(clean1Pty.ptyId);
        return inspected.metadata.workspaceIsolation?.status === "cleaned";
      });

      const inspectedClean1 = await client.inspect(clean1Pty.ptyId);
      assert.equal(inspectedClean1.metadata.workspaceIsolation?.status, "cleaned");
      assert.ok(typeof inspectedClean1.metadata.workspaceIsolation?.cleanedAt === "number");

      // Resume logs untouched, dirty & running workspaces intact!
      const resumable = await client.listResumable();
      assert.ok(resumable.some((entry) => entry.ptyId === clean1Pty.ptyId));
      assert.equal(existsSync(runningIso.isolatedPath!), true);
      assert.equal(existsSync(dirtyIso.isolatedPath!), true);
      assert.equal(readFileSync(path.join(dirtyIso.isolatedPath!, "unsaved.txt"), "utf8"), "user work\n");

      // 4. Spawn & stop two more clean workspaces so background GC triggers maxCleanedHistory (2)
      const clean2Pty = await client.spawn({
        command: SHELL_CMD,
        cwd: repoDir,
        workspaceIsolation: { mode: "branch", label: "clean-2" },
      });
      const clean2Iso = clean2Pty.metadata.workspaceIsolation!;
      await client.stop(clean2Pty.ptyId);
      await waitUntil(async () => {
        if (existsSync(clean2Iso.isolatedPath!)) return false;
        const list = await client.listWorkspaces(true);
        return list.some(
          (w) => w.workspaceIsolationId === clean2Iso.workspaceIsolationId && w.status === "cleaned",
        );
      });

      const clean3Pty = await client.spawn({
        command: SHELL_CMD,
        cwd: repoDir,
        workspaceIsolation: { mode: "share", label: "clean-3" },
      });
      const clean3Iso = clean3Pty.metadata.workspaceIsolation!;
      await client.stop(clean3Pty.ptyId);
      await waitUntil(async () => {
        if (existsSync(clean3Iso.isolatedPath!)) return false;
        const list = await client.listWorkspaces(true);
        return list.some(
          (w) => w.workspaceIsolationId === clean3Iso.workspaceIsolationId && w.status === "cleaned",
        );
      });

      const allWorkspaces = await client.listWorkspaces(true);
      const cleaned = allWorkspaces.filter((w) => w.status === "cleaned");
      assert.equal(cleaned.length, 2);
      assert.ok(!cleaned.some((w) => w.workspaceIsolationId === clean1Iso.workspaceIsolationId));
      assert.ok(cleaned.some((w) => w.workspaceIsolationId === clean2Iso.workspaceIsolationId));
      assert.ok(cleaned.some((w) => w.workspaceIsolationId === clean3Iso.workspaceIsolationId));
      assert.ok(allWorkspaces.some((w) => w.workspaceIsolationId === runningIso.workspaceIsolationId));
      assert.ok(allWorkspaces.some((w) => w.workspaceIsolationId === dirtyIso.workspaceIsolationId));
    } finally {
      client.close();
    }

    // Stop daemon and verify GC timer is cleanly cleared (no further ticks fire)
    await daemon.stop();
    const callsAfterStop = sweepCalls;
    assert.ok(callsAfterStop >= 1);
    await wait(220);
    assert.equal(sweepCalls, callsAfterStop);
  } finally {
    await daemon.stop();
    rmSync(daemonDir, { recursive: true, force: true });
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("daemon persists ownerWorkspaceId across restart, updates metadata on workspaceMaxCleanedHistory=0, and aborts in-flight sweep cleanly on stop", async () => {
  const daemonDir = makeTempDir("d-own");
  const fixtureRoot = makeTempDir("r-own");
  const { repoDir } = createRepo(fixtureRoot);

  let nextPid = 15000;
  const makeStubSpawner = () => () => {
    let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
    const pid = ++nextPid;
    return {
      pid,
      onData() {},
      onExit(cb: (e: { exitCode: number | null; signal: string | null }) => void) {
        exitCb = cb;
      },
      write() {},
      resize() {},
      kill() {
        exitCb?.({ exitCode: 0, signal: null });
      },
    };
  };

  const daemon1 = new ManagedPtyDaemon({
    dir: daemonDir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    workspaceGcIntervalMs: 0,
    spawnPty: makeStubSpawner(),
  });

  let savedWsId = "";
  try {
    await daemon1.start();
    const client1 = await ManagedPtyClient.connect({
      dir: daemonDir,
      clientId: "test-own-1",
      clientKind: "desktop",
    });
    try {
      const launched = await client1.launchSession({
        engine: "claude",
        cwd: repoDir,
        mode: "new",
        reuseExisting: false,
        checkOccupancy: false,
        workspaceIsolation: { mode: "share", label: "owned-launch" },
        metadata: { workspaceId: "bench-alice-001" },
      });
      assert.equal(launched.workspaceIsolation?.ownerWorkspaceId, "bench-alice-001");
      assert.equal(
        launched.summary.metadata.workspaceIsolation?.ownerWorkspaceId,
        "bench-alice-001",
      );
      savedWsId = launched.workspaceIsolation!.workspaceIsolationId;
      await client1.stop(launched.summary.ptyId);

      // Verify daemon.stop() aborts an in-flight sweepRetained cleanly
      let sweepSignalAborted = false;
      daemon1.workspaceProvisioner.sweepRetained = async (opts) => {
        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            sweepSignalAborted = true;
            resolve();
            return;
          }
          opts.signal?.addEventListener(
            "abort",
            () => {
              sweepSignalAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return {
          checked: 0,
          cleanedIds: [],
          skippedUnlandedIds: [],
          skippedRecentIds: [],
          skippedRunningIds: [],
          prunedHistoryCount: 0,
        };
      };
      void daemon1.sweepRetainedWorkspaces();
      client1.close();
      await daemon1.stop();
      assert.equal(sweepSignalAborted, true);
    } finally {
      client1.close();
    }

    // Restart daemon with workspaceMaxCleanedHistory: 0 -> persisted ownerWorkspaceId survives!
    const daemon2 = new ManagedPtyDaemon({
      dir: daemonDir,
      reconcileIntervalMs: 0,
      foregroundSweepIntervalMs: 0,
      attachmentSweepIntervalMs: 0,
      workspaceGcIntervalMs: 0,
      workspaceMaxCleanedHistory: 0,
      spawnPty: makeStubSpawner(),
    });
    try {
      await daemon2.start();
      const client2 = await ManagedPtyClient.connect({
        dir: daemonDir,
        clientId: "test-own-2",
        clientKind: "desktop",
      });
      try {
        const listed = await client2.listWorkspaces(true);
        const reloadedWs = listed.find((w) => w.workspaceIsolationId === savedWsId);
        assert.ok(reloadedWs);
        assert.equal(reloadedWs.ownerWorkspaceId, "bench-alice-001");
        assert.equal(reloadedWs.status, "retained");

        // Cleanup the retained workspace and spawn+stop a new one with maxCleanedHistory=0
        await client2.cleanupWorkspace({ workspaceIsolationId: savedWsId, force: true });
        const spawned = await client2.spawn({
          command: SHELL_CMD,
          cwd: repoDir,
          workspaceIsolation: { mode: "share" },
          metadata: { workspaceId: "bench-alice-001" },
        });
        assert.equal(spawned.metadata.workspaceIsolation?.ownerWorkspaceId, "bench-alice-001");
        const stopped = await client2.stop(spawned.ptyId, { cleanupWorkspace: true });
        assert.equal(stopped.workspaceCleanup?.cleaned, true);
        assert.equal(stopped.metadata.workspaceIsolation?.status, "cleaned");
        assert.equal((await client2.listWorkspaces(true)).length, 0);
      } finally {
        client2.close();
      }
    } finally {
      await daemon2.stop();
    }
  } finally {
    await daemon1.stop();
    rmSync(daemonDir, { recursive: true, force: true });
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("CLI rejects boolean --isolation (missing value) and rejects --branch/--base-ref when effective mode is inherit", () => {
  const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
  const tsxBin = path.resolve(import.meta.dirname, "../node_modules/.bin/tsx");

  const runCli = (args: string[]) => {
    try {
      execFileSync(tsxBin, [cliPath, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, stderr: "" };
    } catch (err) {
      const e = err as { stderr?: string; status?: number };
      return { ok: false, status: e.status ?? 1, stderr: String(e.stderr ?? "") };
    }
  };

  // 1. Missing value after --isolation (followed by `--` or another flag)
  const missingVal = runCli(["spawn", "--isolation", "--", "/bin/sh"]);
  assert.equal(missingVal.ok, false);
  assert.match(missingVal.stderr, /--isolation requires a value/i);

  const missingValFlag = runCli(["spawn", "--isolation", "--cwd", "/tmp", "--", "/bin/sh"]);
  assert.equal(missingValFlag.ok, false);
  assert.match(missingValFlag.stderr, /--isolation requires a value/i);

  // 2. --branch without --isolation (effective mode is inherit)
  const branchWithoutMode = runCli(["spawn", "--branch", "feat/oops", "--", "/bin/sh"]);
  assert.equal(branchWithoutMode.ok, false);
  assert.match(branchWithoutMode.stderr, /--branch and --base-ref require --isolation/i);

  // 3. --base-ref with explicit --isolation inherit
  const baseRefOnInherit = runCli([
    "launch",
    "--engine",
    "claude",
    "--isolation",
    "inherit",
    "--base-ref",
    "main",
  ]);
  assert.equal(baseRefOnInherit.ok, false);
  assert.match(baseRefOnInherit.stderr, /--branch and --base-ref require --isolation/i);
});
