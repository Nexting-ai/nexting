import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ManagedPtyError } from "@nexting/managed-pty";
import { AgentBoardService } from "../src/agent-board/index.js";

function makeTempStateDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), `board-svc-${prefix}-`));
}

const tick = (ms = 15) => new Promise<void>((r) => setTimeout(r, ms));

test("atomic board.wait(since) has zero race window when headSeq is already ahead, and wakes parked waiters on post", async () => {
  const stateDir = makeTempStateDir("wait");
  let now = 1_000;
  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
  });

  try {
    await svc.registerMember({
      scopeId: "ws:race",
      handle: "worker-a",
      binding: { transport: "dsh_native" },
    });

    // Post 61 events so headSeq === 61
    for (let i = 1; i <= 61; i++) {
      await svc.post({
        scopeId: "ws:race",
        author: { handle: "next" },
        to: i === 61 ? ["worker-a"] : ["coordinator"],
        kind: "msg",
        summary: `msg-${i}`,
      });
    }

    // Immediate wakeup: since=60 < headSeq=61 returns event 61 synchronously without parking
    const immediate = await svc.wait({
      scopeId: "ws:race",
      since: 60,
      handle: "worker-a",
      mentionsOnly: true,
      timeoutMs: 5_000,
    });
    assert.equal(immediate.woke, true);
    assert.equal(immediate.timedOut, false);
    assert.equal(immediate.headSeq, 61);
    assert.equal(immediate.events.length, 1);
    assert.equal(immediate.events[0]!.seq, 61);

    // lastReadSeq advanced to 61
    const st1 = svc.status({ scopeId: "ws:race" });
    assert.equal(st1.members.find((m) => m.handle === "worker-a")!.cursors.lastReadSeq, 61);

    // Parked zero-token wait wakes ONLY when a matching structured `to` arrives (NEVER `@` regex!)
    const parkedPromise = svc.wait({
      scopeId: "ws:race",
      since: 61,
      handle: "worker-a",
      mentionsOnly: true,
      timeoutMs: 5_000,
    });
    assert.equal(svc.activeWaiterCount("ws:race"), 1);

    // Free-text `@worker-a` with `to: ["worker-b"]` MUST NOT wake worker-a!
    await svc.post({
      scopeId: "ws:race",
      author: { handle: "next" },
      to: ["worker-b"],
      kind: "msg",
      summary: "Hey @worker-a in free text only",
    });
    await tick(20);
    assert.equal(svc.activeWaiterCount("ws:race"), 1, "free-text @ must never trigger wake");

    // Structured `to: ["worker-a"]` immediately wakes the parked waiter with all events since 61
    await svc.post({
      scopeId: "ws:race",
      author: { handle: "next" },
      to: ["worker-a"],
      kind: "brief",
      summary: "Real assignment for worker-a",
    });
    const woken = await parkedPromise;
    assert.equal(woken.woke, true);
    assert.equal(woken.timedOut, false);
    assert.equal(woken.headSeq, 63);
    assert.deepEqual(
      woken.events.map((e) => e.seq),
      [62, 63],
    );
    assert.equal(svc.activeWaiterCount("ws:race"), 0);

    // Disconnect cleanup cancels waiters cleanly
    const disconnectWait = svc.wait(
      { scopeId: "ws:race", since: 63, handle: "worker-a", timeoutMs: 5_000 },
      { clientId: "cli-disconnect-test" },
    );
    assert.equal(svc.activeWaiterCount("ws:race"), 1);
    const cancelled = svc.cancelWaitersForClient("cli-disconnect-test");
    assert.equal(cancelled, 1);
    await assert.rejects(
      disconnectWait,
      (err: unknown) => err instanceof ManagedPtyError && err.code === "wait_aborted",
    );
    assert.equal(svc.activeWaiterCount("ws:race"), 0);
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("routing policy defaults to hub_and_spoke (rejecting peer-to-peer) and allows opt-in peer_mesh", async () => {
  const stateDir = makeTempStateDir("routing");
  const typed: Array<{ author: string; fromSibling?: boolean }> = [];
  const svc = new AgentBoardService({
    stateDir,
    stallCheckIntervalMs: 0,
    deliverToPty: async (_ptyId, _text, context) => {
      typed.push({ author: context.events.at(-1)!.author.handle, fromSibling: context.fromSibling });
      return { ok: true };
    },
  });

  try {
    await svc.registerMember({
      scopeId: "ws:star",
      handle: "worker-a",
      ownerHandle: "lead-x",
      binding: { transport: "dsh_native" },
    });
    await svc.registerMember({
      scopeId: "ws:star",
      handle: "worker-b",
      binding: { transport: "dsh_native" },
    });

    // Default policy is hub_and_spoke
    assert.equal(svc.status({ scopeId: "ws:star" }).scope.routingPolicy, "hub_and_spoke");

    // Coordinator can route to anyone (and "all")
    await svc.post({
      scopeId: "ws:star",
      author: { handle: "next" },
      to: ["worker-a", "worker-b"],
      kind: "brief",
      summary: "Star broadcast",
    });

    // Worker can route back to hub ("next", "coordinator", "root") or its own ownerHandle ("lead-x")
    await svc.post({
      scopeId: "ws:star",
      author: { handle: "worker-a" },
      to: ["next", "lead-x"],
      kind: "done",
      summary: "Done reporting to hub and owner",
    });

    // Worker CANNOT route directly to peer worker-b or "all" under hub_and_spoke
    await assert.rejects(
      () =>
        svc.post({
          scopeId: "ws:star",
          author: { handle: "worker-a" },
          to: ["worker-b"],
          kind: "msg",
          summary: "Peer ping",
        }),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
    );
    await assert.rejects(
      () =>
        svc.post({
          scopeId: "ws:star",
          author: { handle: "worker-a" },
          to: ["all"],
          kind: "msg",
          summary: "Unauthorized broadcast",
        }),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "board_routing_policy_denied",
    );

    // Explicit opt-in peer_mesh allows peer-to-peer
    await svc.registerMember({
      scopeId: "ws:mesh",
      handle: "worker-a",
      binding: { transport: "dsh_native" },
      scopeMeta: { routingPolicy: "peer_mesh" },
    });
    const peerRes = await svc.post({
      scopeId: "ws:mesh",
      author: { handle: "worker-a" },
      to: ["worker-b"],
      kind: "msg",
      summary: "Peer ping in mesh",
    });
    assert.equal(peerRes.event.seq, 1);

    // The mesh decides who may write, not that a message may press Enter on an open approval.
    await svc.registerMember({
      scopeId: "ws:mesh",
      handle: "worker-c",
      binding: { transport: "managed_pty", ptyId: "pty-worker-c" },
      state: "idle_alive",
    });
    for (const author of ["worker-a", "next"]) {
      await svc.post({
        scopeId: "ws:mesh",
        author: { handle: author },
        to: ["worker-c"],
        kind: "msg",
        summary: `From ${author}`,
      });
      await tick();
    }
    assert.deepEqual(typed, [
      { author: "worker-a", fromSibling: true },
      { author: "next", fromSibling: false },
    ]);
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Managed PTY delivery queues while working/human_intervened, flushes on idle, skips PTY injection when waiter active", async () => {
  const stateDir = makeTempStateDir("delivery");
  let now = 10_000;
  const delivered: Array<{ ptyId: string; text: string }> = [];
  let acceptDeliveries = true;

  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    deliverToPty: async (ptyId, text) => {
      if (!acceptDeliveries) return { ok: false, error: "submit_failed" };
      delivered.push({ ptyId, text });
      return { ok: true };
    },
  });

  try {
    await svc.registerMember({
      scopeId: "ws:pty",
      handle: "claude-1",
      binding: { transport: "managed_pty", engine: "claude", ptyId: "pty_1" },
      state: "working",
    });

    // 1. Member is working -> NEVER interrupt mid-turn; queue pendingWakeSeq
    await svc.post({
      scopeId: "ws:pty",
      author: { handle: "next" },
      to: ["claude-1"],
      kind: "brief",
      summary: "Task #1 while busy",
    });
    await tick(20);
    assert.equal(delivered.length, 0);
    let mbr = svc.status({ scopeId: "ws:pty" }).members[0]!;
    assert.equal(mbr.pendingWakeSeq, 1);
    assert.equal(mbr.cursors.lastDeliveredSeq, 0);

    // 2. Member transitions to idle -> flushes queued pendingWakeSeq and advances lastDeliveredSeq after ACK
    await svc.onPtyStateChanged({ scopeId: "ws:pty", ptyId: "pty_1", oscState: "idle" });
    assert.equal(delivered.length, 1);
    assert.match(delivered[0]!.text, /Task #1 while busy/);
    mbr = svc.status({ scopeId: "ws:pty" }).members[0]!;
    assert.equal(mbr.pendingWakeSeq, undefined);
    assert.equal(mbr.cursors.lastDeliveredSeq, 1);

    // 3. Human intervenes -> auto-delivery pauses until next idle
    await svc.recordHumanIntervened({ scopeId: "ws:pty", ptyId: "pty_1" });
    await svc.post({
      scopeId: "ws:pty",
      author: { handle: "next" },
      to: ["claude-1"],
      kind: "msg",
      summary: "Queued during human typing",
    });
    await tick(20);
    assert.equal(delivered.length, 1, "must not collide with human intervention");
    mbr = svc.status({ scopeId: "ws:pty" }).members[0]!;
    assert.ok((mbr.pendingWakeSeq ?? 0) >= 3);

    // Next idle clears human intervention and flushes
    await svc.onPtyStateChanged({ scopeId: "ws:pty", ptyId: "pty_1", oscState: "idle" });
    assert.equal(delivered.length, 2);
    assert.match(delivered[1]!.text, /Queued during human typing/);

    // 4. Active board.wait waiter wakes directly with ZERO PTY injection!
    const head = svc.status({ scopeId: "ws:pty" }).scope.headSeq;
    const waitPromise = svc.wait({
      scopeId: "ws:pty",
      since: head,
      handle: "claude-1",
      mentionsOnly: true,
      timeoutMs: 3_000,
    });
    await svc.post({
      scopeId: "ws:pty",
      author: { handle: "next" },
      to: ["claude-1"],
      kind: "msg",
      summary: "Wakes waiter without PTY injection",
    });
    const woke = await waitPromise;
    assert.equal(woke.woke, true);
    await tick(20);
    assert.equal(delivered.length, 2, "must not inject into PTY when waiter already woke");

    // 5. Failed delivery ACK does NOT advance lastDeliveredSeq
    acceptDeliveries = false;
    const beforeDeliveredSeq = svc.status({ scopeId: "ws:pty" }).members[0]!.cursors.lastDeliveredSeq;
    await svc.post({
      scopeId: "ws:pty",
      author: { handle: "next" },
      to: ["claude-1"],
      kind: "msg",
      summary: "Will fail submit",
    });
    await tick(20);
    assert.equal(
      svc.status({ scopeId: "ws:pty" }).members[0]!.cursors.lastDeliveredSeq,
      beforeDeliveredSeq,
    );
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("zero-token stall detector emits ONE deduplicated stall, updates scope-index, suppresses on blocked/human_intervened", async () => {
  const stateDir = makeTempStateDir("stall");
  let now = 1_000_000;
  const svc = new AgentBoardService({
    stateDir,
    clock: () => now,
    stallCheckIntervalMs: 0,
    stallThresholdMs: 60_000,
    deliverToPty: async () => ({ ok: true }),
  });

  try {
    await svc.registerMember({
      scopeId: "ws:stall-test",
      handle: "worker-stalled",
      binding: { transport: "managed_pty", ptyId: "pty_s1" },
      state: "idle_alive",
    });
    await svc.registerMember({
      scopeId: "ws:stall-test",
      handle: "worker-blocked",
      binding: { transport: "managed_pty", ptyId: "pty_s2" },
      state: "idle_alive",
    });
    await svc.registerMember({
      scopeId: "ws:stall-test",
      handle: "worker-human",
      binding: { transport: "managed_pty", ptyId: "pty_s3" },
      state: "idle_alive",
    });

    // Deliver briefs to all 3
    await svc.post({
      scopeId: "ws:stall-test",
      author: { handle: "next" },
      to: ["worker-stalled", "worker-blocked", "worker-human"],
      kind: "brief",
      summary: "Start work",
    });
    await tick(25);

    // Mark worker-blocked as blocked and worker-human as human_intervened
    await svc.onPtyStateChanged({
      scopeId: "ws:stall-test",
      ptyId: "pty_s2",
      oscState: "blocked",
    });
    await svc.recordHumanIntervened({
      scopeId: "ws:stall-test",
      ptyId: "pty_s3",
    });

    // Before threshold: no stalls
    now += 30_000;
    assert.equal((await svc.detectStallsOnce()).length, 0);

    // Past threshold: ONLY worker-stalled fires!
    now += 40_000;
    const firstSweep = await svc.detectStallsOnce();
    assert.equal(firstSweep.length, 1);
    assert.equal(firstSweep[0]!.kind, "stall");
    assert.deepEqual(firstSweep[0]!.to, ["next"]);
    assert.deepEqual(firstSweep[0]!.refs, ["#1"]);
    assert.equal(firstSweep[0]!.idempotencyKey, "stall:worker-stalled:1");

    // Scope index lists stalled handle
    const scopes = svc.listScopes().index.scopes;
    assert.deepEqual(scopes[0]!.stalledHandles, ["worker-stalled"]);

    // Repeated sweeps deduplicate (0 new stall events!)
    now += 120_000;
    const secondSweep = await svc.detectStallsOnce();
    assert.equal(secondSweep.length, 0);

    // Once worker-stalled posts back, it clears from stalledHandles
    await svc.post({
      scopeId: "ws:stall-test",
      author: { handle: "worker-stalled" },
      to: ["next"],
      kind: "done",
      summary: "Recovered and finished",
    });
    assert.deepEqual(svc.listScopes().index.scopes[0]!.stalledHandles, []);
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("silent-turn auto-nudge fires strictly ONCE per delivered seq after nudgeSettleMs and never loops", async () => {
  const stateDir = makeTempStateDir("nudge-once");
  let now = 200_000;
  const delivered: Array<{ ptyId: string; text: string }> = [];

  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    nudgeSettleMs: 300,
    deliverToPty: async (ptyId, text) => {
      delivered.push({ ptyId, text });
      return { ok: true };
    },
  });

  try {
    await svc.registerMember({
      scopeId: "ws:nudge-once",
      handle: "worker-1",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_n1" },
      state: "idle_alive",
    });

    // 1. Deliver brief #1
    await svc.post({
      scopeId: "ws:nudge-once",
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "brief",
      summary: "Implement feature X",
    });
    await tick(20);
    assert.equal(delivered.length, 1);
    assert.equal(svc.status({ scopeId: "ws:nudge-once" }).members[0]!.cursors.lastDeliveredSeq, 1);

    // 2. Worker enters working, then finishes turn silently (idle) without posting
    await svc.onPtyStateChanged({ scopeId: "ws:nudge-once", ptyId: "pty_n1", oscState: "working" });
    await svc.onPtyStateChanged({ scopeId: "ws:nudge-once", ptyId: "pty_n1", oscState: "idle" });
    assert.equal(svc.pendingNudgeCount("ws:nudge-once"), 1);

    // Before settle timer expires -> still no nudge
    await tick(15);
    assert.equal(delivered.length, 1);

    // After nudgeSettleMs -> EXACTLY ONE nudge event + ONE nudge doorbell
    await tick(600);
    assert.equal(svc.pendingNudgeCount("ws:nudge-once"), 0);
    assert.equal(delivered.length, 2);
    assert.match(delivered[1]!.text, /\[board nudge scope=ws:nudge-once seq=#1\]/);

    const read1 = svc.read({ scopeId: "ws:nudge-once", since: 0 });
    const nudges1 = read1.events.filter((e) => e.kind === "nudge");
    assert.equal(nudges1.length, 1);
    assert.equal(nudges1[0]!.author.handle, "system");
    assert.deepEqual(nudges1[0]!.to, ["worker-1"]);
    assert.deepEqual(nudges1[0]!.refs, ["#1"]);
    assert.equal(nudges1[0]!.idempotencyKey, "nudge:worker-1:1");

    // CRITICAL: lastNudgedSeq === 1, lastDeliveredSeq STILL === 1 (nudge did NOT increment lastDeliveredSeq!)
    const memberAfterNudge = svc.status({ scopeId: "ws:nudge-once" }).members[0]!;
    assert.equal(memberAfterNudge.cursors.lastNudgedSeq, 1);
    assert.equal(memberAfterNudge.cursors.lastDeliveredSeq, 1);

    // 3. Second working -> idle for the SAME lastDeliveredSeq (1) MUST NOT nudge again (strict 1x cap)
    await svc.onPtyStateChanged({ scopeId: "ws:nudge-once", ptyId: "pty_n1", oscState: "working" });
    await svc.onPtyStateChanged({ scopeId: "ws:nudge-once", ptyId: "pty_n1", oscState: "idle" });
    assert.equal(svc.pendingNudgeCount("ws:nudge-once"), 0);
    await tick(600);
    assert.equal(delivered.length, 2, "must never nudge twice for the same delivered seq");
    assert.equal(
      svc.read({ scopeId: "ws:nudge-once", since: 0 }).events.filter((e) => e.kind === "nudge").length,
      1,
    );

    // 4. A brand-new delivered brief (#3) gets its own 1x nudge if the worker goes silent again
    await svc.post({
      scopeId: "ws:nudge-once",
      author: { handle: "next" },
      to: ["worker-1"],
      kind: "msg",
      summary: "Follow-up task",
    });
    await tick(20);
    assert.equal(delivered.length, 3);
    assert.equal(svc.status({ scopeId: "ws:nudge-once" }).members[0]!.cursors.lastDeliveredSeq, 3);

    // registerMember state transition working -> idle_alive also triggers silent-turn nudge
    await svc.registerMember({
      scopeId: "ws:nudge-once",
      handle: "worker-1",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_n1" },
      state: "working",
    });
    await svc.registerMember({
      scopeId: "ws:nudge-once",
      handle: "worker-1",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_n1" },
      state: "idle_alive",
    });
    await tick(600);
    assert.equal(delivered.length, 4);
    assert.match(delivered[3]!.text, /\[board nudge scope=ws:nudge-once seq=#3\]/);
    assert.equal(svc.status({ scopeId: "ws:nudge-once" }).members[0]!.cursors.lastNudgedSeq, 3);
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("silent-turn nudge is cancelled by post, resume working, blocked, human_intervened, exit, board.wait, newer delivery, or nudgeSettleMs=0", async () => {
  const stateDir = makeTempStateDir("nudge-cancel");
  let now = 300_000;
  const delivered: Array<{ ptyId: string; text: string }> = [];

  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    nudgeSettleMs: 400,
    deliverToPty: async (ptyId, text) => {
      delivered.push({ ptyId, text });
      return { ok: true };
    },
  });

  try {
    const scopeId = "ws:nudge-cancel";
    const handles = [
      "w-post",
      "w-resume",
      "w-blocked",
      "w-human-after",
      "w-human-during",
      "w-exit",
      "w-wait",
      "w-newseq",
    ] as const;

    for (const h of handles) {
      await svc.registerMember({
        scopeId,
        handle: h,
        binding: { transport: "managed_pty", ptyId: `pty_${h}` },
        state: "idle_alive",
      });
    }

    // Deliver initial brief #1 to all workers
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: [...handles],
      kind: "brief",
      summary: "Work on task 1",
    });
    await tick(25);
    const baselineDeliveries = delivered.length;
    assert.equal(baselineDeliveries, handles.length);

    // All enter working
    for (const h of handles) {
      await svc.onPtyStateChanged({ scopeId, ptyId: `pty_${h}`, oscState: "working" });
    }
    // w-human-during receives human intervention while working (so its working->idle turn is human-driven)
    await svc.recordHumanIntervened({ scopeId, ptyId: "pty_w-human-during" });

    // All transition to idle -> timers armed for everyone except w-human-during
    for (const h of handles) {
      await svc.onPtyStateChanged({ scopeId, ptyId: `pty_${h}`, oscState: "idle" });
    }
    assert.equal(svc.pendingNudgeCount(scopeId), handles.length - 1);

    // 1. w-post posts before settle expires
    await svc.post({
      scopeId,
      author: { handle: "w-post" },
      to: ["next"],
      kind: "done",
      summary: "Finished cleanly",
    });

    // 2. w-resume resumes working before settle expires
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_w-resume", oscState: "working" });

    // 3. w-blocked becomes blocked before settle expires
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_w-blocked", oscState: "blocked" });

    // 4. w-human-after gets human intervention before settle expires
    await svc.recordHumanIntervened({ scopeId, ptyId: "pty_w-human-after" });

    // 5. w-exit exits before settle expires
    await svc.onPtyExited({ scopeId, ptyId: "pty_w-exit", exitCode: 0 });

    // 6. w-wait parks via board.wait before settle expires
    const headNow = svc.status({ scopeId }).scope.headSeq;
    const waitAbort = new AbortController();
    const parkedWait = svc.wait(
      { scopeId, since: headNow, handle: "w-wait", mentionsOnly: true, timeoutMs: 5_000 },
      { signal: waitAbort.signal },
    );

    // 7. w-newseq receives a newer delivered seq before settle expires -> cancels old #1 nudge,
    //    and once w-newseq wakes into working on the superseding brief, the new safety-net nudge cancels too.
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: ["w-newseq"],
      kind: "msg",
      summary: "Superseding brief",
    });
    await tick(20);
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_w-newseq", oscState: "working" });

    assert.equal(svc.pendingNudgeCount(scopeId), 0, "all pending nudges should be cancelled");

    // Wait well past nudgeSettleMs -> ZERO nudges emitted!
    await tick(700);
    const nudges = svc.read({ scopeId, since: 0 }).events.filter((e) => e.kind === "nudge");
    assert.equal(nudges.length, 0);
    // Only the 1 extra delivery for w-newseq's superseding brief
    assert.equal(delivered.length, baselineDeliveries + 1);

    waitAbort.abort();
    await assert.rejects(parkedWait);
  } finally {
    svc.dispose();
  }

  // Verify nudgeSettleMs: 0 completely disables silent-turn nudge
  const svcDisabled = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    nudgeSettleMs: 0,
    deliverToPty: async (ptyId, text) => {
      delivered.push({ ptyId, text });
      return { ok: true };
    },
  });
  try {
    await svcDisabled.registerMember({
      scopeId: "ws:nudge-disabled",
      handle: "worker-off",
      binding: { transport: "managed_pty", ptyId: "pty_off" },
      state: "idle_alive",
    });
    await svcDisabled.post({
      scopeId: "ws:nudge-disabled",
      author: { handle: "next" },
      to: ["worker-off"],
      kind: "brief",
      summary: "Task with nudge disabled",
    });
    await tick(20);
    await svcDisabled.onPtyStateChanged({
      scopeId: "ws:nudge-disabled",
      ptyId: "pty_off",
      oscState: "working",
    });
    await svcDisabled.onPtyStateChanged({
      scopeId: "ws:nudge-disabled",
      ptyId: "pty_off",
      oscState: "idle",
    });
    assert.equal(svcDisabled.pendingNudgeCount("ws:nudge-disabled"), 0);
    await tick(50);
    assert.equal(
      svcDisabled
        .read({ scopeId: "ws:nudge-disabled", since: 0 })
        .events.filter((e) => e.kind === "nudge").length,
      0,
    );
  } finally {
    svcDisabled.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("after single silent-turn nudge, unchanged silence still escalates ONCE to ['next'] at stallThresholdMs and dispose() cleans pending timers", async () => {
  const stateDir = makeTempStateDir("nudge-then-stall");
  let now = 1_000_000;
  const delivered: Array<{ ptyId: string; text: string }> = [];

  const svc = new AgentBoardService({
    stateDir,
    clock: () => now,
    stallCheckIntervalMs: 0,
    stallThresholdMs: 60_000,
    nudgeSettleMs: 300,
    deliverToPty: async (ptyId, text) => {
      delivered.push({ ptyId, text });
      return { ok: true };
    },
  });

  try {
    await svc.registerMember({
      scopeId: "ws:nudge-stall",
      handle: "worker-silent",
      binding: { transport: "managed_pty", ptyId: "pty_silent" },
      state: "idle_alive",
    });

    await svc.post({
      scopeId: "ws:nudge-stall",
      author: { handle: "next" },
      to: ["worker-silent"],
      kind: "brief",
      summary: "Run migration check",
    });
    await tick(20);

    // Worker goes working -> idle at t = 1_005_000
    now = 1_005_000;
    await svc.onPtyStateChanged({
      scopeId: "ws:nudge-stall",
      ptyId: "pty_silent",
      oscState: "working",
    });
    await svc.onPtyStateChanged({
      scopeId: "ws:nudge-stall",
      ptyId: "pty_silent",
      oscState: "idle",
    });
    const activityAtIdle = svc.status({ scopeId: "ws:nudge-stall" }).members[0]!.cursors
      .lastActivityAt;
    assert.equal(activityAtIdle, 1_005_000);

    // Advance fake clock by 20s BEFORE nudge fires to prove nudge does NOT reset lastActivityAt!
    now = 1_025_000;
    await tick(600);

    const eventsAfterNudge = svc.read({ scopeId: "ws:nudge-stall", since: 0 }).events;
    assert.equal(eventsAfterNudge.filter((e) => e.kind === "nudge").length, 1);
    const memberAfterNudge = svc.status({ scopeId: "ws:nudge-stall" }).members[0]!;
    assert.equal(memberAfterNudge.cursors.lastNudgedSeq, 1);
    assert.equal(memberAfterNudge.cursors.lastDeliveredSeq, 1);
    assert.equal(
      memberAfterNudge.cursors.lastActivityAt,
      activityAtIdle,
      "nudge must not reset lastActivityAt",
    );

    // At 1_005_000 + 60_000 = 1_065_000 (only 40s after nudge, 60s after idle!), stall fires ONCE to ["next"]
    now = 1_065_000;
    const stallSweep = await svc.detectStallsOnce();
    assert.equal(stallSweep.length, 1);
    assert.equal(stallSweep[0]!.kind, "stall");
    assert.deepEqual(stallSweep[0]!.to, ["next"]);
    assert.deepEqual(stallSweep[0]!.refs, ["#1"]);
    assert.equal(stallSweep[0]!.idempotencyKey, "stall:worker-silent:1");

    // Repeated sweeps deduplicate (still 0 additional stalls)
    now = 1_200_000;
    assert.equal((await svc.detectStallsOnce()).length, 0);

    // Now test clean timer disposal on dispose(): arm a nudge for a second worker and dispose immediately
    await svc.registerMember({
      scopeId: "ws:nudge-stall",
      handle: "worker-dispose",
      binding: { transport: "managed_pty", ptyId: "pty_dispose" },
      state: "idle_alive",
    });
    await svc.post({
      scopeId: "ws:nudge-stall",
      author: { handle: "next" },
      to: ["worker-dispose"],
      kind: "brief",
      summary: "Will dispose before nudge fires",
    });
    await tick(20);
    await svc.onPtyStateChanged({
      scopeId: "ws:nudge-stall",
      ptyId: "pty_dispose",
      oscState: "working",
    });
    await svc.onPtyStateChanged({
      scopeId: "ws:nudge-stall",
      ptyId: "pty_dispose",
      oscState: "idle",
    });
    assert.equal(svc.pendingNudgeCount("ws:nudge-stall"), 1);

    const deliveriesBeforeDispose = delivered.length;
    svc.dispose();
    assert.equal(svc.pendingNudgeCount("ws:nudge-stall"), 0);

    await tick(600);
    assert.equal(delivered.length, deliveriesBeforeDispose, "disposed service must never fire nudge");

    // Verify persisted lastNudgedSeq survives restart (prevents duplicate nudge on reload)
    const svcReloaded = new AgentBoardService({
      stateDir,
      clock: () => now,
      stallCheckIntervalMs: 0,
      nudgeSettleMs: 40,
      deliverToPty: async (ptyId, text) => {
        delivered.push({ ptyId, text });
        return { ok: true };
      },
    });
    try {
      const reloadedMember = svcReloaded
        .status({ scopeId: "ws:nudge-stall" })
        .members.find((m) => m.handle === "worker-silent")!;
      assert.equal(reloadedMember.cursors.lastNudgedSeq, 1);

      await svcReloaded.onPtyStateChanged({
        scopeId: "ws:nudge-stall",
        ptyId: "pty_silent",
        oscState: "working",
      });
      await svcReloaded.onPtyStateChanged({
        scopeId: "ws:nudge-stall",
        ptyId: "pty_silent",
        oscState: "idle",
      });
      assert.equal(svcReloaded.pendingNudgeCount("ws:nudge-stall"), 0);
      await tick(80);
      assert.equal(
        svcReloaded
          .read({ scopeId: "ws:nudge-stall", since: 0 })
          .events.filter((e) => e.kind === "nudge").length,
        1,
      );
    } finally {
      svcReloaded.dispose();
    }
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("human_intervened delivers notification to registered coordinator 'next' without marking 'next' intervened or skipping on undefined ptyId", async () => {
  const stateDir = makeTempStateDir("human-next");
  let now = 500_000;
  const nextDeliveries: Array<{ latestSeq: number; kinds: string[]; doorbellText: string }> = [];
  const ptyDeliveries: Array<{ ptyId: string; text: string }> = [];

  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    deliverToPty: async (ptyId, text) => {
      ptyDeliveries.push({ ptyId, text });
      return { ok: true };
    },
    deliverers: [
      {
        transport: "dsh_native",
        async deliver(ctx) {
          nextDeliveries.push({
            latestSeq: ctx.latestSeq,
            kinds: ctx.events.map((e) => e.kind),
            doorbellText: ctx.doorbellText,
          });
          return { delivered: true };
        },
      },
    ],
  });

  try {
    const scopeId = "ws:human-next";
    // Register coordinator "next" (dsh_native, ptyId: undefined) and two workers (one PTY, one external_sync without ptyId)
    await svc.registerMember({
      scopeId,
      handle: "next",
      binding: { transport: "dsh_native", nativeSessionId: "parent-1" },
      state: "idle_alive",
    });
    await svc.registerMember({
      scopeId,
      handle: "coder-1",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_coder1" },
      state: "working",
    });
    await svc.registerMember({
      scopeId,
      handle: "ext-worker",
      binding: { transport: "external_sync", engine: "claude", nativeSessionId: "ext-1" },
      state: "working",
    });

    // 1. PTY worker receives direct human input -> "next" must receive notification and stay NOT intervened!
    await svc.recordHumanIntervened({ scopeId, ptyId: "pty_coder1" });
    await tick(25);
    assert.equal(svc.isHumanIntervened(undefined, scopeId, "coder-1"), true);
    assert.equal(
      svc.isHumanIntervened(undefined, scopeId, "next"),
      false,
      "notification recipient 'next' must NEVER be marked human_intervened",
    );
    assert.equal(nextDeliveries.length, 1);
    assert.ok(nextDeliveries[0]!.kinds.includes("human_intervened"));

    // 2. Non-PTY worker (author.ptyId === undefined) receives human intervention -> undefined === undefined must NOT skip "next"!
    await svc.recordHumanIntervened({ scopeId, handle: "ext-worker" });
    await tick(25);
    assert.equal(svc.isHumanIntervened(undefined, scopeId, "ext-worker"), true);
    assert.equal(svc.isHumanIntervened(undefined, scopeId, "next"), false);
    assert.equal(nextDeliveries.length, 2);
    assert.ok(nextDeliveries[1]!.kinds.includes("human_intervened"));

    // 3. Subsequent normal events to "next" are NOT permanently blocked!
    await svc.post({
      scopeId,
      author: { handle: "coder-1" },
      to: ["next"],
      kind: "done",
      summary: "Finished after user guidance",
    });
    await tick(25);
    assert.equal(nextDeliveries.length, 3);
    assert.match(nextDeliveries[2]!.doorbellText, /Finished after user guidance/);

    // Meanwhile coder-1 itself remains paused for auto-delivery while human-intervened
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: ["coder-1"],
      kind: "msg",
      summary: "Hold while human typing",
    });
    await tick(20);
    assert.equal(ptyDeliveries.length, 0);
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("registerMember migrates auto-derived placeholder for same ptyId and lifecycle hooks update all members bound to ptyId", async () => {
  const stateDir = makeTempStateDir("multi-pty-members");
  let now = 600_000;
  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    nudgeSettleMs: 40,
    deliverToPty: async () => ({ ok: true }),
  });

  try {
    const scopeId = "ws:pty-binding";
    const realPtyId = "pty_abcdef123456";

    // Auto-derived placeholder created first on spawn and already working
    await svc.registerMember(
      {
        scopeId,
        handle: "codex-abcdef123456",
        binding: { transport: "managed_pty", engine: "codex", ptyId: realPtyId },
        state: "working",
      },
      { autoDerived: true },
    );
    assert.equal(svc.status({ scopeId }).scope.activeMembers, 1);

    // Explicit logical handle coder-1 registers for same ptyId -> migrates/removes placeholder and inherits working state!
    const reg = await svc.registerMember({
      scopeId,
      handle: "coder-1",
      binding: { transport: "managed_pty", engine: "codex", ptyId: realPtyId },
    });
    assert.equal(reg.member.handle, "coder-1");
    assert.equal(reg.member.state, "working");
    assert.equal(reg.scope.activeMembers, 1);
    assert.deepEqual(
      svc.status({ scopeId }).members.map((m) => m.handle),
      ["coder-1"],
    );

    // Two explicit logical members sharing one ptyId both receive OSC, human_intervened, and exit transitions!
    await svc.registerMember({
      scopeId,
      handle: "reviewer-1",
      binding: { transport: "managed_pty", engine: "codex", ptyId: realPtyId },
      state: "working",
    });
    assert.equal(svc.status({ scopeId }).members.length, 2);

    await svc.onPtyStateChanged({ scopeId, ptyId: realPtyId, oscState: "idle" });
    for (const m of svc.status({ scopeId }).members) {
      assert.equal(m.state, "idle_alive");
    }

    await svc.recordHumanIntervened({ scopeId, ptyId: realPtyId });
    assert.equal(svc.isHumanIntervened(undefined, scopeId, "coder-1"), true);
    assert.equal(svc.isHumanIntervened(undefined, scopeId, "reviewer-1"), true);

    await svc.onPtyExited({ scopeId, ptyId: realPtyId, killed: true });
    for (const m of svc.status({ scopeId }).members) {
      assert.equal(m.state, "killed");
    }
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("board.wait truncates oversized event batches within response budget and ONLY advances lastReadSeq to returned max seq", async () => {
  const stateDir = makeTempStateDir("wait-budget");
  let now = 700_000;
  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    maxResponseBytes: 4096, // small budget to verify exact cursor semantics on both immediate & parked waits
  });

  try {
    const scopeId = "ws:wait-budget";
    await svc.registerMember({
      scopeId,
      handle: "reader",
      binding: { transport: "dsh_native" },
    });

    // Post 25 events with ~300 byte summaries (> 7.5 KB total > 4096 byte budget)
    for (let i = 1; i <= 25; i++) {
      await svc.post({
        scopeId,
        author: { handle: "next" },
        to: ["reader"],
        kind: "msg",
        summary: `Event #${i}: ${"x".repeat(260)}`,
      });
    }

    // 1. Immediate board.wait returns truncated prefix and ONLY advances lastReadSeq to max returned seq!
    const batch1 = await svc.wait({
      scopeId,
      since: 0,
      handle: "reader",
      mentionsOnly: true,
      timeoutMs: 1_000,
    });
    assert.equal(batch1.woke, true);
    assert.equal(batch1.truncated, true);
    assert.equal(batch1.headSeq, 25);
    assert.ok(batch1.events.length > 0 && batch1.events.length < 25);
    const batch1MaxSeq = batch1.events[batch1.events.length - 1]!.seq;
    assert.equal(
      svc.status({ scopeId }).members.find((m) => m.handle === "reader")!.cursors.lastReadSeq,
      batch1MaxSeq,
      "lastReadSeq must NOT jump to headSeq past unreturned events",
    );

    // 2. Draining from batch1MaxSeq cleanly reaches headSeq === 25 without missing any event
    let cursor = batch1MaxSeq;
    const seenSeqs = batch1.events.map((e) => e.seq);
    while (cursor < 25) {
      const next = await svc.wait({
        scopeId,
        since: cursor,
        handle: "reader",
        mentionsOnly: true,
        timeoutMs: 1_000,
      });
      assert.equal(next.woke, true);
      for (const ev of next.events) seenSeqs.push(ev.seq);
      cursor = next.events[next.events.length - 1]!.seq;
      assert.equal(
        svc.status({ scopeId }).members.find((m) => m.handle === "reader")!.cursors.lastReadSeq,
        cursor,
      );
    }
    assert.equal(seenSeqs.length, 25);
    assert.equal(seenSeqs[24], 25);

    // 3. Parked waiter waking after many non-matching events also respects budget & cursor semantics
    const parked = svc.wait({
      scopeId,
      since: 25,
      handle: "reader",
      mentionsOnly: true,
      timeoutMs: 3_000,
    });
    for (let i = 26; i <= 40; i++) {
      await svc.post({
        scopeId,
        author: { handle: "next" },
        to: i === 40 ? ["reader"] : ["other-worker"],
        kind: "msg",
        summary: `Parked event #${i}: ${"y".repeat(260)}`,
      });
    }
    const wokeBatch = await parked;
    assert.equal(wokeBatch.woke, true);
    assert.equal(wokeBatch.truncated, true);
    assert.equal(wokeBatch.headSeq, 40);
    const wokeMaxSeq = wokeBatch.events[wokeBatch.events.length - 1]!.seq;
    assert.ok(wokeMaxSeq < 40);
    assert.equal(
      svc.status({ scopeId }).members.find((m) => m.handle === "reader")!.cursors.lastReadSeq,
      wokeMaxSeq,
    );
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("silent-turn auto-nudge skips scheduling and writing kind:'nudge' when member has no available deliverer", async () => {
  const stateDir = makeTempStateDir("nudge-no-deliverer");
  let now = 800_000;
  // No deliverers registered for external_sync or dsh_native!
  const svc = new AgentBoardService({
    stateDir,
    clock: () => ++now,
    stallCheckIntervalMs: 0,
    nudgeSettleMs: 30,
    deliverToPty: async () => ({ ok: true }),
  });

  try {
    const scopeId = "ws:nudge-no-deliverer";
    await svc.registerMember({
      scopeId,
      handle: "ext-1",
      binding: { transport: "external_sync", engine: "claude", nativeSessionId: "s-1" },
      state: "idle_alive",
    });

    // Wake ext-1 via board.wait so lastDeliveredSeq advances to 1 without a deliverer
    const waitP = svc.wait({ scopeId, since: 0, handle: "ext-1", mentionsOnly: true, timeoutMs: 2_000 });
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: ["ext-1"],
      kind: "brief",
      summary: "Work via external sync",
    });
    await waitP;
    assert.equal(svc.status({ scopeId }).members[0]!.cursors.lastDeliveredSeq, 1);

    // Transition working -> idle_alive without posting
    await svc.registerMember({
      scopeId,
      handle: "ext-1",
      binding: { transport: "external_sync", engine: "claude", nativeSessionId: "s-1" },
      state: "working",
    });
    await svc.registerMember({
      scopeId,
      handle: "ext-1",
      binding: { transport: "external_sync", engine: "claude", nativeSessionId: "s-1" },
      state: "idle_alive",
    });

    assert.equal(svc.pendingNudgeCount(scopeId), 0, "must not arm nudge timer when no deliverer exists");
    await tick(80);
    assert.equal(
      svc.read({ scopeId, since: 0 }).events.filter((e) => e.kind === "nudge").length,
      0,
      "must not write fake nudge event without deliverer",
    );
    assert.equal(svc.status({ scopeId }).members[0]!.cursors.lastNudgedSeq, undefined);
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Bug #3: advanceAuthorPostCursor=false preserves lastPostSeq for nudge/stall while explicit agent post(blocked) advances it", async () => {
  const stateDir = makeTempStateDir("bug3-post-cursor");
  let now = 900_000;
  const delivered: Array<{ ptyId: string; text: string }> = [];

  const svc = new AgentBoardService({
    stateDir,
    clock: () => now,
    stallCheckIntervalMs: 0,
    stallThresholdMs: 30_000,
    nudgeSettleMs: 300,
    deliverToPty: async (ptyId, text) => {
      delivered.push({ ptyId, text });
      return { ok: true };
    },
  });

  try {
    const scopeId = "ws:bug3-cursor";
    await svc.registerMember({
      scopeId,
      handle: "w-osc",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_osc" },
      state: "idle_alive",
    });
    await svc.registerMember({
      scopeId,
      handle: "w-explicit",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_explicit" },
      state: "idle_alive",
    });

    // Deliver brief #1 to both workers
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: ["w-osc", "w-explicit"],
      kind: "brief",
      summary: "Start work and report",
    });
    await tick(20);

    // Both start working (cancelling post-delivery safety-net nudge)
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_osc", oscState: "working" });
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_explicit", oscState: "working" });
    assert.equal(svc.pendingNudgeCount(scopeId), 0);

    // w-osc gets a daemon-synthesized OSC blocked event (advanceAuthorPostCursor: false)
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_osc", oscState: "blocked" });
    await svc.post(
      {
        scopeId,
        author: { handle: "w-osc", ptyId: "pty_osc" },
        to: ["next"],
        kind: "blocked",
        summary: "w-osc blocked: transient osc",
      },
      { advanceAuthorPostCursor: false },
    );

    // w-explicit explicitly calls nexting-agent post --kind blocked (default advanceAuthorPostCursor: true)
    await svc.post({
      scopeId,
      author: { handle: "w-explicit", ptyId: "pty_explicit" },
      to: ["next"],
      kind: "blocked",
      summary: "Waiting on user API key",
    });

    const stAfterBlocked = svc.status({ scopeId });
    const oscMbr = stAfterBlocked.members.find((m) => m.handle === "w-osc")!;
    const explicitMbr = stAfterBlocked.members.find((m) => m.handle === "w-explicit")!;
    assert.equal(oscMbr.cursors.lastPostSeq, 0, "daemon-projected OSC blocked must NOT advance lastPostSeq");
    assert.equal(explicitMbr.cursors.lastPostSeq, 3, "explicit agent post(blocked) MUST advance lastPostSeq");

    // Both transition back to working -> idle without posting again
    now += 1_000;
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_osc", oscState: "working" });
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_osc", oscState: "idle" });
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_explicit", oscState: "working" });
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_explicit", oscState: "idle" });

    // ONLY w-osc gets a silent-turn nudge (w-explicit already posted #3 >= delivered #1)
    assert.equal(svc.pendingNudgeCount(scopeId), 1);
    await tick(600);

    const nudges = svc.read({ scopeId, since: 0 }).events.filter((e) => e.kind === "nudge");
    assert.equal(nudges.length, 1);
    assert.deepEqual(nudges[0]!.to, ["w-osc"]);
    assert.deepEqual(nudges[0]!.refs, ["#1"]);

    // Stall detector ALSO still triggers for w-osc (and NOT w-explicit) once threshold passes
    now += 40_000;
    const stalls = await svc.detectStallsOnce();
    assert.equal(stalls.length, 1);
    assert.equal(stalls[0]!.idempotencyKey, "stall:w-osc:1");
  } finally {
    svc.dispose();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("Bug #3: initialDeliverySettleMs delays fromSeq===0 doorbell until settled and post-delivery safety-net 1x nudge rescues swallowed doorbells", async () => {
  const stateDir = makeTempStateDir("bug3-settle-and-rescue");
  const delivered: Array<{ ptyId: string; text: string; at: number }> = [];

  const svc = new AgentBoardService({
    stateDir,
    stallCheckIntervalMs: 0,
    initialDeliverySettleMs: 500,
    nudgeSettleMs: 500,
    deliverToPty: async (ptyId, text) => {
      delivered.push({ ptyId, text, at: Date.now() });
      return { ok: true };
    },
  });

  try {
    const scopeId = "ws:bug3-cold";
    const registeredAt = Date.now();
    await svc.registerMember({
      scopeId,
      handle: "swallow-worker",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_swallow" },
      state: "idle_alive",
    });
    await svc.registerMember({
      scopeId,
      handle: "waking-worker",
      binding: { transport: "managed_pty", engine: "codex", ptyId: "pty_wake" },
      state: "idle_alive",
    });

    // Post brief #1 immediately after spawn
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: ["swallow-worker", "waking-worker"],
      kind: "brief",
      summary: "Cold-start initial brief",
    });

    // Immediately (and even after an early spurious OSC idle at 30ms), delivery MUST be held until initialDeliverySettleMs!
    await tick(30);
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_swallow", oscState: "idle" });
    assert.equal(delivered.length, 0, "fromSeq===0 doorbell must wait for initialDeliverySettleMs");
    assert.equal(svc.pendingInitialDeliveryCount(scopeId), 2);

    // Wait past initialDeliverySettleMs (500ms) -> BOTH receive brief #1, and safety-net nudge timers arm!
    await tick(600);
    assert.equal(svc.pendingInitialDeliveryCount(scopeId), 0);
    assert.equal(delivered.length, 2);
    assert.ok(
      delivered[0]!.at - registeredAt >= 450,
      `Expected initial delivery after settle window, elapsed=${delivered[0]!.at - registeredAt}ms`,
    );

    // waking-worker wakes up and enters working -> its safety-net nudge cancels immediately!
    await svc.onPtyStateChanged({ scopeId, ptyId: "pty_wake", oscState: "working" });
    assert.equal(svc.pendingNudgeCount(scopeId), 1, "only swallow-worker should retain safety-net nudge");

    // swallow-worker NEVER enters working (TUI swallowed doorbell) -> safety-net 1x nudge fires after nudgeSettleMs!
    await tick(700);
    const nudges = svc.read({ scopeId, since: 0 }).events.filter((e) => e.kind === "nudge");
    assert.equal(nudges.length, 1);
    assert.deepEqual(nudges[0]!.to, ["swallow-worker"]);
    assert.deepEqual(nudges[0]!.refs, ["#1"]);

    const swallowDeliveries = delivered.filter((d) => d.ptyId === "pty_swallow");
    assert.equal(swallowDeliveries.length, 2);
    assert.match(swallowDeliveries[1]!.text, /\[board nudge scope=ws:bug3-cold seq=#1\]/);

    // Subsequent delivery (fromSeq > 0) is NOT delayed by initialDeliverySettleMs!
    const beforeSecond = Date.now();
    await svc.post({
      scopeId,
      author: { handle: "next" },
      to: ["swallow-worker"],
      kind: "msg",
      summary: "Immediate follow-up after initial settle",
    });
    await tick(25);
    const followUp = delivered.find((d) => d.text.includes("Immediate follow-up"));
    assert.ok(followUp, "fromSeq > 0 delivery must not wait for initialDeliverySettleMs");
    assert.ok(followUp.at - beforeSecond < 450);
  } finally {
    svc.dispose();
    assert.equal(svc.pendingInitialDeliveryCount(), 0);
    assert.equal(svc.pendingNudgeCount(), 0);
    rmSync(stateDir, { recursive: true, force: true });
  }
});
