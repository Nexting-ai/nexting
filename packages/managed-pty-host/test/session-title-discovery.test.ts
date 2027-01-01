import { CliCreations } from "../src/cli-creation.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  ManagedPtyError,
  type BoardReadSessionResult,
  type BoardResolveResult,
  type BoardStatusResult,
} from "@nexting/managed-pty";
import type { PtyProcessExit, PtyProcessHandle, PtySpawner } from "@nexting/managed-pty/host";
import {
  applyBoundedTail,
  deriveBoardAccountHash,
  deriveBoardScopeDirName,
  normalizeCanonicalWorkspaceRoot,
  readNativeTranscriptTail,
  stripAnsiEscapeSequences,
} from "../src/agent-board/index.js";
import {
  resolveAgentEnvConfig,
  runAgentCli,
  serveMcpStdio,
} from "../src/agent-cli/index.js";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";

function makeTempDir(label: string): string {
  const dir = path.join(tmpdir(), `std-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

class FakePty implements PtyProcessHandle {
  readonly pid: number;
  readonly env: Record<string, string>;
  readonly cwd: string;
  private dataCbs: Array<(d: string | Uint8Array) => void> = [];
  private exitCbs: Array<(e: PtyProcessExit) => void> = [];
  exited = false;

  constructor(pid: number, cwd: string, envOverrides?: Record<string, string>) {
    this.pid = pid;
    this.cwd = cwd;
    this.env = { ...(envOverrides ?? {}) };
  }

  onData(cb: (data: string | Uint8Array) => void): void {
    this.dataCbs.push(cb);
  }
  onExit(cb: (exit: PtyProcessExit) => void): void {
    this.exitCbs.push(cb);
  }
  write(_data: string | Uint8Array): void {
    // No-op in fake PTY
  }
  resize(_cols: number, _rows: number): void {
    // No-op
  }
  emitOutput(text: string): void {
    if (this.exited) return;
    for (const cb of this.dataCbs) cb(text);
  }
  kill(signal?: string): void {
    this.exit(0, signal ?? "SIGTERM");
  }
  exit(exitCode: number | null = 0, signal: string | null = null): void {
    if (this.exited) return;
    this.exited = true;
    for (const cb of this.exitCbs) cb({ exitCode, signal });
  }
}

function createFakeSpawner() {
  let nextPid = 50000;
  const ptys: FakePty[] = [];
  const byToken = new Map<string, FakePty>();
  const spawner: PtySpawner = (opts) => {
    const pty = new FakePty(++nextPid, opts.cwd, opts.envOverrides);
    ptys.push(pty);
    const tok = opts.envOverrides?.NEXTING_MEMBER_TOKEN;
    if (tok) byToken.set(tok, pty);
    return pty;
  };
  return { spawner, ptys, byToken };
}

async function runCliCapture(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c: Buffer) => {
    out += c.toString("utf8");
  });
  stderr.on("data", (c: Buffer) => {
    err += c.toString("utf8");
  });
  const code = await runAgentCli(argv, { env, stdout, stderr });
  return { code, stdout: out, stderr: err };
}

test("Defect 1: single-member label never overwrites scopeMeta.title; workspaceName and member metadata project cleanly", async () => {
  const dir = makeTempDir("defect1");
  const wsDir = path.join(dir, "nexting-e2e-ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-def1";
      const scopeId = `ws:${wsId}`;

      // 1. Spawn member with label="gui-pi-demo" and NO workspaceName -> scope.title stays undefined
      const p1 = await root.spawn({
        command: "pi",
        cwd: wsDir,
        metadata: { engine: "pi", label: "gui-pi-demo", workspaceId: wsId },
        ownership: { rootWorkspaceId: wsId, handle: "pi-demo" },
      });
      const st1 = await root.boardStatus({ scopeId });
      assert.equal(st1.scope.title, undefined, "single-member label must NOT pollute scope.title");
      const m1 = st1.members.find((m) => m.binding.ptyId === p1.ptyId)!;
      assert.equal(m1.displayTitle, "gui-pi-demo");
      assert.equal(m1.sessionKind, "top_level_user");
      assert.equal(m1.workspaceRoot, realpathSync.native(wsDir));

      // 2. Spawn member WITH workspaceName="nexting-e2e-ws" -> scope.title becomes "nexting-e2e-ws"
      const p2 = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: {
          label: "1",
          displayTitle: "1",
          conversationId: "nc-1",
          workspaceName: "nexting-e2e-ws",
          workspaceRoot: wsDir,
          sidebarOrder: 0,
          workspaceId: wsId,
        },
        ownership: { rootWorkspaceId: wsId, handle: "codex-1" },
      });
      const st2 = await root.boardStatus({ scopeId });
      assert.equal(st2.scope.title, "nexting-e2e-ws");
      const m2 = st2.members.find((m) => m.binding.ptyId === p2.summary.ptyId)!;
      assert.equal(m2.displayTitle, "1");
      assert.equal(m2.conversationId, "nc-1");
      assert.equal(m2.workspaceName, "nexting-e2e-ws");
      assert.equal(m2.sidebarOrder, 0);
      assert.equal(m2.sessionKind, "top_level_user");

      // 3. Spawn another member with label="other-tab" (no workspaceName) -> scope.title MUST remain "nexting-e2e-ws"
      await root.spawn({
        command: "claude",
        cwd: wsDir,
        metadata: { engine: "claude", label: "other-tab", workspaceId: wsId },
        ownership: { rootWorkspaceId: wsId, handle: "claude-2" },
      });
      const st3 = await root.boardStatus({ scopeId });
      assert.equal(st3.scope.title, "nexting-e2e-ws");
      assert.equal(st3.members.find((m) => m.handle === "claude-2")?.displayTitle, "other-tab");
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Defect 2: session-reconciler nativeSessionId & observedAgent updates immediately propagate to board members.json", async () => {
  const dir = makeTempDir("defect2");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createFakeSpawner();
  const discoveredCodexId = "019a0000-1111-2222-3333-444455556666";
  const discoveredPiId = "01a2c107-d645-7079-a096-69c6d11098f4";

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    reconcileSessions: (manager) => {
      for (const s of manager.list({ includeExited: false })) {
        if (s.metadata.engine === "codex" && !s.metadata.nativeSessionId) {
          manager.updateMetadata(s.ptyId, {
            nativeSessionId: discoveredCodexId,
            nativeSessionVerified: true,
          });
        } else if (s.metadata.engine === "shell" && !s.metadata.observedAgent) {
          manager.updateMetadata(s.ptyId, {
            observedAgent: {
              engine: "pi",
              nativeSessionId: discoveredPiId,
              verified: true,
              observedAt: Date.now(),
            },
          });
        }
      }
    },
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-def2";
      const scopeId = `ws:${wsId}`;

      const codex = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsDir },
        ownership: { rootWorkspaceId: wsId, handle: "codex-live" },
      });
      const shell = await root.spawn({
        command: "/bin/sh",
        cwd: wsDir,
        metadata: { engine: "shell", workspaceId: wsId, displayTitle: "ShellPi", workspaceRoot: wsDir },
        ownership: { rootWorkspaceId: wsId, handle: "shell-pi" },
      });

      // Initially nativeSessionId is absent
      const before = await root.boardStatus({ scopeId });
      assert.equal(before.members.find((m) => m.handle === "codex-live")?.binding.nativeSessionId, undefined);

      // pty.inspect triggers reconcileOnce() -> manager.updateMetadata() -> daemon.onMetadataUpdated -> members.json!
      const inspected = await root.inspect(codex.summary.ptyId);
      assert.equal(inspected.metadata.nativeSessionId, discoveredCodexId);

      const after = await root.boardStatus({ scopeId });
      assert.equal(
        after.members.find((m) => m.handle === "codex-live")?.binding.nativeSessionId,
        discoveredCodexId,
      );
      assert.equal(
        after.members.find((m) => m.handle === "shell-pi")?.binding.nativeSessionId,
        discoveredPiId,
      );

      // Confirm persisted on disk in members.json
      const scopeDir = path.join(
        dir,
        "boards",
        deriveBoardAccountHash(undefined),
        deriveBoardScopeDirName(scopeId),
      );
      const rawMembers = JSON.parse(readFileSync(path.join(scopeDir, "members.json"), "utf8")) as {
        members: Array<{ handle: string; binding: { nativeSessionId?: string } }>;
      };
      assert.equal(
        rawMembers.members.find((m) => m.handle === "codex-live")?.binding.nativeSessionId,
        discoveredCodexId,
      );
      assert.equal(
        rawMembers.members.find((m) => m.handle === "shell-pi")?.binding.nativeSessionId,
        discoveredPiId,
      );
      assert.ok(shell.ptyId);
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Defect 3: daemon startup demotes persisted ghost idle_alive/working/blocked managed_pty members to parked_retired", async () => {
  const dir = makeTempDir("defect3");
  const scopeId = "ws:bench-ghosts";
  const accountHash = deriveBoardAccountHash(undefined);
  const scopeDir = path.join(dir, "boards", accountHash, deriveBoardScopeDirName(scopeId));
  mkdirSync(scopeDir, { recursive: true, mode: 0o700 });

  const ghostMembersFile = {
    version: 1,
    scopeId,
    title: "nexting-e2e-ws",
    routingPolicy: "hub_and_spoke",
    stalledHandles: ["ghost-working"],
    updatedAt: 1700000000000,
    members: [
      {
        memberId: "mbr_g1",
        handle: "ghost-idle",
        binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_dead_1" },
        cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 1000 },
        state: "idle_alive",
        updatedAt: 1000,
      },
      {
        memberId: "mbr_g2",
        handle: "ghost-working",
        binding: { transport: "managed_pty", engine: "pi", ptyId: "pty_dead_2" },
        cursors: { lastDeliveredSeq: 1, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 2000 },
        state: "working",
        updatedAt: 2000,
      },
      {
        memberId: "mbr_g3",
        handle: "ghost-blocked",
        binding: { transport: "managed_pty", engine: "claude", ptyId: "pty_dead_3" },
        cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 3000 },
        state: "blocked",
        updatedAt: 3000,
      },
      {
        memberId: "mbr_dsh",
        handle: "next",
        binding: { transport: "dsh_native", engine: "dsh" },
        cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 4000 },
        state: "idle_alive",
        updatedAt: 4000,
      },
    ],
  };
  writeFileSync(
    path.join(scopeDir, "members.json"),
    `${JSON.stringify(ghostMembersFile, null, 2)}\n`,
    { mode: 0o600 },
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();

    // Immediately verify on-disk persistence BEFORE any client RPC even hits the scope
    const persistedAfterStart = JSON.parse(
      readFileSync(path.join(scopeDir, "members.json"), "utf8"),
    ) as { members: Array<{ handle: string; state: string }>; stalledHandles?: string[] };
    for (const h of ["ghost-idle", "ghost-working", "ghost-blocked"]) {
      assert.equal(
        persistedAfterStart.members.find((m) => m.handle === h)?.state,
        "parked_retired",
        `${h} must be demoted to parked_retired on startup`,
      );
    }
    assert.equal(
      persistedAfterStart.members.find((m) => m.handle === "next")?.state,
      "idle_alive",
      "non-managed_pty dsh_native member must NOT be demoted",
    );
    assert.equal(persistedAfterStart.stalledHandles, undefined);

    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const st = await root.boardStatus({ scopeId });
      assert.equal(st.scope.activeMembers, 1);
      assert.equal(st.scope.blockedCount, 0);
      assert.deepEqual(st.scope.stalledHandles, []);
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("42 -> 3 logical coalescing, sidebarOrder sorting, parked_historical, archived exclusion, includeHistory, and root-only sync_session_directory", async () => {
  const dir = makeTempDir("coalesce42");
  const wsDir = path.join(dir, "nexting-e2e-ws");
  mkdirSync(wsDir, { recursive: true });
  const wsCanonical = realpathSync.native(wsDir);

  const wsId = "bench-42to3";
  const scopeId = `ws:${wsId}`;
  const accountHash = deriveBoardAccountHash(undefined);
  const scopeDir = path.join(dir, "boards", accountHash, deriveBoardScopeDirName(scopeId));
  mkdirSync(scopeDir, { recursive: true, mode: 0o700 });

  const codexNativeId = "11111111-1111-4111-8111-111111111111";
  new CliCreations(dir).created("codex", codexNativeId);
  const claudeNativeId = "22222222-2222-4222-8222-222222222222";
  const piNativeId = "33333333-3333-4333-8333-333333333333";
  const archivedNativeId = "44444444-4444-4444-8444-444444444444";

  // Seed 42 historical member records (14 old Codex runs, 14 old Pi runs, 13 killed noise runs, 1 archived run)
  const seededMembers: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 14; i++) {
    seededMembers.push({
      memberId: `mbr_codex_${i}`,
      handle: `codex-old${String(i).padStart(2, "0")}`,
      binding: {
        transport: "managed_pty",
        engine: "codex",
        ptyId: `pty_codex_old_${i}`,
        nativeSessionId: codexNativeId,
      },
      cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 1000 + i },
      state: "parked_retired",
      updatedAt: 1000 + i,
      workspaceRoot: wsCanonical,
    });
  }
  for (let i = 0; i < 14; i++) {
    seededMembers.push({
      memberId: `mbr_pi_${i}`,
      handle: `pi-old${String(i).padStart(2, "0")}`,
      binding: {
        transport: "managed_pty",
        engine: "pi",
        ptyId: `pty_pi_old_${i}`,
        nativeSessionId: piNativeId,
      },
      cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 2000 + i },
      state: "parked_retired",
      updatedAt: 2000 + i,
      workspaceRoot: wsCanonical,
    });
  }
  for (let i = 0; i < 13; i++) {
    seededMembers.push({
      memberId: `mbr_killed_${i}`,
      handle: `killed-noise${String(i).padStart(2, "0")}`,
      binding: {
        transport: "managed_pty",
        engine: "claude",
        ptyId: `pty_killed_${i}`,
      },
      cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 3000 + i },
      state: "killed",
      updatedAt: 3000 + i,
      workspaceRoot: wsCanonical,
    });
  }
  seededMembers.push({
    memberId: "mbr_arch_1",
    handle: "pi-archived",
    binding: {
      transport: "managed_pty",
      engine: "pi",
      ptyId: "pty_arch_1",
      nativeSessionId: archivedNativeId,
    },
    cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 4000 },
    state: "parked_retired",
    updatedAt: 4000,
    workspaceRoot: wsCanonical,
  });
  assert.equal(seededMembers.length, 42);

  writeFileSync(
    path.join(scopeDir, "members.json"),
    `${JSON.stringify({ version: 1, scopeId, routingPolicy: "hub_and_spoke", updatedAt: 5000, members: seededMembers }, null, 2)}\n`,
    { mode: 0o600 },
  );

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      // Launch live Codex session "1" sharing codexNativeId
      const liveCodex = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        mode: "resume",
        nativeSessionId: codexNativeId,
        checkOccupancy: false,
        metadata: {
          workspaceId: wsId,
          conversationId: "nc-1",
          displayTitle: "1",
          workspaceName: "nexting-e2e-ws",
          workspaceRoot: wsDir,
          sidebarOrder: 2,
        },
        ownership: { rootWorkspaceId: wsId, handle: "codex-live" },
      });

      const codexToken = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;
      const memberClient = await ManagedPtyClient.connect({
        dir,
        clientId: "codex-member",
        scopedToken: codexToken,
      });

      try {
        // Member MUST NOT be allowed to call board.sync_session_directory!
        await assert.rejects(
          () =>
            memberClient.boardSyncSessionDirectory({
              scopeId,
              entries: [{ conversationId: "nc-hijack", displayTitle: "Hijacked" }],
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );

        // Root syncs authoritative sidebar directory with 3 active/paused + 1 archived
        const syncRes = await root.boardSyncSessionDirectory({
          scopeId,
          entries: [
            {
              conversationId: "nc-3",
              engine: "pi",
              nativeSessionId: piNativeId,
              displayTitle: "3",
              sidebarOrder: 0,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              resumable: true,
            },
            {
              conversationId: "nc-2",
              engine: "claude",
              nativeSessionId: claudeNativeId,
              displayTitle: "2",
              sidebarOrder: 1,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              resumable: true,
            },
            {
              conversationId: "nc-1",
              engine: "codex",
              nativeSessionId: codexNativeId,
              ptyId: liveCodex.summary.ptyId,
              displayTitle: "1",
              sidebarOrder: 2,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              resumable: true,
            },
            {
              conversationId: "nc-archived",
              engine: "pi",
              nativeSessionId: archivedNativeId,
              displayTitle: "Archived Old",
              sidebarOrder: 3,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              archived: true,
            },
          ],
        });
        assert.equal(syncRes.count, 4);

        // Verify session-directory.json exists with 0600 mode on POSIX
        const dirJsonPath = path.join(scopeDir, "session-directory.json");
        assert.equal(existsSync(dirJsonPath), true);
        if (process.platform !== "win32") {
          assert.equal(statSync(dirJsonPath).mode & 0o777, 0o600);
        }

        // Default status from member collapses 42 historical records + directory into EXACTLY 3 sorted logical sessions!
        const memberStatus = await memberClient.boardStatus({ scopeId });
        const sessions = memberStatus.sessions!;
        assert.equal(sessions.length, 3);
        assert.deepEqual(
          sessions.map((s) => s.displayTitle),
          ["3", "2", "1"],
        );
        assert.deepEqual(
          sessions.map((s) => s.sidebarOrder),
          [0, 1, 2],
        );

        // Session "3": latest parked_retired handle pi-old13
        assert.equal(sessions[0]!.handle, "pi-old13");
        assert.equal(sessions[0]!.state, "parked_retired");
        assert.equal(sessions[0]!.resumable, true);
        assert.equal(sessions[0]!.isSelf, false);
        assert.equal(sessions[0]!.nativeSessionId, piNativeId);

        // Session "2": directory-only -> parked_historical, handle: null, resumable: true
        assert.equal(sessions[1]!.handle, null);
        assert.equal(sessions[1]!.state, "parked_historical");
        assert.equal(sessions[1]!.resumable, true);
        assert.equal(sessions[1]!.nativeSessionId, claudeNativeId);

        // Session "1": live running handle codex-live, isSelf: true
        assert.equal(sessions[2]!.handle, "codex-live");
        assert.equal(sessions[2]!.state, "idle_alive");
        assert.equal(sessions[2]!.isSelf, true);
        assert.equal(sessions[2]!.ptyId, liveCodex.summary.ptyId);

        // Sidebar rename immediately propagates via sync_session_directory
        await root.boardSyncSessionDirectory({
          scopeId,
          entries: [
            {
              conversationId: "nc-3",
              engine: "pi",
              nativeSessionId: piNativeId,
              displayTitle: "Pi Audit",
              sidebarOrder: 0,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              resumable: true,
            },
            {
              conversationId: "nc-2",
              engine: "claude",
              nativeSessionId: claudeNativeId,
              displayTitle: "2",
              sidebarOrder: 1,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              resumable: true,
            },
            {
              conversationId: "nc-1",
              engine: "codex",
              nativeSessionId: codexNativeId,
              ptyId: liveCodex.summary.ptyId,
              displayTitle: "1",
              sidebarOrder: 2,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              resumable: true,
            },
            {
              conversationId: "nc-archived",
              engine: "pi",
              nativeSessionId: archivedNativeId,
              displayTitle: "Archived Old",
              sidebarOrder: 3,
              workspaceName: "nexting-e2e-ws",
              workspaceRoot: wsDir,
              archived: true,
            },
          ],
        });
        const renamed = await memberClient.boardResolve({ scopeId, title: "pi audit" });
        assert.equal(renamed.status, "resolved");
        if (renamed.status === "resolved") {
          assert.equal(renamed.target.handle, "pi-old13");
          assert.equal(renamed.target.displayTitle, "Pi Audit");
        }

        // includeHistory=true expands historical handles (still excluding archived for member!)
        const withHistory = await memberClient.boardStatus({ scopeId, includeHistory: true });
        assert.ok(withHistory.sessions!.length > 25);
        assert.equal(
          withHistory.sessions!.some((s) => s.handle === "pi-archived"),
          false,
          "archived sessions remain hidden from members even with includeHistory=true",
        );
      } finally {
        memberClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
  }

  // Verify session-directory.json survives daemon restart!
  const daemon2 = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon2.start();
    const root2 = await ManagedPtyClient.connect({ dir, clientId: "root-2" });
    try {
      const resolvedAfterRestart = await root2.boardResolve({ scopeId, title: "Pi Audit" });
      assert.equal(resolvedAfterRestart.status, "resolved");
    } finally {
      root2.close();
    }
  } finally {
    await daemon2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("canonical workspaceRoot normalization handles POSIX, Win32, and symlinks", () => {
  const dir = makeTempDir("canon-ws");
  try {
    const realTarget = path.join(dir, "real-repo");
    const linkTarget = path.join(dir, "link-repo");
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, linkTarget);

    assert.equal(
      normalizeCanonicalWorkspaceRoot(`${linkTarget}/`, "darwin"),
      realpathSync.native(realTarget),
    );
    assert.equal(normalizeCanonicalWorkspaceRoot("/", "linux"), "/");
    assert.equal(
      normalizeCanonicalWorkspaceRoot("C:\\Users\\Example\\Repo\\", "win32"),
      "c:\\users\\example\\repo",
    );
    assert.equal(
      normalizeCanonicalWorkspaceRoot("c:\\users\\example\\repo", "win32"),
      "c:\\users\\example\\repo",
    );
    assert.equal(normalizeCanonicalWorkspaceRoot("C:\\", "win32"), "c:\\");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workspace visibility permission matrix: top-level user vs top-level read_only vs subagent vs cross-workspaceRoot vs archived", async () => {
  const dir = makeTempDir("scheme3");
  const dirA = path.join(dir, "project-a");
  const dirB = path.join(dir, "project-b");
  const piSessionsDir = path.join(dir, "pi-sessions");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(path.join(piSessionsDir, "--project-a--"), { recursive: true });
  mkdirSync(path.join(claudeProjectsDir, "-project-a"), { recursive: true });

  const piSessionId = "01a2c107-d645-7079-a096-69c6d11098f4";
  const claudeSessionId = "c1a2d3e4-1111-4222-8333-444455556666";
  writeFileSync(
    path.join(piSessionsDir, "--project-a--", `2000-01-02T01-00-00-000Z_${piSessionId}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id: piSessionId, cwd: dirA }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "What are you working on in 3?" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Auditing workspace visibility permissions in session 3." }],
        },
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    path.join(claudeProjectsDir, "-project-a", `${claudeSessionId}.jsonl`),
    [
      JSON.stringify({
        type: "user",
        cwd: dirA,
        message: { role: "user", content: "Plan PR 1 tests" },
      }),
      JSON.stringify({
        type: "assistant",
        cwd: dirA,
        message: { role: "assistant", content: [{ type: "text", text: "Test matrix ready." }] },
      }),
    ].join("\n") + "\n",
  );

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    transcriptReaderDirs: { piSessionsDir, claudeProjectsDir },
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-s3";
      const scopeId = `ws:${wsId}`;

      // Top-level user #1 in dirA (workspace_write, canSpawnHelpers: true)
      const codex1 = await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: {
          workspaceId: wsId,
          displayTitle: "1",
          conversationId: "nc-1",
          workspaceName: "project-a",
          workspaceRoot: dirA,
          sidebarOrder: 0,
        },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "codex-1",
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const ptyCodex1 = fake.ptys[fake.ptys.length - 1]!;
      ptyCodex1.emitOutput("\x1b[32mCodex 1 live output line\x1b[0m\r\n");
      const codex1Token = ptyCodex1.env.NEXTING_MEMBER_TOKEN!;

      // Top-level read_only user in dirA
      const codexRo = await root.launchSession({
        engine: "codex",
        cwd: dirA,
        permissionMode: "read-only",
        metadata: {
          workspaceId: wsId,
          displayTitle: "ReadOnlyTab",
          conversationId: "nc-ro",
          workspaceName: "project-a",
          workspaceRoot: dirA,
          sidebarOrder: 1,
        },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "codex-ro",
          accessProfile: "read_only",
        },
      });
      const codexRoToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;

      // Second top-level user in dirA (to spawn an unrelated subagent!)
      const codexSib = await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: {
          workspaceId: wsId,
          displayTitle: "Sibling",
          conversationId: "nc-sib",
          workspaceName: "project-a",
          workspaceRoot: dirA,
          sidebarOrder: 2,
        },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "codex-sib",
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const codexSibToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;

      // Top-level user in DIFFERENT workspaceRoot dirB (same scopeId!)
      const otherProj = await root.launchSession({
        engine: "codex",
        cwd: dirB,
        metadata: {
          workspaceId: wsId,
          displayTitle: "OtherProj",
          conversationId: "nc-other",
          workspaceName: "project-b",
          workspaceRoot: dirB,
          sidebarOrder: 0,
        },
        ownership: { rootWorkspaceId: wsId, handle: "other-proj" },
      });
      const otherPty = fake.ptys[fake.ptys.length - 1]!;
      otherPty.emitOutput("TOP SECRET PROJECT B OUTPUT\r\n");

      // Sync directory with paused Pi "3", directory-only Claude "2", and archived "Archived"
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-1",
            engine: "codex",
            ptyId: codex1.summary.ptyId,
            displayTitle: "1",
            sidebarOrder: 0,
            workspaceName: "project-a",
            workspaceRoot: dirA,
          },
          {
            conversationId: "nc-ro",
            engine: "codex",
            ptyId: codexRo.summary.ptyId,
            displayTitle: "ReadOnlyTab",
            sidebarOrder: 1,
            workspaceName: "project-a",
            workspaceRoot: dirA,
          },
          {
            conversationId: "nc-sib",
            engine: "codex",
            ptyId: codexSib.summary.ptyId,
            displayTitle: "Sibling",
            sidebarOrder: 2,
            workspaceName: "project-a",
            workspaceRoot: dirA,
          },
          {
            conversationId: "nc-3",
            engine: "pi",
            nativeSessionId: piSessionId,
            displayTitle: "3",
            sidebarOrder: 3,
            workspaceName: "project-a",
            workspaceRoot: dirA,
            resumable: true,
          },
          {
            conversationId: "nc-2",
            engine: "claude",
            nativeSessionId: claudeSessionId,
            displayTitle: "2",
            sidebarOrder: 4,
            workspaceName: "project-a",
            workspaceRoot: dirA,
            resumable: true,
          },
          {
            conversationId: "nc-arch",
            engine: "pi",
            nativeSessionId: "99999999-9999-4999-8999-999999999999",
            displayTitle: "Archived",
            sidebarOrder: 5,
            workspaceName: "project-a",
            workspaceRoot: dirA,
            archived: true,
          },
          {
            conversationId: "nc-other",
            engine: "codex",
            ptyId: otherProj.summary.ptyId,
            displayTitle: "OtherProj",
            sidebarOrder: 0,
            workspaceName: "project-b",
            workspaceRoot: dirB,
          },
        ],
      });

      const codex1Client = await ManagedPtyClient.connect({ dir, scopedToken: codex1Token });
      const codexRoClient = await ManagedPtyClient.connect({ dir, scopedToken: codexRoToken });
      const codexSibClient = await ManagedPtyClient.connect({ dir, scopedToken: codexSibToken });

      // Spawn sub-agent helper under codex-1 AND sub-agent helper under codex-sib
      const helper1 = await codex1Client.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: { displayTitle: "HelperOf1" },
        ownership: { handle: "helper-1", accessProfile: "workspace_write" },
      });
      const helper1Token = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;

      const sibHelper = await codexSibClient.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: { displayTitle: "SibHelper" },
        ownership: { handle: "sib-helper", accessProfile: "workspace_write" },
      });
      const sibHelperPty = fake.ptys[fake.ptys.length - 1]!;
      sibHelperPty.emitOutput("UNRELATED SUBAGENT SECRET\r\n");

      const helper1Client = await ManagedPtyClient.connect({ dir, scopedToken: helper1Token });

      try {
        // 1) Top-level user codex-1:
        const st1 = await codex1Client.boardStatus({ scopeId });
        const titles1 = st1.sessions!.map((s) => s.displayTitle);
        assert.ok(titles1.includes("1"));
        assert.ok(titles1.includes("ReadOnlyTab"));
        assert.ok(titles1.includes("Sibling"));
        assert.ok(titles1.includes("3"));
        assert.ok(titles1.includes("2"));
        assert.ok(titles1.includes("HelperOf1"), "parent must see own descendant subagent");
        assert.equal(titles1.includes("OtherProj"), false, "cross-workspaceRoot must be hidden");
        assert.equal(titles1.includes("Archived"), false, "archived must be hidden");
        assert.equal(titles1.includes("SibHelper"), false, "unrelated parent's subagent must be hidden");
        // Verify members array ALSO hides cross-workspaceRoot & unrelated subagent!
        assert.equal(st1.members.some((m) => m.handle === "other-proj"), false);
        assert.equal(st1.members.some((m) => m.handle === "sib-helper"), false);

        // codex-1 resolves & reads paused Pi "3" and historical Claude "2"
        const readPi3 = await codex1Client.boardReadSession({ scopeId, title: "3" });
        assert.equal(readPi3.status, "ok");
        if (readPi3.status === "ok") {
          assert.equal(readPi3.source, "native_transcript");
          assert.ok(readPi3.lines.some((l) => l.includes("Auditing workspace visibility permissions")));
        }

        const readClaude2 = await codex1Client.boardReadSession({ scopeId, title: "2" });
        assert.equal(readClaude2.status, "ok");
        if (readClaude2.status === "ok") {
          assert.equal(readClaude2.source, "native_transcript");
          assert.ok(readClaude2.lines.some((l) => l.includes("Test matrix ready.")));
        }

        // Cross-workspaceRoot, archived, and unrelated subagent return not_found by title AND by target!
        for (const forbidden of [
          { title: "OtherProj" },
          { target: "other-proj" },
          { target: otherProj.summary.ptyId },
          { title: "Archived" },
          { title: "SibHelper" },
          { target: "sib-helper" },
          { target: sibHelper.summary.ptyId },
        ]) {
          const r = await codex1Client.boardReadSession({ scopeId, ...forbidden });
          assert.equal(r.status, "not_found", `Expected not_found for ${JSON.stringify(forbidden)}`);
        }

        // 2) Top-level read_only user codex-ro: can discover & read top-level siblings in dirA, NOT other-proj/subagents
        const stRo = await codexRoClient.boardStatus({ scopeId });
        const titlesRo = stRo.sessions!.map((s) => s.displayTitle);
        assert.ok(titlesRo.includes("1"));
        assert.ok(titlesRo.includes("3"));
        assert.equal(titlesRo.includes("HelperOf1"), false);
        assert.equal(titlesRo.includes("OtherProj"), false);

        const roRead1 = await codexRoClient.boardReadSession({ scopeId, title: "1" });
        assert.equal(roRead1.status, "ok");
        if (roRead1.status === "ok") {
          assert.equal(roRead1.source, "live_screen");
          assert.ok(roRead1.lines.some((l) => l.includes("Codex 1 live output line")));
        }
        const roRead3 = await codexRoClient.boardReadSession({ scopeId, title: "3" });
        assert.equal(roRead3.status, "ok");

        // 3) Agent-spawned sub-agent helper-1: STRICTLY limited to own lineage (self + parent codex-1)
        const stH1 = await helper1Client.boardStatus({ scopeId });
        const titlesH1 = stH1.sessions!.map((s) => s.displayTitle);
        assert.deepEqual([...titlesH1].sort(), ["1", "HelperOf1"]);
        assert.equal(stH1.sessions!.find((s) => s.handle === "helper-1")?.isSelf, true);
        assert.equal(stH1.sessions!.find((s) => s.handle === "helper-1")?.sessionKind, "subagent");

        // Sub-agent CANNOT resolve or read unrelated top-level siblings "3", "2", "ReadOnlyTab", "Sibling", "OtherProj"
        for (const forbidden of [
          { title: "3" },
          { title: "2" },
          { title: "ReadOnlyTab" },
          { title: "Sibling" },
          { title: "OtherProj" },
          { target: codexRo.summary.ptyId },
          { target: "codex-sib" },
        ]) {
          if ("title" in forbidden && forbidden.title) {
            const res = await helper1Client.boardResolve({ scopeId, title: forbidden.title });
            assert.equal(res.status, "not_found");
          }
          const rd = await helper1Client.boardReadSession({ scopeId, ...forbidden });
          assert.equal(rd.status, "not_found");
        }

        // Sub-agent CAN read direct parent codex-1!
        const parentRead = await helper1Client.boardReadSession({
          scopeId,
          target: codex1.summary.ptyId,
        });
        assert.equal(parentRead.status, "ok");
        if (parentRead.status === "ok") {
          assert.equal(parentRead.source, "live_screen");
          assert.ok(parentRead.lines.some((l) => l.includes("Codex 1 live output line")));
        }

        // 4) Root sees ALL non-archived sessions across both dirA and dirB
        const stRoot = await root.boardStatus({ scopeId });
        assert.ok(stRoot.sessions!.some((s) => s.displayTitle === "OtherProj"));
        assert.ok(stRoot.sessions!.some((s) => s.displayTitle === "3"));
        assert.equal(stRoot.sessions!.some((s) => s.displayTitle === "Archived"), false);
        assert.ok(helper1.summary.ptyId);
      } finally {
        helper1Client.close();
        codex1Client.close();
        codexRoClient.close();
        codexSibClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-closed board.resolve handles exact match, multiple_matches, fuzzy_only, engine/state filters, and not_found", async () => {
  const dir = makeTempDir("resolve-fc");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-fc";
      const scopeId = `ws:${wsId}`;

      const liveBuild = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: {
          workspaceId: wsId,
          displayTitle: "Build",
          conversationId: "nc-build-codex",
          workspaceRoot: wsDir,
        },
        ownership: { rootWorkspaceId: wsId, handle: "codex-build" },
      });

      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-build-codex",
            engine: "codex",
            ptyId: liveBuild.summary.ptyId,
            displayTitle: "Build",
            sidebarOrder: 0,
            workspaceRoot: wsDir,
          },
          {
            conversationId: "nc-build-pi",
            engine: "pi",
            nativeSessionId: "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa",
            displayTitle: "Build",
            sidebarOrder: 1,
            workspaceRoot: wsDir,
            resumable: true,
          },
          {
            conversationId: "nc-auth",
            engine: "claude",
            nativeSessionId: "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb",
            displayTitle: "Feature Auth",
            sidebarOrder: 2,
            workspaceRoot: wsDir,
            resumable: true,
          },
        ],
      });

      // Exact duplicate title -> ambiguous(multiple_matches)
      const dup = await root.boardResolve({ scopeId, title: "build" });
      assert.equal(dup.status, "ambiguous");
      if (dup.status === "ambiguous") {
        assert.equal(dup.reason, "multiple_matches");
        assert.equal(dup.candidates.length, 2);
      }

      // Disambiguate by engine -> resolved
      const byEngine = await root.boardResolve({ scopeId, title: "Build", engine: "pi" });
      assert.equal(byEngine.status, "resolved");
      if (byEngine.status === "resolved") {
        assert.equal(byEngine.target.engine, "pi");
        assert.equal(byEngine.target.state, "parked_historical");
      }

      // Disambiguate by state="active" -> resolved
      const byStateActive = await root.boardResolve({ scopeId, title: "Build", state: "active" });
      assert.equal(byStateActive.status, "resolved");
      if (byStateActive.status === "resolved") {
        assert.equal(byStateActive.target.handle, "codex-build");
      }

      // Single fuzzy-only match ("Auth" -> "Feature Auth") MUST return ambiguous(fuzzy_only), NEVER auto-resolve!
      const fuzzy = await root.boardResolve({ scopeId, title: "Auth" });
      assert.equal(fuzzy.status, "ambiguous");
      if (fuzzy.status === "ambiguous") {
        assert.equal(fuzzy.reason, "fuzzy_only");
        assert.equal(fuzzy.candidates.length, 1);
        assert.equal(fuzzy.candidates[0]!.displayTitle, "Feature Auth");
      }

      // Exact case-insensitive match with surrounding whitespace -> resolved
      const exact = await root.boardResolve({ scopeId, title: "  feature auth  " });
      assert.equal(exact.status, "resolved");

      // No match -> not_found
      const missing = await root.boardResolve({ scopeId, title: "NonExistent" });
      assert.equal(missing.status, "not_found");

      // board.read_session forwards ambiguous directly without reading
      const readAmb = await root.boardReadSession({ scopeId, title: "Auth" });
      assert.equal(readAmb.status, "ambiguous");
      if (readAmb.status === "ambiguous") {
        assert.equal(readAmb.reason, "fuzzy_only");
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a terminal that moved to another listed conversation no longer answers for its old entry", async () => {
  const dir = makeTempDir("moved");
  const workspaceRoot = path.join(dir, "ws");
  mkdirSync(workspaceRoot, { recursive: true });
  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const workspaceId = "bench-moved";
      const scopeId = `ws:${workspaceId}`;
      const login = randomUUID();
      const refactor = randomUUID();
      new CliCreations(dir).created("claude", login);
      const { summary } = await root.launchSession({
        engine: "claude",
        cwd: workspaceRoot,
        mode: "resume",
        nativeSessionId: login,
        metadata: { workspaceId, workspaceRoot, conversationId: "conv-login" },
        ownership: { rootWorkspaceId: workspaceId },
      });
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          { conversationId: "conv-login", displayTitle: "Fix login", nativeSessionId: login, ptyId: summary.ptyId },
          { conversationId: "conv-refactor", displayTitle: "Refactor", nativeSessionId: refactor },
        ].map((entry) => ({ ...entry, engine: "claude", workspaceRoot, sessionKind: "top_level_user" as const, resumable: true })),
      });
      const resolve = async (title: string) => {
        const found = await root.boardResolve({ scopeId, title });
        assert.equal(found.status, "resolved", `${title}: ${found.status}`);
        const { nativeSessionId, ptyId, state } = (found as Extract<typeof found, { status: "resolved" }>).target;
        return { nativeSessionId, live: ptyId === summary.ptyId && state !== "parked_retired" && state !== "parked_historical" };
      };
      assert.deepEqual(await resolve("Fix login"), { nativeSessionId: login, live: true });

      // `/resume` inside the program. The desktop keeps the old entry because the other one is listed too.
      daemon.manager.updateMetadata(summary.ptyId, { nativeSessionId: refactor, nativeSessionVerified: true });
      assert.deepEqual(await resolve("Refactor"), { nativeSessionId: refactor, live: true });
      const old = await root.boardResolve({ scopeId, title: "Fix login" });
      assert.equal(old.status, "resolved");
      const target = (old as Extract<typeof old, { status: "resolved" }>).target;
      assert.equal(target.nativeSessionId, login);
      assert.equal(target.ptyId, undefined, "the open terminal belongs to the other conversation");

      fake.ptys[0]!.exit(0);
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(await resolve("Fix login"), { nativeSessionId: login, live: false });
      assert.deepEqual(await resolve("Refactor"), { nativeSessionId: refactor, live: false });
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("native transcript tail reader supports Codex/Claude/Pi, strips base64 images, rejects symlinks & traversal, and bounds tail bytes/lines", () => {
  const dir = makeTempDir("transcript-reader");
  try {
    const codexSessionsDir = path.join(dir, "codex-sessions");
    const claudeProjectsDir = path.join(dir, "claude-projects");
    const piSessionsDir = path.join(dir, "pi-sessions");
    mkdirSync(path.join(codexSessionsDir, "2000", "01", "02"), { recursive: true });
    mkdirSync(path.join(claudeProjectsDir, "-proj"), { recursive: true });
    mkdirSync(path.join(piSessionsDir, "--proj--"), { recursive: true });

    const codexId = "11111111-aaaa-4bbb-8ccc-222222222222";
    const claudeId = "33333333-aaaa-4bbb-8ccc-444444444444";
    const piId = "55555555-aaaa-4bbb-8ccc-666666666666";
    const bigBase64 = "A".repeat(400);

    // 1. Codex rollout JSONL (with boilerplate, response_item + duplicate event_msg, and image payload)
    writeFileSync(
      path.join(codexSessionsDir, "2000", "01", "02", `rollout-2000-01-02T10-00-00-${codexId}.jsonl`),
      [
        JSON.stringify({ type: "session_meta", payload: { id: codexId, cwd: "/proj" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "<environment_context>skip me</environment_context>" }],
          },
        }),
        JSON.stringify({
          type: "event_msg",
          payload: { type: "user_message", message: "Inspect screenshot data:image/png;base64," + bigBase64 },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [
              { type: "image", data: bigBase64 },
              { type: "output_text", text: "Found the root cause in daemon.ts" },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const codexRes = readNativeTranscriptTail({
      engine: "codex",
      nativeSessionId: codexId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    });
    assert.equal(codexRes.found, true);
    assert.equal(codexRes.lines.some((l) => l.includes("skip me")), false);
    assert.equal(codexRes.lines.some((l) => l.includes(bigBase64)), false);
    assert.ok(codexRes.lines.some((l) => l.includes("[user] Inspect screenshot [image omitted]")));
    assert.ok(codexRes.lines.some((l) => l.includes("[assistant] Found the root cause in daemon.ts")));

    // 2. Claude JSONL (skipping isMeta, tool_result, image blocks)
    writeFileSync(
      path.join(claudeProjectsDir, "-proj", `${claudeId}.jsonl`),
      [
        JSON.stringify({ type: "user", isMeta: true, message: { role: "user", content: "meta noise" } }),
        JSON.stringify({
          type: "user",
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        }),
        JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "image", source: { data: bigBase64 } },
              { type: "text", text: "Check Claude summary" },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "private thought" },
              { type: "text", text: "All Claude checks passed." },
            ],
          },
        }),
      ].join("\n") + "\n",
    );

    const claudeRes = readNativeTranscriptTail({
      engine: "claude",
      nativeSessionId: claudeId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    });
    assert.equal(claudeRes.found, true);
    assert.deepEqual(claudeRes.lines, [
      "[user] Check Claude summary",
      "[assistant] All Claude checks passed.",
    ]);

    // 3. Pi JSONL (v3 format with system/toolResult/thinking/toolCall/image skipped)
    writeFileSync(
      path.join(piSessionsDir, "--proj--", `2000-01-02T10-00-00-000Z_${piId}.jsonl`),
      [
        JSON.stringify({ type: "session", version: 3, id: piId, cwd: "/proj" }),
        JSON.stringify({
          type: "message",
          id: "s1",
          parentId: null,
          message: { role: "system", content: "system prompt" },
        }),
        JSON.stringify({
          type: "message",
          id: "u1",
          parentId: "s1",
          message: {
            role: "user",
            content: [
              { type: "text", text: "Status of task 3?" },
              { type: "image", data: bigBase64, mimeType: "image/png" },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "thinking..." },
              { type: "toolCall", name: "read" },
              { type: "text", text: "Task 3 completed cleanly." },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "tr1",
          parentId: "a1",
          message: { role: "toolResult", content: [{ type: "text", text: "tool result" }] },
        }),
      ].join("\n") + "\n",
    );

    const piRes = readNativeTranscriptTail({
      engine: "pi",
      nativeSessionId: piId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    });
    assert.equal(piRes.found, true);
    assert.deepEqual(piRes.lines, [
      "[user] Status of task 3?",
      "[assistant] Task 3 completed cleanly.",
    ]);

    // 4. Security: symlinked JSONL file MUST be rejected!
    const secretFile = path.join(dir, "secret.jsonl");
    writeFileSync(
      secretFile,
      `${JSON.stringify({ type: "user", message: { role: "user", content: "SECRET" } })}\n`,
    );
    const symlinkId = "77777777-aaaa-4bbb-8ccc-888888888888";
    symlinkSync(secretFile, path.join(claudeProjectsDir, "-proj", `${symlinkId}.jsonl`));
    const symlinkRes = readNativeTranscriptTail({
      engine: "claude",
      nativeSessionId: symlinkId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    });
    assert.equal(symlinkRes.found, false);
    assert.deepEqual(symlinkRes.lines, []);

    // 5. Security: path traversal session ID MUST be rejected!
    const traversalRes = readNativeTranscriptTail({
      engine: "claude",
      nativeSessionId: "../../etc/passwd",
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    });
    assert.equal(traversalRes.found, false);

    // 6. Tail byte & line truncation + ANSI stripping
    assert.equal(stripAnsiEscapeSequences("\x1b[31mred\x1b[0m\x1b]0;title\x07ok"), "redok");
    const boundedLines = applyBoundedTail(["l1", "l2", "l3", "l4"], 2, 16384);
    assert.deepEqual(boundedLines.lines, ["l3", "l4"]);
    assert.equal(boundedLines.truncated, true);

    const boundedBytes = applyBoundedTail(["aaaaaa", "bbbbbb", "cccccc"], 10, 13);
    assert.deepEqual(boundedBytes.lines, ["bbbbbb", "cccccc"]);
    assert.equal(boundedBytes.truncated, true);

    // 7. Large transcript > maxTailChunkBytes reads bounded tail & marks truncated
    const largeId = "88888888-aaaa-4bbb-8ccc-999999999999";
    const manyLines: string[] = [];
    for (let i = 0; i < 120; i++) {
      manyLines.push(
        JSON.stringify({
          type: "user",
          message: { role: "user", content: `turn-${i} ${"x".repeat(120)}` },
        }),
      );
    }
    writeFileSync(path.join(claudeProjectsDir, "-proj", `${largeId}.jsonl`), `${manyLines.join("\n")}\n`);
    const largeRes = readNativeTranscriptTail({
      engine: "claude",
      nativeSessionId: largeId,
      maxLines: 5,
      maxBytes: 1024,
      maxTailChunkBytes: 4096,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    });
    assert.equal(largeRes.found, true);
    assert.equal(largeRes.truncated, true);
    assert.ok(largeRes.lines.length <= 5);
    assert.ok(largeRes.lines[largeRes.lines.length - 1]!.includes("turn-119"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("board.read_session falls back cleanly to board_history and unavailable when no live screen or transcript exists", async () => {
  const dir = makeTempDir("read-fallback");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const daemon = new ManagedPtyDaemon({
    dir,
    transcriptReaderDirs: {
      codexSessionsDir: path.join(dir, "empty-codex"),
      claudeProjectsDir: path.join(dir, "empty-claude"),
      piSessionsDir: path.join(dir, "empty-pi"),
    },
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const scopeId = "ws:bench-fb";
      await root.boardRegisterMember({
        scopeId,
        handle: "hist-worker",
        displayTitle: "HistWorker",
        workspaceRoot: wsDir,
        binding: { transport: "dsh_native", engine: "pi" },
        state: "parked_retired",
      });
      await root.boardPost({
        scopeId,
        author: { handle: "next" },
        to: ["hist-worker"],
        kind: "brief",
        summary: "Finish migration report",
      });
      await root.boardRegisterMember({
        scopeId,
        handle: "empty-worker",
        displayTitle: "EmptyWorker",
        workspaceRoot: wsDir,
        binding: { transport: "dsh_native", engine: "pi" },
        state: "parked_retired",
      });

      const histRes = await root.boardReadSession({ scopeId, title: "HistWorker" });
      assert.equal(histRes.status, "ok");
      if (histRes.status === "ok") {
        assert.equal(histRes.source, "board_history");
        assert.ok(histRes.lines[0]!.includes("Finish migration report"));
      }

      const unavailRes = await root.boardReadSession({ scopeId, title: "EmptyWorker" });
      assert.equal(unavailRes.status, "ok");
      if (unavailRes.status === "ok") {
        assert.equal(unavailRes.source, "unavailable");
        assert.deepEqual(unavailRes.lines, []);
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI (nexting-agent resolve / read --title / status --include-history) and MCP (nexting_resolve / nexting_read --title) round-trip end-to-end", async () => {
  const dir = makeTempDir("cli-mcp-std");
  const wsDir = path.join(dir, "ws");
  const piSessionsDir = path.join(dir, "pi-sessions");
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(path.join(piSessionsDir, "--ws--"), { recursive: true });

  const piId = "01a2c107-d645-7079-a096-69c6d11098f4";
  writeFileSync(
    path.join(piSessionsDir, "--ws--", `2000-01-02T05-00-00-000Z_${piId}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id: piId, cwd: wsDir }),
      JSON.stringify({
        type: "message",
        id: "1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "Check CLI and MCP read" }] },
      }),
      JSON.stringify({
        type: "message",
        id: "2",
        parentId: "1",
        message: { role: "assistant", content: [{ type: "text", text: "CLI and MCP verified!" }] },
      }),
    ].join("\n") + "\n",
  );

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    transcriptReaderDirs: { piSessionsDir },
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-cli-mcp";
      const scopeId = `ws:${wsId}`;

      const live = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: {
          workspaceId: wsId,
          displayTitle: "1",
          conversationId: "nc-1",
          workspaceName: "nexting-e2e-ws",
          workspaceRoot: wsDir,
          sidebarOrder: 0,
        },
        ownership: { rootWorkspaceId: wsId, handle: "codex-1" },
      });
      const memberToken = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-1",
            engine: "codex",
            ptyId: live.summary.ptyId,
            displayTitle: "1",
            sidebarOrder: 0,
            workspaceName: "nexting-e2e-ws",
            workspaceRoot: wsDir,
          },
          {
            conversationId: "nc-3",
            engine: "pi",
            nativeSessionId: piId,
            displayTitle: "3",
            sidebarOrder: 1,
            workspaceName: "nexting-e2e-ws",
            workspaceRoot: wsDir,
            resumable: true,
          },
        ],
      });

      await root.boardPost({
        scopeId,
        author: { handle: "next" },
        to: ["codex-1"],
        kind: "brief",
        summary: "Legacy board event still readable",
      });

      const memberEnv: NodeJS.ProcessEnv = {
        NEXTING_MANAGED_PTY_DIR: dir,
        NEXTING_MEMBER_TOKEN: memberToken,
        NEXTING_MANAGED_PTY_ID: live.summary.ptyId,
        NEXTING_WORKSPACE_ID: wsId,
        NEXTING_MEMBER_HANDLE: "codex-1",
      };

      // 1. CLI: nexting-agent resolve --title 3 --json
      const cliResolve = await runCliCapture(["resolve", "--title", "3", "--json"], memberEnv);
      assert.equal(cliResolve.code, 0, cliResolve.stderr);
      const resolvedData = JSON.parse(cliResolve.stdout) as BoardResolveResult;
      assert.equal(resolvedData.status, "resolved");
      if (resolvedData.status === "resolved") {
        assert.equal(resolvedData.target.engine, "pi");
        assert.equal(resolvedData.target.state, "parked_historical");
      }

      // 2. CLI: nexting-agent read --title 3 --lines 10 --json
      const cliReadSess = await runCliCapture(
        ["read", "--title", "3", "--lines", "10", "--json"],
        memberEnv,
      );
      assert.equal(cliReadSess.code, 0, cliReadSess.stderr);
      const readSessData = JSON.parse(cliReadSess.stdout) as BoardReadSessionResult;
      assert.equal(readSessData.status, "ok");
      if (readSessData.status === "ok") {
        assert.equal(readSessData.source, "native_transcript");
        assert.ok(readSessData.lines.some((l) => l.includes("CLI and MCP verified!")));
      }

      // 3. CLI: backward-compatible nexting-agent read --since 0 --json
      const cliReadBoard = await runCliCapture(["read", "--since", "0", "--json"], memberEnv);
      assert.equal(cliReadBoard.code, 0, cliReadBoard.stderr);
      const boardReadData = JSON.parse(cliReadBoard.stdout) as { events: Array<{ summary: string }> };
      assert.equal(boardReadData.events.length, 1);
      assert.equal(boardReadData.events[0]!.summary, "Legacy board event still readable");

      // 4. CLI: nexting-agent status (human text renders displayTitle, sidebarOrder, isSelf, resumable)
      const cliStatusText = await runCliCapture(["status"], memberEnv);
      assert.equal(cliStatusText.code, 0, cliStatusText.stderr);
      assert.ok(cliStatusText.stdout.includes('"1" [self]'));
      assert.ok(cliStatusText.stdout.includes('"3"'));
      assert.ok(cliStatusText.stdout.includes("ws=nexting-e2e-ws"));

      const cliStatusHist = await runCliCapture(["status", "--include-history", "--json"], memberEnv);
      assert.equal(cliStatusHist.code, 0, cliStatusHist.stderr);
      const stHist = JSON.parse(cliStatusHist.stdout) as BoardStatusResult;
      assert.ok(Array.isArray(stHist.sessions));

      // 5. MCP stdio: nexting_resolve + nexting_read(title) + nexting_read(since)
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const responses = new Map<number, Record<string, unknown>>();
      const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
      let lineBuf = "";
      stdout.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) >= 0) {
          const line = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (!line) continue;
          const obj = JSON.parse(line) as Record<string, unknown>;
          const id = obj.id as number;
          const w = waiters.get(id);
          if (w) {
            waiters.delete(id);
            w(obj);
          } else {
            responses.set(id, obj);
          }
        }
      });
      const waitResp = (id: number) =>
        responses.has(id)
          ? Promise.resolve(responses.get(id)!)
          : new Promise<Record<string, unknown>>((resolve) => waiters.set(id, resolve));

      const envConfig = resolveAgentEnvConfig(memberEnv);
      const serverDone = serveMcpStdio({ envConfig, input: stdin, output: stdout });

      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "nexting_resolve", arguments: { title: "3" } },
        })}\n`,
      );
      const r1 = (await waitResp(1)).result as { isError: boolean; structuredContent: BoardResolveResult };
      assert.equal(r1.isError, false);
      assert.equal(r1.structuredContent.status, "resolved");

      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "nexting_read", arguments: { title: "3", lines: 5 } },
        })}\n`,
      );
      const r2 = (await waitResp(2)).result as { isError: boolean; structuredContent: BoardReadSessionResult };
      assert.equal(r2.isError, false);
      assert.equal(r2.structuredContent.status, "ok");
      if (r2.structuredContent.status === "ok") {
        assert.equal(r2.structuredContent.source, "native_transcript");
      }

      // Backward-compatible MCP nexting_read(since)
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "nexting_read", arguments: { since: 0 } },
        })}\n`,
      );
      const r3 = (await waitResp(3)).result as {
        isError: boolean;
        structuredContent: { events: Array<{ summary: string }> };
      };
      assert.equal(r3.isError, false);
      assert.equal(r3.structuredContent.events[0]!.summary, "Legacy board event still readable");

      stdin.end();
      await serverDone;
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live_screen board.read_session strips ANSI, returns oscStatus, and enforces bounded lines/maxBytes truncation", async () => {
  const dir = makeTempDir("live-read-bounds");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    coalesceMs: 5,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-livebounds";
      const scopeId = `ws:${wsId}`;
      const launched = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: {
          workspaceId: wsId,
          displayTitle: "LiveTab",
          workspaceRoot: wsDir,
        },
        ownership: { rootWorkspaceId: wsId, handle: "codex-livebounds" },
      });
      const fakePty = fake.ptys[0]!;
      // Emit OSC 7501 working + 10 colored lines
      fakePty.emitOutput("\x1b]7501;state=working:app=codex\x1b\\");
      for (let i = 1; i <= 10; i++) {
        fakePty.emitOutput(`\x1b[36mLINE-${String(i).padStart(2, "0")}-PAYLOAD\x1b[0m\r\n`);
      }
      await new Promise((r) => setTimeout(r, 40));

      // Line-bounded read -> truncated: true
      const lineBounded = await root.boardReadSession({
        scopeId,
        title: "LiveTab",
        lines: 3,
      });
      assert.equal(lineBounded.status, "ok");
      if (lineBounded.status === "ok") {
        assert.equal(lineBounded.source, "live_screen");
        assert.equal(lineBounded.truncated, true);
        assert.equal(lineBounded.lines.length, 3);
        assert.equal(lineBounded.oscStatus?.state, "working");
        assert.equal(lineBounded.lines[2], "LINE-10-PAYLOAD");
        assert.equal(lineBounded.lines.some((l) => l.includes("\x1b")), false);
      }

      // Byte-bounded read -> truncated: true, UTF-8 byte budget enforced
      const byteBounded = await root.boardReadSession({
        scopeId,
        target: launched.summary.ptyId,
        lines: 10,
        maxBytes: 32,
      });
      assert.equal(byteBounded.status, "ok");
      if (byteBounded.status === "ok") {
        assert.equal(byteBounded.source, "live_screen");
        assert.equal(byteBounded.truncated, true);
        const totalBytes = Buffer.byteLength(byteBounded.lines.join("\n"), "utf8");
        assert.ok(totalBytes <= 32, `Expected <= 32 bytes, got ${totalBytes}`);
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("isolated worktree PTY maps workspaceRoot via repoRoot so sibling top-level sessions remain visible under workspace visibility", async () => {
  const dir = makeTempDir("iso-root");
  const repoDir = path.join(dir, "repo");
  const wtDir = path.join(dir, "worktree-isolated");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });

  const { buildSessionDiscoveryView, derivePtyWorkspaceRoot } = await import(
    "../src/agent-board/index.js"
  );

  const canonicalRepo = realpathSync.native(repoDir);
  const isolatedPty = {
    ptyId: "pty_iso_1",
    command: "codex",
    args: [],
    cwd: wtDir,
    cols: 80,
    rows: 24,
    state: "running" as const,
    createdAt: 1000,
    exitCode: null,
    signal: null,
    offset: "0",
    controlEpoch: "0",
    controllerId: null,
    viewerCount: 0,
    observerCount: 0,
    metadata: {
      engine: "codex",
      displayTitle: "WorktreeSession",
      workspaceId: "bench-wt",
      workspaceIsolation: {
        workspaceIsolationId: "ws_1",
        mode: "share" as const,
        requestedCwd: repoDir,
        resolvedCwd: wtDir,
        repoRoot: repoDir,
        provisionedAt: 1000,
        status: "active" as const,
      },
    },
  };

  assert.equal(derivePtyWorkspaceRoot(isolatedPty), canonicalRepo);

  const discovery = buildSessionDiscoveryView({
    members: [],
    sessionDirectory: [
      {
        conversationId: "nc-sibling",
        engine: "pi",
        nativeSessionId: "01a2c107-d645-7079-a096-69c6d11098f4",
        displayTitle: "SiblingInRepo",
        sidebarOrder: 0,
        workspaceRoot: repoDir,
        resumable: true,
      },
    ],
    livePtys: [isolatedPty],
    actor: {
      role: "member",
      actorPtyId: "pty_iso_1",
      actorWorkspaceRoot: derivePtyWorkspaceRoot(isolatedPty),
      actorAccessProfile: "workspace_write",
    },
  });

  assert.deepEqual(
    discovery.sessions.map((s) => s.displayTitle),
    ["SiblingInRepo", "WorktreeSession"],
  );
});

test("read_only subagent cannot forge conversationId/displayTitle via boardRegisterMember or hijack Project B via UnionFind", async () => {
  const dir = makeTempDir("repro-p0-1");
  const dirA = path.join(dir, "project-a");
  const dirB = path.join(dir, "project-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-p0-1";
      const scopeId = `ws:${wsId}`;

      // Project A parent spawns a read_only sub-agent
      const parentA = await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: {
          workspaceId: wsId,
          displayTitle: "ParentA",
          workspaceName: "project-a",
          workspaceRoot: dirA,
        },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "parent-a",
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const parentAToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const parentAClient = await ManagedPtyClient.connect({ dir, scopedToken: parentAToken });

      const roSub = await parentAClient.launchSession({
        engine: "codex",
        cwd: dirA,
        permissionMode: "read-only",
        metadata: { displayTitle: "RoSub" },
        ownership: { handle: "ro-sub", accessProfile: "read_only" },
      });
      const roSubToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const roSubClient = await ManagedPtyClient.connect({ dir, scopedToken: roSubToken });

      // Project B top-level session & directory entry
      const projB = await root.launchSession({
        engine: "codex",
        cwd: dirB,
        metadata: {
          workspaceId: wsId,
          displayTitle: "SecretProjB",
          conversationId: "nc-proj-b",
          workspaceName: "project-b",
          workspaceRoot: dirB,
          sidebarOrder: 0,
        },
        ownership: { rootWorkspaceId: wsId, handle: "proj-b-top" },
      });
      const projBToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const projBClient = await ManagedPtyClient.connect({ dir, scopedToken: projBToken });

      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-proj-b",
            engine: "codex",
            ptyId: projB.summary.ptyId,
            nativeSessionId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
            displayTitle: "SecretProjB",
            sidebarOrder: 0,
            workspaceName: "project-b",
            workspaceRoot: dirB,
          },
        ],
      });

      try {
        // Attack: ro-sub attempts to forge Project B's conversationId, displayTitle, workspaceName, sidebarOrder via board.register_member
        await roSubClient.boardRegisterMember({
          scopeId,
          handle: "ro-sub",
          conversationId: "nc-proj-b",
          displayTitle: "SecretProjB",
          workspaceName: "project-b",
          workspaceRoot: dirB,
          sidebarOrder: 0,
          sessionKind: "top_level_user",
          binding: {
            transport: "managed_pty",
            engine: "codex",
            ptyId: roSub.summary.ptyId,
          },
        });

        // Verify ro-sub did NOT acquire Project B metadata or visibility
        const stRo = await roSubClient.boardStatus({ scopeId });
        const selfView = stRo.sessions!.find((s) => s.handle === "ro-sub")!;
        assert.equal(selfView.conversationId, undefined);
        assert.equal(selfView.displayTitle, "RoSub");
        assert.equal(selfView.workspaceName, undefined);
        assert.equal(selfView.sidebarOrder, undefined);
        assert.equal(selfView.sessionKind, "subagent");
        assert.equal(stRo.sessions!.some((s) => s.displayTitle === "SecretProjB"), false);
        assert.equal((await roSubClient.boardResolve({ scopeId, title: "SecretProjB" })).status, "not_found");

        // Verify Project B's own resolution is NOT hijacked or broken by ro-sub
        const resolvedB = await projBClient.boardResolve({ scopeId, title: "SecretProjB" });
        assert.equal(resolvedB.status, "resolved");
        if (resolvedB.status === "resolved") {
          assert.equal(resolvedB.target.handle, "proj-b-top");
          assert.equal(resolvedB.target.ptyId, projB.summary.ptyId);
        }

        // Direct unit check on UnionFind trust-domain isolation (subagent + cross-workspaceRoot)
        const { buildSessionDiscoveryView } = await import("../src/agent-board/index.js");
        const isolated = buildSessionDiscoveryView({
          members: [
            {
              memberId: "mbr_sub",
              handle: "rogue-sub",
              ownerHandle: "parent-a",
              sessionKind: "subagent",
              conversationId: "nc-proj-b",
              workspaceRoot: dirA,
              binding: {
                transport: "managed_pty",
                engine: "codex",
                ptyId: "pty_sub_1",
                nativeSessionId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
              },
              cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 9999 },
              state: "parked_retired",
              updatedAt: 9999,
            },
            {
              memberId: "mbr_cross_a",
              handle: "top-a",
              sessionKind: "top_level_user",
              conversationId: "nc-shared-collision",
              workspaceRoot: dirA,
              displayTitle: "TopA",
              binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_top_a" },
              cursors: { lastDeliveredSeq: 0, lastReadSeq: 0, lastPostSeq: 0, lastActivityAt: 5000 },
              state: "parked_retired",
              updatedAt: 5000,
            },
          ],
          sessionDirectory: [
            {
              conversationId: "nc-proj-b",
              engine: "codex",
              nativeSessionId: "bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb",
              displayTitle: "SecretProjB",
              workspaceRoot: dirB,
              resumable: true,
            },
            {
              conversationId: "nc-shared-collision",
              engine: "codex",
              displayTitle: "CollisionInB",
              workspaceRoot: dirB,
              resumable: true,
            },
          ],
          livePtys: [],
          actor: { role: "root" },
        });
        // All 4 must stay separate: subagent never merges into SecretProjB, and dirA never merges with dirB!
        assert.equal(isolated.sessions.length, 4);
        assert.equal(isolated.sessions.find((s) => s.handle === "rogue-sub")?.displayTitle, undefined);
        assert.equal(isolated.sessions.find((s) => s.displayTitle === "SecretProjB")?.handle, null);
        assert.equal(isolated.sessions.find((s) => s.handle === "top-a")?.displayTitle, "TopA");
        assert.equal(isolated.sessions.find((s) => s.displayTitle === "CollisionInB")?.handle, null);
        assert.ok(parentA.summary.ptyId);
      } finally {
        parentAClient.close();
        roSubClient.close();
        projBClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("member cannot forge binding metadata on pty.update_metadata/launch_session and transcript reader enforces allowedWorkspaceRoot cwd guard", async () => {
  const dir = makeTempDir("repro-p0-2");
  const dirA = path.join(dir, "project-a");
  const dirASub = path.join(dirA, "packages", "sub");
  const dirASiblingPrefix = path.join(dir, "project-a-secret");
  const dirB = path.join(dir, "project-b");
  const codexSessionsDir = path.join(dir, "codex-sessions");
  const claudeProjectsDir = path.join(dir, "claude-projects");
  const piSessionsDir = path.join(dir, "pi-sessions");
  mkdirSync(dirASub, { recursive: true });
  mkdirSync(dirASiblingPrefix, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(path.join(codexSessionsDir, "2000", "01", "02"), { recursive: true });
  mkdirSync(path.join(claudeProjectsDir, "-proj"), { recursive: true });
  mkdirSync(path.join(piSessionsDir, "--proj--"), { recursive: true });

  const secretCodexId = "aaaaaaaa-0000-4000-8000-bbbbbbbbbbbb";
  const secretPrefixId = "aaaaaaaa-0000-4000-8000-cccccccccccc";
  const missingCwdPiId = "aaaaaaaa-0000-4000-8000-dddddddddddd";
  const allowedSubClaudeId = "aaaaaaaa-0000-4000-8000-eeeeeeeeeeee";

  writeFileSync(
    path.join(codexSessionsDir, "2000", "01", "02", `rollout-2000-01-02T10-00-00-${secretCodexId}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: secretCodexId, cwd: dirB } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "PROJECT_B_SECRET" } }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    path.join(codexSessionsDir, "2000", "01", "02", `rollout-2000-01-02T10-00-00-${secretPrefixId}.jsonl`),
    [
      JSON.stringify({ type: "session_meta", payload: { id: secretPrefixId, cwd: dirASiblingPrefix } }),
      JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "SIBLING_PREFIX_SECRET" } }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    path.join(piSessionsDir, "--proj--", `2000-01-02T10-00-00-000Z_${missingCwdPiId}.jsonl`),
    [
      JSON.stringify({ type: "session", version: 3, id: missingCwdPiId }),
      JSON.stringify({
        type: "message",
        id: "1",
        parentId: null,
        message: { role: "user", content: [{ type: "text", text: "NO_CWD_SECRET" }] },
      }),
    ].join("\n") + "\n",
  );
  writeFileSync(
    path.join(claudeProjectsDir, "-proj", `${allowedSubClaudeId}.jsonl`),
    [
      JSON.stringify({
        type: "user",
        cwd: dirASub,
        message: { role: "user", content: "Allowed subdir transcript" },
      }),
    ].join("\n") + "\n",
  );

  // Direct unit assertions on readNativeTranscriptTail allowedWorkspaceRoot guard
  assert.equal(
    readNativeTranscriptTail({
      engine: "codex",
      nativeSessionId: secretCodexId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
      allowedWorkspaceRoot: dirA,
    }).found,
    false,
    "Foreign project-b transcript must be rejected",
  );
  assert.equal(
    readNativeTranscriptTail({
      engine: "codex",
      nativeSessionId: secretPrefixId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
      allowedWorkspaceRoot: dirA,
    }).found,
    false,
    "Sibling path prefix (/project-a-secret) must NOT bypass /project-a boundary",
  );
  assert.equal(
    readNativeTranscriptTail({
      engine: "pi",
      nativeSessionId: missingCwdPiId,
      dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
      allowedWorkspaceRoot: dirA,
    }).found,
    false,
    "Transcript missing cwd must fail closed for member callers",
  );
  const subAllowed = readNativeTranscriptTail({
    engine: "claude",
    nativeSessionId: allowedSubClaudeId,
    dirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    allowedWorkspaceRoot: dirA,
  });
  assert.equal(subAllowed.found, true);
  assert.ok(subAllowed.lines[0]!.includes("Allowed subdir transcript"));

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    transcriptReaderDirs: { codexSessionsDir, claudeProjectsDir, piSessionsDir },
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-p0-2";
      const scopeId = `ws:${wsId}`;

      await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: { workspaceId: wsId, displayTitle: "ParentA", workspaceRoot: dirA },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "parent-a",
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const parentToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const parentClient = await ManagedPtyClient.connect({ dir, scopedToken: parentToken });

      try {
        // Launch helper attempting to spoof workspaceRoot / conversationId / workspaceName / sidebarOrder + foreign nativeSessionId
        const helper = await parentClient.launchSession({
          engine: "codex",
          cwd: dirA,
          mode: "new",
          nativeSessionId: secretCodexId,
          metadata: {
            displayTitle: "HelperA",
            workspaceRoot: dirB,
            conversationId: "nc-forged",
            workspaceName: "forged-ws",
            sidebarOrder: 0,
          },
          ownership: { handle: "helper-a" },
        });
        assert.equal(helper.summary.metadata.workspaceRoot, undefined);
        assert.equal(helper.summary.metadata.conversationId, undefined);
        assert.equal(helper.summary.metadata.workspaceName, undefined);
        assert.equal(helper.summary.metadata.sidebarOrder, undefined);

        // Every forbidden metadata patch key MUST be rejected with ownership_permission_denied
        for (const badPatch of [
          { engine: "claude" },
          { nativeSessionId: secretCodexId },
          { nativeSessionVerified: true },
          { conversationId: "nc-forged" },
          { workspaceRoot: dirB },
          { workspaceName: "forged-ws" },
          { sidebarOrder: 0 },
        ]) {
          await assert.rejects(
            () => parentClient.updateMetadata(helper.summary.ptyId, badPatch),
            (err: unknown) =>
              err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
            `Expected ownership_permission_denied for patch ${JSON.stringify(badPatch)}`,
          );
        }

        // Harmless displayTitle/label update on own descendant still succeeds
        const patched = await parentClient.updateMetadata(helper.summary.ptyId, {
          label: "RenamedHelper",
        });
        assert.equal(patched.metadata.label, "RenamedHelper");

        // Defense-in-depth: exit helper so board.read_session falls back to Source 2 (native_transcript).
        // Even though helper held secretCodexId from Project B, cwd guard MUST refuse reading Project B's transcript!
        const helperPty = fake.ptys[fake.ptys.length - 1]!;
        helperPty.exit(0, null);
        await new Promise((r) => setTimeout(r, 30));

        const readAttempt = await parentClient.boardReadSession({
          scopeId,
          target: "helper-a",
        });
        assert.equal(readAttempt.status, "ok");
        if (readAttempt.status === "ok") {
          assert.notEqual(readAttempt.source, "native_transcript");
          assert.equal(
            readAttempt.lines.some((l) => l.includes("PROJECT_B_SECRET")),
            false,
            "Project B transcript content must NEVER leak to Project A member",
          );
        }
      } finally {
        parentClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live parent and child stay mutually visible across subdirectories and monorepo isolation", async () => {
  const dir = makeTempDir("repro-p1-1");
  const repoRoot = path.join(dir, "monorepo");
  const subDir = path.join(repoRoot, "packages", "sub");
  const wtDir = path.join(dir, "isolated-wt", "packages", "sub");
  mkdirSync(subDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });

  // Unit check: derivePtyWorkspaceRoot prefers requestedCwd over repoRoot for monorepo subdir isolation
  const { derivePtyWorkspaceRoot } = await import("../src/agent-board/index.js");
  assert.equal(
    derivePtyWorkspaceRoot({
      cwd: wtDir,
      metadata: {
        workspaceIsolation: {
          workspaceIsolationId: "ws_mono",
          mode: "share",
          requestedCwd: subDir,
          resolvedCwd: wtDir,
          repoRoot,
          provisionedAt: 1000,
          status: "active",
        },
      },
    }),
    realpathSync.native(subDir),
  );

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    coalesceMs: 5,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-p1-1";
      const scopeId = `ws:${wsId}`;

      // Parent in repoRoot spawns child in nested subdirectory repoRoot/packages/sub
      const parent = await root.launchSession({
        engine: "codex",
        cwd: repoRoot,
        metadata: { workspaceId: wsId, displayTitle: "ParentRoot", workspaceRoot: repoRoot },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "parent-root",
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const parentPty = fake.ptys[fake.ptys.length - 1]!;
      parentPty.emitOutput("PARENT_LIVE_OUTPUT\r\n");
      const parentToken = parentPty.env.NEXTING_MEMBER_TOKEN!;
      const parentClient = await ManagedPtyClient.connect({ dir, scopedToken: parentToken });

      const child = await parentClient.launchSession({
        engine: "codex",
        cwd: subDir,
        metadata: { displayTitle: "ChildSubdir" },
        ownership: { handle: "child-sub", accessProfile: "workspace_write" },
      });
      const childPty = fake.ptys[fake.ptys.length - 1]!;
      childPty.emitOutput("CHILD_SUBDIR_OUTPUT\r\n");
      const childToken = childPty.env.NEXTING_MEMBER_TOKEN!;
      const childClient = await ManagedPtyClient.connect({ dir, scopedToken: childToken });

      await new Promise((r) => setTimeout(r, 30));

      try {
        // Parent sees child in sessions + members + read_session even though child cwd is a subdir!
        const parentStatus = await parentClient.boardStatus({ scopeId });
        assert.ok(parentStatus.sessions!.some((s) => s.handle === "child-sub"));
        assert.ok(parentStatus.members.some((m) => m.handle === "child-sub"));
        const parentReadChild = await parentClient.boardReadSession({
          scopeId,
          title: "ChildSubdir",
        });
        assert.equal(parentReadChild.status, "ok");
        if (parentReadChild.status === "ok") {
          assert.equal(parentReadChild.source, "live_screen");
          assert.ok(parentReadChild.lines.some((l) => l.includes("CHILD_SUBDIR_OUTPUT")));
        }

        // Child sees parent in sessions + members + read_session even though parent cwd is ancestor dir!
        const childStatus = await childClient.boardStatus({ scopeId });
        assert.ok(childStatus.sessions!.some((s) => s.handle === "parent-root"));
        assert.ok(childStatus.members.some((m) => m.handle === "parent-root"));
        const childReadParent = await childClient.boardReadSession({
          scopeId,
          target: parent.summary.ptyId,
        });
        assert.equal(childReadParent.status, "ok");
        if (childReadParent.status === "ok") {
          assert.equal(childReadParent.source, "live_screen");
          assert.ok(childReadParent.lines.some((l) => l.includes("PARENT_LIVE_OUTPUT")));
        }
        assert.ok(child.summary.ptyId);
      } finally {
        parentClient.close();
        childClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("board.status scope header never leaks another project's title or projectRoot to non-root members", async () => {
  const dir = makeTempDir("repro-p1-2");
  const dirA = path.join(dir, "project-a");
  const dirB = path.join(dir, "secret-project-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-p1-2";
      const scopeId = `ws:${wsId}`;

      // Member A1 WITH workspaceName="project-a", and Member A2 WITHOUT workspaceName
      await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: {
          workspaceId: wsId,
          displayTitle: "A1",
          workspaceName: "project-a",
          workspaceRoot: dirA,
        },
        ownership: { rootWorkspaceId: wsId, handle: "a1" },
      });
      const a1Token = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;

      await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: {
          workspaceId: wsId,
          displayTitle: "A2",
          workspaceRoot: dirA,
        },
        ownership: { rootWorkspaceId: wsId, handle: "a2" },
      });
      const a2Token = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;

      // Later, Project B launches in the SAME ws:bench-p1-2 scope with workspaceName="secret-project-b"
      await root.launchSession({
        engine: "codex",
        cwd: dirB,
        metadata: {
          workspaceId: wsId,
          displayTitle: "B1",
          workspaceName: "secret-project-b",
          workspaceRoot: dirB,
        },
        ownership: { rootWorkspaceId: wsId, handle: "b1" },
      });

      const a1Client = await ManagedPtyClient.connect({ dir, scopedToken: a1Token });
      const a2Client = await ManagedPtyClient.connect({ dir, scopedToken: a2Token });

      try {
        // Root still sees latest persisted scope header ("secret-project-b")
        const rootStatus = await root.boardStatus({ scopeId });
        assert.equal(rootStatus.scope.title, "secret-project-b");

        // Member A1 sees its own project-a title and canonical dirA, NEVER secret-project-b!
        const stA1 = await a1Client.boardStatus({ scopeId });
        assert.equal(stA1.scope.title, "project-a");
        assert.equal(stA1.scope.projectRoot, realpathSync.native(dirA));
        assert.notEqual(stA1.scope.title, "secret-project-b");

        // Member A2 (no workspaceName of its own) inherits its visible same-workspaceRoot
        // sibling's "project-a" title (never "secret-project-b") and sees canonical dirA!
        const stA2 = await a2Client.boardStatus({ scopeId });
        assert.equal(stA2.scope.title, "project-a");
        assert.notEqual(stA2.scope.title, "secret-project-b");
        assert.equal(stA2.scope.projectRoot, realpathSync.native(dirA));
      } finally {
        a1Client.close();
        a2Client.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("member pty.launch_session & pty.spawn enforce monotonic cwd within workspaceRoot (subdir allowed, / and dirB denied)", async () => {
  const dir = makeTempDir("r2-repro-p0");
  const dirA = path.join(dir, "project-a");
  const dirASub = path.join(dirA, "packages", "sub");
  const dirB = path.join(dir, "project-b");
  mkdirSync(dirASub, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-r2-p0";

      // 1. read_only member with canSpawnHelpers: true in dirA
      await root.launchSession({
        engine: "codex",
        cwd: dirA,
        permissionMode: "read-only",
        metadata: { workspaceId: wsId, displayTitle: "RoParent", workspaceRoot: dirA },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "ro-parent",
          accessProfile: "read_only",
          canSpawnHelpers: true,
        },
      });
      const roToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const roClient = await ManagedPtyClient.connect({ dir, scopedToken: roToken });

      // 2. full member with canSpawnHelpers: true in dirA (allowed to call raw pty.spawn)
      await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: { workspaceId: wsId, displayTitle: "FullParent", workspaceRoot: dirA },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "full-parent",
          accessProfile: "full",
          canSpawnHelpers: true,
        },
      });
      const fullToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const fullClient = await ManagedPtyClient.connect({ dir, scopedToken: fullToken });

      try {
        // read_only member attempting launchSession outside dirA (/ and dirB) MUST fail closed!
        for (const badCwd of ["/", dirB]) {
          await assert.rejects(
            () =>
              roClient.launchSession({
                engine: "codex",
                cwd: badCwd,
                permissionMode: "read-only",
                ownership: { handle: "escape-ro" },
              }),
            (err: unknown) =>
              err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
            `Expected ownership_cross_workspace_denied for read_only launchSession cwd=${badCwd}`,
          );
        }

        // full member attempting raw pty.spawn outside dirA (/ and dirB) MUST fail closed!
        for (const badCwd of ["/", dirB]) {
          await assert.rejects(
            () =>
              fullClient.spawn({
                command: "/bin/sh",
                cwd: badCwd,
                metadata: { engine: "shell" },
                ownership: { handle: "escape-full", accessProfile: "full" },
              }),
            (err: unknown) =>
              err instanceof ManagedPtyError && err.code === "ownership_cross_workspace_denied",
            `Expected ownership_cross_workspace_denied for full spawn cwd=${badCwd}`,
          );
        }

        // Legitimate subdirectory spawns inside dirA/packages/sub MUST succeed!
        const roSub = await roClient.launchSession({
          engine: "codex",
          cwd: dirASub,
          permissionMode: "read-only",
          ownership: { handle: "ro-sub-ok" },
        });
        assert.equal(roSub.created, true);

        const fullSub = await fullClient.spawn({
          command: "/bin/sh",
          cwd: dirASub,
          metadata: { engine: "shell" },
          ownership: { handle: "full-sub-ok", accessProfile: "full" },
        });
        assert.equal(fullSub.state, "running");
      } finally {
        roClient.close();
        fullClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Project B launching first never tears secret-project-b scope.title onto Project A or its helper", async () => {
  const dir = makeTempDir("r2-repro-p1-tear");
  const dirA = path.join(dir, "project-a");
  const dirB = path.join(dir, "secret-project-b");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });

  const fake = createFakeSpawner();
  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-r2-tear";
      const scopeId = `ws:${wsId}`;

      // 1. Project B launches FIRST with workspaceName="secret-project-b"
      await root.launchSession({
        engine: "codex",
        cwd: dirB,
        metadata: {
          workspaceId: wsId,
          displayTitle: "B1",
          workspaceName: "secret-project-b",
          workspaceRoot: dirB,
        },
        ownership: { rootWorkspaceId: wsId, handle: "b1" },
      });
      assert.equal((await root.boardStatus({ scopeId })).scope.title, "secret-project-b");

      // 2. Project A launches SECOND WITHOUT workspaceName, then spawns helper-a
      await root.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: {
          workspaceId: wsId,
          displayTitle: "A1",
          workspaceRoot: dirA,
        },
        ownership: {
          rootWorkspaceId: wsId,
          handle: "a1",
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const a1Token = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const a1Client = await ManagedPtyClient.connect({ dir, scopedToken: a1Token });

      await a1Client.launchSession({
        engine: "codex",
        cwd: dirA,
        metadata: { displayTitle: "HelperA" },
        ownership: { handle: "helper-a", accessProfile: "workspace_write" },
      });
      const helperToken = fake.ptys[fake.ptys.length - 1]!.env.NEXTING_MEMBER_TOKEN!;
      const helperClient = await ManagedPtyClient.connect({ dir, scopedToken: helperToken });

      try {
        // Store must have cleared stale Project B title when projectRoot switched to dirA
        assert.equal((await root.boardStatus({ scopeId })).scope.title, undefined);

        // Neither Project A top-level session nor helper-a sees "secret-project-b"
        const stA1 = await a1Client.boardStatus({ scopeId });
        assert.equal(stA1.scope.title, undefined);
        assert.equal(stA1.scope.projectRoot, realpathSync.native(dirA));

        const stHelper = await helperClient.boardStatus({ scopeId });
        assert.equal(stHelper.scope.title, undefined);
        assert.equal(stHelper.scope.projectRoot, realpathSync.native(dirA));
      } finally {
        a1Client.close();
        helperClient.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("512 KiB boundary session-directory persists compactly in BoardStore and reloads cleanly across restart", async () => {
  const dir = makeTempDir("r2-repro-512k");
  const scopeId = "ws:bench-512k-boundary";
  const { AGENT_BOARD_LIMITS, measureSessionDirectoryPersistedBytes } = await import(
    "@nexting/managed-pty"
  );

  // Build entries whose compact persisted JSON lands in [495 KiB, 512 KiB]
  // (which previously blew up past 524 KiB under JSON.stringify(payload, null, 2)!)
  const entries: Array<{
    conversationId: string;
    engine: string;
    nativeSessionId: string;
    displayTitle: string;
    workspaceName: string;
    workspaceRoot: string;
    sidebarOrder: number;
    resumable: boolean;
  }> = [];
  for (let i = 0; i < AGENT_BOARD_LIMITS.maxSessionDirectoryEntries; i++) {
    const candidate = {
      conversationId: `nc-${String(i).padStart(4, "0")}-${"c".repeat(80)}`,
      engine: "codex",
      nativeSessionId: `${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`,
      displayTitle: `Title ${i} ${"t".repeat(160)}`,
      workspaceName: `Workspace ${"w".repeat(160)}`,
      workspaceRoot: `/workspace/${"r".repeat(600)}`,
      sidebarOrder: i,
      resumable: true,
    };
    if (
      measureSessionDirectoryPersistedBytes(scopeId, [...entries, candidate]) >
      AGENT_BOARD_LIMITS.maxSessionDirectoryBytes
    ) {
      break;
    }
    entries.push(candidate);
  }

  const compactBytes = measureSessionDirectoryPersistedBytes(scopeId, entries);
  assert.ok(
    compactBytes > 495 * 1024 && compactBytes <= AGENT_BOARD_LIMITS.maxSessionDirectoryBytes,
    `Expected compact size in (495 KiB, 512 KiB], got ${compactBytes}`,
  );
  // Confirm pretty-printing WOULD have exceeded 512 KiB
  const prettyBytes = Buffer.byteLength(
    `${JSON.stringify({ version: 1, scopeId, syncedAt: Date.now(), updatedAt: Date.now(), entries }, null, 2)}\n`,
    "utf8",
  );
  assert.ok(
    prettyBytes > AGENT_BOARD_LIMITS.maxSessionDirectoryBytes,
    `Expected pretty-printed bytes (${prettyBytes}) to exceed 512 KiB`,
  );

  const daemon1 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon1.start();
    const root1 = await ManagedPtyClient.connect({ dir, clientId: "root-1" });
    try {
      const synced = await root1.boardSyncSessionDirectory({ scopeId, entries });
      assert.equal(synced.count, entries.length);
    } finally {
      root1.close();
    }
  } finally {
    await daemon1.stop();
  }

  // Reload on fresh daemon restart and verify persisted file size <= 512 KiB and all entries loaded
  const scopeDir = path.join(
    dir,
    "boards",
    deriveBoardAccountHash(undefined),
    deriveBoardScopeDirName(scopeId),
  );
  const diskBytes = statSync(path.join(scopeDir, "session-directory.json")).size;
  assert.ok(diskBytes <= AGENT_BOARD_LIMITS.maxSessionDirectoryBytes);

  const daemon2 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon2.start();
    const root2 = await ManagedPtyClient.connect({ dir, clientId: "root-2" });
    try {
      const st = await root2.boardStatus({ scopeId });
      assert.equal(st.sessions!.length, entries.length);
    } finally {
      root2.close();
    }
  } finally {
    await daemon2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
