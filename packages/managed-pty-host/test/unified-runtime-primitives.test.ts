import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import type { PtySpawner } from "@nexting/managed-pty/host";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";

function makeIsolatedDir(label: string): string {
  const dir = path.join(tmpdir(), `uni-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@nexting.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Nexting Test"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "# Unified Runtime Test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
}

function createMockSpawner() {
  const spawned: Array<{
    command: string;
    args: string[];
    cwd: string;
    envOverrides: Record<string, string>;
    killed: boolean;
    triggerExit: (code?: number) => void;
  }> = [];
  let nextPid = 41000;

  const spawner: PtySpawner = (opts) => {
    let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
    let exited = false;
    const triggerExit = (code = 0) => {
      if (exited) return;
      exited = true;
      exitCb?.({ exitCode: code, signal: null });
    };
    const record = {
      command: opts.command,
      args: [...opts.args],
      cwd: opts.cwd,
      envOverrides: { ...(opts.envOverrides ?? {}) },
      killed: false,
      triggerExit,
    };
    spawned.push(record);
    return {
      pid: nextPid++,
      onData() {},
      onExit(cb) {
        exitCb = cb;
      },
      write() {},
      resize() {},
      kill() {
        record.killed = true;
        triggerExit(0);
      },
    };
  };

  return { spawner, spawned };
}

const tick = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("unified runtime primitives: member scopedToken + isolated share worktree helper + anti-spoof AOF board + workspace cleanup auth + orphanedHelperPtyIds", async () => {
  const stateDir = makeIsolatedDir("state");
  const repoDir = makeIsolatedDir("repo");
  initGitRepo(repoDir);

  const { spawner, spawned } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir: stateDir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    workspaceGcIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 30,
    submitDelayMs: 5,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
  });

  try {
    const desc = await daemon.start();
    assert.ok(desc.capabilities?.includes("workspace_isolation"));
    assert.ok(desc.capabilities?.includes("ownership_auth"));
    assert.ok(desc.capabilities?.includes("agent_board"));

    const root = await ManagedPtyClient.connect({
      dir: stateDir,
      clientId: "root-coord",
      clientKind: "desktop",
    });

    try {
      const wsAlpha = "bench-unified-alpha";
      const wsBeta = "bench-unified-beta";
      const scopeAlpha = `ws:${wsAlpha}`;
      const scopeBeta = `ws:${wsBeta}`;

      // 1. Root spawns backend (canSpawnHelpers: true), peer frontend, and foreign workspace worker
      const backend = await root.spawn({
        command: "/bin/sh",
        cwd: repoDir,
        metadata: { engine: "shell", workspaceId: wsAlpha, label: "Backend" },
        workspaceIsolation: { mode: "share", label: "backend" },
        ownership: {
          handle: "backend",
          rootWorkspaceId: wsAlpha,
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const backendToken = spawned[0]!.envOverrides.NEXTING_MEMBER_TOKEN!;
      const backendWsId = backend.metadata.workspaceIsolation!.workspaceIsolationId;
      assert.equal(backend.metadata.workspaceIsolation?.mode, "share");
      assert.ok(existsSync(backend.metadata.workspaceIsolation!.resolvedCwd));

      const frontend = await root.spawn({
        command: "/bin/sh",
        cwd: repoDir,
        metadata: { engine: "shell", workspaceId: wsAlpha, label: "Frontend" },
        workspaceIsolation: { mode: "share", label: "frontend" },
        ownership: {
          handle: "frontend",
          rootWorkspaceId: wsAlpha,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      const frontendWsId = frontend.metadata.workspaceIsolation!.workspaceIsolationId;

      const foreign = await root.spawn({
        command: "/bin/sh",
        cwd: repoDir,
        metadata: { engine: "shell", workspaceId: wsBeta, label: "Foreign" },
        workspaceIsolation: { mode: "share", label: "foreign" },
        ownership: {
          handle: "foreign-w",
          rootWorkspaceId: wsBeta,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      const foreignWsId = foreign.metadata.workspaceIsolation!.workspaceIsolationId;

      // 2. Verify automatic board projection of handle, accessProfile, workspaceIsolationId into members.json
      const initialStatus = await root.boardStatus({ scopeId: scopeAlpha });
      const backendMember = initialStatus.members.find((m) => m.handle === "backend");
      const frontendMember = initialStatus.members.find((m) => m.handle === "frontend");
      assert.ok(backendMember, "backend must be auto-projected into members.json");
      assert.equal(backendMember.accessProfile, "workspace_write");
      assert.equal(backendMember.binding.ptyId, backend.ptyId);
      assert.equal(backendMember.binding.workspaceIsolationId, backendWsId);
      assert.ok(frontendMember, "frontend must be auto-projected into members.json");
      assert.equal(frontendMember.binding.workspaceIsolationId, frontendWsId);

      // 3. Member authenticates via scopedToken AND tries to forge hello.principal -> MUST be ignored!
      const backendClient = await ManagedPtyClient.connect({
        dir: stateDir,
        scopedToken: backendToken,
        clientId: "member-backend",
        clientKind: "cli",
        principal: { role: "root", scopeId: scopeBeta, handle: "next" },
      });

      try {
        // Forged root role / foreign scope / handle are ignored:
        await assert.rejects(
          () => backendClient.boardListScopes(),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () => backendClient.boardRead({ scopeId: scopeBeta, since: 0 }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () => backendClient.boardStatus({ scopeId: scopeBeta }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );

        // Handle spoofing on board.post / board.wait / board.register_member is hard-rejected!
        await assert.rejects(
          () =>
            backendClient.boardPost({
              scopeId: scopeAlpha,
              author: { handle: "next" },
              to: ["frontend"],
              kind: "msg",
              summary: "Forged coordinator post",
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () =>
            backendClient.boardPost({
              scopeId: scopeAlpha,
              author: { handle: "frontend" },
              to: ["next"],
              kind: "msg",
              summary: "Forged peer post",
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () =>
            backendClient.boardWait({
              scopeId: scopeAlpha,
              since: 0,
              handle: "next",
              timeoutMs: 300,
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () =>
            backendClient.boardRegisterMember({
              scopeId: scopeAlpha,
              handle: "frontend",
              binding: { transport: "dsh_native" },
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );

        // 4. Member spawns an isolated `share` worktree helper (db-helper) via launchSession
        //    (raw pty.spawn is blocked for workspace_write members by the workspace policy!)
        await assert.rejects(
          () =>
            backendClient.spawn({
              command: "/bin/sh",
              cwd: repoDir,
              metadata: { engine: "shell", label: "Raw Shell Bypass" },
              ownership: { handle: "raw-bypass", accessProfile: "workspace_write" },
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
        );

        const helperLaunch = await backendClient.launchSession({
          engine: "codex",
          cwd: repoDir,
          mode: "new",
          nativeSessionId: "sess-db-helper",
          metadata: { label: "DB Helper" },
          workspaceIsolation: { mode: "share", label: "db-helper" },
          ownership: {
            handle: "db-helper",
            accessProfile: "workspace_write",
          },
        });
        const helper = helperLaunch.summary;
        const helperToken = spawned[spawned.length - 1]!.envOverrides.NEXTING_MEMBER_TOKEN!;
        const helperWsId = helper.metadata.workspaceIsolation!.workspaceIsolationId;
        const helperWorktreePath = helper.metadata.workspaceIsolation!.resolvedCwd;
        assert.equal(helper.metadata.ownership?.ownerPtyId, backend.ptyId);
        assert.equal(helper.metadata.ownership?.ownerHandle, "backend");
        assert.equal(helper.metadata.workspaceId, wsAlpha);
        assert.equal(helper.metadata.workspaceIsolation?.mode, "share");
        assert.ok(existsSync(helperWorktreePath));

        // Verify helper auto-projected with handle, ownerHandle, accessProfile, workspaceIsolationId!
        const statusWithHelper = await backendClient.boardStatus({ scopeId: scopeAlpha });
        const helperMember = statusWithHelper.members.find((m) => m.handle === "db-helper");
        assert.ok(helperMember, "db-helper must be auto-projected into members.json");
        assert.equal(helperMember.ownerHandle, "backend");
        assert.equal(helperMember.accessProfile, "workspace_write");
        assert.equal(helperMember.binding.ptyId, helper.ptyId);
        assert.equal(helperMember.binding.workspaceIsolationId, helperWsId);

        // 5. Also verify launchSession with ownership + workspaceIsolation projects into members.json
        const launchedHelper = await backendClient.launchSession({
          engine: "codex",
          cwd: repoDir,
          mode: "new",
          nativeSessionId: "sess-uni-1",
          workspaceIsolation: { mode: "share", label: "codex-helper" },
          ownership: { handle: "codex-helper", accessProfile: "read_only" },
        });
        assert.equal(launchedHelper.created, true);
        const codexHelperWsId = launchedHelper.workspaceIsolation!.workspaceIsolationId;
        const statusWithCodex = await root.boardStatus({ scopeId: scopeAlpha });
        const codexMember = statusWithCodex.members.find((m) => m.handle === "codex-helper");
        assert.ok(codexMember, "launchSession helper must auto-project into members.json");
        assert.equal(codexMember.ownerHandle, "backend");
        assert.equal(codexMember.accessProfile, "read_only");
        assert.equal(codexMember.binding.workspaceIsolationId, codexHelperWsId);

        // A delegated registration cannot change the actual sandbox, session or worktree.
        const rebound = await backendClient.boardRegisterMember({
          scopeId: scopeAlpha,
          handle: "codex-helper",
          accessProfile: "workspace_write",
          binding: {
            transport: "managed_pty",
            ptyId: launchedHelper.summary.ptyId,
            workspaceIsolationId: helperWsId,
            nativeSessionId: "another-session",
          },
        });
        assert.equal(rebound.member.accessProfile, "read_only");
        assert.equal(rebound.member.binding.workspaceIsolationId, codexHelperWsId);
        assert.equal(rebound.member.binding.nativeSessionId, "sess-uni-1");

        // 6. Helper connects with its scopedToken -> posts & waits on AOF board without spoofing
        const helperClient = await ManagedPtyClient.connect({
          dir: stateDir,
          scopedToken: helperToken,
          clientId: "member-db-helper",
          clientKind: "cli",
        });

        try {
          // Helper parks on board.wait(since: 0, handle: "db-helper", mentionsOnly: true)
          const helperWait = helperClient.boardWait({
            scopeId: scopeAlpha,
            since: 0,
            handle: "db-helper",
            mentionsOnly: true,
            timeoutMs: 4_000,
          });
          await tick(25);

          // Parent backend posts brief to its own helper db-helper (allowed under hub_and_spoke!)
          const briefRes = await backendClient.boardPost({
            scopeId: scopeAlpha,
            author: { handle: "backend" },
            to: ["db-helper"],
            kind: "brief",
            summary: "Run schema migration check",
          });
          assert.equal(briefRes.event.seq, 1);
          assert.equal(briefRes.event.author.handle, "backend");
          assert.equal(briefRes.event.author.ptyId, backend.ptyId);

          const wokenHelper = await helperWait;
          assert.equal(wokenHelper.woke, true);
          assert.equal(wokenHelper.events[0]!.seq, 1);

          // Sub-agent db-helper CANNOT post to unrelated top-level sibling frontend under hub_and_spoke
          await assert.rejects(
            () =>
              helperClient.boardPost({
                scopeId: scopeAlpha,
                author: { handle: "db-helper" },
                to: ["frontend"],
                kind: "msg",
                summary: "Sub-agent peer bypass attempt",
              }),
            (err: unknown) =>
              err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
          );

          // Top-level member STILL cannot broadcast to "all" under hub_and_spoke
          await assert.rejects(
            () =>
              backendClient.boardPost({
                scopeId: scopeAlpha,
                author: { handle: "backend" },
                to: ["all"],
                kind: "msg",
                summary: "Unauthorized broadcast attempt",
              }),
            (err: unknown) =>
              err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
          );

          // Helper cannot spoof backend's handle
          await assert.rejects(
            () =>
              helperClient.boardPost({
                scopeId: scopeAlpha,
                author: { handle: "backend" },
                to: ["next"],
                kind: "done",
                summary: "Spoofed parent",
              }),
            (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
          );

          // Backend parks on board.wait, helper posts done -> wakes backend immediately!
          const backendWait = backendClient.boardWait({
            scopeId: scopeAlpha,
            since: 1,
            handle: "backend",
            mentionsOnly: true,
            timeoutMs: 4_000,
          });
          await tick(25);

          const doneRes = await helperClient.boardPost({
            scopeId: scopeAlpha,
            author: { handle: "db-helper" },
            to: ["backend"],
            kind: "done",
            summary: "Migration check passed",
          });
          assert.equal(doneRes.event.seq, 2);

          const wokenBackend = await backendWait;
          assert.equal(wokenBackend.woke, true);
          assert.equal(wokenBackend.events[0]!.seq, 2);
          assert.equal(wokenBackend.events[0]!.author.handle, "db-helper");

          // Under workspace visibility, non-read_only top-level sibling backend CAN post to same-workspaceRoot sibling frontend
          const siblingRes = await backendClient.boardPost({
            scopeId: scopeAlpha,
            author: { handle: "backend" },
            to: ["frontend"],
            kind: "msg",
            summary: "workspace visibility top-level sibling sync",
          });
          assert.equal(siblingRes.event.seq, 3);
        } finally {
          helperClient.close();
        }

        // 7. pty.list_workspaces filters strictly to member's workspace/descendants
        const backendVisibleWs = await backendClient.listWorkspaces(true);
        const visibleIds = backendVisibleWs.map((w) => w.workspaceIsolationId);
        assert.ok(visibleIds.includes(backendWsId));
        assert.ok(visibleIds.includes(frontendWsId));
        assert.ok(visibleIds.includes(helperWsId));
        assert.ok(visibleIds.includes(codexHelperWsId));
        assert.equal(visibleIds.includes(foreignWsId), false, "foreign workspace must not be listed");

        // 8. Member cannot kill peer or clean up peer's / own / foreign workspace!
        await assert.rejects(
          () => backendClient.stop(frontend.ptyId),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );

        // Root stops peer frontend & foreign so they are retained (not running),
        // proving cleanup_workspace auth rejects non-descendants even when PTY exited!
        await root.stop(frontend.ptyId);
        await root.stop(foreign.ptyId);

        await assert.rejects(
          () => backendClient.cleanupWorkspace({ workspaceIsolationId: frontendWsId }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await assert.rejects(
          () => backendClient.cleanupWorkspace({ ptyId: frontend.ptyId }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await assert.rejects(
          () => backendClient.cleanupWorkspace({ workspaceIsolationId: foreignWsId }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await assert.rejects(
          () => backendClient.cleanupWorkspace({ workspaceIsolationId: backendWsId }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );

        // 9. Member stops its own helper db-helper AND cleans up db-helper's isolated worktree cleanly!
        const stoppedHelper = await backendClient.stop(helper.ptyId);
        assert.equal(stoppedHelper.state, "exited");
        // Direct cleanup must require the same force privilege as stop + cleanup.
        await assert.rejects(
          () => backendClient.cleanupWorkspace({ workspaceIsolationId: helperWsId, force: true }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        assert.equal(existsSync(helperWorktreePath), true);
        const cleanedHelper = await backendClient.cleanupWorkspace({
          workspaceIsolationId: helperWsId,
        });
        assert.equal(cleanedHelper.ok, true);
        assert.equal(cleanedHelper.cleaned, true);
        assert.equal(cleanedHelper.status, "cleaned");
        assert.equal(existsSync(helperWorktreePath), false);

        // 10. Root stops parent backend while codex-helper is still running -> returns orphanedHelperPtyIds!
        const pendingWait = assert.rejects(
          backendClient.boardWait({
            scopeId: scopeAlpha,
            handle: "backend",
            since: (await backendClient.boardStatus({ scopeId: scopeAlpha })).scope.headSeq,
            timeoutMs: 4_000,
          }),
          (err: unknown) => err instanceof ManagedPtyError &&
            (err.code === "wait_aborted" || err.code === "auth_token_revoked"),
        );
        for (let count = 0; count < 100 && daemon.board.activeWaiterCount(scopeAlpha) === 0; count++) {
          await tick(5);
        }
        assert.equal(daemon.board.activeWaiterCount(scopeAlpha), 1);
        const stoppedBackend = await root.stop(backend.ptyId);
        await pendingWait;
        assert.equal(daemon.board.activeWaiterCount(scopeAlpha), 0);
        assert.equal(stoppedBackend.state, "exited");
        assert.deepEqual(stoppedBackend.orphanedHelperPtyIds, [launchedHelper.summary.ptyId]);
        assert.equal((await root.inspect(launchedHelper.summary.ptyId)).state, "running");

        // Backend's scopedToken is immediately revoked for both PTY and Board RPCs!
        await assert.rejects(
          () => backendClient.boardStatus({ scopeId: scopeAlpha }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
        );
        await assert.rejects(
          () => backendClient.listWorkspaces(true),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
        );

        // Clean up remaining helper via root
        await root.stop(launchedHelper.summary.ptyId, { cleanupWorkspace: true, forceCleanupWorkspace: true });
        await root.cleanupWorkspace({ workspaceIsolationId: backendWsId, force: true });
        await root.cleanupWorkspace({ workspaceIsolationId: frontendWsId, force: true });
        await root.cleanupWorkspace({ workspaceIsolationId: foreignWsId, force: true });
      } finally {
        backendClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test("R1 #1 P0 hardening: blocks member scopeMeta tampering, ownerHandle spoofing, unnamed-helper hijacking, privileged event kinds, and cross-account accountKey", async () => {
  const stateDir = makeIsolatedDir("p0-board-sec");
  const repoDir = makeIsolatedDir("p0-board-repo");
  initGitRepo(repoDir);

  const { spawner, spawned } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir: stateDir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    workspaceGcIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 30,
    submitDelayMs: 5,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({
      dir: stateDir,
      clientId: "root-sec",
      clientKind: "desktop",
    });

    try {
      const wsId = "bench-sec-p0";
      const scopeId = `ws:${wsId}`;

      // Register coordinator "next" on the board
      await root.boardRegisterMember({
        scopeId,
        handle: "next",
        binding: { transport: "dsh_native", nativeSessionId: "dsh-root" },
        state: "idle_alive",
        scopeMeta: { title: "Protected Scope", routingPolicy: "hub_and_spoke" },
      });

      // Spawn a restricted read_only member via launchSession (cannot spawn helpers) and a peer + a helper-capable member
      const restrictedLaunch = await root.launchSession({
        engine: "codex",
        cwd: repoDir,
        mode: "new",
        nativeSessionId: "sess-p0-auditor",
        metadata: { workspaceId: wsId, label: "Auditor" },
        ownership: {
          handle: "auditor",
          rootWorkspaceId: wsId,
          accessProfile: "read_only",
          canSpawnHelpers: false,
        },
      });
      const restricted = restrictedLaunch.summary;
      const restrictedToken = spawned[0]!.envOverrides.NEXTING_MEMBER_TOKEN!;

      const peer = await root.spawn({
        command: "/bin/sh",
        cwd: repoDir,
        metadata: { engine: "shell", workspaceId: wsId, label: "Peer" },
        ownership: {
          handle: "peer-w",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const peerToken = spawned[1]!.envOverrides.NEXTING_MEMBER_TOKEN!;

      // Seed a separate account partition on the same scopeId
      await root.boardPost({
        accountKey: "acct-victim@example.com",
        scopeId,
        author: { handle: "next" },
        to: ["all"],
        kind: "brief",
        summary: "Victim secret brief",
      });

      const auditorClient = await ManagedPtyClient.connect({
        dir: stateDir,
        scopedToken: restrictedToken,
        clientId: "auditor-cli",
        clientKind: "cli",
      });

      const peerClient = await ManagedPtyClient.connect({
        dir: stateDir,
        scopedToken: peerToken,
        clientId: "peer-cli",
        clientKind: "cli",
      });

      try {
        // Vector 1: member passing scopeMeta (trying to flip routingPolicy -> peer_mesh or tamper title) MUST fail closed!
        const titleBeforeVec1 = (await root.boardStatus({ scopeId })).scope.title;
        await assert.rejects(
          () =>
            auditorClient.boardRegisterMember({
              scopeId,
              handle: "auditor",
              binding: { transport: "managed_pty", ptyId: restricted.ptyId },
              scopeMeta: { routingPolicy: "peer_mesh", title: "Pwned" },
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        const stAfterVec1 = await root.boardStatus({ scopeId });
        assert.equal(stAfterVec1.scope.routingPolicy, "hub_and_spoke");
        assert.equal(stAfterVec1.scope.title, titleBeforeVec1);
        assert.notEqual(stAfterVec1.scope.title, "Pwned");

        // Vector 2a: member passing non-managed_pty transport MUST fail closed!
        await assert.rejects(
          () =>
            auditorClient.boardRegisterMember({
              scopeId,
              handle: "auditor",
              binding: { transport: "dsh_native" },
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );

        // Vector 2b: member trying to forge ownerHandle = "peer-w" on self-registration is force-overwritten;
        // subsequent hub_and_spoke routing MUST still deny peer-to-peer posting!
        const selfReg = await auditorClient.boardRegisterMember({
          scopeId,
          handle: "auditor",
          ownerHandle: "peer-w",
          binding: { transport: "managed_pty", ptyId: restricted.ptyId },
        });
        assert.equal(selfReg.member.ownerHandle, undefined);
        await assert.rejects(
          () =>
            auditorClient.boardPost({
              scopeId,
              author: { handle: "auditor" },
              to: ["peer-w"],
              kind: "msg",
              summary: "Attempted hub_and_spoke bypass",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );

        // Vector 3: helper-capable member spawns an UNNAMED child helper (!descendantRec.handle)
        // and attempts to hijack "next", "coordinator", or "auditor" -> ALL MUST fail closed!
        const unnamedHelperLaunch = await peerClient.launchSession({
          engine: "codex",
          cwd: repoDir,
          mode: "new",
          nativeSessionId: "sess-p0-unnamed",
          metadata: { label: "Unnamed Helper" },
          ownership: { accessProfile: "workspace_write" },
        });
        const unnamedHelper = unnamedHelperLaunch.summary;
        const expectedDerivedHandle = `codex-${unnamedHelper.ptyId.replace(/^pty_/, "").slice(0, 16)}`;

        for (const hijackHandle of ["next", "coordinator", "auditor", "custom-spoof"]) {
          await assert.rejects(
            () =>
              peerClient.boardRegisterMember({
                scopeId,
                handle: hijackHandle,
                binding: { transport: "managed_pty", ptyId: unnamedHelper.ptyId },
              }),
            (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
            `Unnamed helper must not hijack handle '${hijackHandle}'`,
          );
        }

        // Verify "next" and "auditor" bindings were NOT overwritten
        const stAfterVec3 = await root.boardStatus({ scopeId });
        assert.equal(stAfterVec3.members.find((m) => m.handle === "next")?.binding.transport, "dsh_native");
        assert.equal(stAfterVec3.members.find((m) => m.handle === "auditor")?.binding.ptyId, restricted.ptyId);

        // Registering the unnamed child's own deterministic derived handle IS permitted,
        // and ownerHandle is force-locked to "peer-w" even if caller tries to forge "auditor"!
        const validUnnamed = await peerClient.boardRegisterMember({
          scopeId,
          handle: expectedDerivedHandle,
          ownerHandle: "auditor",
          binding: { transport: "managed_pty", ptyId: unnamedHelper.ptyId },
        });
        assert.equal(validUnnamed.member.handle, expectedDerivedHandle);
        assert.equal(validUnnamed.member.ownerHandle, "peer-w");
        assert.equal(validUnnamed.member.binding.ptyId, unnamedHelper.ptyId);

        // Vector 4: member posting privileged system event kinds MUST fail closed!
        for (const forbiddenKind of ["stall", "nudge", "human_intervened", "system_fact"] as const) {
          await assert.rejects(
            () =>
              auditorClient.boardPost({
                scopeId,
                author: { handle: "auditor" },
                to: ["next"],
                kind: forbiddenKind,
                summary: `Forged ${forbiddenKind}`,
              }),
            (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
            `Member must not be allowed to post kind='${forbiddenKind}'`,
          );
        }

        // Vector 5: member passing non-empty external accountKey MUST fail closed across ALL board.* RPCs!
        await assert.rejects(
          () => auditorClient.boardRead({ accountKey: "acct-victim@example.com", scopeId, since: 0 }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () => auditorClient.boardStatus({ accountKey: "acct-victim@example.com", scopeId }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () =>
            auditorClient.boardWait({
              accountKey: "acct-victim@example.com",
              scopeId,
              since: 0,
              handle: "auditor",
              timeoutMs: 100,
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () =>
            auditorClient.boardPost({
              accountKey: "acct-victim@example.com",
              scopeId,
              author: { handle: "auditor" },
              to: ["next"],
              kind: "msg",
              summary: "Cross-account injection",
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
        await assert.rejects(
          () =>
            auditorClient.boardRegisterMember({
              accountKey: "acct-victim@example.com",
              scopeId,
              handle: "auditor",
              binding: { transport: "managed_pty", ptyId: restricted.ptyId },
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );

        await root.stop(unnamedHelper.ptyId);
        await root.stop(peer.ptyId);
        await root.stop(restricted.ptyId);
      } finally {
        auditorClient.close();
        peerClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
