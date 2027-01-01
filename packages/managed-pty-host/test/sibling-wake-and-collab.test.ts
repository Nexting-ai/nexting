import { CliCreations } from "../src/cli-creation.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  MANAGED_PTY_CAPABILITIES,
  ManagedPtyError,
  type BoardWakeSessionResult,
} from "@nexting/managed-pty";
import type { PtyProcessExit, PtyProcessHandle, PtySpawner } from "@nexting/managed-pty/host";
import {
  MCP_TOOLS,
  resolveAgentEnvConfig,
  runAgentCli,
  serveMcpStdio,
} from "../src/agent-cli/index.js";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";
import type { ProcessCommandEntry, SessionOccupancyDeps } from "../src/session-occupancy.js";

function makeTempDir(label: string): string {
  const dir = path.join(tmpdir(), `wake-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class CapturingFakePty implements PtyProcessHandle {
  readonly pid: number;
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly writes: string[] = [];
  private dataCbs: Array<(d: string | Uint8Array) => void> = [];
  private exitCbs: Array<(e: PtyProcessExit) => void> = [];
  exited = false;

  constructor(
    pid: number,
    command: string,
    args: string[],
    cwd: string,
    envOverrides?: Record<string, string>,
  ) {
    this.pid = pid;
    this.command = command;
    this.args = [...args];
    this.cwd = cwd;
    this.env = { ...(envOverrides ?? {}) };
  }

  onData(cb: (data: string | Uint8Array) => void): void {
    this.dataCbs.push(cb);
  }
  onExit(cb: (exit: PtyProcessExit) => void): void {
    this.exitCbs.push(cb);
  }
  write(data: string | Uint8Array): void {
    if (this.exited) return;
    const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
    this.writes.push(text);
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

function createCapturingSpawner(opts?: { failNext?: boolean }) {
  let nextPid = 61000;
  let failNext = opts?.failNext ?? false;
  const ptys: CapturingFakePty[] = [];
  const spawner: PtySpawner = (spawnOpts) => {
    if (failNext) {
      failNext = false;
      throw new Error("Simulated PTY spawn failure");
    }
    const pty = new CapturingFakePty(
      ++nextPid,
      spawnOpts.command,
      spawnOpts.args,
      spawnOpts.cwd,
      spawnOpts.envOverrides,
    );
    ptys.push(pty);
    // Emit initial prompt output quickly so ManagedPtyManager's sendPrompt ready gate settles fast.
    // Report idle like an engine with status hooks: siblings may not type into an unknown state.
    setImmediate(() => pty.emitOutput("\x1b]7501;state=idle\x1b\\ready> "));
    return pty;
  };
  return {
    spawner,
    ptys,
    setFailNext(v: boolean) {
      failNext = v;
    },
  };
}

function idleOccupancyDeps(overrides?: Partial<SessionOccupancyDeps>): SessionOccupancyDeps {
  return {
    isAlive: () => true,
    loadClaudeSessions: () => [],
    listProcesses: () => [],
    listCodexOpenFiles: () => [],
    probeCodexDaemonThread: () => "not_found",
    ...overrides,
  };
}

async function waitForWrites(pty: CapturingFakePty, pattern: RegExp, timeoutMs = 2000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const joined = pty.writes.join("");
    if (pattern.test(joined)) return joined;
    await wait(15);
  }
  throw new Error(`Timed out waiting for PTY writes matching ${pattern}; got: ${pty.writes.join("")}`);
}

async function waitForIdleReport(daemon: ManagedPtyDaemon, ptyId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (daemon.manager.inspect(ptyId).metadata.oscStatus?.state === "idle") return;
    await wait(10);
  }
  throw new Error(`${ptyId} never reported idle`);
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

test("1. Top-level sibling wakes parked_retired & parked_historical sessions: reuses canonical handle, keeps old token permanently revoked, preserves top_level_user identity & metadata, flushes pendingWakeSeq & delivers prompt", async () => {
  const dir = makeTempDir("wake-paused");
  const wsDir = path.join(dir, "nexting-e2e-ws");
  mkdirSync(wsDir, { recursive: true });
  const wsCanonical = realpathSync.native(wsDir);
  const fake = createCapturingSpawner();

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps: idleOccupancyDeps(),
    agentScriptPath: "/opt/nexting/nexting-agent.mjs",
    injectCodexMcp: true,
    supportsCodexNoDaemon: () => true,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
  });

  try {
    const desc = await daemon.start();
    assert.ok(desc.capabilities?.includes("session_sibling_wake"));
    assert.ok(MANAGED_PTY_CAPABILITIES.includes("session_sibling_wake"));

    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-wake-1";
      const scopeId = `ws:${wsId}`;
      const piNativeId = "01a2c107-d645-7079-a096-69c6d11098f4";
      const codex4NativeId = "11111111-1111-4111-8111-111111111111";
      new CliCreations(dir).created("pi", piNativeId);

      // Spawn sibling "1" (live Codex)
      const s1 = await root.launchSession({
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
        ownership: {
          handle: "codex-1",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      const token1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;
      assert.match(token1, /^[a-f0-9]{64}$/);

      // Spawn sibling "3" (Pi) and then retire it cleanly -> parked_retired
      const s3 = await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: piNativeId,
        metadata: {
          label: "3",
          displayTitle: "3",
          conversationId: "nc-3",
          workspaceName: "nexting-e2e-ws",
          workspaceRoot: wsDir,
          sidebarOrder: 2,
          workspaceId: wsId,
        },
        ownership: {
          handle: "pi-3",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      const pty3Initial = fake.ptys[1]!;
      const oldToken3 = pty3Initial.env.NEXTING_MEMBER_TOKEN!;
      assert.match(oldToken3, /^[a-f0-9]{64}$/);

      // Retire "3" cleanly (non-explicit exit -> parked_retired)
      pty3Initial.exit(0, null);
      await wait(40);

      // Verify oldToken3 is revoked and normal launch_session STILL rejects retired handle "pi-3"
      assert.equal(daemon.ownershipAuth.authenticateScopedToken(oldToken3).status, "revoked");
      await assert.rejects(
        () =>
          root.launchSession({
            engine: "pi",
            cwd: wsDir,
            metadata: { workspaceId: wsId },
            ownership: { handle: "pi-3", rootWorkspaceId: wsId },
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_retired",
      );

      // Queue a pre-existing board message for parked "pi-3" -> sets pendingWakeSeq
      const queuedPost = await root.boardPost({
        scopeId,
        author: { handle: "next" },
        to: ["pi-3"],
        kind: "brief",
        summary: "Queued message while pi-3 was parked",
      });
      const stParked = await root.boardStatus({ scopeId });
      const m3Parked = stParked.members.find((m) => m.handle === "pi-3")!;
      assert.equal(m3Parked.state, "parked_retired");
      assert.equal(m3Parked.pendingWakeSeq, queuedPost.event.seq);

      // Also sync a parked_historical directory-only session "4"
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-1",
            engine: "codex",
            ptyId: s1.summary.ptyId,
            displayTitle: "1",
            sidebarOrder: 0,
            workspaceName: "nexting-e2e-ws",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
          },
          {
            conversationId: "nc-3",
            engine: "pi",
            nativeSessionId: piNativeId,
            ptyId: s3.summary.ptyId,
            displayTitle: "3",
            sidebarOrder: 2,
            workspaceName: "nexting-e2e-ws",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-4",
            engine: "codex",
            nativeSessionId: codex4NativeId,
            displayTitle: "4",
            sidebarOrder: 3,
            workspaceName: "nexting-e2e-ws",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      // Connect as sibling "1"
      const client1 = await ManagedPtyClient.connect({
        dir,
        scopedToken: token1,
        clientId: "sibling-1",
      });

      try {
        // A. Sibling "1" wakes parked_retired "3" without a new prompt -> flushes pre-existing pendingWakeSeq!
        const wake3 = await client1.boardWakeSession({
          scopeId,
          title: "3",
        });
        assert.equal(wake3.status, "woken");
        assert.equal(wake3.handle, "pi-3", "canonical handle must be reused");
        assert.notEqual(wake3.ptyId, s3.summary.ptyId, "new PTY ID must be allocated");
        assert.equal(wake3.delivered, false);
        assert.equal(wake3.target.displayTitle, "3");
        assert.equal(wake3.target.sidebarOrder, 2);
        assert.equal(wake3.target.workspaceRoot, wsCanonical);
        assert.equal(wake3.target.sessionKind, "top_level_user");
        assert.equal(wake3.target.ownerHandle, undefined);
        assert.equal(wake3.target.state, "idle_alive");

        const wokenPty3 = fake.ptys[2]!;
        const newToken3 = wokenPty3.env.NEXTING_MEMBER_TOKEN!;
        assert.match(newToken3, /^[a-f0-9]{64}$/);
        assert.notEqual(newToken3, oldToken3, "must mint a brand-new token");
        assert.equal(wokenPty3.env.NEXTING_MEMBER_HANDLE, "pi-3");
        assert.equal(wokenPty3.env.NEXTING_MANAGED_PTY_ID, wake3.ptyId);

        // HARD INVARIANT: oldToken3 remains PERMANENTLY revoked!
        assert.equal(daemon.ownershipAuth.authenticateScopedToken(oldToken3).status, "revoked");
        await assert.rejects(
          () =>
            ManagedPtyClient.connect({
              dir,
              scopedToken: oldToken3,
              clientId: "old-token-replay",
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "auth_token_revoked",
        );

        // New token authenticates cleanly with top_level_user peer identity (NOT demoted to sub-agent!)
        const rec3 = daemon.ownershipAuth.getRecord(wake3.ptyId)!;
        assert.equal(rec3.ownerPtyId, undefined);
        assert.equal(rec3.ownerHandle, undefined);
        assert.equal(rec3.canSpawnHelpers, false);
        assert.equal(rec3.accessProfile, "workspace_write");
        assert.equal(daemon.ownershipAuth.isDescendant(wake3.ptyId, s1.summary.ptyId), false);

        // Pre-existing queued board message was delivered via doorbell into wokenPty3!
        const delivered3 = await waitForWrites(wokenPty3, /Queued message while pi-3 was parked/);
        assert.match(delivered3, new RegExp(`seq=#${queuedPost.event.seq}`));

        // Directory visibility alone must never launch a second writer.
        const external = await client1.boardWakeSession({ scopeId, title: "4", prompt: "no takeover" });
        assert.equal(external.status, "blocked");
        assert.equal(external.reason, "not_resumable");
        assert.equal(fake.ptys.length, 3);
        // A previously created CLI may be woken under the existing board policy.
        new CliCreations(dir).created("codex", codex4NativeId);
        const wake4 = await client1.boardWakeSession({
          scopeId,
          title: "4",
          prompt: "Inspect parser edge cases",
          kind: "brief",
          refs: [`#${queuedPost.event.seq}`],
          idempotencyKey: "wake-4-brief",
        });
        assert.equal(wake4.status, "woken");
        assert.match(wake4.handle, /^codex-[a-f0-9]+$/);
        // Typed once Codex reports idle. Until then it may be asking something, and the result says so.
        if (!wake4.delivered) assert.match(wake4.note ?? "", /waits on the board/);
        assert.ok(typeof wake4.seq === "number" && wake4.seq > queuedPost.event.seq);
        assert.equal(wake4.target.displayTitle, "4");
        assert.equal(wake4.target.sidebarOrder, 3);
        assert.equal(wake4.target.sessionKind, "top_level_user");
        assert.equal(wake4.target.state, "idle_alive");

        const wokenPty4 = fake.ptys[3]!;
        const token4 = wokenPty4.env.NEXTING_MEMBER_TOKEN!;
        assert.match(token4, /^[a-f0-9]{64}$/);
        // Verify resumed Codex received resume subcommand + --no-daemon + MCP injection
        const joinedArgs4 = wokenPty4.args.join(" ");
        assert.match(joinedArgs4, new RegExp(`resume ${codex4NativeId}`));
        assert.match(joinedArgs4, /--no-daemon/);
        assert.match(joinedArgs4, /mcp_servers\.nexting_agent\.command=/);

        // Verify prompt doorbell delivered to woken "4"
        const delivered4 = await waitForWrites(wokenPty4, /Inspect parser edge cases/);
        assert.match(delivered4, new RegExp(`seq=#${wake4.seq}`));

        // Verify woken "4" can post back directly to sibling "1" under workspace visibility hub_and_spoke
        const client4 = await ManagedPtyClient.connect({
          dir,
          scopedToken: token4,
          clientId: "sibling-4",
        });
        try {
          const reply4 = await client4.boardPost({
            scopeId,
            author: { handle: wake4.handle },
            to: ["codex-1"],
            kind: "done",
            summary: "Parser edge cases verified",
            refs: [`#${wake4.seq}`],
          });
          assert.equal(reply4.event.author.handle, wake4.handle);
        } finally {
          client4.close();
        }
      } finally {
        client1.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Already-running sibling reuse, human_intervened block, reuseIfRunning=false, and workspace visibility board.post routing boundaries", async () => {
  const dir = makeTempDir("already-running");
  const wsA = path.join(dir, "ws-a");
  const wsB = path.join(dir, "ws-b");
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  const fake = createCapturingSpawner();

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps: idleOccupancyDeps(),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-running";
      const scopeId = `ws:${wsId}`;

      const s1 = await root.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsA, sidebarOrder: 0 },
        ownership: {
          handle: "codex-1",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      const s2 = await root.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { workspaceId: wsId, displayTitle: "2", workspaceRoot: wsA, sidebarOrder: 1 },
        ownership: {
          handle: "codex-2",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      const pty2 = fake.ptys[1]!;

      const sRo = await root.launchSession({
        engine: "codex",
        cwd: wsA,
        permissionMode: "read-only",
        metadata: { workspaceId: wsId, displayTitle: "RO", workspaceRoot: wsA, sidebarOrder: 2 },
        ownership: {
          handle: "codex-ro",
          rootWorkspaceId: wsId,
          accessProfile: "read_only",
          canSpawnHelpers: false,
        },
      });
      const tokRo = fake.ptys[2]!.env.NEXTING_MEMBER_TOKEN!;
      assert.ok(sRo.summary.ptyId);

      const sOtherWs = await root.launchSession({
        engine: "codex",
        cwd: wsB,
        metadata: { workspaceId: wsId, displayTitle: "Other", workspaceRoot: wsB, sidebarOrder: 3 },
        ownership: {
          handle: "codex-other",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      assert.ok(sOtherWs.summary.ptyId);

      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      const cRo = await ManagedPtyClient.connect({ dir, scopedToken: tokRo, clientId: "cRo" });

      // Spawn a sub-agent under "1"
      const sub = await c1.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { label: "Sub1" },
        ownership: { handle: "sub-1", accessProfile: "workspace_write", canSpawnHelpers: false },
      });
      const tokSub = fake.ptys[4]!.env.NEXTING_MEMBER_TOKEN!;
      const cSub = await ManagedPtyClient.connect({ dir, scopedToken: tokSub, clientId: "cSub" });
      assert.ok(sub.summary.ptyId);

      try {
        // 1. Send prompt to already-running sibling "2" -> reuses PTY and delivers doorbell!
        await waitForIdleReport(daemon, s2.summary.ptyId);
        const res1 = await c1.boardWakeSession({
          scopeId,
          title: "2",
          prompt: "Check build output",
        });
        assert.equal(res1.status, "already_running");
        assert.equal(res1.ptyId, s2.summary.ptyId);
        assert.equal(res1.handle, "codex-2");
        assert.equal(res1.delivered, true);
        assert.ok(typeof res1.seq === "number");
        await waitForWrites(pty2, /Check build output[\s\S]*\r/);

        // 2. reuseIfRunning: false rejects already-running target
        await assert.rejects(
          () => c1.boardWakeSession({ scopeId, title: "2", reuseIfRunning: false }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "session_already_running",
        );

        // 3. Human intervenes on "2" -> sending prompt returns blocked: human_intervened without posting/injecting
        await daemon.board.recordHumanIntervened({
          scopeId,
          ptyId: s2.summary.ptyId,
          summary: "User typing directly into 2",
        });
        const writesBeforeHi = pty2.writes.length;
        const hiRes = await c1.boardWakeSession({
          scopeId,
          title: "2",
          prompt: "Do not hijack human input",
        });
        assert.equal(hiRes.status, "blocked");
        assert.equal(hiRes.reason, "human_intervened");
        assert.equal(pty2.writes.length, writesBeforeHi, "must not inject into human-intervened PTY");

        // No-prompt status check on human_intervened running session still reports already_running/delivered=false
        const hiNoPrompt = await c1.boardWakeSession({ scopeId, title: "2" });
        assert.equal(hiNoPrompt.status, "already_running");
        assert.equal(hiNoPrompt.delivered, false);

        // Once "2" transitions to idle, human_intervened clears and send succeeds again
        await daemon.board.onPtyStateChanged({
          scopeId,
          ptyId: s2.summary.ptyId,
          oscState: "idle",
        });
        const afterIdle = await c1.boardWakeSession({
          scopeId,
          title: "2",
          prompt: "Human finished, resume review",
        });
        assert.equal(afterIdle.status, "already_running");
        assert.equal(afterIdle.delivered, true);

        // 4. Direct board.post under default hub_and_spoke:
        //    - same-workspaceRoot top-level sibling -> ALLOWED
        const peerPost = await c1.boardPost({
          scopeId,
          author: { handle: "codex-1" },
          to: ["codex-2"],
          kind: "msg",
          summary: "Direct sibling post under workspace visibility",
        });
        assert.equal(peerPost.event.author.handle, "codex-1");

        //    - sub-agent -> top-level sibling -> DENIED
        await assert.rejects(
          () =>
            cSub.boardPost({
              scopeId,
              author: { handle: "sub-1" },
              to: ["codex-2"],
              kind: "msg",
              summary: "Sub-agent attempting sibling post",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );

        //    - read_only top-level -> peer sibling -> DENIED (while posting to hub "next" SUCCEEDS)
        await assert.rejects(
          () =>
            cRo.boardPost({
              scopeId,
              author: { handle: "codex-ro" },
              to: ["codex-2"],
              kind: "msg",
              summary: "Read-only attempting sibling post",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );
        const roToHub = await cRo.boardPost({
          scopeId,
          author: { handle: "codex-ro" },
          to: ["next"],
          kind: "done",
          summary: "Read-only reporting to hub",
        });
        assert.equal(roToHub.event.author.handle, "codex-ro");

        //    - cross-workspaceRoot top-level sibling -> DENIED
        await assert.rejects(
          () =>
            c1.boardPost({
              scopeId,
              author: { handle: "codex-1" },
              to: ["codex-other"],
              kind: "msg",
              summary: "Cross-workspaceRoot post attempt",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );
        assert.ok(s1.summary.ptyId);
      } finally {
        c1.close();
        cRo.close();
        cSub.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("3. Strict workspace visibility denials: read_only, sub-agents, cross-workspaceRoot not_found, workspace_write->full denial, full->workspace_write monotonic cap, self invalid_target", async () => {
  const dir = makeTempDir("scheme3-denials");
  new CliCreations(dir).created("pi", "pi-grandchild-1");
  new CliCreations(dir).created("pi", "pi-ww-target-1");
  const wsA = path.join(dir, "ws-a");
  const wsB = path.join(dir, "ws-b");
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  const fake = createCapturingSpawner();

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps: idleOccupancyDeps(),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-sec";
      const scopeId = `ws:${wsId}`;

      // Top-level workspace_write "1" (canSpawnHelpers: true)
      await root.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsA },
        ownership: {
          handle: "codex-1",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: true,
        },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      // Top-level read_only "RO"
      await root.launchSession({
        engine: "codex",
        cwd: wsA,
        permissionMode: "read-only",
        metadata: { workspaceId: wsId, displayTitle: "RO", workspaceRoot: wsA },
        ownership: {
          handle: "codex-ro",
          rootWorkspaceId: wsId,
          accessProfile: "read_only",
          canSpawnHelpers: false,
        },
      });
      const tokRo = fake.ptys[1]!.env.NEXTING_MEMBER_TOKEN!;

      // Top-level full "FullTarget" (paused)
      await root.launchSession({
        engine: "pi",
        cwd: wsA,
        nativeSessionId: "pi-full-target-1",
        metadata: { workspaceId: wsId, displayTitle: "FullTarget", workspaceRoot: wsA },
        ownership: {
          handle: "pi-full",
          rootWorkspaceId: wsId,
          accessProfile: "full",
          canSpawnHelpers: false,
        },
      });
      fake.ptys[2]!.exit(0, null);
      await wait(30);

      // Top-level full caller "FullCaller"
      await root.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { workspaceId: wsId, displayTitle: "FullCaller", workspaceRoot: wsA },
        ownership: {
          handle: "codex-full",
          rootWorkspaceId: wsId,
          accessProfile: "full",
          canSpawnHelpers: false,
        },
      });
      const tokFullCaller = fake.ptys[3]!.env.NEXTING_MEMBER_TOKEN!;

      // Top-level workspace_write "PausedWW" (paused)
      await root.launchSession({
        engine: "pi",
        cwd: wsA,
        nativeSessionId: "pi-ww-target-1",
        metadata: { workspaceId: wsId, displayTitle: "PausedWW", workspaceRoot: wsA },
        ownership: {
          handle: "pi-ww",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      fake.ptys[4]!.exit(0, null);
      await wait(30);

      // Cross-workspaceRoot target "OtherRepo"
      await root.launchSession({
        engine: "pi",
        cwd: wsB,
        nativeSessionId: "pi-other-repo-1",
        metadata: { workspaceId: wsId, displayTitle: "OtherRepo", workspaceRoot: wsB },
        ownership: {
          handle: "pi-other",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
          canSpawnHelpers: false,
        },
      });
      fake.ptys[5]!.exit(0, null);
      await wait(30);

      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      const cRo = await ManagedPtyClient.connect({ dir, scopedToken: tokRo, clientId: "cRo" });
      const cFull = await ManagedPtyClient.connect({
        dir,
        scopedToken: tokFullCaller,
        clientId: "cFull",
      });

      // Spawn sub-agents under "1": read_only sub-agent, normal sub-agent, and helper-capable sub-agent
      await c1.launchSession({
        engine: "codex",
        cwd: wsA,
        permissionMode: "read-only",
        metadata: { label: "SubRO" },
        ownership: { handle: "sub-ro", accessProfile: "read_only", canSpawnHelpers: false },
      });
      const tokSubRo = fake.ptys[6]!.env.NEXTING_MEMBER_TOKEN!;

      await c1.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { label: "SubBasic" },
        ownership: { handle: "sub-basic", accessProfile: "workspace_write", canSpawnHelpers: false },
      });
      const tokSubBasic = fake.ptys[7]!.env.NEXTING_MEMBER_TOKEN!;

      await c1.launchSession({
        engine: "codex",
        cwd: wsA,
        metadata: { label: "SubLead" },
        ownership: { handle: "sub-lead", accessProfile: "workspace_write", canSpawnHelpers: true },
      });
      const tokSubLead = fake.ptys[8]!.env.NEXTING_MEMBER_TOKEN!;

      const cSubRo = await ManagedPtyClient.connect({ dir, scopedToken: tokSubRo, clientId: "cSubRo" });
      const cSubBasic = await ManagedPtyClient.connect({
        dir,
        scopedToken: tokSubBasic,
        clientId: "cSubBasic",
      });
      const cSubLead = await ManagedPtyClient.connect({
        dir,
        scopedToken: tokSubLead,
        clientId: "cSubLead",
      });

      // SubLead spawns a grandchild and retires it -> SubLead CAN wake its own descendant!
      await cSubLead.launchSession({
        engine: "pi",
        cwd: wsA,
        nativeSessionId: "pi-grandchild-1",
        metadata: { label: "GrandChild" },
        ownership: { handle: "grand-child", accessProfile: "workspace_write", canSpawnHelpers: false },
      });
      fake.ptys[9]!.exit(0, null);
      await wait(30);

      try {
        // 1. read_only (top-level AND sub-agent) strictly denied
        await assert.rejects(
          () => cRo.boardWakeSession({ scopeId, title: "PausedWW" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await assert.rejects(
          () => cSubRo.boardWakeSession({ scopeId, title: "1" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );

        // 2. Basic sub-agent denied waking/messaging top-level sibling OR parent
        await assert.rejects(
          () => cSubBasic.boardWakeSession({ scopeId, title: "PausedWW" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await assert.rejects(
          () => cSubBasic.boardWakeSession({ scopeId, title: "1", prompt: "hi parent" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );

        // 3. Helper-capable sub-agent denied waking direct parent ("1") -> ownership_permission_denied,
        //    gets not_found for unrelated sibling ("PausedWW"), and CAN wake own descendant ("GrandChild")!
        await assert.rejects(
          () => cSubLead.boardWakeSession({ scopeId, title: "1" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        const subLeadUnrelated = await cSubLead.boardWakeSession({ scopeId, title: "PausedWW" });
        assert.equal(subLeadUnrelated.status, "not_found");

        const wokenGrandchild = await cSubLead.boardWakeSession({
          scopeId,
          title: "GrandChild",
          prompt: "Finish grandchild check",
        });
        assert.equal(wokenGrandchild.status, "woken");
        assert.equal(wokenGrandchild.handle, "grand-child");
        assert.equal(wokenGrandchild.target.sessionKind, "subagent");
        assert.equal(wokenGrandchild.target.ownerHandle, "sub-lead");

        // 4. Cross-workspaceRoot target returns not_found (zero existence leakage)
        const crossRes = await c1.boardWakeSession({ scopeId, title: "OtherRepo" });
        assert.equal(crossRes.status, "not_found");

        // 5. workspace_write top-level CANNOT wake a full target (ownership_permission_denied)
        await assert.rejects(
          () => c1.boardWakeSession({ scopeId, title: "FullTarget" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await assert.rejects(
          () =>
            c1.boardPost({
              scopeId,
              author: { handle: "codex-1" },
              to: ["pi-full"],
              kind: "msg",
              summary: "Privilege escalation via board.post",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );

        // 6. full caller waking workspace_write target caps monotonically at workspace_write (no escalation!)
        const wakeWW = await cFull.boardWakeSession({ scopeId, title: "PausedWW" });
        assert.equal(wakeWW.status, "woken");
        assert.equal(wakeWW.handle, "pi-ww");
        assert.equal(daemon.ownershipAuth.getRecord(wakeWW.ptyId)?.accessProfile, "workspace_write");
        assert.equal(daemon.ownershipAuth.getRecord(wakeWW.ptyId)?.ownerPtyId, undefined);

        // 7. Waking self is rejected with invalid_target
        await assert.rejects(
          () => c1.boardWakeSession({ scopeId, title: "1" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_target",
        );
        await assert.rejects(
          () => c1.boardWakeSession({ scopeId, target: "codex-1" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_target",
        );
      } finally {
        c1.close();
        cRo.close();
        cFull.close();
        cSubRo.close();
        cSubBasic.close();
        cSubLead.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("4. Fail-closed safety: ambiguous titles, external_occupied / dual_conflict / occupancy_probe_failed, shell / missing nativeSessionId, and rollback preserves retired handle", async () => {
  const dir = makeTempDir("fail-closed");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createCapturingSpawner();

  let probeMode: "idle" | "external" | "dual" | "fail" = "idle";
  const extSessionId = "pi-ext-occupied-1";
  const dualSessionId = "pi-dual-conflict-1";
  const failProbeSessionId = "pi-probe-fail-1";
  const rollbackSessionId = "pi-rollback-1";
  new CliCreations(dir).created("pi", rollbackSessionId);

  const occupancyDeps = idleOccupancyDeps({
    listProcesses: (): ProcessCommandEntry[] => {
      if (probeMode === "fail") {
        // Hidden target cmdline triggers real `win32_elevated_target_cmdline_hidden` probe-failure note.
        return [{ pid: 99004, ppid: 1, name: "pi", command: "pi", commandLineHidden: true }];
      }
      if (probeMode === "external") {
        return [{ pid: 99001, ppid: 1, command: `pi --session ${extSessionId}` }];
      }
      if (probeMode === "dual") {
        return [
          { pid: 99002, ppid: 1, command: `pi --session ${dualSessionId}` },
          { pid: 99003, ppid: 1, command: `pi --session ${dualSessionId}` },
        ];
      }
      return [];
    },
  });

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-failclosed";
      const scopeId = `ws:${wsId}`;

      // Live caller "1"
      await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsDir },
        ownership: { handle: "codex-1", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      // Spawn a shell session and exit it -> unsupported_engine
      await root.spawn({
        command: "/bin/sh",
        cwd: wsDir,
        metadata: { engine: "shell", workspaceId: wsId, displayTitle: "MyShell", workspaceRoot: wsDir },
        ownership: { handle: "shell-1", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[1]!.exit(0, null);
      await wait(20);

      // Spawn a pi session WITHOUT nativeSessionId and exit it -> not_resumable
      await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        metadata: { workspaceId: wsId, displayTitle: "NoNativeId", workspaceRoot: wsDir },
        ownership: { handle: "pi-nonative", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[2]!.exit(0, null);
      await wait(20);

      // Spawn a pi session for rollback test and exit it
      await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: rollbackSessionId,
        metadata: { workspaceId: wsId, displayTitle: "RollbackMe", workspaceRoot: wsDir },
        ownership: { handle: "pi-rollback", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[3]!.exit(0, null);
      await wait(20);

      // Seed directory entries for ambiguous, fuzzy, external, dual, probe_fail
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-dup-a",
            engine: "pi",
            nativeSessionId: "pi-dup-a",
            displayTitle: "DupTitle",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-dup-b",
            engine: "codex",
            nativeSessionId: "22222222-2222-4222-8222-222222222222",
            displayTitle: "DupTitle",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-fuzzy",
            engine: "pi",
            nativeSessionId: "pi-fuzzy-1",
            displayTitle: "build-frontend",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-ext",
            engine: "pi",
            nativeSessionId: extSessionId,
            displayTitle: "ExtHeld",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-dual",
            engine: "pi",
            nativeSessionId: dualSessionId,
            displayTitle: "DualHeld",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-pfail",
            engine: "pi",
            nativeSessionId: failProbeSessionId,
            displayTitle: "ProbeFail",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      try {
        const spawnsBefore = fake.ptys.length;

        // Duplicate exact title -> ambiguous(multiple_matches), zero spawn
        const dupRes = await c1.boardWakeSession({ scopeId, title: "DupTitle" });
        assert.equal(dupRes.status, "ambiguous");
        assert.equal(dupRes.reason, "multiple_matches");
        assert.equal(dupRes.candidates.length, 2);

        // Fuzzy-only title -> ambiguous(fuzzy_only), zero spawn
        const fuzzyRes = await c1.boardWakeSession({ scopeId, title: "build" });
        assert.equal(fuzzyRes.status, "ambiguous");
        assert.equal(fuzzyRes.reason, "fuzzy_only");
        assert.equal(fuzzyRes.candidates.length, 1);

        // External occupied -> blocked(external_occupied), zero spawn
        probeMode = "external";
        const extRes = await c1.boardWakeSession({ scopeId, title: "ExtHeld" });
        assert.equal(extRes.status, "blocked");
        assert.equal(extRes.reason, "external_occupied");

        // Dual conflict -> blocked(dual_conflict), zero spawn
        probeMode = "dual";
        const dualRes = await c1.boardWakeSession({ scopeId, title: "DualHeld" });
        assert.equal(dualRes.status, "blocked");
        assert.equal(dualRes.reason, "dual_conflict");

        // Occupancy probe failure -> blocked(occupancy_probe_failed), zero spawn
        probeMode = "fail";
        const pfRes = await c1.boardWakeSession({ scopeId, title: "ProbeFail" });
        assert.equal(pfRes.status, "blocked");
        assert.equal(pfRes.reason, "occupancy_probe_failed");

        // Shell engine -> blocked(unsupported_engine), zero spawn
        probeMode = "idle";
        const shellRes = await c1.boardWakeSession({ scopeId, title: "MyShell" });
        assert.equal(shellRes.status, "blocked");
        assert.equal(shellRes.reason, "unsupported_engine");

        // Missing nativeSessionId -> blocked(not_resumable), zero spawn
        const noNativeRes = await c1.boardWakeSession({ scopeId, title: "NoNativeId" });
        assert.equal(noNativeRes.status, "blocked");
        assert.equal(noNativeRes.reason, "not_resumable");

        assert.equal(fake.ptys.length, spawnsBefore, "no blocked/ambiguous path may spawn a PTY");

        // Rollback check: if manager.spawn throws during wake of retired handle "pi-rollback",
        // the handle MUST be restored to retiredHandles so normal pty.launch_session still rejects it!
        fake.setFailNext(true);
        await assert.rejects(
          () => c1.boardWakeSession({ scopeId, title: "RollbackMe" }),
          /Simulated PTY spawn failure/,
        );
        await assert.rejects(
          () =>
            root.launchSession({
              engine: "pi",
              cwd: wsDir,
              metadata: { workspaceId: wsId },
              ownership: { handle: "pi-rollback", rootWorkspaceId: wsId },
            }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_handle_retired",
        );
      } finally {
        c1.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("5. End-to-end CLI (wake / send) and stdio MCP (nexting_wake / nexting_send) with scoped member auth", async () => {
  const dir = makeTempDir("cli-mcp-wake");
  new CliCreations(dir).created("pi", "pi-cli-target-3");
  new CliCreations(dir).created("pi", "pi-mcp-target-4");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createCapturingSpawner();

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps: idleOccupancyDeps(),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-cli-wake";
      const scopeId = `ws:${wsId}`;

      const s1 = await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsDir, sidebarOrder: 0 },
        ownership: { handle: "codex-1", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: "pi-cli-target-3",
        metadata: { workspaceId: wsId, displayTitle: "3", workspaceRoot: wsDir, sidebarOrder: 1 },
        ownership: { handle: "pi-3", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[1]!.exit(0, null);
      await wait(30);

      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-mcp-4",
            engine: "pi",
            nativeSessionId: "pi-mcp-target-4",
            displayTitle: "4",
            workspaceRoot: wsDir,
            sidebarOrder: 2,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      const memberEnv: NodeJS.ProcessEnv = {
        NEXTING_MANAGED_PTY_DIR: dir,
        NEXTING_MEMBER_TOKEN: tok1,
        NEXTING_MANAGED_PTY_ID: s1.summary.ptyId,
        NEXTING_WORKSPACE_ID: wsId,
        NEXTING_MEMBER_HANDLE: "codex-1",
      };

      // 1. CLI `wake --title 3 --json` wakes parked_retired "3"
      const cliWake = await runCliCapture(["wake", "--title", "3", "--json"], memberEnv);
      assert.equal(cliWake.code, 0, cliWake.stderr);
      const wakeData = JSON.parse(cliWake.stdout) as BoardWakeSessionResult;
      assert.equal(wakeData.status, "woken");
      assert.equal(wakeData.handle, "pi-3");
      assert.equal(wakeData.delivered, false);

      // 2. CLI `wake --title 3` (human-readable) reports Already running
      const cliWakeText = await runCliCapture(["wake", "--title", "3"], memberEnv);
      assert.equal(cliWakeText.code, 0, cliWakeText.stderr);
      assert.match(cliWakeText.stdout, /^Already running: pty=pty_/);
      assert.match(cliWakeText.stdout, /handle=pi-3/);

      // 3. CLI `send --title 3 --prompt ... --kind brief --refs #1 --idempotency-key cli-k1 --json`
      const cliSend = await runCliCapture(
        [
          "send",
          "--title",
          "3",
          "--prompt",
          "Run lint checks",
          "--kind",
          "brief",
          "--refs",
          "#1",
          "--idempotency-key",
          "cli-k1",
          "--json",
        ],
        memberEnv,
      );
      assert.equal(cliSend.code, 0, cliSend.stderr);
      const sendData = JSON.parse(cliSend.stdout) as BoardWakeSessionResult;
      assert.equal(sendData.status, "already_running");
      assert.equal(sendData.delivered, true);
      assert.ok(typeof sendData.seq === "number");
      await waitForWrites(fake.ptys[2]!, /Run lint checks/);

      // 4. CLI `send` without `--prompt` fails cleanly with missing_args
      const cliSendNoPrompt = await runCliCapture(["send", "--title", "3", "--json"], memberEnv);
      assert.equal(cliSendNoPrompt.code, 1);
      assert.match(cliSendNoPrompt.stderr, /missing_args/);

      // 5. Stdio MCP: tools/list has 11 tools including nexting_wake & nexting_send,
      //    nexting_wake wakes "4", nexting_send delivers prompt to "4"
      assert.equal(MCP_TOOLS.length, 11);
      assert.ok(MCP_TOOLS.some((t) => t.name === "nexting_wake"));
      assert.ok(MCP_TOOLS.some((t) => t.name === "nexting_send"));

      const envConfig = resolveAgentEnvConfig(memberEnv);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const responses: Array<Record<string, unknown>> = [];
      let buf = "";
      stdout.on("data", (c: Buffer) => {
        buf += c.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      });

      const waitForResp = async (id: number) => {
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const found = responses.find((r) => r.id === id);
          if (found) return found;
          await wait(15);
        }
        throw new Error(`Timed out waiting for MCP id=${id}`);
      };

      const mcpDone = serveMcpStdio({ envConfig, input: stdin, output: stdout });
      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "nexting_wake", arguments: { title: "4" } },
        })}\n`,
      );
      const mcpWakeResp = await waitForResp(1);
      const mcpWakeRes = mcpWakeResp.result as {
        isError: boolean;
        content: Array<{ text: string }>;
      };
      assert.equal(mcpWakeRes.isError, false);
      const mcpWakePayload = JSON.parse(mcpWakeRes.content[0]!.text) as BoardWakeSessionResult;
      assert.equal(mcpWakePayload.status, "woken");
      assert.equal(mcpWakePayload.delivered, false);

      stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "nexting_send",
            arguments: {
              title: "4",
              prompt: "Summarize test results via MCP",
              kind: "msg",
              idempotencyKey: "mcp-send-4",
            },
          },
        })}\n`,
      );
      const mcpSendResp = await waitForResp(2);
      const mcpSendRes = mcpSendResp.result as {
        isError: boolean;
        content: Array<{ text: string }>;
      };
      assert.equal(mcpSendRes.isError, false);
      const mcpSendPayload = JSON.parse(mcpSendRes.content[0]!.text) as BoardWakeSessionResult;
      assert.equal(mcpSendPayload.status, "already_running");
      assert.equal(mcpSendPayload.delivered, true);
      assert.ok(typeof mcpSendPayload.seq === "number");
      await waitForWrites(fake.ptys[3]!, /Summarize test results via MCP/);

      stdin.end();
      await mcpDone;
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("6. P1-1 regression: workspace visibility board.post blocks sibling routing to archived (online & parked_retired) and killed sessions with 0 writes and untouched pendingWakeSeq", async () => {
  const dir = makeTempDir("p1-1-archived-post");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createCapturingSpawner();

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps: idleOccupancyDeps(),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-p1-1";
      const scopeId = `ws:${wsId}`;
      const archivedNativeId = "pi-archived-sess-1";
      const killedNativeId = "pi-killed-sess-1";

      await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: {
          workspaceId: wsId,
          displayTitle: "1",
          conversationId: "nc-1",
          workspaceRoot: wsDir,
        },
        ownership: { handle: "codex-1", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      const archLaunch = await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: archivedNativeId,
        metadata: {
          workspaceId: wsId,
          displayTitle: "ArchTarget",
          conversationId: "nc-arch",
          workspaceRoot: wsDir,
        },
        ownership: { handle: "pi-arch", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      const archPty = fake.ptys[1]!;

      const killedLaunch = await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: killedNativeId,
        metadata: {
          workspaceId: wsId,
          displayTitle: "KilledTarget",
          conversationId: "nc-killed",
          workspaceRoot: wsDir,
        },
        ownership: { handle: "pi-killed", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      await root.stop(killedLaunch.summary.ptyId);
      await wait(30);

      // Mark "ArchTarget" as archived: true in session-directory while it is STILL ONLINE!
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-1",
            engine: "codex",
            displayTitle: "1",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
          },
          {
            conversationId: "nc-arch",
            engine: "pi",
            nativeSessionId: archivedNativeId,
            displayTitle: "ArchTarget",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            archived: true,
          },
        ],
      });

      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      try {
        // 1. Posting to archived sibling WHILE ONLINE must fail with board_routing_policy_denied
        const writesBeforeOnline = archPty.writes.length;
        await assert.rejects(
          () =>
            c1.boardPost({
              scopeId,
              author: { handle: "codex-1" },
              to: ["pi-arch"],
              kind: "msg",
              summary: "Must not reach archived online sibling",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );
        assert.equal(archPty.writes.length, writesBeforeOnline, "must write 0 bytes to archived PTY");
        const stOnline = await root.boardStatus({ scopeId });
        const mArchOnline = stOnline.members.find((m) => m.handle === "pi-arch")!;
        assert.equal(mArchOnline.pendingWakeSeq, undefined, "must not mutate pendingWakeSeq");

        // 2. Exit "pi-arch" -> parked_retired; posting must STILL fail with board_routing_policy_denied
        archPty.exit(0, null);
        await wait(30);
        await assert.rejects(
          () =>
            c1.boardPost({
              scopeId,
              author: { handle: "codex-1" },
              to: ["pi-arch"],
              kind: "msg",
              summary: "Must not queue wake on archived parked sibling",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );
        const stParked = await root.boardStatus({ scopeId });
        const mArchParked = stParked.members.find((m) => m.handle === "pi-arch")!;
        assert.equal(mArchParked.state, "parked_retired");
        assert.equal(mArchParked.pendingWakeSeq, undefined, "must not mutate pendingWakeSeq on parked archived member");

        // 3. Posting to killed sibling must also fail with board_routing_policy_denied
        await assert.rejects(
          () =>
            c1.boardPost({
              scopeId,
              author: { handle: "codex-1" },
              to: ["pi-killed"],
              kind: "msg",
              summary: "Must not route to killed sibling",
            }),
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
        );
        assert.ok(archLaunch.summary.ptyId);
      } finally {
        c1.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("7. P1-2 regression: concurrent Desktop resume resolves live PTY handle & human_intervened, and concurrent full-profile launch is denied for workspace_write sibling", async () => {
  const dir = makeTempDir("p1-2-toctou");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createCapturingSpawner();

  let holdNextProbe = false;
  let releaseProbe: (() => void) | null = null;
  let probeEntered: (() => void) | null = null;

  const occupancyDeps = idleOccupancyDeps({
    listProcesses: async (): Promise<ProcessCommandEntry[]> => {
      if (holdNextProbe) {
        holdNextProbe = false;
        probeEntered?.();
        await new Promise<void>((resolve) => {
          releaseProbe = resolve;
        });
      }
      return [];
    },
  });

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 100,
    submitDelayMs: 5,
    boardInitialDeliverySettleMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-p1-2";
      const scopeId = `ws:${wsId}`;
      const pi3NativeId = "pi-race-desktop-3";
      const histFullNativeId = "pi-race-full-4";
      new CliCreations(dir).created("pi", pi3NativeId);
      new CliCreations(dir).created("pi", histFullNativeId);

      // Live workspace_write caller "1"
      await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsDir, sidebarOrder: 0 },
        ownership: { handle: "codex-1", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      // Initial "3" with explicit handle "pi-3", then retired -> parked_retired
      await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: pi3NativeId,
        metadata: {
          workspaceId: wsId,
          displayTitle: "3",
          conversationId: "nc-3",
          workspaceRoot: wsDir,
          sidebarOrder: 1,
        },
        ownership: { handle: "pi-3", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[1]!.exit(0, null);
      await wait(30);

      // Sync parked_historical "4" (no accessProfile yet in directory)
      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-3",
            engine: "pi",
            nativeSessionId: pi3NativeId,
            displayTitle: "3",
            workspaceRoot: wsDir,
            sidebarOrder: 1,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-4",
            engine: "pi",
            nativeSessionId: histFullNativeId,
            displayTitle: "4",
            workspaceRoot: wsDir,
            sidebarOrder: 2,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      try {
        // --- Sub-case A: Concurrent Desktop resume without explicit handle racing with codex-1 wake_session ---
        holdNextProbe = true;
        const enteredA = new Promise<void>((resolve) => {
          probeEntered = resolve;
        });

        // Desktop starts resuming "3" WITHOUT explicit ownership.handle (registers auto-derived pi-<newSuffix>)
        const desktopResumePromise = root.launchSession({
          engine: "pi",
          mode: "resume",
          nativeSessionId: pi3NativeId,
          cwd: wsDir,
          metadata: {
            workspaceId: wsId,
            displayTitle: "3",
            conversationId: "nc-3",
            workspaceRoot: wsDir,
            sidebarOrder: 1,
          },
        });
        await enteredA;

        // While Desktop holds withLaunchLock("pi\0pi-race-desktop-3"), codex-1 resolves "3" as stale parked_retired ("pi-3")
        // and blocks on withLaunchLock!
        const raceWakePromise = c1.boardWakeSession({
          scopeId,
          title: "3",
          prompt: "DELIVER_ME_RACE",
        });
        await wait(25);

        // Release Desktop's occupancy probe -> Desktop spawns live PTY with new handle `pi-<newSuffix>`,
        // then codex-1 acquires withLaunchLock and hits concurrentRunning!
        releaseProbe?.();
        const desktopRes = await desktopResumePromise;
        const livePty3 = fake.ptys[2]!;
        const expectedLiveHandle = `pi-${desktopRes.summary.ptyId.replace(/^pty_/, "").slice(0, 16)}`;

        const raceWakeRes = await raceWakePromise;
        assert.equal(raceWakeRes.status, "already_running");
        assert.equal(raceWakeRes.ptyId, desktopRes.summary.ptyId);
        assert.equal(
          raceWakeRes.handle,
          expectedLiveHandle,
          "must route to live PTY's real handle, never stale retired handle 'pi-3'",
        );
        assert.equal(raceWakeRes.target.handle, expectedLiveHandle);
        assert.equal(raceWakeRes.target.ptyId, desktopRes.summary.ptyId);
        assert.equal(raceWakeRes.target.state, "idle_alive");
        assert.ok(raceWakeRes.seq);

        // Doorbell MUST actually be delivered (text + CR submit) to the live PTY once it reports idle!
        await waitForWrites(livePty3, /DELIVER_ME_RACE[\s\S]*\r/);

        // Human intervenes on the live PTY -> subsequent send via title "3" MUST block with human_intervened!
        await daemon.board.recordHumanIntervened({
          scopeId,
          ptyId: desktopRes.summary.ptyId,
          summary: "User intervened on live resumed pi-3",
        });
        const writesBeforeHi = livePty3.writes.length;
        const hiBlocked = await c1.boardWakeSession({
          scopeId,
          title: "3",
          prompt: "DO_NOT_HIJACK_LIVE",
        });
        assert.equal(hiBlocked.status, "blocked");
        assert.equal(hiBlocked.reason, "human_intervened");
        assert.equal(hiBlocked.target.handle, expectedLiveHandle);
        assert.equal(livePty3.writes.length, writesBeforeHi);
        assert.equal(livePty3.writes.join("").includes("DO_NOT_HIJACK_LIVE"), false);

        // --- Sub-case B: Concurrent Root launch of parked_historical "4" with accessProfile="full" ---
        holdNextProbe = true;
        const enteredB = new Promise<void>((resolve) => {
          probeEntered = resolve;
        });

        const rootFullLaunchPromise = root.launchSession({
          engine: "pi",
          mode: "resume",
          nativeSessionId: histFullNativeId,
          cwd: wsDir,
          metadata: {
            workspaceId: wsId,
            displayTitle: "4",
            conversationId: "nc-4",
            workspaceRoot: wsDir,
            sidebarOrder: 2,
          },
          ownership: {
            handle: "pi-full-live",
            rootWorkspaceId: wsId,
            accessProfile: "full",
          },
        });
        await enteredB;

        // codex-1 (workspace_write) sees parked_historical "4" before lock and waits on withLaunchLock!
        const escalatedRacePromise = c1.boardWakeSession({
          scopeId,
          title: "4",
          prompt: "ESCALATION_ATTEMPT",
        });
        // Attach rejection assertion immediately so fast rejection after lock release never triggers unhandledRejection.
        const escalatedRaceAssertion = assert.rejects(
          () => escalatedRacePromise,
          (err: unknown) =>
            err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        await wait(25);

        releaseProbe?.();
        await rootFullLaunchPromise;

        // Re-check against live PTY MUST reject with ownership_permission_denied!
        await escalatedRaceAssertion;
        const liveFullPty = fake.ptys[3]!;
        await wait(40);
        assert.equal(
          liveFullPty.writes.join("").includes("ESCALATION_ATTEMPT"),
          false,
          "workspace_write caller must never deliver to concurrently launched full-profile PTY",
        );
      } finally {
        c1.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("8. R2 P1-1 regression: archiving target during suspended probeSessionOccupancy returns not_found (with & without prompt), spawns 0 PTYs, and leaves members.json unchanged", async () => {
  const dir = makeTempDir("r2-p1-1-arch-race");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const fake = createCapturingSpawner();

  let holdNextProbe = false;
  let releaseProbe: (() => void) | null = null;
  let probeEntered: (() => void) | null = null;

  const occupancyDeps = idleOccupancyDeps({
    listProcesses: async (): Promise<ProcessCommandEntry[]> => {
      if (holdNextProbe) {
        holdNextProbe = false;
        probeEntered?.();
        await new Promise<void>((resolve) => {
          releaseProbe = resolve;
        });
      }
      return [];
    },
  });

  const daemon = new ManagedPtyDaemon({
    dir,
    spawnPty: fake.spawner,
    occupancyDeps,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const root = await ManagedPtyClient.connect({ dir, clientId: "root" });
    try {
      const wsId = "bench-r2-p1-1";
      const scopeId = `ws:${wsId}`;
      const piArchNoPromptId = "pi-r2-arch-noprompt";
      const piArchPromptId = "pi-r2-arch-prompt";

      await root.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: { workspaceId: wsId, displayTitle: "1", workspaceRoot: wsDir },
        ownership: { handle: "codex-1", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      const tok1 = fake.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;

      await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: piArchNoPromptId,
        metadata: {
          workspaceId: wsId,
          displayTitle: "RaceArchA",
          conversationId: "nc-r2-a",
          workspaceRoot: wsDir,
        },
        ownership: { handle: "pi-r2-a", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[1]!.exit(0, null);

      await root.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: piArchPromptId,
        metadata: {
          workspaceId: wsId,
          displayTitle: "RaceArchB",
          conversationId: "nc-r2-b",
          workspaceRoot: wsDir,
        },
        ownership: { handle: "pi-r2-b", rootWorkspaceId: wsId, accessProfile: "workspace_write" },
      });
      fake.ptys[2]!.exit(0, null);
      await wait(30);

      await root.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-r2-a",
            engine: "pi",
            nativeSessionId: piArchNoPromptId,
            displayTitle: "RaceArchA",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
          {
            conversationId: "nc-r2-b",
            engine: "pi",
            nativeSessionId: piArchPromptId,
            displayTitle: "RaceArchB",
            workspaceRoot: wsDir,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      try {
        const spawnsBefore = fake.ptys.length;
        const membersBefore = await root.boardStatus({ scopeId });

        // Case A: archive during suspended probeSessionOccupancy (WITHOUT prompt)
        holdNextProbe = true;
        const enteredA = new Promise<void>((resolve) => {
          probeEntered = resolve;
        });
        const wakeAPromise = c1.boardWakeSession({ scopeId, title: "RaceArchA" });
        await enteredA;

        await root.boardSyncSessionDirectory({
          scopeId,
          entries: [
            {
              conversationId: "nc-r2-a",
              engine: "pi",
              nativeSessionId: piArchNoPromptId,
              displayTitle: "RaceArchA",
              workspaceRoot: wsDir,
              sessionKind: "top_level_user",
              archived: true,
              resumable: true,
            },
            {
              conversationId: "nc-r2-b",
              engine: "pi",
              nativeSessionId: piArchPromptId,
              displayTitle: "RaceArchB",
              workspaceRoot: wsDir,
              sessionKind: "top_level_user",
              resumable: true,
            },
          ],
        });
        releaseProbe?.();
        const wakeARes = await wakeAPromise;
        assert.equal(wakeARes.status, "not_found");

        // Case B: archive during suspended probeSessionOccupancy (WITH prompt)
        holdNextProbe = true;
        const enteredB = new Promise<void>((resolve) => {
          probeEntered = resolve;
        });
        const wakeBPromise = c1.boardWakeSession({
          scopeId,
          title: "RaceArchB",
          prompt: "Must never spawn or post after archive",
        });
        await enteredB;

        await root.boardSyncSessionDirectory({
          scopeId,
          entries: [
            {
              conversationId: "nc-r2-a",
              engine: "pi",
              nativeSessionId: piArchNoPromptId,
              displayTitle: "RaceArchA",
              workspaceRoot: wsDir,
              sessionKind: "top_level_user",
              archived: true,
              resumable: true,
            },
            {
              conversationId: "nc-r2-b",
              engine: "pi",
              nativeSessionId: piArchPromptId,
              displayTitle: "RaceArchB",
              workspaceRoot: wsDir,
              sessionKind: "top_level_user",
              archived: true,
              resumable: true,
            },
          ],
        });
        releaseProbe?.();
        const wakeBRes = await wakeBPromise;
        assert.equal(wakeBRes.status, "not_found");

        assert.equal(fake.ptys.length, spawnsBefore, "0 PTYs may be spawned for archived targets");
        const membersAfter = await root.boardStatus({ scopeId });
        assert.equal(membersAfter.scope.headSeq, membersBefore.scope.headSeq);
        assert.equal(membersAfter.members.find((m) => m.handle === "pi-r2-a")?.state, "parked_retired");
        assert.equal(membersAfter.members.find((m) => m.handle === "pi-r2-b")?.state, "parked_retired");
      } finally {
        c1.close();
      }
    } finally {
      root.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("9. R2 P1-3 regression: killed full-profile session preserves accessProfile='full' on parked_historical across daemon restart and blocks workspace_write wake", async () => {
  const dir = makeTempDir("r2-p1-3-restart-full");
  const wsDir = path.join(dir, "ws");
  mkdirSync(wsDir, { recursive: true });
  const wsId = "bench-r2-p1-3";
  const scopeId = `ws:${wsId}`;
  const fullNativeId = "pi-killed-full-restart-1";

  // Daemon 1: launch full-profile top-level session, sync directory, explicitly stop (killed), then shut down daemon
  const fake1 = createCapturingSpawner();
  const daemon1 = new ManagedPtyDaemon({
    dir,
    spawnPty: fake1.spawner,
    occupancyDeps: idleOccupancyDeps(),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon1.start();
    const root1 = await ManagedPtyClient.connect({ dir, clientId: "root-1" });
    try {
      const fullLaunch = await root1.launchSession({
        engine: "pi",
        cwd: wsDir,
        nativeSessionId: fullNativeId,
        metadata: {
          workspaceId: wsId,
          displayTitle: "FullKilled",
          conversationId: "nc-full-killed",
          workspaceRoot: wsDir,
          sidebarOrder: 1,
        },
        ownership: {
          handle: "pi-full-killed",
          rootWorkspaceId: wsId,
          accessProfile: "full",
        },
      });

      await root1.boardSyncSessionDirectory({
        scopeId,
        entries: [
          {
            conversationId: "nc-full-killed",
            engine: "pi",
            nativeSessionId: fullNativeId,
            displayTitle: "FullKilled",
            workspaceRoot: wsDir,
            sidebarOrder: 1,
            sessionKind: "top_level_user",
            resumable: true,
          },
        ],
      });

      await root1.stop(fullLaunch.summary.ptyId);
      await wait(30);

      const stBeforeRestart = await root1.boardStatus({ scopeId });
      const killedRec = stBeforeRestart.members.find((m) => m.handle === "pi-full-killed");
      assert.equal(killedRec?.state, "killed");
      assert.equal(killedRec?.accessProfile, "full");
    } finally {
      root1.close();
    }
  } finally {
    await daemon1.stop();
  }

  // Daemon 2: brand-new daemon instance (empty in-memory OwnershipAuthManager!)
  const fake2 = createCapturingSpawner();
  const daemon2 = new ManagedPtyDaemon({
    dir,
    spawnPty: fake2.spawner,
    occupancyDeps: idleOccupancyDeps(),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon2.start();
    const root2 = await ManagedPtyClient.connect({ dir, clientId: "root-2" });
    try {
      await root2.launchSession({
        engine: "codex",
        cwd: wsDir,
        metadata: {
          workspaceId: wsId,
          displayTitle: "1",
          conversationId: "nc-1",
          workspaceRoot: wsDir,
          sidebarOrder: 0,
        },
        ownership: {
          handle: "codex-1",
          rootWorkspaceId: wsId,
          accessProfile: "workspace_write",
        },
      });
      const tok1 = fake2.ptys[0]!.env.NEXTING_MEMBER_TOKEN!;
      const c1 = await ManagedPtyClient.connect({ dir, scopedToken: tok1, clientId: "c1" });
      try {
        // Verify parked_historical discovery view carries persisted accessProfile: "full"
        const resolved = await c1.boardResolve({ scopeId, title: "FullKilled" });
        assert.equal(resolved.status, "resolved");
        assert.equal(resolved.target.state, "parked_historical");
        assert.equal(resolved.target.accessProfile, "full");

        // workspace_write sibling MUST be denied waking it!
        const spawnsBefore = fake2.ptys.length;
        await assert.rejects(
          () => c1.boardWakeSession({ scopeId, title: "FullKilled" }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "ownership_permission_denied",
        );
        assert.equal(fake2.ptys.length, spawnsBefore, "must not spawn full-profile session");
      } finally {
        c1.close();
      }
    } finally {
      root2.close();
    }
  } finally {
    await daemon2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
