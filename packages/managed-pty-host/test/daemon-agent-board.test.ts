import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILT_CLI = path.resolve(THIS_DIR, "../dist/cli.js");

function makeIsolatedDir(label: string): string {
  const dir = path.join(tmpdir(), `ab-${label}-${randomUUID().slice(0, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitFor<T>(pred: () => Promise<T | null | false | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await wait(30);
  }
  throw new Error("Timed out waiting for condition");
}

test("daemon IPC exposes all 6 board.* RPCs, enforces root principal on board.list_scopes, and recovers across restart", async () => {
  const dir = makeIsolatedDir("rpc");
  const daemon1 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    const desc = await daemon1.start();
    assert.ok(desc.capabilities?.includes("agent_board"));

    const rootClient = await ManagedPtyClient.connect({
      dir,
      clientId: "root-coord",
      clientKind: "internal",
      principal: { role: "root" },
    });
    const memberClient = await ManagedPtyClient.connect({
      dir,
      clientId: "worker-client",
      clientKind: "cli",
      principal: { role: "member", scopeId: "ws:bench-abc" },
    });

    try {
      // 1. board.register_member
      const reg = await rootClient.boardRegisterMember({
        scopeId: "ws:bench-abc",
        handle: "worker-1",
        binding: { transport: "dsh_native", engine: "codex" },
        scopeMeta: { title: "Bench ABC", projectRoot: "/tmp/proj" },
      });
      assert.equal(reg.member.handle, "worker-1");
      assert.equal(reg.scope.routingPolicy, "hub_and_spoke");

      // 2. board.wait parked concurrently while root posts
      const waitPromise = memberClient.boardWait({
        scopeId: "ws:bench-abc",
        since: 0,
        handle: "worker-1",
        mentionsOnly: true,
        timeoutMs: 4_000,
      });
      await wait(30);

      // 3. board.post with large body (> 4KB)
      const largeBody = "B".repeat(5000);
      const posted = await rootClient.boardPost({
        scopeId: "ws:bench-abc",
        author: { handle: "next" },
        to: ["worker-1"],
        kind: "brief",
        summary: "Run full audit",
        body: largeBody,
        idempotencyKey: "audit-1",
      });
      assert.equal(posted.event.seq, 1);
      assert.equal(posted.event.payloadRef, "artifacts/1.md");

      const woke = await waitPromise;
      assert.equal(woke.woke, true);
      assert.equal(woke.events.length, 1);
      assert.equal(woke.events[0]!.seq, 1);

      // 4. board.read (compact vs includeArtifacts)
      const compact = await memberClient.boardRead({ scopeId: "ws:bench-abc", since: 0 });
      assert.equal(compact.events[0]!.body, undefined);
      const hydrated = await memberClient.boardRead({
        scopeId: "ws:bench-abc",
        since: 0,
        includeArtifacts: true,
      });
      assert.equal(hydrated.events[0]!.body, largeBody);

      // 5. board.status
      const st = await rootClient.boardStatus({ scopeId: "ws:bench-abc" });
      assert.equal(st.scope.headSeq, 1);
      assert.equal(st.members.length, 1);

      // 6. board.list_scopes: allowed for root, denied for member principal!
      const scopes = await rootClient.boardListScopes();
      assert.equal(scopes.index.scopes.length, 1);
      assert.equal(scopes.index.scopes[0]!.scopeId, "ws:bench-abc");

      await assert.rejects(
        () => memberClient.boardListScopes(),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );
      await assert.rejects(
        () => memberClient.boardRead({ scopeId: "global-main", since: 0 }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );
    } finally {
      rootClient.close();
      memberClient.close();
    }
  } finally {
    await daemon1.stop();
  }

  // Restart daemon against same stateDir -> AOF + members + artifacts recover intact!
  const daemon2 = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });
  try {
    await daemon2.start();
    const client = await ManagedPtyClient.connect({ dir, clientId: "after-restart" });
    try {
      const scopes = await client.boardListScopes();
      assert.equal(scopes.index.scopes.length, 1);
      const read = await client.boardRead({
        scopeId: "ws:bench-abc",
        since: 0,
        includeArtifacts: true,
      });
      assert.equal(read.headSeq, 1);
      assert.equal(read.events[0]!.body?.length, 5000);
    } finally {
      client.close();
    }
  } finally {
    await daemon2.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon automatically projects Managed PTY lifecycle (spawn, OSC working/idle, human_intervened, exit) into ws:<workspaceId>", async () => {
  const dir = makeIsolatedDir("pty-life");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    coalesceMs: 10,
    readyAfterFirstOutputMs: 80,
    submitDelayMs: 20,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-life",
      clientKind: "desktop",
    });

    try {
      const spawned = await client.spawn({
        command: "/bin/sh",
        args: ["-i"],
        cwd: dir,
        cols: 100,
        rows: 24,
        metadata: { engine: "shell", label: "LifeTest", workspaceId: "bench-life1" },
      });

      const scopeId = "ws:bench-life1";

      // Wait for spawn projection to register the member
      const registered = await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.find((m) => m.binding.ptyId === spawned.ptyId);
      });
      assert.equal(registered.state, "idle_alive");

      await assert.rejects(
        () => client.boardRegisterMember({
          scopeId, handle: "shell-target",
          binding: { transport: "managed_pty", ptyId: spawned.ptyId, engine: "codex" },
        }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );
      const prompt = daemon.manager.sendPrompt.bind(daemon.manager);
      let notifications = 0;
      daemon.manager.sendPrompt = (opts) => { notifications++; return prompt(opts); };
      await client.boardPost({
        scopeId, author: { handle: "next" }, to: [registered.handle],
        kind: "brief", summary: "A shell must not receive submitted board input",
      });
      await wait(100);
      assert.equal(notifications, 0);

      const owned = await client.spawn({
        command: "/bin/sh", args: ["-i"], cwd: dir, cols: 80, rows: 24,
        metadata: { engine: "shell" },
        ownership: { rootWorkspaceId: "bench-owned", handle: "helper" },
      });
      await waitFor(async () => {
        const status = await client.boardStatus({ scopeId: "ws:bench-owned" });
        return status.members.some((m) => m.binding.ptyId === owned.ptyId);
      });
      await client.stop(owned.ptyId);

      // Attach and send input -> projects human_intervened AND triggers OSC working -> idle
      const attached = await client.attach({
        ptyId: spawned.ptyId,
        mode: "control",
        cols: 100,
        rows: 24,
      });

      client.sendInput({
        ptyId: spawned.ptyId,
        attachEpoch: attached.attachEpoch,
        seq: "1",
        data: "printf '\\033]7501;state=working\\033\\\\'\r",
      });

      // Wait for working state & human_intervened event
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        const m = st.members.find((x) => x.binding.ptyId === spawned.ptyId);
        const read = await client.boardRead({ scopeId, since: 0 });
        return (
          m?.state === "working" &&
          read.events.some((e) => e.kind === "human_intervened")
        );
      });

      // Emit OSC idle -> clears human intervention and transitions back to idle_alive
      client.sendInput({
        ptyId: spawned.ptyId,
        attachEpoch: attached.attachEpoch,
        seq: "2",
        data: "printf '\\033]7501;state=idle\\033\\\\'\r",
      });

      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        const m = st.members.find((x) => x.binding.ptyId === spawned.ptyId);
        return m?.state === "idle_alive";
      });

      // Stop PTY -> transitions to killed and records system_fact exit event
      await client.stop(spawned.ptyId);
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        const m = st.members.find((x) => x.binding.ptyId === spawned.ptyId);
        const read = await client.boardRead({ scopeId, since: 0 });
        return (
          m?.state === "killed" &&
          read.events.some((e) => e.kind === "system_fact" && e.summary.includes("exited"))
        );
      });
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI board-* commands (board-post, board-read, board-status, board-scopes, board-wait) round-trip against live daemon", async () => {
  if (!existsSync(BUILT_CLI)) return;
  const dir = makeIsolatedDir("cli-board");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const runCli = async (args: string[]) => {
      const { stdout } = await execFileAsync(
        process.execPath,
        [BUILT_CLI, ...args, "--dir", dir, "--json"],
        { encoding: "utf8", timeout: 5_000 },
      );
      return JSON.parse(stdout) as Record<string, unknown>;
    };

    const posted = await runCli([
      "board-post",
      "--handle",
      "next",
      "--to",
      "worker-cli",
      "--kind",
      "brief",
      "ws:cli-test",
      "Run",
      "smoke",
      "check",
    ]);
    assert.equal((posted.event as { seq: number }).seq, 1);

    const scopes = await runCli(["board-scopes"]);
    assert.equal((scopes.index as { scopes: unknown[] }).scopes.length, 1);

    const status = await runCli(["board-status", "ws:cli-test"]);
    assert.equal((status.scope as { headSeq: number }).headSeq, 1);

    const read = await runCli(["board-read", "--since", "0", "ws:cli-test"]);
    assert.equal((read.events as Array<{ summary: string }>)[0]!.summary, "Run smoke check");

    const waited = await runCli([
      "board-wait",
      "--handle",
      "worker-cli",
      "--since",
      "0",
      "--mentions-only",
      "--timeout",
      "1000",
      "ws:cli-test",
    ]);
    assert.equal(waited.woke, true);
    assert.equal((waited.events as unknown[]).length, 1);
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon boardNudgeSettleMs triggers one silent-turn nudge + PTY doorbell on working->idle without post, and daemon.stop() disposes timers", async () => {
  const dir = makeIsolatedDir("pty-nudge");
  const logPath = path.join(dir, "pty-received.log");
  const scriptPath = path.join(dir, "silent-worker.mjs");
  writeFileSync(
    scriptPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'process.stdout.write("WORKER_READY\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (raw) => {',
      '  const line = raw.replace(/\\x1b\\[200~|\\x1b\\[201~/g, "").trim();',
      '  if (!line) return;',
      '  appendFileSync(logPath, line + "\\n", "utf8");',
      '  if (line.includes("[board scope=") || line.includes("[board nudge ")) {',
      '    process.stdout.write("\\x1b]7501;state=working\\x1b\\\\");',
      '    setTimeout(() => {',
      '      process.stdout.write("\\x1b]7501;state=idle\\x1b\\\\");',
      '    }, 45);',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    boardNudgeSettleMs: 120,
    coalesceMs: 10,
    readyAfterFirstOutputMs: 60,
    submitDelayMs: 20,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "coord-nudge",
      clientKind: "internal",
      principal: { role: "root" },
    });

    try {
      const spawned = await client.spawn({
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
        cols: 120,
        rows: 24,
        metadata: { engine: "worker", label: "NudgeWorker", workspaceId: "bench-nudge1" },
      });

      const scopeId = "ws:bench-nudge1";
      const member = await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.find((m) => m.binding.ptyId === spawned.ptyId);
      });

      // Post brief #1 -> daemon delivers doorbell into PTY -> worker goes working -> idle without posting
      const posted = await client.boardPost({
        scopeId,
        author: { handle: "next" },
        to: [member.handle],
        kind: "brief",
        summary: "Run check and report back",
      });
      assert.equal(posted.event.seq, 1);

      // Wait for the single nudge event on the board AND the nudge doorbell in the PTY log
      const nudgeEvent = await waitFor(async () => {
        const read = await client.boardRead({ scopeId, since: 0 });
        return read.events.find((e) => e.kind === "nudge");
      }, 6000);
      assert.equal(nudgeEvent.author.handle, "system");
      assert.deepEqual(nudgeEvent.to, [member.handle]);
      assert.deepEqual(nudgeEvent.refs, ["#1"]);
      assert.equal(nudgeEvent.idempotencyKey, `nudge:${member.handle}:1`);

      await waitFor(async () => {
        if (!existsSync(logPath)) return false;
        const text = readFileSync(logPath, "utf8");
        return text.includes(`[board nudge scope=${scopeId} seq=#1]`);
      }, 6000);

      // The worker script also reacts to the nudge with a second silent working->idle turn.
      // Wait well past boardNudgeSettleMs and confirm STRICT 1x cap (no second nudge!).
      await wait(350);
      const afterRead = await client.boardRead({ scopeId, since: 0 });
      assert.equal(afterRead.events.filter((e) => e.kind === "nudge").length, 1);

      const afterStatus = await client.boardStatus({ scopeId });
      const updatedMember = afterStatus.members.find((m) => m.handle === member.handle)!;
      assert.equal(updatedMember.cursors.lastDeliveredSeq, 1);
      assert.equal(updatedMember.cursors.lastNudgedSeq, 1);

      const receivedLines = readFileSync(logPath, "utf8")
        .split("\n")
        .filter((l) => l.includes("[board nudge "));
      assert.equal(receivedLines.length, 1);

      await client.stop(spawned.ptyId);
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    assert.equal(daemon.board.pendingNudgeCount(), 0);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pty.update_metadata while working does NOT clobber state, flush doorbells, or arm mid-turn silent-turn nudge", async () => {
  const dir = makeIsolatedDir("pty-meta-working");
  const logPath = path.join(dir, "meta-worker.log");
  const scriptPath = path.join(dir, "meta-worker.mjs");
  writeFileSync(
    scriptPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'process.stdout.write("META_READY\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (raw) => {',
      '  const line = raw.replace(/\\x1b\\[200~|\\x1b\\[201~/g, "").trim();',
      '  if (!line) return;',
      '  appendFileSync(logPath, line + "\\n", "utf8");',
      '  if (line === "GO_WORKING" || line.includes("[board scope=")) {',
      '    process.stdout.write("\\x1b]7501;state=working\\x1b\\\\");',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    boardNudgeSettleMs: 120,
    coalesceMs: 10,
    readyAfterFirstOutputMs: 60,
    submitDelayMs: 20,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "coord-meta",
      clientKind: "internal",
      principal: { role: "root" },
    });

    try {
      const spawned = await client.spawn({
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
        cols: 120,
        rows: 24,
        metadata: { engine: "worker", label: "Initial", workspaceId: "bench-meta1" },
      });

      const scopeId = "ws:bench-meta1";
      const member = await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.find((m) => m.binding.ptyId === spawned.ptyId);
      });

      // Deliver brief #1 -> worker enters OSC working and stays working
      await client.boardPost({
        scopeId,
        author: { handle: "next" },
        to: [member.handle],
        kind: "brief",
        summary: "Initial work item",
      });
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        const m = st.members.find((x) => x.handle === member.handle);
        return m?.state === "working" && m.cursors.lastDeliveredSeq === 1;
      }, 6000);

      // Queue brief #2 while worker is actively working (must stay queued, NOT delivered!)
      await client.boardPost({
        scopeId,
        author: { handle: "next" },
        to: [member.handle],
        kind: "msg",
        summary: "Queued while working must not flush on metadata update",
      });

      // Trigger pty.update_metadata while working
      await client.updateMetadata(spawned.ptyId, {
        label: "Renamed Mid-Turn",
        nativeSessionId: "native-sess-42",
      });

      // Wait well past boardNudgeSettleMs (120ms): state MUST stay working, pendingNudgeCount === 0, NO doorbell flush, NO nudge!
      await wait(280);
      assert.equal(daemon.board.pendingNudgeCount(scopeId), 0);
      const stDuring = await client.boardStatus({ scopeId });
      const liveDuring = stDuring.members.find((m) => m.handle === member.handle)!;
      assert.equal(liveDuring.state, "working");
      assert.equal(liveDuring.binding.nativeSessionId, "native-sess-42");
      assert.equal(liveDuring.cursors.lastDeliveredSeq, 1, "queued brief #2 must NOT flush while working");
      assert.equal(liveDuring.pendingWakeSeq, 2);

      const readDuring = await client.boardRead({ scopeId, since: 0 });
      assert.equal(readDuring.events.filter((e) => e.kind === "nudge").length, 0);
      const logLines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
      assert.equal(logLines.filter((l) => l.includes("Queued while working")).length, 0);
      assert.equal(logLines.filter((l) => l.includes("[board nudge ")).length, 0);

      // Stopping PTY and then calling updateMetadata must NOT revive killed back to idle_alive
      await client.stop(spawned.ptyId);
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.find((m) => m.handle === member.handle)?.state === "killed";
      });
      await client.updateMetadata(spawned.ptyId, { label: "After Exit" });
      await wait(60);
      assert.equal(
        (await client.boardStatus({ scopeId })).members.find((m) => m.handle === member.handle)?.state,
        "killed",
      );
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registering explicit logical handle coder-1 migrates auto-derived placeholder and receives OSC, auto-nudge, human_intervened, and exit", async () => {
  const dir = makeIsolatedDir("pty-logical");
  const logPath = path.join(dir, "logical-worker.log");
  const scriptPath = path.join(dir, "logical-worker.mjs");
  writeFileSync(
    scriptPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'process.stdout.write("LOGICAL_READY\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (raw) => {',
      '  const line = raw.replace(/\\x1b\\[200~|\\x1b\\[201~/g, "").trim();',
      '  if (!line) return;',
      '  appendFileSync(logPath, line + "\\n", "utf8");',
      '  if (line.includes("[board scope=")) {',
      '    process.stdout.write("\\x1b]7501;state=working\\x1b\\\\");',
      '    setTimeout(() => {',
      '      process.stdout.write("\\x1b]7501;state=idle\\x1b\\\\");',
      '    }, 45);',
      '  }',
      '});',
      '',
    ].join("\n"),
    "utf8",
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    boardNudgeSettleMs: 120,
    coalesceMs: 10,
    readyAfterFirstOutputMs: 60,
    submitDelayMs: 20,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "coord-logical",
      clientKind: "internal",
      principal: { role: "root" },
    });

    try {
      const spawned = await client.spawn({
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
        cols: 120,
        rows: 24,
        metadata: { engine: "codex", label: "Coder PTY", workspaceId: "bench-logic1" },
      });

      const scopeId = "ws:bench-logic1";
      // Wait for auto-derived placeholder first
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.some((m) => m.binding.ptyId === spawned.ptyId);
      });

      for (const target of [{ scopeId: "ws:other" }, { scopeId, accountKey: "other" }]) {
        await assert.rejects(
          () => client.boardRegisterMember({
            ...target, handle: "foreign",
            binding: { transport: "managed_pty", ptyId: spawned.ptyId },
          }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
        );
      }

      // Register explicit logical handle "coder-1" for the SAME ptyId -> placeholder is migrated/removed!
      const reg = await client.boardRegisterMember({
        scopeId,
        handle: "coder-1",
        binding: { transport: "managed_pty", engine: "codex", ptyId: spawned.ptyId },
      });
      assert.equal(reg.member.handle, "coder-1");
      assert.equal(reg.scope.activeMembers, 1);

      const stAfterReg = await client.boardStatus({ scopeId });
      assert.deepEqual(
        stAfterReg.members.map((m) => m.handle),
        ["coder-1"],
      );

      // Post brief #1 to logical handle "coder-1" -> triggers OSC working -> idle -> Silent-Turn Auto-Nudge for "coder-1"!
      await client.boardPost({
        scopeId,
        author: { handle: "next" },
        to: ["coder-1"],
        kind: "brief",
        summary: "Audit payment route",
      });

      const nudgeEv = await waitFor(async () => {
        const read = await client.boardRead({ scopeId, since: 0 });
        return read.events.find((e) => e.kind === "nudge");
      }, 6000);
      assert.deepEqual(nudgeEv.to, ["coder-1"]);
      assert.equal(nudgeEv.idempotencyKey, "nudge:coder-1:1");

      // Direct human input targets logical handle "coder-1"
      const attached = await client.attach({
        ptyId: spawned.ptyId,
        mode: "control",
        cols: 120,
        rows: 24,
      });
      client.sendInput({
        ptyId: spawned.ptyId,
        attachEpoch: attached.attachEpoch,
        seq: "1",
        data: "echo hi\r",
      });
      const hiEv = await waitFor(async () => {
        const read = await client.boardRead({ scopeId, since: 0 });
        return read.events.find((e) => e.kind === "human_intervened");
      }, 4000);
      assert.deepEqual(hiEv.refs, ["member:coder-1"]);

      // Stop PTY -> logical handle "coder-1" transitions to killed
      await client.stop(spawned.ptyId);
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.find((m) => m.handle === "coder-1")?.state === "killed";
      }, 4000);
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("large multi-artifact board.read/board.wait stay under 8 MiB without dropping shared IPC client or advancing cursor past unreturned events", async () => {
  const dir = makeIsolatedDir("ipc-budget");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "shared-desktop-client",
      clientKind: "desktop",
      principal: { role: "root" },
    });

    try {
      const scopeId = "ws:large-ipc";
      await client.boardRegisterMember({
        scopeId,
        handle: "reader",
        binding: { transport: "dsh_native" },
      });

      // Post 5 events with 1.8 MiB bodies each (~9 MiB total > 8 MiB MANAGED_PTY_LIMITS.maxFrameBytes!)
      const bigBody = "Z".repeat(1_800_000);
      for (let i = 1; i <= 5; i++) {
        await client.boardPost({
          scopeId,
          author: { handle: "next" },
          to: ["reader"],
          kind: "done",
          summary: `Large artifact #${i}`,
          body: bigBody,
        });
      }

      // board.read(includeArtifacts: true) MUST truncate cleanly under 4 MiB and NOT kill the IPC socket!
      const read1 = await client.boardRead({
        scopeId,
        since: 0,
        limit: 100,
        includeArtifacts: true,
      });
      assert.equal(read1.headSeq, 5);
      assert.equal(read1.truncated, true);
      assert.equal(read1.events.length, 2);
      assert.deepEqual(
        read1.events.map((e) => e.seq),
        [1, 2],
      );

      // The SAME reused client connection must remain completely alive!
      const statusAlive = await client.status();
      assert.equal(statusAlive.daemonId, daemon.daemonId);

      // Post 600 small events and call board.wait(since: 0) -> capped at 500 events, lastReadSeq === 500 (NOT 605)!
      for (let i = 6; i <= 605; i++) {
        await client.boardPost({
          scopeId,
          author: { handle: "next" },
          to: ["reader"],
          kind: "msg",
          summary: `Small #${i}`,
        });
      }
      const wait1 = await client.boardWait({
        scopeId,
        since: 0,
        handle: "reader",
        mentionsOnly: true,
        timeoutMs: 2_000,
      });
      assert.equal(wait1.woke, true);
      assert.equal(wait1.truncated, true);
      assert.equal(wait1.headSeq, 605);
      assert.equal(wait1.events.length, 500);
      assert.equal(wait1.events[wait1.events.length - 1]!.seq, 500);

      const readerAfterWait1 = (await client.boardStatus({ scopeId })).members.find(
        (m) => m.handle === "reader",
      )!;
      assert.equal(readerAfterWait1.cursors.lastReadSeq, 500);

      // Next wait from 500 returns the remaining 105 events cleanly
      const wait2 = await client.boardWait({
        scopeId,
        since: 500,
        handle: "reader",
        mentionsOnly: true,
        timeoutMs: 2_000,
      });
      assert.equal(wait2.woke, true);
      assert.equal(wait2.truncated, undefined);
      assert.equal(wait2.events.length, 105);
      assert.equal(wait2.events[wait2.events.length - 1]!.seq, 605);
      assert.equal(
        (await client.boardStatus({ scopeId })).members.find((m) => m.handle === "reader")!.cursors
          .lastReadSeq,
        605,
      );

      // Even if a handler ever produces a response > 8 MiB, daemon.send() returns frame_too_large
      // error to that requestId WITHOUT destroying the shared IPC socket!
      const origRead = daemon.board.read.bind(daemon.board);
      (daemon.board as unknown as { read: () => unknown }).read = () => ({
        scopeId,
        headSeq: 1,
        events: [{ seq: 1, summary: "X".repeat(9 * 1024 * 1024) }],
      });
      try {
        await assert.rejects(
          () => client.boardRead({ scopeId, since: 0 }),
          (err: unknown) => err instanceof ManagedPtyError && err.code === "frame_too_large",
        );
      } finally {
        (daemon.board as unknown as { read: typeof origRead }).read = origRead;
      }

      // Shared IPC connection MUST still be intact after frame_too_large!
      const stillAlive = await client.status();
      assert.equal(stillAlive.daemonId, daemon.daemonId);
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daemon enforces case-insensitive accountKey, scope-bound list_scopes deny, and member principal handle/routingPolicy fences", async () => {
  const dir = makeIsolatedDir("principal-fences");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
  });

  try {
    await daemon.start();
    const scopedOnlyClient = await ManagedPtyClient.connect({
      dir,
      clientId: "scoped-only",
      clientKind: "cli",
      principal: { accountKey: "Acct-Case", scopeId: "ws:bench-fence" },
    });
    const memberClient = await ManagedPtyClient.connect({
      dir,
      clientId: "member-bound",
      clientKind: "cli",
      principal: {
        role: "member",
        accountKey: "Acct-Case",
        scopeId: "ws:bench-fence",
        handle: "coder-1",
      },
    });

    try {
      // Scope-bound principal without root role cannot list all scopes
      await assert.rejects(
        () => scopedOnlyClient.boardListScopes(),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );

      // Case-insensitive accountKey matches cleanly
      const reg = await memberClient.boardRegisterMember({
        accountKey: "acct-case",
        scopeId: "ws:bench-fence",
        handle: "coder-1",
        binding: { transport: "dsh_native" },
      });
      assert.equal(reg.member.handle, "coder-1");

      // Member principal cannot alter scopeMeta.routingPolicy to peer_mesh
      await assert.rejects(
        () =>
          memberClient.boardRegisterMember({
            scopeId: "ws:bench-fence",
            handle: "coder-1",
            binding: { transport: "dsh_native" },
            scopeMeta: { routingPolicy: "peer_mesh" },
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );

      // Member principal bound to handle "coder-1" cannot forge posts as "next"
      await assert.rejects(
        () =>
          memberClient.boardPost({
            scopeId: "ws:bench-fence",
            author: { handle: "next" },
            to: ["coder-1"],
            kind: "msg",
            summary: "Spoofed author",
          }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "board_access_denied",
      );
    } finally {
      scopedOnlyClient.close();
      memberClient.close();
    }
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bug #3 live daemon: daemon-projected OSC blocked does NOT poison lastPostSeq, and cold-start settle + safety-net 1x nudge rescue silent PTYs", async () => {
  const dir = makeIsolatedDir("pty-bug3-live");
  const logPath = path.join(dir, "bug3-worker.log");
  const scriptPath = path.join(dir, "bug3-worker.mjs");
  // Simulates a TUI that:
  // 1. Emits a spurious early OSC blocked -> idle during cold start,
  // 2. Records all received doorbells AFTER settling,
  // 3. Stays idle_alive (never emits working and never posts to board) so post-delivery 1x nudge must rescue it!
  writeFileSync(
    scriptPath,
    [
      'import { appendFileSync } from "node:fs";',
      'import readline from "node:readline";',
      `const logPath = ${JSON.stringify(logPath)};`,
      'process.stdout.write("BUG3_READY\\n");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (raw) => {',
      '  const line = raw.replace(/\\x1b\\[200~|\\x1b\\[201~/g, "").trim();',
      '  if (!line) return;',
      '  appendFileSync(logPath, `${Date.now()}:${line}\\n`, "utf8");',
      '  if (line.includes("[board scope=")) {',
      '    // Emit transient OSC blocked then return to idle without posting to board',
      '    process.stdout.write("\\x1b]7501;state=blocked:kind=permission:app=codex\\x1b\\\\");',
      '    setTimeout(() => {',
      '      process.stdout.write("\\x1b]7501;state=idle:app=codex\\x1b\\\\");',
      '    }, 45);',
      '  }',
      '});',
      "",
    ].join("\n"),
    "utf8",
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    boardStallCheckIntervalMs: 0,
    boardInitialDeliverySettleMs: 180,
    boardNudgeSettleMs: 120,
    coalesceMs: 10,
    readyAfterFirstOutputMs: 40,
    submitDelayMs: 15,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "coord-bug3",
      clientKind: "internal",
      principal: { role: "root" },
    });

    try {
      const spawnedAt = Date.now();
      const spawned = await client.spawn({
        command: process.execPath,
        args: [scriptPath],
        cwd: dir,
        cols: 120,
        rows: 24,
        metadata: { engine: "codex", label: "Bug3Worker", workspaceId: "e2e-bug3" },
        ownership: { handle: "bug3-worker", rootWorkspaceId: "e2e-bug3" },
      });

      const scopeId = "ws:e2e-bug3";
      await waitFor(async () => {
        const st = await client.boardStatus({ scopeId });
        return st.members.find((m) => m.handle === "bug3-worker");
      });

      // Immediately post brief #1 -> must wait for boardInitialDeliverySettleMs (180ms)
      const brief = await client.boardPost({
        scopeId,
        author: { handle: "next" },
        to: ["bug3-worker"],
        kind: "brief",
        summary: "Cold-start brief after transient OSC blocked",
      });
      assert.equal(brief.event.seq, 1);

      // Worker emits OSC blocked (auto-projected as event #2) then OSC idle, never enters working, never posts.
      // Because daemon-projected OSC blocked does NOT advance lastPostSeq, 1x nudge MUST still fire!
      const nudgeEv = await waitFor(async () => {
        const read = await client.boardRead({ scopeId, since: 0 });
        return read.events.find((e) => e.kind === "nudge");
      }, 6000);
      assert.equal(nudgeEv.author.handle, "system");
      assert.deepEqual(nudgeEv.to, ["bug3-worker"]);
      assert.deepEqual(nudgeEv.refs, ["#1"]);

      const allEvents = (await client.boardRead({ scopeId, since: 0 })).events;
      assert.ok(
        allEvents.some((e) => e.kind === "blocked" && e.author.handle === "bug3-worker"),
        "Expected daemon-projected OSC blocked event on board",
      );

      const memberAfter = (await client.boardStatus({ scopeId })).members.find(
        (m) => m.handle === "bug3-worker",
      )!;
      assert.equal(
        memberAfter.cursors.lastPostSeq,
        0,
        "Daemon-projected OSC blocked must leave lastPostSeq === 0",
      );
      assert.equal(memberAfter.cursors.lastNudgedSeq, 1);

      // Verify initial doorbell waited for boardInitialDeliverySettleMs and nudge doorbell was delivered
      await waitFor(async () => {
        if (!existsSync(logPath)) return false;
        const text = readFileSync(logPath, "utf8");
        return text.includes("[board nudge scope=ws:e2e-bug3 seq=#1]");
      }, 6000);
      const lines = readFileSync(logPath, "utf8").trim().split("\n");
      assert.ok(lines.length >= 2, `Expected initial brief + nudge in log, got: ${lines.join(" | ")}`);
      const firstTs = Number(lines[0]!.split(":")[0]);
      assert.ok(
        firstTs - spawnedAt >= 150,
        `Expected initial doorbell to wait for settle window, elapsed=${firstTs - spawnedAt}ms`,
      );
      assert.ok(lines.some((l) => l.includes("[board nudge scope=ws:e2e-bug3 seq=#1]")));

      await client.stop(spawned.ptyId);
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
    assert.equal(daemon.board.pendingInitialDeliveryCount(), 0);
    assert.equal(daemon.board.pendingNudgeCount(), 0);
    rmSync(dir, { recursive: true, force: true });
  }
});
