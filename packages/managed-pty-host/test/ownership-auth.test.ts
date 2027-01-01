import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import type { PtySpawner } from "@nexting/managed-pty/host";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";
import { OwnershipAuthManager } from "../src/ownership-auth.js";
import { buildChildEnv } from "../src/pty-backend.js";

function makeIsolatedDir(label: string): string {
  const shortId = randomUUID().slice(0, 8);
  const dir = path.join(tmpdir(), `t-${label}-${shortId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function createMockSpawner() {
  const spawned: Array<{
    command: string;
    args: string[];
    cwd: string;
    envOverrides: Record<string, string>;
    writes: string[];
    killed: boolean;
    triggerExit: (code?: number) => void;
  }> = [];
  let nextPid = 31000;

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
      writes: [] as string[],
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
      write(data) {
        record.writes.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      },
      resize() {},
      kill() {
        record.killed = true;
        triggerExit(0);
      },
    };
  };

  return { spawner, spawned };
}

test("OwnershipAuthManager unit: handle reservation, retirement tombstones, rollback, env anti-spoofing, and workspace alignment", () => {
  const auth = new OwnershipAuthManager();
  const root = { role: "root" as const };

  // Reserved handles rejected (case-insensitive)
  for (const reserved of ["all", "ALL", "coordinator", "Coordinator-2", "next", "system", "root"]) {
    assert.throws(
      () => auth.validateSpawn(root, { ownership: { handle: reserved, rootWorkspaceId: "ws-1" } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_reserved",
    );
  }

  // Invalid format rejected
  for (const invalid of ["", "UpperCase", "-bad", "bad handle", "a".repeat(33)]) {
    assert.throws(
      () => auth.validateSpawn(root, { ownership: { handle: invalid, rootWorkspaceId: "ws-1" } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_ownership_handle",
    );
  }

  // rootWorkspaceId defaults to metadata.workspaceId when omitted
  const planDefaultWs = auth.validateSpawn(root, {
    ownership: { handle: "worker-a", canSpawnHelpers: true },
    metadataWorkspaceId: "bench-account-1",
  });
  assert.equal(planDefaultWs.rootWorkspaceId, "bench-account-1");

  // Conflicting metadata.workspaceId and ownership.rootWorkspaceId rejected
  assert.throws(
    () =>
      auth.validateSpawn(root, {
        ownership: { handle: "worker-x", rootWorkspaceId: "ws-a" },
        metadataWorkspaceId: "ws-b",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
  );

  // Commit spawn injects protected env vars and strips caller spoofing attempts
  const prepared = auth.commitSpawn(planDefaultWs, {
    envOverrides: {
      CUSTOM_OK: "yes",
      NEXTING_MEMBER_TOKEN: "spoofed_token",
      NEXTING_MANAGED_PTY_ID: "pty_spoofed",
      NEXTING_ACCESS_PROFILE: "full",
      NEXTING_WORKSPACE_ID: "ws-evil",
      NEXTING_MEMBER_HANDLE: "root",
      nexting_member_token: "spoofed_lower",
    },
  });
  assert.equal(prepared.envOverrides?.CUSTOM_OK, "yes");
  assert.equal(prepared.envOverrides?.NEXTING_MANAGED_PTY_ID, prepared.ptyId);
  assert.equal(prepared.envOverrides?.NEXTING_ACCESS_PROFILE, "workspace_write");
  assert.equal(prepared.envOverrides?.NEXTING_WORKSPACE_ID, "bench-account-1");
  assert.equal(prepared.envOverrides?.NEXTING_MEMBER_HANDLE, "worker-a");
  assert.equal(prepared.envOverrides?.nexting_member_token, undefined);
  assert.match(prepared.envOverrides?.NEXTING_MEMBER_TOKEN ?? "", /^[a-f0-9]{64}$/);
  assert.notEqual(prepared.envOverrides?.NEXTING_MEMBER_TOKEN, "spoofed_token");
  assert.equal("scopedToken" in (prepared.ownershipState ?? {}), false);

  // Duplicate active handle in same workspace rejected, but allowed in another workspace
  assert.throws(
    () =>
      auth.validateSpawn(root, {
        ownership: { handle: "worker-a", rootWorkspaceId: "bench-account-1" },
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_in_use",
  );
  const otherWsPlan = auth.validateSpawn(root, {
    ownership: { handle: "worker-a", rootWorkspaceId: "bench-account-2" },
  });
  const otherWsPrepared = auth.commitSpawn(otherWsPlan);

  // Rollback releases handle WITHOUT retiring it
  auth.rollbackSpawn(otherWsPrepared.ptyId);
  const retryOtherWs = auth.validateSpawn(root, {
    ownership: { handle: "worker-a", rootWorkspaceId: "bench-account-2" },
  });
  assert.equal(retryOtherWs.handle, "worker-a");

  // Exit retires handle permanently in that workspace and immediately revokes token
  const rawToken = prepared.envOverrides!.NEXTING_MEMBER_TOKEN!;
  assert.equal(auth.authenticateScopedToken(rawToken).status, "ok");
  auth.markPtyExited(prepared.ptyId);
  assert.equal(auth.authenticateScopedToken(rawToken).status, "revoked");
  assert.throws(
    () =>
      auth.validateSpawn(root, {
        ownership: { handle: "worker-a", rootWorkspaceId: "bench-account-1" },
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_retired",
  );

  // buildChildEnv strips ambient NEXTING_* and OSC7577_* vars case-insensitively (Windows safety)
  const childEnv = buildChildEnv(
    {
      PATH: "/usr/bin",
      NEXTING_MEMBER_TOKEN: "ambient_leak",
      Nexting_Member_Token: "ambient_mixed",
      nexting_managed_pty_id: "ambient_pty",
      Nexting_Access_Profile: "full",
      Nexting_Workspace_Id: "ambient_ws",
      Nexting_Member_Handle: "ambient_handle",
      Osc7577_Token: "ambient_osc",
    },
    undefined,
  );
  assert.equal(childEnv.NEXTING_MEMBER_TOKEN, undefined);
  assert.equal(childEnv.Nexting_Member_Token, undefined);
  assert.equal(childEnv.nexting_managed_pty_id, undefined);
  assert.equal(childEnv.Nexting_Access_Profile, undefined);
  assert.equal(childEnv.Nexting_Workspace_Id, undefined);
  assert.equal(childEnv.Nexting_Member_Handle, undefined);
  assert.equal(childEnv.Osc7577_Token, undefined);

  // commitSpawn rejects if plan.ownerPtyId exited between validateSpawn and commitSpawn
  const parentPlan = auth.validateSpawn(root, {
    ownership: { handle: "parent-toctou", rootWorkspaceId: "ws-toctou", canSpawnHelpers: true },
  });
  const parentPrepared = auth.commitSpawn(parentPlan);
  const parentAuth = auth.authenticateScopedToken(parentPrepared.envOverrides!.NEXTING_MEMBER_TOKEN!);
  assert.equal(parentAuth.status, "ok");
  const childPlan = auth.validateSpawn(parentAuth.principal, {
    ownership: { handle: "ghost-child" },
    isLaunchSession: true,
  });
  auth.markPtyExited(parentPrepared.ptyId);
  assert.throws(
    () => auth.commitSpawn(childPlan),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
  );
  assert.equal(
    auth.getOwnershipTree(root, "ws-toctou").nodes.some((n) => n.handle === "ghost-child"),
    false,
  );
});

test("Daemon IPC ownership tree: scoped token auth, peer/parent/cross-workspace hard rejection, helper delegation, escalation refusal, and non-cascading orphan stop", async () => {
  const dir = makeIsolatedDir("own-ipc");
  const { spawner, spawned } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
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
      dir,
      clientId: "root-coordinator",
      clientKind: "desktop",
    });
    assert.equal(root.serverInfo?.principalRole, "root");
    assert.equal(root.serverInfo?.actorPtyId, undefined);
    assert.ok(root.serverInfo?.capabilities?.includes("ownership_auth"));

    // 1. Reserved & invalid handle rejection over real IPC
    await assert.rejects(
      () =>
        root.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "coordinator-2", rootWorkspaceId: "ws-alpha" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_reserved",
    );
    await assert.rejects(
      () =>
        root.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "all", rootWorkspaceId: "ws-alpha" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_reserved",
    );
    await assert.rejects(
      () =>
        root.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "Bad_Name", rootWorkspaceId: "ws-alpha" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_ownership_handle",
    );

    // 2. Spawn frontend (no helper spawn), backend (canSpawnHelpers: true), otherWs (ws-beta), and legacy root PTY
    const frontend = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      envOverrides: { NEXTING_MEMBER_TOKEN: "attempt_spoof", NEXTING_MANAGED_PTY_ID: "pty_fake" },
      metadata: { engine: "shell", workspaceId: "ws-alpha" },
      ownership: {
        handle: "frontend",
        rootWorkspaceId: "ws-alpha",
        accessProfile: "workspace_write",
        canSpawnHelpers: false,
      },
    });
    const frontendEnv = spawned[0]!.envOverrides;
    const frontendToken = frontendEnv.NEXTING_MEMBER_TOKEN!;
    assert.equal(frontendEnv.NEXTING_MANAGED_PTY_ID, frontend.ptyId);
    assert.equal(frontendEnv.NEXTING_ACCESS_PROFILE, "workspace_write");
    assert.equal(frontendEnv.NEXTING_WORKSPACE_ID, "ws-alpha");
    assert.equal(frontendEnv.NEXTING_MEMBER_HANDLE, "frontend");
    assert.notEqual(frontendToken, "attempt_spoof");

    const backend = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-alpha" },
      ownership: {
        handle: "backend",
        rootWorkspaceId: "ws-alpha",
        accessProfile: "workspace_write",
        canSpawnHelpers: true,
      },
    });
    const backendToken = spawned[1]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    const otherWs = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-beta" },
      ownership: {
        handle: "beta-worker",
        rootWorkspaceId: "ws-beta",
        accessProfile: "workspace_write",
        canSpawnHelpers: false,
      },
    });
    const otherWsToken = spawned[2]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    // Legacy root spawn without ownership stays 100% backwards-compatible
    const legacyPty = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", label: "legacy" },
    });
    assert.equal(legacyPty.metadata.ownership, undefined);
    assert.equal(spawned[3]!.envOverrides.NEXTING_MEMBER_TOKEN, undefined);

    // Duplicate active handle in ws-alpha rejected
    await assert.rejects(
      () =>
        root.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "frontend", rootWorkspaceId: "ws-alpha" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_in_use",
    );

    // Tokens NEVER leaked in list(), inspect(), or getOwnershipTree()
    const listBlob = JSON.stringify(await root.list(true));
    const inspectBlob = JSON.stringify(await root.inspect(backend.ptyId));
    const treeBlob = JSON.stringify(await root.getOwnershipTree());
    for (const secret of [frontendToken, backendToken, otherWsToken]) {
      assert.equal(listBlob.includes(secret), false, "scopedToken leaked in pty.list");
      assert.equal(inspectBlob.includes(secret), false, "scopedToken leaked in pty.inspect");
      assert.equal(treeBlob.includes(secret), false, "scopedToken leaked in getOwnershipTree");
    }

    // 3. Connect scoped member clients (no root token sent!)
    const frontendClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: frontendToken,
      clientId: "member-frontend",
      clientKind: "cli",
    });
    assert.equal(frontendClient.serverInfo?.principalRole, "member");
    assert.equal(frontendClient.serverInfo?.actorPtyId, frontend.ptyId);
    assert.equal(frontendClient.serverInfo?.actorHandle, "frontend");

    const backendClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: backendToken,
      clientId: "member-backend",
      clientKind: "cli",
    });
    assert.equal(backendClient.serverInfo?.principalRole, "member");
    assert.equal(backendClient.serverInfo?.actorPtyId, backend.ptyId);
    assert.equal(backendClient.serverInfo?.actorHandle, "backend");

    // Bogus scoped token rejected with unauthorized
    await assert.rejects(
      () =>
        ManagedPtyClient.connect({
          dir,
          scopedToken: "0".repeat(64),
          clientId: "attacker",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unauthorized",
    );

    // 4. Workspace scoping on read ops + hard rejection on cross-workspace & admin ops
    const frontendVisible = await frontendClient.list(true);
    assert.deepEqual(
      frontendVisible.map((s) => s.ptyId).sort(),
      [frontend.ptyId, backend.ptyId].sort(),
    );
    // Same-workspace peer read & observe attach are allowed
    assert.equal((await frontendClient.inspect(backend.ptyId)).ptyId, backend.ptyId);
    const obsAttached = await frontendClient.attach({ ptyId: backend.ptyId, mode: "observe" });
    assert.equal(obsAttached.mode, "observe");
    // Upgrading observe -> control on a peer MUST fail closed
    await assert.rejects(
      () =>
        frontendClient.setMode({
          ptyId: backend.ptyId,
          attachEpoch: obsAttached.attachEpoch,
          mode: "control",
          takeover: true,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    await frontendClient.detach(backend.ptyId, obsAttached.attachEpoch);

    // Cross-workspace read ops rejected with ownership_cross_workspace_denied
    await assert.rejects(
      () => frontendClient.inspect(otherWs.ptyId),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
    );
    await assert.rejects(
      () => frontendClient.readScreen(otherWs.ptyId),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
    );
    await assert.rejects(
      () => frontendClient.attach({ ptyId: otherWs.ptyId, mode: "observe" }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
    );
    await assert.rejects(
      () => frontendClient.getOwnershipTree("ws-beta"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
    );
    // Unscoped legacy PTY also invisible to ws-alpha member
    await assert.rejects(
      () => frontendClient.inspect(legacyPty.ptyId),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
    );

    // A member may not change the global theme, regardless of client kind.
    await assert.rejects(
      () => frontendClient.setTheme({ theme: { colorScheme: "light" } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    // Cross-workspace & peer mutating ops hard-rejected with ownership_permission_denied
    for (const targetId of [backend.ptyId, otherWs.ptyId, legacyPty.ptyId, frontend.ptyId]) {
      await assert.rejects(
        () => frontendClient.setTheme({ ptyId: targetId, theme: { colorScheme: "light" } }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
      await assert.rejects(
        () => frontendClient.stop(targetId),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
      await assert.rejects(
        () => frontendClient.sendPrompt(targetId, "unauthorized"),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
      await assert.rejects(
        () => frontendClient.interrupt({ ptyId: targetId }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
      await assert.rejects(
        () => frontendClient.attach({ ptyId: targetId, mode: "control" }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
      await assert.rejects(
        () => frontendClient.updateMetadata(targetId, { label: "hacked" }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
    }

    // Admin ops rejected for members
    await assert.rejects(
      () => frontendClient.shutdown(true),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    await assert.rejects(
      () => frontendClient.retireIfIdle(),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    await assert.rejects(
      () => frontendClient.status(),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );

    // 5. canSpawnHelpers: false cannot spawn or launch_session
    await assert.rejects(
      () => frontendClient.spawn({ command: "/bin/sh", cwd: dir }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_spawn_denied",
    );
    await assert.rejects(
      () => frontendClient.launchSession({ engine: "codex", cwd: dir }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_spawn_denied",
    );

    // 6. workspace_write members CANNOT bypass sandbox via raw pty.spawn or commandOverride;
    //    they must launch helpers via pty.launch_session where engine policies are enforced!
    await assert.rejects(
      () =>
        backendClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "raw-bypass" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    await assert.rejects(
      () =>
        backendClient.spawn({
          command: "claude",
          args: ["--dangerously-skip-permissions"],
          cwd: dir,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    await assert.rejects(
      () =>
        backendClient.launchSession({
          engine: "codex",
          cwd: dir,
          commandOverride: "/bin/sh",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );

    // Authorized backend launches helper via launchSession (even trying to forge ownerPtyId/rootWorkspaceId -> forced to backend & ws-alpha!)
    const helperLaunch = await backendClient.launchSession({
      engine: "codex",
      cwd: dir,
      metadata: { workspaceId: "ws-beta" },
      workspaceIsolation: { mode: "inherit" },
      ownership: {
        handle: "db-helper",
        ownerPtyId: frontend.ptyId,
        rootWorkspaceId: "ws-beta",
        canSpawnHelpers: true,
      },
    });
    const helper = helperLaunch.summary;
    const helperIdx = spawned.length - 1;
    const helperToken = spawned[helperIdx]!.envOverrides.NEXTING_MEMBER_TOKEN!;
    assert.equal(helper.metadata.ownership?.ownerPtyId, backend.ptyId);
    assert.equal(helper.metadata.ownership?.ownerHandle, "backend");
    assert.equal(helper.metadata.ownership?.rootWorkspaceId, "ws-alpha");
    assert.equal(helper.metadata.workspaceId, "ws-alpha");
    assert.equal(helper.metadata.ownership?.accessProfile, "workspace_write");

    assert.equal(helperLaunch.workspaceIsolation?.ownerWorkspaceId, "ws-alpha");
    // A member can only list workspaces within its own readable scope (never foreign ws-beta)
    // and cannot clean up foreign workspaces or run destructive forceCleanupWorkspace on stop.
    const memberWorkspaces = await backendClient.listWorkspaces();
    assert.equal(
      memberWorkspaces.some((ws) => ws.ownerPtyId === otherWs.ptyId || ws.ownerWorkspaceId === "ws-beta"),
      false,
    );
    for (const action of [
      () => backendClient.cleanupWorkspace({ ptyId: otherWs.ptyId, force: true }),
      () => backendClient.cleanupWorkspace({ ptyId: helper.ptyId, force: true }),
      () => backendClient.stop(helper.ptyId, { cleanupWorkspace: true, forceCleanupWorkspace: true }),
    ]) {
      await assert.rejects(
        action,
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
      );
    }
    assert.equal((await backendClient.inspect(helper.ptyId)).state, "running");

    // Backend CAN sendPrompt, interrupt, and updateMetadata (same workspace) on its own helper
    await wait(50);
    const promptAck = await backendClient.sendPrompt(helper.ptyId, "echo ok");
    assert.equal(promptAck.ok, true);
    const intr = await backendClient.interrupt({ ptyId: helper.ptyId, strategy: "ctrl_c" });
    assert.equal(intr.ok, true);
    await backendClient.updateMetadata(helper.ptyId, { label: "db-migrator" });
    assert.equal((await backendClient.inspect(helper.ptyId)).metadata.label, "db-migrator");
    // Backend CANNOT escape descendant's workspaceId via updateMetadata
    await assert.rejects(
      () => backendClient.updateMetadata(helper.ptyId, { workspaceId: "ws-beta" }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
    );

    // Connect helperClient -> helper CANNOT kill or mutate parent backend!
    const helperClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: helperToken,
      clientId: "member-db-helper",
      clientKind: "cli",
    });
    await assert.rejects(
      () => helperClient.stop(backend.ptyId),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    await assert.rejects(
      () => helperClient.sendPrompt(backend.ptyId, "mutiny"),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );

    // Helper launches a grandchild -> backend (grandparent) CAN control/stop grandchild!
    const grandchild = (
      await helperClient.launchSession({
        engine: "codex",
        cwd: dir,
        ownership: { handle: "sql-sub" },
      })
    ).summary;
    assert.equal(grandchild.metadata.ownership?.ownerPtyId, helper.ptyId);
    assert.equal(grandchild.metadata.ownership?.ownerHandle, "db-helper");
    assert.equal(grandchild.metadata.ownership?.rootWorkspaceId, "ws-alpha");

    const stoppedGrandchild = await backendClient.stop(grandchild.ptyId);
    assert.equal(stoppedGrandchild.state, "exited");
    assert.equal(stoppedGrandchild.orphanedHelperPtyIds, undefined);

    // 7. Privilege escalation & sandbox bypass refusals (root, read_only, workspace_write, and full members)
    // Raw pty.spawn with accessProfile: "read_only" is unconditionally rejected even for root!
    await assert.rejects(
      () =>
        root.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: {
            handle: "auditor-raw",
            rootWorkspaceId: "ws-alpha",
            accessProfile: "read_only",
            canSpawnHelpers: true,
          },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unsupported_permission",
    );

    const roWorker = (
      await root.launchSession({
        engine: "codex",
        cwd: dir,
        ownership: {
          handle: "auditor",
          rootWorkspaceId: "ws-alpha",
          accessProfile: "read_only",
          canSpawnHelpers: true,
        },
      })
    ).summary;
    const roToken = spawned[spawned.length - 1]!.envOverrides.NEXTING_MEMBER_TOKEN!;
    const roClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: roToken,
      clientId: "member-auditor",
      principal: { role: "root" },
    });
    // A board context cannot change the role authenticated by a scoped PTY token.
    await assert.rejects(() => roClient.boardListScopes(), (err: unknown) =>
      err instanceof ManagedPtyError && err.code === "board_access_denied",
    );

    // read_only member CANNOT bypass read-only sandbox via raw pty.spawn (omitted or read_only)
    await assert.rejects(
      () =>
        roClient.spawn({
          command: "/bin/sh",
          args: ["-c", "touch pwned"],
          cwd: dir,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unsupported_permission",
    );
    await assert.rejects(
      () =>
        roClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unsupported_permission",
    );
    // read_only member CANNOT bypass codex --sandbox read-only via commandOverride
    await assert.rejects(
      () =>
        roClient.launchSession({
          engine: "codex",
          cwd: dir,
          commandOverride: "/bin/sh",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    await assert.rejects(
      () =>
        roClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { accessProfile: "workspace_write" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    await assert.rejects(
      () =>
        roClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { accessProfile: "full" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    await assert.rejects(
      () =>
        roClient.launchSession({
          engine: "codex",
          cwd: dir,
          permissionMode: "bypass",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    // Engine without genuine read-only sandbox fails closed for read_only member
    await assert.rejects(
      () => roClient.launchSession({ engine: "claude", cwd: dir }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unsupported_permission",
    );
    // Legal read_only codex helper launch coerces --sandbox read-only and inherits read_only profile
    const roCodexHelper = await roClient.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      nativeSessionId: "sess-ro-1",
      ownership: { handle: "ro-codex" },
    });
    assert.equal(roCodexHelper.created, true);
    assert.equal(roCodexHelper.summary.metadata.ownership?.accessProfile, "read_only");
    assert.ok(roCodexHelper.summary.args.includes("--sandbox"));
    assert.ok(roCodexHelper.summary.args.includes("read-only"));

    // full member CAN call raw pty.spawn (for non-read_only) but STILL cannot pass commandOverride or read_only raw spawn
    const fullWorker = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      ownership: {
        handle: "full-lead",
        rootWorkspaceId: "ws-alpha",
        accessProfile: "full",
        canSpawnHelpers: true,
      },
    });
    const fullToken = spawned[spawned.length - 1]!.envOverrides.NEXTING_MEMBER_TOKEN!;
    const fullClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: fullToken,
      clientId: "member-full-lead",
    });
    const fullRawChild = await fullClient.spawn({
      command: "/bin/sh",
      cwd: dir,
      ownership: { handle: "full-raw-helper", accessProfile: "full" },
    });
    assert.equal(fullRawChild.metadata.ownership?.ownerPtyId, fullWorker.ptyId);
    await assert.rejects(
      () =>
        fullClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unsupported_permission",
    );
    await assert.rejects(
      () =>
        fullClient.launchSession({
          engine: "codex",
          cwd: dir,
          commandOverride: "/bin/sh",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
    );
    await fullClient.stop(fullRawChild.ptyId);
    await root.stop(fullWorker.ptyId);
    fullClient.close();

    // workspace_write member cannot escalate to full or permissionMode: "bypass"
    await assert.rejects(
      () =>
        backendClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { accessProfile: "full" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    await assert.rejects(
      () =>
        backendClient.launchSession({
          engine: "codex",
          cwd: dir,
          permissionMode: "bypass",
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );

    // Root cannot launch with conflicting read_only + bypass
    await assert.rejects(
      () =>
        root.launchSession({
          engine: "codex",
          cwd: dir,
          permissionMode: "bypass",
          ownership: { rootWorkspaceId: "ws-alpha", accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );

    // reuseExisting: true NEVER reuses a non-read-only PTY for read_only or a different ownerPtyId/rootWorkspaceId
    const writableCodex = await root.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      nativeSessionId: "sess-writable-reuse",
      permissionMode: "default",
      ownership: { rootWorkspaceId: "ws-alpha", accessProfile: "workspace_write" },
    });
    assert.equal(writableCodex.created, true);
    await assert.rejects(
      () =>
        root.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: "sess-writable-reuse",
          reuseExisting: true,
          ownership: { rootWorkspaceId: "ws-alpha", accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );
    await assert.rejects(
      () =>
        root.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: "sess-writable-reuse",
          reuseExisting: true,
          ownership: { rootWorkspaceId: "ws-beta" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "session_owner_changed",
    );
    // Root cannot reuse a member-owned PTY as root-owned
    await assert.rejects(
      () =>
        root.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: "sess-ro-1",
          reuseExisting: true,
          ownership: { rootWorkspaceId: "ws-alpha", accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "session_owner_changed",
    );

    // 8. Non-cascading stop of backend returns orphanedHelperPtyIds WITHOUT killing helper,
    //    revokes backend's token immediately, detaches passive streams, and retires handle "backend" in ws-alpha!
    await backendClient.attach({ ptyId: frontend.ptyId, mode: "observe" });
    assert.equal((await root.inspect(frontend.ptyId)).observerCount, 1);

    const stoppedBackend = await root.stop(backend.ptyId);
    assert.equal(stoppedBackend.state, "exited");
    assert.deepEqual(stoppedBackend.orphanedHelperPtyIds, [helper.ptyId]);
    // Passive observe subscription held by revoked backend was detached immediately!
    assert.equal((await root.inspect(frontend.ptyId)).observerCount, 0);

    // Helper is STILL running and its token STILL works!
    assert.equal((await root.inspect(helper.ptyId)).state, "running");
    assert.equal((await helperClient.inspect(helper.ptyId)).state, "running");

    // Already-connected backendClient immediately receives auth_token_revoked on next RPC!
    await assert.rejects(
      () => backendClient.list(),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
    );
    await assert.rejects(
      () => backendClient.stop(helper.ptyId),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
    );
    // Reconnecting with backend's revoked token rejects with auth_token_revoked!
    await assert.rejects(
      () => ManagedPtyClient.connect({ dir, scopedToken: backendToken, clientId: "zombie-backend" }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
    );

    // Retired handle cannot be reused in ws-alpha, but CAN be used in ws-beta
    await assert.rejects(
      () =>
        root.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "backend", rootWorkspaceId: "ws-alpha" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_retired",
    );
    const betaBackend = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      ownership: { handle: "backend", rootWorkspaceId: "ws-beta" },
    });
    assert.equal(betaBackend.metadata.ownership?.handle, "backend");

    // Ownership tree reflects nodes, helperPtyIds, and retiredHandles accurately
    const alphaTree = await root.getOwnershipTree("ws-alpha");
    assert.ok(alphaTree.retiredHandles["ws-alpha"]?.includes("backend"));
    assert.ok(alphaTree.retiredHandles["ws-alpha"]?.includes("sql-sub"));
    const backendNode = alphaTree.nodes.find((n) => n.ptyId === backend.ptyId);
    assert.equal(backendNode?.state, "exited");
    assert.deepEqual(backendNode?.helperPtyIds, [helper.ptyId]);
    assert.equal(
      alphaTree.nodes.some((n) => n.rootWorkspaceId === "ws-beta"),
      false,
    );

    // Coordinator/root can explicitly stop the orphaned helper and legacy PTY
    assert.equal((await root.stop(helper.ptyId)).state, "exited");
    assert.equal((await root.stop(legacyPty.ptyId)).state, "exited");
    assert.equal((await root.stop(roWorker.ptyId)).orphanedHelperPtyIds?.[0], roCodexHelper.summary.ptyId);

    frontendClient.close();
    backendClient.close();
    helperClient.close();
    roClient.close();
    root.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ambient state and every untrusted spawn path drop owner and local lead variables", () => {
  const untrusted = {
    nexting_managed_pty_id: "untrusted", NEXTING_MEMBER_TOKEN: "untrusted",
    Nexting_Access_Profile: "full", NEXTING_WORKSPACE_ID: "untrusted",
    NEXTING_MEMBER_HANDLE: "next", nexting_pa_ToKen: "untrusted",
    NEXTING_LEAD_APPS: "1", Nexting_PA_Session_Id: "untrusted",
    NEXTING_BOT_DIR: "/test", NEXTING_PROJECT_PATH: "/test",
    NEXTING_HARNESS_ROOT: "/test", "NEXTING_MEMBER_TOKEN=untrusted": "x", CUSTOM_TEXT: "preserved",
  };
  const auth = new OwnershipAuthManager();
  const root = { role: "root" } as const;
  const ambient = buildChildEnv(untrusted);
  const plain = auth.commitSpawn(auth.validateSpawn(root, {}), { envOverrides: untrusted });
  const owned = auth.commitSpawn(auth.validateSpawn(root, {
    ownership: { handle: "ordinary" },
  }), { envOverrides: untrusted });
  auth.markPtyExited(owned.ptyId);
  const resumed = auth.prepareResumeWakeSpawn({
    handle: "ordinary", envOverrides: untrusted, accessProfile: "workspace_write", canSpawnHelpers: false,
  });
  for (const env of [ambient, plain.envOverrides!, owned.envOverrides!, resumed.envOverrides!]) {
    assert.equal(env.CUSTOM_TEXT, "preserved");
    for (const [key, value] of Object.entries(untrusted)) {
      if (key !== "CUSTOM_TEXT") assert.notEqual(env[key], value, key);
    }
  }
  assert.deepEqual(plain.envOverrides, { CUSTOM_TEXT: "preserved" });
  assert.notEqual(owned.envOverrides!.NEXTING_MEMBER_TOKEN, resumed.envOverrides!.NEXTING_MEMBER_TOKEN);
});

test("local lead permissions are negotiated and cannot be claimed over ordinary IPC", async (t) => {
  const dir = makeIsolatedDir("cap");
  const { spawner, spawned } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir, spawnPty: spawner, localLead: null, capabilities: ["launch_session", "pa_harness"],
    supportsCodexNoDaemon: () => true,
  });
  t.after(async () => { await daemon.stop(); rmSync(dir, { recursive: true, force: true }); });
  await daemon.start();
  const client = await ManagedPtyClient.connect({ dir, clientId: "test", clientKind: "desktop" });
  t.after(() => client.close());
  assert.ok(!client.serverInfo?.capabilities?.includes("pa_harness"));
  const pa = { botDir: dir, projectPath: dir, nextingScriptPath: "fixture.js" };
  await assert.rejects(client.launchSession({ engine: "codex", cwd: dir, pa }), { code: "pa_harness_unavailable" });
  // Older clients may not check capabilities. The server must independently refuse.
  await assert.rejects(client["request"]({
    type: "pty.launch_session", requestId: randomUUID(), engine: "codex", cwd: dir, pa,
  }), { code: "pa_harness_unavailable" });
  const opts = { command: "/bin/sh", cwd: dir };
  await assert.rejects(client.spawn({ ...opts, pa } as never), { code: "ownership_permission_denied" });
  for (const key of ["paRole", "botDir", "projectPath", "paToken"]) {
    const metadata = { [key]: "pretend" } as never;
    await assert.rejects(client.spawn({ ...opts, metadata }), { code: "ownership_permission_denied" });
    await assert.rejects(client.launchSession({ engine: "codex", cwd: dir, metadata }),
      { code: "ownership_permission_denied" });
  }
  assert.equal(spawned.length, 0);
  const normal = await client.spawn(opts);
  await assert.rejects(client.updateMetadata(normal.ptyId, { paRole: true } as never),
    { code: "ownership_permission_denied" });
});

test("only a configured host can launch a lead, and its helpers stay in the user's project", async (t) => {
  const dir = makeIsolatedDir("lead");
  const projectPath = path.join(dir, "project");
  const botDir = path.join(dir, "settings");
  for (const item of [projectPath, botDir]) mkdirSync(item);
  const { spawner, spawned } = createMockSpawner();
  const secret = randomUUID();
  const daemon = new ManagedPtyDaemon({
    dir, spawnPty: spawner, supportsCodexNoDaemon: () => true,
    localLead: {
      validate: config => config,
      prepare: ({ existingArgs, pa }) => ({
        args: [...existingArgs], cwd: pa.botDir,
        envOverrides: { NEXTING_PA_TOKEN: pa.paToken!, NEXTING_LEAD_APPS: "1" },
      }),
    },
    boardInitialDeliverySettleMs: 0, boardNudgeSettleMs: 0, readyMaxWaitMs: 10, submitDelayMs: 1,
  });
  t.after(async () => { await daemon.stop(); rmSync(dir, { recursive: true, force: true }); });
  const info = await daemon.start();
  const root = await ManagedPtyClient.connect({ dir, clientId: "test", clientKind: "desktop" });
  t.after(() => root.close());
  assert.ok(root.serverInfo?.capabilities?.includes("pa_harness"));
  const member = async (i: number) => {
    const client = await ManagedPtyClient.connect({
      socketPath: info.socketPath, clientId: "test-" + i, clientKind: "cli",
      scopedToken: spawned[i]!.envOverrides.NEXTING_MEMBER_TOKEN!,
    });
    t.after(() => client.close());
    return client;
  };
  const options = {
    engine: "codex", cwd: projectPath, permissionMode: "default",
    metadata: { workspaceId: "example" },
    pa: { botDir, projectPath, paToken: secret, nextingScriptPath: path.join(dir, "fixture.js") },
  } as const;
  await assert.rejects(root.launchSession({ ...options, permissionMode: undefined }), { code: "pa_permission_required" });
  await assert.rejects(root.launchSession({ ...options, engine: "pi" }), { code: "unsupported_permission" });
  await assert.rejects(root.launchSession({ ...options, engine: "shell" }), { code: "unsupported_pa_engine" });
  await assert.rejects(root.launchSession({ ...options, ownership: { accessProfile: "full" } }),
    { code: "invalid_pa_config" });
  await assert.rejects(root.launchSession({ ...options, mode: "resume", nativeSessionId: randomUUID() }),
    { code: "invalid_pa_config" });
  await assert.rejects(root.launchSession({ ...options, cwd: dir }), { code: "invalid_pa_config" });
  await assert.rejects(root.launchSession({
    ...options, workspaceIsolation: { mode: "branch" },
  }), { code: "invalid_pa_config" });
  await assert.rejects(root.launchSession({
    ...options, ownership: { ownerPtyId: "nested" },
  }), { code: "invalid_pa_config" });
  assert.equal(spawned.length, 0);
  const first = await root.launchSession(options);
  assert.equal(first.summary.metadata.workspaceRoot, projectPath);
  assert.equal(first.summary.metadata.paRole, true);
  assert.equal(first.summary.metadata.ownership?.handle, "next");
  assert.equal(spawned[0]!.cwd, botDir);
  assert.equal(spawned[0]!.envOverrides.NEXTING_PA_TOKEN, secret);
  assert.ok(!JSON.stringify([spawned[0]!.args, await root.list()]).includes(secret));
  const lead = await member(0);
  await assert.rejects(root.updateMetadata(first.summary.ptyId, { workspaceRoot: dir }),
    { code: "ownership_permission_denied" });
  await assert.rejects(lead.launchSession(options), { code: "pa_launch_root_only" });
  await assert.rejects(lead.launchSession({ engine: "codex", cwd: botDir }), { code: "ownership_cross_workspace_denied" });
  await assert.rejects(lead.launchSession({ engine: "pi", cwd: projectPath }), { code: "unsupported_permission" });
  await assert.rejects(lead.launchSession({ engine: "codex", cwd: projectPath, permissionMode: "bypass" }),
    { code: "access_profile_escalation_denied" });
  const worker = await lead.launchSession({
    engine: "codex", cwd: projectPath, ownership: { handle: "worker", canSpawnHelpers: true },
  });
  assert.ok(!worker.summary.metadata.paRole);
  for (const key of ["NEXTING_PA_TOKEN", "NEXTING_LEAD_APPS"]) assert.equal(spawned[1]!.envOverrides[key], undefined);
  const helper = await member(1);
  await assert.rejects(helper.launchSession({ engine: "opencode", cwd: projectPath }), { code: "unsupported_permission" });
  spawned[1]!.triggerExit(2);
  const readFacts = async () => (await root.boardRead({ scopeId: "ws:example", since: 0 })).events
    .filter(e => e.kind === "system_fact" && e.to.length > 0);
  for (let i = 0; i < 80 && !(await readFacts()).length; i++) await wait(20);
  const facts = await readFacts();
  assert.equal(facts.length, 1);
  assert.deepEqual(facts[0]!.to, ["next"]);
  assert.match(facts[0]!.summary, /worker exited/);
  await root.stop(first.summary.ptyId);
  await assert.rejects(root.spawn({ command: "/bin/sh", cwd: dir, ownership: { handle: "next" } }),
    { code: "ownership_handle_reserved" });
  const second = await root.launchSession(options);
  assert.notEqual(second.summary.ptyId, first.summary.ptyId);
  assert.notEqual(spawned[2]!.envOverrides.NEXTING_MEMBER_TOKEN, spawned[0]!.envOverrides.NEXTING_MEMBER_TOKEN);
  const unlimited = await root.launchSession({
    ...options, permissionMode: "bypass", metadata: { workspaceId: "separate" },
  });
  assert.equal(unlimited.summary.metadata.ownership?.accessProfile, "full");
  const full = await member(3);
  await assert.rejects(full.launchSession({
    engine: "codex", cwd: projectPath, permissionMode: "read-only", ownership: { accessProfile: "full" },
  }), { code: "access_profile_escalation_denied" });
  await assert.rejects(full.launchSession({
    engine: "pi", cwd: projectPath, ownership: { accessProfile: "workspace_write" },
  }), { code: "unsupported_permission" });
  const inherited = await full.launchSession({ engine: "pi", cwd: projectPath });
  assert.equal(inherited.summary.metadata.ownership?.accessProfile, "full");
});

test("Real OS PTY receives NEXTING_* ownership env vars and authenticates back to daemon as scoped member", async () => {
  if (process.platform === "win32") return;
  const dir = makeIsolatedDir("own-real");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 10,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({
      dir,
      clientId: "root-real-pty",
      clientKind: "desktop",
    });

    const child = await root.spawn({
      command: "/bin/sh",
      args: [
        "-c",
        'printf "ENV_ID=%s\\nENV_HANDLE=%s\\nENV_WS=%s\\nENV_PROFILE=%s\\nENV_TOK=%s\\n" "$NEXTING_MANAGED_PTY_ID" "$NEXTING_MEMBER_HANDLE" "$NEXTING_WORKSPACE_ID" "$NEXTING_ACCESS_PROFILE" "$NEXTING_MEMBER_TOKEN"; sleep 10',
      ],
      cwd: dir,
      cols: 140,
      rows: 20,
      ownership: {
        handle: "real-worker",
        rootWorkspaceId: "ws-real",
        accessProfile: "workspace_write",
        canSpawnHelpers: false,
      },
    });

    const deadline = Date.now() + 5000;
    let lines: string[] = [];
    while (Date.now() < deadline) {
      lines = await root.readScreen(child.ptyId, 50);
      if (lines.some((l) => l.includes("ENV_TOK="))) break;
      await wait(40);
    }

    const joined = lines.join("\n");
    assert.ok(joined.includes(`ENV_ID=${child.ptyId}`), `Missing ENV_ID in:\n${joined}`);
    assert.ok(joined.includes("ENV_HANDLE=real-worker"), `Missing ENV_HANDLE in:\n${joined}`);
    assert.ok(joined.includes("ENV_WS=ws-real"), `Missing ENV_WS in:\n${joined}`);
    assert.ok(joined.includes("ENV_PROFILE=workspace_write"), `Missing ENV_PROFILE in:\n${joined}`);

    const tokenMatch = joined.match(/ENV_TOK=([a-f0-9]{64})/);
    assert.ok(tokenMatch?.[1], `Missing 64-hex ENV_TOK in:\n${joined}`);

    const memberClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: tokenMatch[1],
      clientId: "real-child-client",
    });
    assert.equal(memberClient.serverInfo?.principalRole, "member");
    assert.equal(memberClient.serverInfo?.actorPtyId, child.ptyId);
    assert.equal(memberClient.serverInfo?.actorHandle, "real-worker");
    const visible = await memberClient.list();
    assert.deepEqual(
      visible.map((s) => s.ptyId),
      [child.ptyId],
    );

    await root.stop(child.ptyId);
    await assert.rejects(
      () => memberClient.list(),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
    );

    memberClient.close();
    root.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon IPC P0 #1: pty.set_mode and pty.attach fail closed on omitted/invalid mode and prevent peer/parent control hijack", async () => {
  const dir = makeIsolatedDir("own-setmode");
  const { spawner, spawned } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({
      dir,
      clientId: "root-ctrl",
      clientKind: "desktop",
    });

    const parent = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      cols: 120,
      rows: 40,
      metadata: { engine: "shell", workspaceId: "ws-mode" },
      ownership: {
        handle: "parent",
        rootWorkspaceId: "ws-mode",
        accessProfile: "workspace_write",
        canSpawnHelpers: true,
      },
    });
    const parentToken = spawned[0]!.envOverrides.NEXTING_MEMBER_TOKEN!;
    const peer = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      cols: 120,
      rows: 40,
      metadata: { engine: "shell", workspaceId: "ws-mode" },
      ownership: {
        handle: "peer",
        rootWorkspaceId: "ws-mode",
        accessProfile: "workspace_write",
        canSpawnHelpers: false,
      },
    });
    const peerToken = spawned[1]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    const parentClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: parentToken,
      clientId: "member-parent",
    });
    const child = (
      await parentClient.launchSession({
        engine: "codex",
        cwd: dir,
        cols: 100,
        rows: 30,
        ownership: { handle: "child-helper" },
      })
    ).summary;
    const childToken = spawned[2]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    const peerClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: peerToken,
      clientId: "member-peer",
    });
    const childClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: childToken,
      clientId: "member-child",
    });

    // Root holds control of parent PTY at 120x40
    const rootCtrl = await root.attach({
      ptyId: parent.ptyId,
      mode: "control",
      cols: 120,
      rows: 40,
    });
    assert.equal(rootCtrl.mode, "control");
    const rootControllerId = (await root.inspect(parent.ptyId)).controllerId;
    assert.ok(rootControllerId);

    // Peer & child legally observe parent PTY
    const peerObs = await peerClient.attach({ ptyId: parent.ptyId, mode: "observe" });
    const childObs = await childClient.attach({ ptyId: parent.ptyId, mode: "observe" });

    // Peer and child calling pty.set_mode with undefined or "x" + takeover + resize MUST fail closed
    for (const [attacker, epoch] of [
      [peerClient, peerObs.attachEpoch],
      [childClient, childObs.attachEpoch],
    ] as const) {
      for (const badMode of [undefined, "x"]) {
        await assert.rejects(
          () =>
            attacker.setMode({
              ptyId: parent.ptyId,
              attachEpoch: epoch,
              mode: badMode as never,
              takeover: true,
              cols: 10,
              rows: 2,
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError &&
            (err.code === "ownership_permission_denied" || err.code === "invalid_mode"),
        );
      }
      await assert.rejects(
        () =>
          attacker.attach({
            ptyId: parent.ptyId,
            mode: "x" as never,
            takeover: true,
            cols: 10,
            rows: 2,
          }),
        (err: unknown) =>
          err instanceof ManagedPtyError &&
          (err.code === "ownership_permission_denied" || err.code === "invalid_mode"),
      );
    }

    // Root controller and viewport dimensions remain completely untouched
    const parentAfter = await root.inspect(parent.ptyId);
    assert.equal(parentAfter.controllerId, rootControllerId);
    assert.equal(parentAfter.cols, 120);
    assert.equal(parentAfter.rows, 40);

    // Authorized parent / root passing invalid mode gets deterministic invalid_mode
    const parentOnChild = await parentClient.attach({ ptyId: child.ptyId, mode: "observe" });
    await assert.rejects(
      () =>
        parentClient.setMode({
          ptyId: child.ptyId,
          attachEpoch: parentOnChild.attachEpoch,
          mode: "x" as never,
          takeover: true,
          cols: 10,
          rows: 2,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_mode",
    );
    await assert.rejects(
      () =>
        root.setMode({
          ptyId: parent.ptyId,
          attachEpoch: rootCtrl.attachEpoch,
          mode: undefined as never,
          takeover: true,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_mode",
    );
    await assert.rejects(
      () => root.attach({ ptyId: parent.ptyId, mode: "bogus" as never }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_mode",
    );

    // Root can still stop parent without controller_changed
    assert.equal((await root.stop(parent.ptyId)).state, "exited");
    assert.equal((await root.stop(child.ptyId)).state, "exited");
    assert.equal((await root.stop(peer.ptyId)).state, "exited");

    childClient.close();
    peerClient.close();
    parentClient.close();
    root.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon IPC P1 #3: async revocation during pty.launch_session and pty.attach prevents ghost children and lingering streams", async () => {
  const dir = makeIsolatedDir("own-toctou");
  const dataCallbacks = new Map<string, (data: string) => void>();
  const spawnedCount: { count: number; tokens: string[] } = { count: 0, tokens: [] };
  let nextPid = 41000;

  const spawner: PtySpawner = (opts) => {
    let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
    let exited = false;
    const pid = nextPid++;
    spawnedCount.count += 1;
    if (opts.envOverrides?.NEXTING_MEMBER_TOKEN) {
      spawnedCount.tokens.push(opts.envOverrides.NEXTING_MEMBER_TOKEN);
    }
    const triggerExit = (code = 0) => {
      if (exited) return;
      exited = true;
      exitCb?.({ exitCode: code, signal: null });
    };
    return {
      pid,
      onData(cb) {
        dataCallbacks.set(String(pid), cb);
      },
      onExit(cb) {
        exitCb = cb;
      },
      write() {},
      resize() {},
      kill() {
        triggerExit(0);
      },
    };
  };

  let enteredOccupancy!: () => void;
  const occupancyEntered = new Promise<void>((resolve) => {
    enteredOccupancy = resolve;
  });
  let releaseOccupancy!: () => void;
  const occupancyGate = new Promise<void>((resolve) => {
    releaseOccupancy = resolve;
  });
  let gateOccupancy = false;

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 5,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listCodexOpenFiles: () => [],
      listProcesses: async () => {
        if (gateOccupancy) {
          enteredOccupancy();
          await occupancyGate;
        }
        return [];
      },
    },
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({
      dir,
      clientId: "root-toctou",
      clientKind: "desktop",
    });

    // Race A: parent member revoked mid-launch_session while awaiting probeSessionOccupancy
    const parent = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-race" },
      ownership: {
        handle: "race-parent",
        rootWorkspaceId: "ws-race",
        accessProfile: "workspace_write",
        canSpawnHelpers: true,
      },
    });
    const parentToken = spawnedCount.tokens[spawnedCount.tokens.length - 1]!;
    const parentClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: parentToken,
      clientId: "member-race-parent",
    });

    const countBeforeLaunch = spawnedCount.count;
    gateOccupancy = true;
    const pendingLaunch = parentClient.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "resume",
      nativeSessionId: "sess-race-ghost",
      ownership: { handle: "ghost-helper" },
    });

    await occupancyEntered;
    const stopRes = await root.stop(parent.ptyId);
    assert.equal(stopRes.orphanedHelperPtyIds, undefined);
    releaseOccupancy();

    await assert.rejects(
      () => pendingLaunch,
      (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
    );
    assert.equal(spawnedCount.count, countBeforeLaunch, "Ghost child must never be spawned");
    assert.equal(
      (await root.getOwnershipTree("ws-race")).nodes.some((n) => n.handle === "ghost-helper"),
      false,
    );

    // Race B: member revoked mid-pty.attach while awaiting session.vt.capturePaint
    const target = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-race" },
      ownership: {
        handle: "target-stream",
        rootWorkspaceId: "ws-race",
        accessProfile: "workspace_write",
        canSpawnHelpers: false,
      },
    });
    const observer = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-race" },
      ownership: {
        handle: "race-observer",
        rootWorkspaceId: "ws-race",
        accessProfile: "workspace_write",
        canSpawnHelpers: false,
      },
    });
    const observerToken = spawnedCount.tokens[spawnedCount.tokens.length - 1]!;
    const observerClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: observerToken,
      clientId: "member-race-observer",
    });

    const receivedEvents: string[] = [];
    observerClient.onMessage((ev) => {
      receivedEvents.push(ev.type);
    });

    // Suspend capturePaint deterministically on the target session
    const internalSessions = (
      daemon.manager as unknown as {
        sessions: Map<string, { vt: { capturePaint: (...args: unknown[]) => Promise<unknown> } }>;
      }
    ).sessions;
    const targetSession = internalSessions.get(target.ptyId)!;
    const origCapturePaint = targetSession.vt.capturePaint.bind(targetSession.vt);
    let enteredCapture!: () => void;
    const captureEntered = new Promise<void>((resolve) => {
      enteredCapture = resolve;
    });
    let releaseCapture!: () => void;
    const captureGate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });
    targetSession.vt.capturePaint = async (...args: unknown[]) => {
      enteredCapture();
      await captureGate;
      return origCapturePaint(...args);
    };

    const pendingAttach = observerClient.attach({ ptyId: target.ptyId, mode: "observe" });
    await captureEntered;
    await root.stop(observer.ptyId);
    releaseCapture();

    await assert.rejects(
      () => pendingAttach,
      (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
    );
    assert.equal((await root.inspect(target.ptyId)).observerCount, 0);

    // Emit live output on target PTY and confirm revoked observer gets ZERO pty.data / pty.attached events
    const emitTargetData = dataCallbacks.get(String(target.pid!));
    assert.ok(emitTargetData);
    emitTargetData("SECRET_AFTER_REVOKE\r\n");
    await wait(40);
    assert.equal(receivedEvents.includes("pty.attached"), false);
    assert.equal(receivedEvents.includes("pty.data"), false);

    observerClient.close();
    parentClient.close();
    await root.stop(target.ptyId);
    root.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon IPC P1 #5: unscoped mobile_relay reuses Desktop bench-* read-only Codex PTY while blocking writable reuse and cross-workspace reuse", async () => {
  const dir = makeIsolatedDir("own-mobile-reuse");
  const { spawner } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
  });

  try {
    await daemon.start();
    const desktop = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-bench",
      clientKind: "desktop",
    });
    const mobileRelay = await ManagedPtyClient.connect({
      dir,
      clientId: "bridge-mobile",
      clientKind: "mobile_relay",
    });

    // Desktop launches a bench-* read-only Codex PTY
    const benchRo = await desktop.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      nativeSessionId: "sess-bench-ro",
      permissionMode: "read-only",
      metadata: { workspaceId: "bench-account-1" },
      ownership: { rootWorkspaceId: "bench-account-1", accessProfile: "read_only" },
    });
    assert.equal(benchRo.created, true);

    // Unscoped mobile_relay (passes ownership: { accessProfile: "read_only" } without workspaceId) reuses it!
    const reused = await mobileRelay.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "resume",
      nativeSessionId: "sess-bench-ro",
      permissionMode: "read-only",
      reuseExisting: true,
      ownership: { accessProfile: "read_only" },
    });
    assert.equal(reused.reused, true);
    assert.equal(reused.created, false);
    assert.equal(reused.summary.ptyId, benchRo.summary.ptyId);

    // Scoped mobile_relay with a different rootWorkspaceId MUST still be rejected
    await assert.rejects(
      () =>
        mobileRelay.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: "sess-bench-ro",
          permissionMode: "read-only",
          reuseExisting: true,
          ownership: { rootWorkspaceId: "bench-account-2", accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "session_owner_changed",
    );

    // Desktop launches a WRITABLE bench-* Codex PTY -> unscoped read-only mobile_relay MUST be rejected!
    const benchWritable = await desktop.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      nativeSessionId: "sess-bench-rw",
      permissionMode: "default",
      metadata: { workspaceId: "bench-account-1" },
      ownership: { rootWorkspaceId: "bench-account-1", accessProfile: "workspace_write" },
    });
    assert.equal(benchWritable.created, true);

    await assert.rejects(
      () =>
        mobileRelay.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: "sess-bench-rw",
          permissionMode: "read-only",
          reuseExisting: true,
          ownership: { accessProfile: "read_only" },
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
    );

    await desktop.stop(benchRo.summary.ptyId);
    await desktop.stop(benchWritable.summary.ptyId);
    mobileRelay.close();
    desktop.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon IPC P2 #1: pty.probe_occupancy attributes cross-workspace managed PTYs internally and redacts them for members instead of leaking external_cli", async () => {
  const dir = makeIsolatedDir("own-occ-redact");
  const { spawner, spawned } = createMockSpawner();
  let betaChildPid = 0;
  const secretCmd = "codex resume sess-beta-secret --model secret-private-model";

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listCodexOpenFiles: () => [],
      listProcesses: () =>
        betaChildPid > 0
          ? [{ pid: betaChildPid, ppid: betaChildPid, command: secretCmd }]
          : [],
    },
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({
      dir,
      clientId: "root-occ",
      clientKind: "desktop",
    });

    const alpha = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-alpha" },
      ownership: { handle: "alpha-worker", rootWorkspaceId: "ws-alpha" },
    });
    const alphaToken = spawned[0]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    const beta = (
      await root.launchSession({
        engine: "codex",
        cwd: dir,
        mode: "new",
        nativeSessionId: "sess-beta-secret",
        metadata: { workspaceId: "ws-beta" },
        ownership: { handle: "beta-worker", rootWorkspaceId: "ws-beta" },
      })
    ).summary;
    betaChildPid = beta.pid!;

    const alphaClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: alphaToken,
      clientId: "member-alpha-occ",
    });

    const memberReport = await alphaClient.probeOccupancy("codex", "sess-beta-secret");
    assert.equal(memberReport.state, "managed_here");
    assert.equal(memberReport.holders.length, 1);
    assert.deepEqual(memberReport.holders[0], {
      kind: "managed_pty",
      source: "managed_pty_redacted",
    });
    const serialized = JSON.stringify(memberReport);
    assert.equal(serialized.includes("external_cli"), false);
    assert.equal(serialized.includes(beta.ptyId), false);
    assert.equal(serialized.includes(String(betaChildPid)), false);
    assert.equal(serialized.includes("secret-private-model"), false);

    // Root still receives full unredacted managed_pty holder metadata
    const rootReport = await root.probeOccupancy("codex", "sess-beta-secret");
    assert.equal(rootReport.state, "managed_here");
    assert.equal(rootReport.holders[0]?.kind, "managed_pty");
    assert.equal(rootReport.holders[0]?.ptyId, beta.ptyId);

    alphaClient.close();
    await root.stop(alpha.ptyId);
    await root.stop(beta.ptyId);
    root.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace_write member cannot launch_session shell, and omitted permissionMode defaults codex to explicit workspace-write sandbox", async () => {
  const dir = makeIsolatedDir("r3-shell-sandbox");
  const { spawner, spawned } = createMockSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root-r3" });

    // Root can still launch_session with engine: "shell"
    const rootShell = await root.launchSession({
      engine: "shell",
      cwd: dir,
      mode: "new",
      metadata: { workspaceId: "ws-r3" },
    });
    assert.equal(rootShell.created, true);

    // Spawn a workspace_write member (canSpawnHelpers: true) and a full member (canSpawnHelpers: true)
    const wsMember = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-r3" },
      ownership: {
        handle: "ws-writer",
        rootWorkspaceId: "ws-r3",
        accessProfile: "workspace_write",
        canSpawnHelpers: true,
      },
    });
    const wsMemberToken = spawned[spawned.length - 1]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    const fullMember = await root.spawn({
      command: "/bin/sh",
      cwd: dir,
      metadata: { engine: "shell", workspaceId: "ws-r3" },
      ownership: {
        handle: "full-lead",
        rootWorkspaceId: "ws-r3",
        accessProfile: "full",
        canSpawnHelpers: true,
      },
    });
    const fullMemberToken = spawned[spawned.length - 1]!.envOverrides.NEXTING_MEMBER_TOKEN!;

    const wsClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: wsMemberToken,
      clientId: "member-ws-r3",
    });
    const fullClient = await ManagedPtyClient.connect({
      dir,
      scopedToken: fullMemberToken,
      clientId: "member-full-r3",
    });

    try {
      // P1: workspace_write member MUST NOT bypass sandbox via launchSession({ engine: "shell" })
      await assert.rejects(
        () =>
          wsClient.launchSession({
            engine: "shell",
            cwd: dir,
            mode: "new",
            ownership: { handle: "shell-escape" },
          }),
        (err: unknown) =>
          err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
      );

      // R3 P2 #2: Even a full member MUST NOT launch unsandboxed engine: "shell" with a downgraded
      // child accessProfile (explicit workspace_write or omitted default workspace_write)
      await assert.rejects(
        () =>
          fullClient.launchSession({
            engine: "shell",
            cwd: dir,
            mode: "new",
            ownership: { handle: "shell-downgraded", accessProfile: "workspace_write" },
          }),
        (err: unknown) =>
          err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
      );
      await assert.rejects(
        () =>
          fullClient.launchSession({
            engine: "shell",
            cwd: dir,
            mode: "new",
            ownership: { handle: "shell-default-ws" },
          }),
        (err: unknown) =>
          err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
      );

      await assert.rejects(
        () => fullClient.spawn({
          command: "/bin/sh",
          cwd: dir,
          ownership: { handle: "limited-raw", accessProfile: "workspace_write" },
        }),
        (err: unknown) =>
          err instanceof ManagedPtyError && err.code === "access_profile_escalation_denied",
      );

      // Full member IS still allowed to launchSession({ engine: "shell" }) with explicit full child profile
      const fullShell = await fullClient.launchSession({
        engine: "shell",
        cwd: dir,
        mode: "new",
        ownership: { handle: "full-shell-helper", accessProfile: "full" },
      });
      assert.equal(fullShell.created, true);

      // P2 #1: workspace_write member calling launchSession({ engine: "codex" }) WITHOUT permissionMode
      // MUST explicitly pass --ask-for-approval on-request --sandbox workspace-write (never relying on host config.toml)
      const codexChild = await wsClient.launchSession({
        engine: "codex",
        cwd: dir,
        mode: "new",
        nativeSessionId: "sess-r3-default-sb",
        ownership: { handle: "codex-default-sb" },
      });
      assert.equal(codexChild.created, true);
      const codexSpawned = spawned[spawned.length - 1]!;
      const flatArgs = codexSpawned.args.join(" ");
      assert.match(flatArgs, /--ask-for-approval on-request/);
      assert.match(flatArgs, /--sandbox workspace-write/);

      await root.stop(codexChild.summary.ptyId);
      await root.stop(fullShell.summary.ptyId);
    } finally {
      wsClient.close();
      fullClient.close();
    }

    await root.stop(fullMember.ptyId);
    await root.stop(wsMember.ptyId);
    await root.stop(rootShell.summary.ptyId);
    root.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
