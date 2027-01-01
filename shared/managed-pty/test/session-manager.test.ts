import assert from "node:assert/strict";
import test from "node:test";
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  computeOsc7577Mac,
  MANAGED_PTY_LIMITS,
  ManagedPtyClientSession,
  ManagedPtyError,
  OSC7501_CAPABILITY_REPLY,
  type ObservedAgentSession,
  type OscProgramStatus,
  type OscResumeSpec,
  type ServerMessage,
} from "../src/index.js";
import {
  ManagedPtyManager,
  type PtyProcessExit,
  type PtyProcessHandle,
  type PtyProcessSpawnOptions,
} from "../src/host.js";

class FakePty implements PtyProcessHandle {
  pid = 4242;
  written: string[] = [];
  resizes: Array<{ cols: number; rows: number }> = [];
  paused = 0;
  resumed = 0;
  killedWith: Array<string | undefined> = [];

  private dataCb?: (d: string | Uint8Array) => void;
  private exitCb?: (e: PtyProcessExit) => void;

  constructor(public readonly spawnOpts: PtyProcessSpawnOptions) {}

  onData(cb: (d: string | Uint8Array) => void): void {
    this.dataCb = cb;
  }

  onExit(cb: (e: PtyProcessExit) => void): void {
    this.exitCb = cb;
  }

  emitData(data: string | Uint8Array): void {
    this.dataCb?.(data);
  }

  emitExit(exitCode: number | null, signal: string | null = null): void {
    this.exitCb?.({ exitCode, signal });
  }

  write(data: string | Uint8Array): void {
    this.written.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
  }

  resize(cols: number, rows: number): void {
    this.resizes.push({ cols, rows });
  }

  pause(): void {
    this.paused += 1;
  }

  resume(): void {
    this.resumed += 1;
  }

  kill(signal?: string): void {
    this.killedWith.push(signal);
    this.emitExit(0, signal ?? null);
  }
}

// In steps, so the event loop gets its turns even when a busy computer stops the process for a while.
const wait = async (ms: number) => {
  for (let passed = 0; passed < ms; passed += 5) await new Promise<void>((r) => setTimeout(r, 5));
};

test("Mac agent PTYs pin each session's palette for OSC probes and later viewers", async (t) => {
  let fake!: FakePty;
  let appearance: "light" | "dark" = "light";
  const manager = new ManagedPtyManager({
    spawnPty: o => (fake = new FakePty(o)),
    macTerminalAppearance: async () => appearance,
  });
  t.after(() => manager.dispose());
  const spawn = (engine: string) => manager.spawn({ command: engine, cwd: "/example", metadata: { engine } });
  const pi = await spawn("pi");
  appearance = "dark";
  assert.equal(fake.spawnOpts.envOverrides?.TERM_THEME, "light");
  assert.equal(manager.setTheme({ colorScheme: "dark" }, pi.ptyId).updated, 0);
  assert.equal(manager.setTheme({ colorScheme: "dark" }).updated, 0);
  fake.emitData("\x1b]10;?\x07\x1b]11;?\x07\x1b]4;2;?\x07");
  await wait(30);
  assert.equal(manager.inspect(pi.ptyId).metadata.terminalAppearance, "light");
  assert.deepEqual(fake.written, [
    "\x1b]10;rgb:3838/3a3a/4242\x1b\\", "\x1b]11;rgb:fafa/fafa/fafa\x1b\\", "\x1b]4;2;rgb:5050/a1a1/4f4f\x1b\\",
  ]);
  for (const engine of ["codex", "claude", "cursor", "grok", "opencode", "kimi", "gemini", "antigravity"]) {
    const session = await spawn(engine);
    assert.equal(session.metadata.terminalAppearance, "dark");
    fake.emitData("\x1b]10;?\x07\x1b]11;?\x07");
    await wait(30);
    assert.deepEqual(fake.written, ["\x1b]10;rgb:ffff/ffff/ffff\x1b\\", "\x1b]11;rgb:2828/2c2c/3434\x1b\\"]);
  }
  appearance = "light";
  for (const engine of ["codex", "claude"]) {
    assert.equal((await spawn(engine)).metadata.terminalAppearance, "light");
    fake.emitData("\x1b]11;?\x07");
    await wait(30);
    assert.deepEqual(fake.written, ["\x1b]11;rgb:fafa/fafa/fafa\x1b\\"]);
  }
  for (const engine of ["shell", "other"]) {
    assert.equal((await spawn(engine)).metadata.terminalAppearance, undefined);
  }
});

test("Multi-attach observe/control enforces resize lease, takeover downgrade, and keeps geometry on detach", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    coalesceMs: 5,
    resizeDebounceMs: 0,
  });

  const summary = await manager.spawn({
    command: "claude",
    cwd: "/workspace/app",
    cols: 140,
    rows: 40,
    metadata: { engine: "claude", workspaceId: "ws-1", matterId: "m-1" },
  });

  const desktopEvents: ServerMessage[] = [];
  const mobileEvents: ServerMessage[] = [];

  // Desktop attaches as control at 140x40
  await manager.attach({
    requestId: "r1",
    clientId: "desktop-1",
    ptyId: summary.ptyId,
    mode: "control",
    cols: 140,
    rows: 40,
    sink: (m) => {
      desktopEvents.push(m);
    },
  });

  // Mobile attaches as observe (even passing narrow cols: 48, rows: 24 -> MUST NOT resize!)
  await manager.attach({
    requestId: "r2",
    clientId: "mobile-1",
    ptyId: summary.ptyId,
    mode: "observe",
    cols: 48,
    rows: 24,
    sink: (m) => {
      mobileEvents.push(m);
    },
  });

  const deskAttach = desktopEvents.find((e) => e.type === "pty.attached")!;
  const mobAttach = mobileEvents.find((e) => e.type === "pty.attached")!;
  assert.equal(deskAttach.type, "pty.attached");
  assert.equal(mobAttach.type, "pty.attached");
  assert.equal(deskAttach.mode, "control");
  assert.equal(mobAttach.mode, "observe");
  assert.equal(mobAttach.cols, 140);
  assert.equal(mobAttach.rows, 40);
  assert.equal(fake.resizes.length, 0);

  // Observer cannot resize or write input
  assert.throws(
    () =>
      manager.resize({
        clientId: "mobile-1",
        ptyId: summary.ptyId,
        attachEpoch: mobAttach.attachEpoch,
        cols: 48,
        rows: 24,
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "observer_resize_forbidden",
  );
  await assert.rejects(
    () =>
      manager.input({
        clientId: "mobile-1",
        ptyId: summary.ptyId,
        attachEpoch: mobAttach.attachEpoch,
        seq: "1",
        dataBase64: Buffer.from("ls\r").toString("base64"),
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "observer_input_forbidden",
  );

  // No-op resize from controller is filtered to prevent resize-redraw storms
  const noop = manager.resize({
    clientId: "desktop-1",
    ptyId: summary.ptyId,
    attachEpoch: deskAttach.attachEpoch,
    cols: 140,
    rows: 40,
  });
  assert.equal(noop.applied, false);
  assert.equal(fake.resizes.length, 0);

  // Mobile cannot claim control without takeover while desktop holds it
  await assert.rejects(
    () =>
      manager.setMode({
        clientId: "mobile-1",
        ptyId: summary.ptyId,
        attachEpoch: mobAttach.attachEpoch,
        mode: "control",
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "control_occupied",
  );

  // Mobile explicit takeover downgrades desktop smoothly to observe and resizes to 80x30
  await manager.setMode({
    clientId: "mobile-1",
    ptyId: summary.ptyId,
    attachEpoch: mobAttach.attachEpoch,
    mode: "control",
    takeover: true,
    cols: 80,
    rows: 30,
  });
  await wait(15);

  const downgraded = desktopEvents.find(
    (e) => e.type === "pty.mode_changed" && e.reason === "downgraded",
  );
  assert.ok(downgraded, "Desktop must be cleanly downgraded to observe on takeover");
  assert.deepEqual(fake.resizes, [{ cols: 80, rows: 30 }]);

  // Detaching controller preserves last geometry (80x30) and frees lease
  manager.detach("mobile-1", summary.ptyId, mobAttach.attachEpoch);
  const inspected = manager.inspect(summary.ptyId);
  assert.equal(inspected.cols, 80);
  assert.equal(inspected.rows, 30);
  assert.equal(inspected.controllerId, null);

  await manager.dispose();
});

test("Slow consumer exceeds lag ceiling and auto-heals via resync_paint without stalling fast viewer", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    coalesceMs: 1,
    creditBytes: 128,
    slowConsumerResyncBytes: 512,
  });

  const summary = await manager.spawn({
    command: "sh",
    cwd: "/tmp-virtual",
    cols: 80,
    rows: 24,
  });

  const fastReceived: string[] = [];
  let fastEpoch = "";
  await manager.attach({
    requestId: "f1",
    clientId: "desktop-fast",
    ptyId: summary.ptyId,
    mode: "control",
    sink: (msg) => {
      if (msg.type === "pty.attached") fastEpoch = msg.attachEpoch;
      if (msg.type === "pty.data") {
        fastReceived.push(Buffer.from(msg.dataBase64, "base64").toString("utf8"));
        manager.credit({
          clientId: "desktop-fast",
          ptyId: summary.ptyId,
          attachEpoch: fastEpoch,
          ackOffset: msg.nextOffset,
        });
      }
    },
  });

  const slowEvents: ServerMessage[] = [];
  let slowEpoch = "";
  let slowLastSentOffset = "0";
  await manager.attach({
    requestId: "s1",
    clientId: "mobile-slow",
    ptyId: summary.ptyId,
    mode: "observe",
    sink: (msg) => {
      if (msg.type === "pty.attached") {
        slowEpoch = msg.attachEpoch;
        slowLastSentOffset = msg.cutOffset;
      } else if (msg.type === "pty.data") {
        slowLastSentOffset = msg.nextOffset;
      }
      // Deliberately withholds credit during burst -> simulates stalled mobile network!
      slowEvents.push(msg);
    },
  });

  // Burst > 1 KiB of output so slow consumer trips 512B lag threshold while fast consumer keeps up
  for (let i = 0; i < 12; i++) {
    fake.emitData(`BURST-LINE-${i}-` + "X".repeat(100) + "\r\n");
    await wait(5);
  }
  await wait(30);

  const fastAll = fastReceived.join("");
  assert.ok(fastAll.includes("BURST-LINE-0-"), "Fast consumer must receive start of burst");
  assert.ok(fastAll.includes("BURST-LINE-11-"), "Fast consumer must receive end of burst");

  // While stalled with zero credit, host MUST NOT spam intermediate resync paints!
  assert.equal(
    slowEvents.filter((e) => e.type === "pty.resync_paint").length,
    0,
    "Host must coalesce and wait for credit before serializing slow-consumer repaint",
  );

  // Mobile network recovers and grants credit -> host sends ONE fresh resync_paint at latest screen!
  manager.credit({
    clientId: "mobile-slow",
    ptyId: summary.ptyId,
    attachEpoch: slowEpoch,
    ackOffset: slowLastSentOffset,
  });
  await wait(30);

  const resyncs = slowEvents.filter(
    (e): e is Extract<ServerMessage, { type: "pty.resync_paint" }> => e.type === "pty.resync_paint",
  );
  assert.equal(resyncs.length, 1, "Slow consumer must receive exactly one coalesced resync_paint");
  assert.equal(resyncs[0]!.reason, "slow_consumer");
  const paintText = Buffer.from(resyncs[0]!.paintBase64, "base64").toString("utf8");
  assert.ok(
    paintText.includes("BURST-LINE-11-"),
    "Resync paint must reflect latest terminal screen",
  );

  await manager.dispose();
});

test("Fast-resume via lastOffset replays exact tail without full repaint, and ClientSession detects gaps", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    coalesceMs: 1,
  });

  const summary = await manager.spawn({ command: "sh", cwd: "/work", cols: 80, rows: 24 });
  fake.emitData("INITIAL\r\n");
  await wait(15);

  const firstEvents: ServerMessage[] = [];
  await manager.attach({
    requestId: "a1",
    clientId: "c1",
    ptyId: summary.ptyId,
    mode: "observe",
    sink: (m) => {
      firstEvents.push(m);
    },
  });
  const firstAttach = firstEvents[0]!;
  assert.equal(firstAttach.type, "pty.attached");
  const savedOffset = firstAttach.cutOffset;

  // Disconnect briefly while PTY outputs more lines
  manager.detach("c1", summary.ptyId, firstAttach.attachEpoch);
  fake.emitData("MISSED_WHILE_OFFLINE\r\n");
  await wait(15);

  // Reconnect supplying lastOffset -> fast-resume with exact tail!
  const secondEvents: ServerMessage[] = [];
  await manager.attach({
    requestId: "a2",
    clientId: "c1",
    ptyId: summary.ptyId,
    mode: "observe",
    lastOffset: savedOffset,
    sink: (m) => {
      secondEvents.push(m);
    },
  });
  const secondAttach = secondEvents[0]!;
  assert.equal(secondAttach.type, "pty.attached");
  assert.equal(secondAttach.resumedFromOffset, true);
  assert.equal(secondAttach.paintBase64, "");
  const tailText = secondEvents
    .filter((e): e is Extract<ServerMessage, { type: "pty.data" }> => e.type === "pty.data")
    .map((e) => Buffer.from(e.dataBase64, "base64").toString("utf8"))
    .join("");
  assert.equal(tailText, "MISSED_WHILE_OFFLINE\r\n");

  // ClientSession gap detection triggers automatic resync request
  const resyncReasons: string[] = [];
  const clientSession = new ManagedPtyClientSession({
    onPaint() {},
    onData() {},
    onSendCredit() {},
    onRequestResync(reason) {
      resyncReasons.push(reason);
    },
  });
  clientSession.handleMessage(secondAttach);
  clientSession.handleMessage({
    type: "pty.data",
    ptyId: summary.ptyId,
    attachEpoch: secondAttach.attachEpoch,
    seq: "99",
    offset: "999999",
    nextOffset: "1000004",
    dataBase64: Buffer.from("hello").toString("base64"),
  });
  assert.deepEqual(resyncReasons, ["offset_gap"]);
  assert.equal(clientSession.canWriteInput, false);

  await manager.dispose();
});

test("queued board input is discarded if the PTY binding changes before readiness", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (opts) => (fake = new FakePty(opts)),
    readyAfterFirstOutputMs: 10,
    readyMaxWaitMs: 500,
  });
  try {
    const { ptyId } = await manager.spawn({ command: "codex", cwd: "/work" });
    let bound = true;
    const pending = manager.sendPrompt({
      ptyId,
      requestId: "board-test",
      text: "previous workspace",
      canWrite: () => bound,
    });
    bound = false;
    fake.emitData("Ready> ");
    assert.equal((await pending).ok, false);
    assert.deepEqual(fake.written, []);
  } finally {
    await manager.dispose();
  }
});

test("Semantic sendPrompt waits for ready-gate and splits text + CR via submit-guard", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    readyAfterFirstOutputMs: 25,
    readyMaxWaitMs: 500,
    submitDelayMs: 20,
  });

  const summary = await manager.spawn({ command: "claude", cwd: "/work", cols: 80, rows: 24 });

  // Send prompt immediately BEFORE first output -> queued by ready-gate!
  const promptPromise = manager.sendPrompt({
    requestId: "p1",
    ptyId: summary.ptyId,
    text: "请帮我检查测试",
    submit: true,
  });

  assert.equal(fake.written.length, 0);
  // First TUI output triggers ready-gate timer
  fake.emitData("Claude ready> ");
  const ack = await promptPromise;
  assert.equal(ack.ok, true);
  assert.deepEqual(fake.written, ["请帮我检查测试", "\r"]);

  await manager.dispose();
});

test("ManagedPtyManager handles OSC 7501 probe, clear, exit pruning (keep done/error, drop working/blocked), and helper clearOscStatus", async () => {
  const fakes: FakePty[] = [];
  const reportedStatuses: Array<{ ptyId: string; state: string }> = [];
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      const f = new FakePty(o);
      fakes.push(f);
      return f;
    },
    coalesceMs: 1,
    onOscStatusReported: (ptyId, status: OscProgramStatus) => {
      reportedStatuses.push({ ptyId, state: status.state });
    },
  });

  // Session 1: working -> probe reply stripped from viewer -> clearOscStatus -> working -> exit drops working
  const s1 = await manager.spawn({ command: "claude", cwd: "/work", cols: 80, rows: 24 });
  const fake1 = fakes[0]!;
  const events1: ServerMessage[] = [];
  await manager.attach({
    requestId: "a1",
    clientId: "v1",
    ptyId: s1.ptyId,
    mode: "observe",
    sink: (m) => {
      events1.push(m);
    },
  });

  // Probe is answered on PTY stdin and stripped from viewer data stream
  fake1.emitData("hello\x1b]7501;?\x1b\\world");
  await wait(20);
  assert.ok(fake1.written.includes(OSC7501_CAPABILITY_REPLY));
  const viewerText = events1
    .filter((e): e is Extract<ServerMessage, { type: "pty.data" }> => e.type === "pty.data")
    .map((e) => Buffer.from(e.dataBase64, "base64").toString("utf8"))
    .join("");
  assert.equal(viewerText, "helloworld");

  // Emit root working + child blocked -> helper clearOscStatus clears metadata and notifies subscribers
  fake1.emitData(
    "\x1b]7501;state=working:app=claude\x1b\\\x1b]7501;state=blocked:kind=permission:id=tool1\x1b\\",
  );
  await wait(20);
  assert.equal(manager.inspect(s1.ptyId).metadata.oscStatus?.state, "blocked");
  assert.ok(reportedStatuses.some((r) => r.ptyId === s1.ptyId && r.state === "blocked"));

  assert.equal(manager.clearOscStatus(s1.ptyId), true);
  assert.equal(manager.clearOscStatus(s1.ptyId), false);
  assert.equal(manager.inspect(s1.ptyId).metadata.oscStatus, undefined);
  assert.ok(
    events1.some(
      (e) =>
        e.type === "pty.meta_updated" &&
        e.oscStatusCleared === true &&
        e.metadata.oscStatus === undefined,
    ),
  );

  // Set working again, then exit -> working MUST be dropped on PTY exit!
  fake1.emitData("\x1b]7501;state=working\x1b\\");
  await wait(20);
  assert.equal(manager.inspect(s1.ptyId).metadata.oscStatus?.state, "working");
  fake1.emitExit(0);
  await wait(25);
  assert.equal(manager.inspect(s1.ptyId).metadata.oscStatus, undefined);

  // Session 2: root done + child blocked -> exit drops blocked and preserves done!
  const s2 = await manager.spawn({ command: "claude", cwd: "/work", cols: 80, rows: 24 });
  const fake2 = fakes[1]!;
  fake2.emitData(
    "\x1b]7501;state=done:app=claude\x1b\\\x1b]7501;state=blocked:kind=question:id=child1\x1b\\",
  );
  await wait(20);
  assert.equal(manager.inspect(s2.ptyId).metadata.oscStatus?.state, "blocked");
  fake2.emitExit(0);
  await wait(25);
  assert.equal(manager.inspect(s2.ptyId).metadata.oscStatus?.state, "done");

  // Session 3: error preserved on PTY exit
  const s3 = await manager.spawn({ command: "claude", cwd: "/work", cols: 80, rows: 24 });
  const fake3 = fakes[2]!;
  fake3.emitData("\x1b]7501;state=error:app=claude\x1b\\");
  await wait(20);
  fake3.emitExit(1);
  await wait(25);
  assert.equal(manager.inspect(s3.ptyId).metadata.oscStatus?.state, "error");

  await manager.dispose();
});

test("ManagedPtyManager injects fresh per-PTY OSC7577_TOKEN (never leaked), tracks resumeSpec, and supports clearResumeSpec", async () => {
  const fakes: FakePty[] = [];
  const reportedResumes: Array<{ ptyId: string; resume: OscResumeSpec }> = [];
  const fixedNowMs = 1770000000 * 1000;
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      const f = new FakePty(o);
      fakes.push(f);
      return f;
    },
    coalesceMs: 1,
    clock: () => fixedNowMs,
    onOscResumeReported: (ptyId, resume) => {
      reportedResumes.push({ ptyId, resume });
    },
  });

  // Even if caller passes a host OSC7577_TOKEN in envOverrides, manager MUST replace it with a fresh per-PTY token!
  const s1 = await manager.spawn({
    command: "claude",
    cwd: "/work",
    cols: 80,
    rows: 24,
    envOverrides: { OSC7577_TOKEN: "stale_host_token_must_not_be_reused" },
  });
  const s2 = await manager.spawn({ command: "claude", cwd: "/work", cols: 80, rows: 24 });

  const token1 = fakes[0]!.spawnOpts.envOverrides?.OSC7577_TOKEN;
  const token2 = fakes[1]!.spawnOpts.envOverrides?.OSC7577_TOKEN;
  assert.ok(token1 && /^[A-Za-z0-9_-]{43}$/.test(token1));
  assert.ok(token2 && /^[A-Za-z0-9_-]{43}$/.test(token2));
  assert.notEqual(token1, "stale_host_token_must_not_be_reused");
  assert.notEqual(token1, token2);

  // Token MUST NEVER appear in summary, metadata, list, or IPC events!
  const events: ServerMessage[] = [];
  await manager.attach({
    requestId: "a1",
    clientId: "v1",
    ptyId: s1.ptyId,
    mode: "observe",
    sink: (m) => {
      events.push(m);
    },
  });
  assert.ok(!JSON.stringify(s1).includes(token1));
  assert.ok(!JSON.stringify(manager.list()).includes(token1));
  assert.ok(!JSON.stringify(events).includes(token1));

  // Emit valid signed OSC 7577 report using token1
  const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
  const nowSec = Math.floor(fixedNowMs / 1000);
  const body = `pid=4242:time=${nowSec}:argv=${b64("claude")},${b64("--resume")},${b64("s-1")}:cwd=${b64("/work")}`;
  const signed = `${body}:mac=${computeOsc7577Mac(body, token1)}`;

  // Report signed with WRONG token (token2) must be ignored
  const wrongSigned = `${body}:mac=${computeOsc7577Mac(body, token2)}`;
  fakes[0]!.emitData(`\x1b]7577;${wrongSigned}\x1b\\`);
  await wait(20);
  assert.equal(manager.inspect(s1.ptyId).metadata.resumeSpec, undefined);

  // Valid report accepted and callback fires
  fakes[0]!.emitData(`\x1b]7577;${signed}\x1b\\`);
  await wait(20);
  assert.deepEqual(manager.inspect(s1.ptyId).metadata.resumeSpec, {
    pid: 4242,
    argv: ["claude", "--resume", "s-1"],
    cwd: "/work",
    reportedAt: fixedNowMs,
  });
  assert.equal(reportedResumes.length, 1);
  assert.equal(reportedResumes[0]!.ptyId, s1.ptyId);
  assert.deepEqual(reportedResumes[0]!.resume.argv, ["claude", "--resume", "s-1"]);
  assert.ok(!JSON.stringify(events).includes(token1));

  // clearResumeSpec checks expectedPid when supplied
  assert.equal(manager.clearResumeSpec(s1.ptyId, 9999), false);
  assert.ok(manager.inspect(s1.ptyId).metadata.resumeSpec);
  assert.equal(manager.clearResumeSpec(s1.ptyId, 4242), true);
  assert.equal(manager.inspect(s1.ptyId).metadata.resumeSpec, undefined);
  assert.ok(
    events.some(
      (e) =>
        e.type === "pty.meta_updated" &&
        e.resumeSpecCleared === true &&
        e.metadata.resumeSpec === undefined,
    ),
  );

  await manager.dispose();
});

test("sendPrompt auto-detects DEC Mode 2004 bracketed paste and handles attachments & validation", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    coalesceMs: 1,
    readyAfterFirstOutputMs: 15,
    readyMaxWaitMs: 500,
    submitDelayMs: 15,
    attachmentDelayMs: 10,
  });

  const summary = await manager.spawn({
    command: "claude",
    cwd: "/work",
    cols: 80,
    rows: 24,
    metadata: { engine: "claude" },
  });

  // 1. Enable DEC Mode 2004 (?2004h) before ready-gate fires -> queued "auto" prompt uses bracketed paste!
  const queuedPrompt = manager.sendPrompt({
    requestId: "bp-1",
    ptyId: summary.ptyId,
    text: "line1\r\nline2\x1b[201~safe",
    submit: true,
  });
  fake.emitData("\x1b[?2004hready> ");
  const ack1 = await queuedPrompt;
  assert.equal(ack1.ok, true);
  assert.deepEqual(fake.written, [
    `${BRACKETED_PASTE_START}line1\nline2safe${BRACKETED_PASTE_END}`,
    "\r",
  ]);

  // 2. Disable DEC Mode 2004 (?2004l) -> plain mode resumes automatically
  fake.written.length = 0;
  fake.emitData("\x1b[?2004l");
  await wait(15);
  const ack2 = await manager.sendPrompt({
    requestId: "bp-2",
    ptyId: summary.ptyId,
    text: "plain text",
    submit: true,
  });
  assert.equal(ack2.ok, true);
  assert.deepEqual(fake.written, ["plain text", "\r"]);

  // 3. Attachments with raw spaces default to bracketed paste even when ?2004l is off
  fake.written.length = 0;
  const ack3 = await manager.sendPrompt({
    requestId: "bp-3",
    ptyId: summary.ptyId,
    text: "inspect these",
    attachments: [
      { path: "/Users/test/My Folder/shot 1.png" },
      { path: "/work/src/index.ts", style: "at" },
    ],
    submit: true,
  });
  assert.equal(ack3.ok, true);
  assert.deepEqual(fake.written, [
    `${BRACKETED_PASTE_START}/Users/test/My Folder/shot 1.png${BRACKETED_PASTE_END} `,
    "@/work/src/index.ts ",
    `${BRACKETED_PASTE_START}inspect these${BRACKETED_PASTE_END}`,
    "\r",
  ]);

  // 4. Empty text + no attachments + submit: false -> no-op ok
  fake.written.length = 0;
  const ackEmpty = await manager.sendPrompt({
    requestId: "bp-empty",
    ptyId: summary.ptyId,
    text: "",
    submit: false,
  });
  assert.equal(ackEmpty.ok, true);
  assert.equal(fake.written.length, 0);

  // 5. Validation returns clean { ok: false, error } without throwing
  const badNull = await manager.sendPrompt({
    requestId: "bp-bad-null",
    ptyId: summary.ptyId,
    text: "hi",
    attachments: [{ path: "/tmp/a\0b.png" }],
  });
  assert.deepEqual(badNull, { ok: false, error: "invalid_attachment_path" });

  const badNewline = await manager.sendPrompt({
    requestId: "bp-bad-nl",
    ptyId: summary.ptyId,
    text: "hi",
    attachments: [{ path: "/tmp/a\nb.png" }],
  });
  assert.deepEqual(badNewline, { ok: false, error: "invalid_attachment_path" });

  const tooMany = await manager.sendPrompt({
    requestId: "bp-too-many",
    ptyId: summary.ptyId,
    text: "hi",
    attachments: Array.from({ length: MANAGED_PTY_LIMITS.maxAttachmentsPerPrompt + 1 }, (_, i) => ({
      path: `/tmp/f${i}.png`,
    })),
  });
  assert.deepEqual(tooMany, { ok: false, error: "too_many_attachments" });

  await manager.dispose();
});

test("interrupt() selects escape vs ctrl_c automatically, supports overrides, cancels queued prompts, and settles via waitForIdleMs", async () => {
  const fakes: FakePty[] = [];
  const exitedCalls: Array<{ ptyId: string; exit: PtyProcessExit }> = [];
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      const f = new FakePty(o);
      fakes.push(f);
      return f;
    },
    coalesceMs: 1,
    readyAfterFirstOutputMs: 200,
    readyMaxWaitMs: 2000,
    escapeIntervalMs: 15,
    onPtyExited: (ptyId, exit) => {
      exitedCalls.push({ ptyId, exit });
    },
  });

  // Unknown PTY throws pty_unknown
  await assert.rejects(
    () => manager.interrupt({ ptyId: "pty_missing" }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "pty_unknown",
  );

  // 1. Plain shell -> auto selects ctrl_c (\x03); explicit override "escape" sends double ESC
  const shell = await manager.spawn({
    command: "zsh",
    cwd: "/work",
    cols: 80,
    rows: 24,
    metadata: { engine: "shell" },
  });
  const shellFake = fakes[0]!;
  const resShellAuto = await manager.interrupt({ ptyId: shell.ptyId });
  assert.deepEqual(resShellAuto, {
    ok: true,
    ptyId: shell.ptyId,
    strategy: "ctrl_c",
    settled: true,
  });
  assert.deepEqual(shellFake.written, ["\x03"]);

  shellFake.written.length = 0;
  const resShellOverride = await manager.interrupt({
    ptyId: shell.ptyId,
    strategy: "escape",
  });
  assert.deepEqual(resShellOverride, {
    ok: true,
    ptyId: shell.ptyId,
    strategy: "escape",
    settled: true,
  });
  assert.deepEqual(shellFake.written, ["\x1b", "\x1b"]);

  // 2. Plain shell with DEC Mode 2004 (?2004h) enabled -> auto upgrades to escape!
  shellFake.written.length = 0;
  shellFake.emitData("\x1b[?2004h");
  await wait(15);
  const resShellBp = await manager.interrupt({ ptyId: shell.ptyId });
  assert.equal(resShellBp.strategy, "escape");
  assert.deepEqual(shellFake.written, ["\x1b", "\x1b"]);

  // 3. Agent engine PTY -> auto selects escape, cancels queued prompts, and honors explicit ctrl_c override
  const agent = await manager.spawn({
    command: "claude",
    cwd: "/work",
    cols: 80,
    rows: 24,
    metadata: { engine: "claude" },
  });
  const agentFake = fakes[1]!;

  // Queue a prompt while not ready, then interrupt -> queued prompt fails with "interrupted"
  const queuedPrompt = manager.sendPrompt({
    requestId: "q-1",
    ptyId: agent.ptyId,
    text: "queued work",
    submit: true,
  });
  const resAgentAuto = await manager.interrupt({ ptyId: agent.ptyId });
  assert.equal(resAgentAuto.ok, true);
  assert.equal(resAgentAuto.strategy, "escape");
  assert.equal(resAgentAuto.settled, true);
  assert.deepEqual(agentFake.written, ["\x1b", "\x1b"]);
  assert.deepEqual(await queuedPrompt, { ok: false, error: "interrupted" });

  agentFake.written.length = 0;
  const resAgentCtrlC = await manager.interrupt({
    ptyId: agent.ptyId,
    strategy: "ctrl_c",
  });
  assert.equal(resAgentCtrlC.strategy, "ctrl_c");
  assert.deepEqual(agentFake.written, ["\x03"]);

  // 4. OSC 7501 working -> waitForIdleMs settles immediately on idle, done, clear, clearOscStatus, and exit
  // (a) working -> blocked (does NOT settle) -> idle (settles immediately!)
  agentFake.emitData("\x1b]7501;state=working\x1b\\");
  await wait(15);
  const t0 = Date.now();
  const waitIdlePromise = manager.interrupt({
    ptyId: agent.ptyId,
    waitForIdleMs: 1500,
  });
  setTimeout(() => {
    agentFake.emitData("\x1b]7501;state=blocked:kind=permission\x1b\\");
  }, 25);
  setTimeout(() => {
    agentFake.emitData("\x1b]7501;state=idle\x1b\\");
  }, 55);
  const resIdle = await waitIdlePromise;
  const elapsedIdle = Date.now() - t0;
  assert.deepEqual(resIdle, {
    ok: true,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: true,
    oscState: "idle",
  });
  assert.ok(elapsedIdle < 500, `Expected fast settle on idle, took ${elapsedIdle}ms`);

  // (b) working -> done
  agentFake.emitData("\x1b]7501;state=working\x1b\\");
  await wait(15);
  const waitDonePromise = manager.interrupt({
    ptyId: agent.ptyId,
    waitForIdleMs: 1500,
  });
  setTimeout(() => {
    agentFake.emitData("\x1b]7501;state=done\x1b\\");
  }, 30);
  const resDone = await waitDonePromise;
  assert.deepEqual(resDone, {
    ok: true,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: true,
    oscState: "done",
  });

  // (c) working -> state=clear
  agentFake.emitData("\x1b]7501;state=working\x1b\\");
  await wait(15);
  const waitClearPromise = manager.interrupt({
    ptyId: agent.ptyId,
    waitForIdleMs: 1500,
  });
  setTimeout(() => {
    agentFake.emitData("\x1b]7501;state=clear\x1b\\");
  }, 30);
  const resClear = await waitClearPromise;
  assert.deepEqual(resClear, {
    ok: true,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: true,
  });

  // (d) working -> host clearOscStatus()
  agentFake.emitData("\x1b]7501;state=working\x1b\\");
  await wait(15);
  const waitHostClearPromise = manager.interrupt({
    ptyId: agent.ptyId,
    waitForIdleMs: 1500,
  });
  setTimeout(() => {
    manager.clearOscStatus(agent.ptyId);
  }, 30);
  const resHostClear = await waitHostClearPromise;
  assert.deepEqual(resHostClear, {
    ok: true,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: true,
  });

  // (e) working -> timeout returns settled: false
  agentFake.emitData("\x1b]7501;state=working\x1b\\");
  await wait(15);
  const resTimeout = await manager.interrupt({
    ptyId: agent.ptyId,
    waitForIdleMs: 40,
  });
  assert.deepEqual(resTimeout, {
    ok: true,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: false,
    oscState: "working",
  });

  // (f) working -> PTY exits during wait -> settles immediately & triggers onPtyExited
  const waitExitPromise = manager.interrupt({
    ptyId: agent.ptyId,
    waitForIdleMs: 1500,
  });
  setTimeout(() => {
    agentFake.emitExit(0, "SIGTERM");
  }, 30);
  const resExit = await waitExitPromise;
  assert.deepEqual(resExit, {
    ok: true,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: true,
  });
  await wait(15);
  assert.ok(
    exitedCalls.some(
      (c) => c.ptyId === agent.ptyId && c.exit.exitCode === 0 && c.exit.signal === "SIGTERM",
    ),
    "onPtyExited callback must fire with exit code and signal",
  );

  // (g) Interrupt on already-exited PTY returns { ok: false, error: "pty_exited" }
  const resAfterExit = await manager.interrupt({ ptyId: agent.ptyId });
  assert.deepEqual(resAfterExit, {
    ok: false,
    ptyId: agent.ptyId,
    strategy: "escape",
    settled: true,
    error: "pty_exited",
  });

  // 5. Generic PTY with no engine metadata + OSC 7501 status -> auto selects escape
  const oscOnly = await manager.spawn({
    command: "custom-tui",
    cwd: "/work",
    cols: 80,
    rows: 24,
  });
  const oscOnlyFake = fakes[2]!;
  oscOnlyFake.emitData("\x1b]7501;state=working\x1b\\");
  await wait(15);
  const resOscOnly = await manager.interrupt({ ptyId: oscOnly.ptyId });
  assert.equal(resOscOnly.strategy, "escape");
  assert.equal(resOscOnly.settled, false);
  assert.equal(resOscOnly.oscState, "working");
  assert.deepEqual(oscOnlyFake.written, ["\x1b", "\x1b"]);

  await manager.dispose();
});

test("stop propagates a failed signal and confirms a delayed exit before replying", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({ spawnPty: (opts) => (fake = new FakePty(opts)) });
  const { ptyId } = await manager.spawn({ command: "sh", cwd: "/work" });
  fake.kill = () => {
    throw Error("kill failed");
  };
  await assert.rejects(manager.stop(ptyId), /kill failed/);
  assert.equal(manager.inspect(ptyId).state, "running");
  fake.kill = () => {
    setTimeout(() => fake.emitExit(0), 15);
  };
  assert.equal((await manager.stop(ptyId)).state, "exited");
  await manager.dispose();
});

test("input awaits backend failure and a queued prompt cannot outlive its controller", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (opts) => (fake = new FakePty(opts)),
    readyMaxWaitMs: 80,
  });
  const { ptyId } = await manager.spawn({ command: "sh", cwd: "/work" });
  const attach = (clientId: string) =>
    manager.attach({
      ptyId,
      requestId: clientId,
      clientId,
      mode: "control",
      takeover: true,
      sink: () => {},
    });
  try {
    await attach("one");
    fake.write = async () => {
      throw Error("backend failure");
    };
    await assert.rejects(
      manager.input({
        clientId: "one",
        ptyId,
        attachEpoch: "1",
        seq: "1",
        dataBase64: "QQ==",
      }),
      /backend failure/,
    );
    const send = manager.sendPrompt({ requestId: "p", ptyId, text: "do not submit" });
    await attach("two");
    assert.deepEqual(await send, { ok: false, error: "controller_changed" });
  } finally {
    await manager.dispose();
  }
});

test("sendPrompt and interrupt honor controllerFence: false, survive unowned startup attach, and report exact controller_changed", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (opts) => (fake = new FakePty(opts)),
    readyMaxWaitMs: 60,
    submitDelayMs: 200,
    escapeIntervalMs: 200,
  });
  const { ptyId } = await manager.spawn({
    command: "claude",
    cwd: "/work",
    metadata: { engine: "claude" },
  });
  const attach = (clientId: string, mode: "control" | "observe" = "control") =>
    manager.attach({
      ptyId,
      requestId: clientId,
      clientId,
      mode,
      takeover: mode === "control",
      sink: () => {},
    });

  try {
    // 1. Unowned startup prompt (controllerId === null) survives Desktop attaching in control mode (epoch 0 -> 1)
    assert.equal(manager.getSubscriberMode("desktop-1", ptyId), null);
    const startupPrompt = manager.sendPrompt({
      requestId: "startup-1",
      ptyId,
      text: "hello startup",
    });
    await attach("desktop-1", "control");
    assert.equal(manager.getSubscriberMode("desktop-1", ptyId), "control");
    assert.deepEqual(await startupPrompt, { ok: true });
    assert.ok(fake.written.join("").includes("hello startup"));

    // 2. Fenced in-flight prompt aborts with exact "controller_changed" (NOT "pty_write_failed") on takeover
    fake.written.length = 0;
    const fencedMidPrompt = manager.sendPrompt({
      requestId: "fenced-mid",
      ptyId,
      text: "fenced line",
      submit: true,
    });
    await wait(10);
    await attach("desktop-2", "control");
    assert.equal(manager.getSubscriberMode("desktop-1", ptyId), "observe");
    assert.equal(manager.getSubscriberMode("desktop-2", ptyId), "control");
    assert.deepEqual(await fencedMidPrompt, { ok: false, error: "controller_changed" });

    // 3. Unfenced co-operative prompt (mobile_relay) completes paste + CR across controller takeover
    fake.written.length = 0;
    const mobilePrompt = manager.sendPrompt({
      requestId: "mobile-1",
      ptyId,
      text: "from phone",
      submit: true,
      controllerFence: false,
    });
    await wait(10);
    await attach("desktop-3", "control");
    assert.deepEqual(await mobilePrompt, { ok: true });
    assert.deepEqual(fake.written, ["from phone", "\r"]);

    // 4. Fenced interrupt reports exact "controller_changed" if takeover happens between ESC #1 and ESC #2
    fake.written.length = 0;
    const fencedInterrupt = manager.interrupt({ ptyId, strategy: "escape" });
    await wait(10);
    await attach("desktop-4", "control");
    const fencedIntRes = await fencedInterrupt;
    assert.equal(fencedIntRes.ok, false);
    assert.equal(fencedIntRes.error, "controller_changed");
    assert.deepEqual(fake.written, ["\x1b"]);

    // 5. Unfenced interrupt (mobile_relay) completes both ESC bytes across controller change
    fake.written.length = 0;
    const mobileInterrupt = manager.interrupt({
      ptyId,
      strategy: "escape",
      controllerFence: false,
    });
    await wait(10);
    await attach("desktop-5", "control");
    const mobileIntRes = await mobileInterrupt;
    assert.equal(mobileIntRes.ok, true);
    assert.deepEqual(fake.written, ["\x1b", "\x1b"]);
  } finally {
    await manager.dispose();
  }
});

test("stop waits for handlePtyExit cleanup (controllerId cleared, working OSC pruned, pty.exited emitted)", async () => {
  let fake!: FakePty;
  let exitedHookCalled = false;
  const manager = new ManagedPtyManager({
    spawnPty: (opts) => (fake = new FakePty(opts)),
    coalesceMs: 5,
    onPtyExited: () => {
      exitedHookCalled = true;
    },
  });
  const { ptyId } = await manager.spawn({ command: "claude", cwd: "/work" });
  const events: ServerMessage[] = [];
  await manager.attach({
    ptyId,
    requestId: "ctrl",
    clientId: "desktop-1",
    mode: "control",
    sink: (ev) => {
      events.push(ev);
    },
  });
  fake.emitData("\x1b]7501;state=working:app=claude\x1b\\");
  await wait(25);
  assert.equal(manager.inspect(ptyId).metadata.oscStatus?.state, "working");
  assert.equal(manager.inspect(ptyId).controllerId, "desktop-1");

  const summary = await manager.stop(ptyId);
  assert.equal(summary.state, "exited");
  assert.equal(summary.controllerId, null);
  assert.equal(summary.metadata.oscStatus, undefined);
  assert.equal(exitedHookCalled, true);
  assert.ok(events.some((e) => e.type === "pty.exited"));

  await manager.dispose();
});

test("ManagedPtyManager injects COLORFGBG/TERM_THEME and updates live OSC 11 + DECSET 2031 via setTheme", async () => {
  const fakes: FakePty[] = [];
  const manager = new ManagedPtyManager({
    spawnPty: (opts) => {
      const f = new FakePty(opts);
      fakes.push(f);
      return f;
    },
    coalesceMs: 1,
  });

  try {
    const light = await manager.spawn({
      command: "codex",
      cwd: "/work",
      theme: { colorScheme: "light", fgRgb: "1a1c1f", bgRgb: "ffffff" },
    });
    assert.equal(fakes[0]!.spawnOpts.envOverrides?.COLORFGBG, "0;15");
    assert.equal(fakes[0]!.spawnOpts.envOverrides?.TERM_THEME, "light");

    // CLI queries OSC 11 and subscribes to DECSET 2031
    fakes[0]!.emitData("\x1b]11;?\x1b\\\x1b[?2031h");
    await wait(20);
    assert.ok(fakes[0]!.written.includes("\x1b]11;rgb:ffff/ffff/ffff\x1b\\"));

    // Live theme switch -> dark pushes CSI ? 997 ; 1 n
    const res = manager.setTheme({ colorScheme: "dark" }, light.ptyId);
    assert.equal(res.updated, 1);
    assert.ok(fakes[0]!.written.includes("\x1b[?997;1n"));

    // Dark spawn defaults to COLORFGBG=15;0 and TERM_THEME=dark
    await manager.spawn({
      command: "claude",
      cwd: "/work",
      theme: { colorScheme: "dark" },
    });
    assert.equal(fakes[1]!.spawnOpts.envOverrides?.COLORFGBG, "15;0");
    assert.equal(fakes[1]!.spawnOpts.envOverrides?.TERM_THEME, "dark");
  } finally {
    await manager.dispose();
  }
});

test("attach and setMode fail closed on invalid or undefined mode without hijacking control or resizing", async () => {
  let fake!: FakePty;
  const manager = new ManagedPtyManager({
    spawnPty: (opts) => (fake = new FakePty(opts)),
    coalesceMs: 5,
  });
  const { ptyId } = await manager.spawn({ command: "claude", cwd: "/work", cols: 100, rows: 30 });

  const ctrlEvents: ServerMessage[] = [];
  await manager.attach({
    ptyId,
    requestId: "ctrl-attach",
    clientId: "controller-1",
    mode: "control",
    cols: 100,
    rows: 30,
    sink: (ev) => {
      ctrlEvents.push(ev);
    },
  });

  const obsEvents: ServerMessage[] = [];
  await manager.attach({
    ptyId,
    requestId: "obs-attach",
    clientId: "observer-1",
    mode: "observe",
    sink: (ev) => {
      obsEvents.push(ev);
    },
  });
  const obsAttachEvent = obsEvents.find((e) => e.type === "pty.attached");
  assert.ok(obsAttachEvent && obsAttachEvent.type === "pty.attached");

  // Invalid attach mode rejects with invalid_mode and preserves existing subscription/controller
  await assert.rejects(
    () =>
      manager.attach({
        ptyId,
        requestId: "bad-attach",
        clientId: "observer-1",
        mode: "x" as never,
        takeover: true,
        cols: 10,
        rows: 2,
        sink: () => {},
      }),
    (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_mode",
  );
  assert.equal(manager.inspect(ptyId).controllerId, "controller-1");
  assert.equal(manager.inspect(ptyId).cols, 100);
  assert.equal(manager.inspect(ptyId).rows, 30);
  assert.equal(manager.inspect(ptyId).observerCount, 1);

  // Invalid / omitted setMode rejects with invalid_mode without takeover or resize
  for (const badMode of [undefined, "x", "", null]) {
    await assert.rejects(
      () =>
        manager.setMode({
          clientId: "observer-1",
          ptyId,
          attachEpoch: obsAttachEvent.attachEpoch,
          mode: badMode as never,
          takeover: true,
          cols: 10,
          rows: 2,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_mode",
    );
  }
  assert.equal(manager.inspect(ptyId).controllerId, "controller-1");
  assert.equal(manager.inspect(ptyId).cols, 100);
  assert.equal(manager.inspect(ptyId).rows, 30);
  assert.deepEqual(fake.resizes, []);

  await manager.dispose();
});

test("onBeforePtyExited runs after final VT ingest and emits pty.meta_updated before pty.exited", async () => {
  let fake!: FakePty;
  let manager!: ManagedPtyManager;
  const events: ServerMessage[] = [];

  manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    coalesceMs: 1,
    onBeforePtyExited: async (ptyId) => {
      const lines = await manager.readScreen(ptyId, 32);
      const matched = lines.find((line) => line.includes("codex resume "));
      if (matched) {
        const id = matched.trim().split(/\s+/).at(-1);
        if (id) {
          manager.updateMetadata(ptyId, {
            nativeSessionId: id,
            nativeSessionVerified: true,
          });
        }
      }
    },
  });

  const summary = await manager.spawn({
    command: "codex",
    cwd: "/work",
    cols: 80,
    rows: 24,
    metadata: { engine: "codex" },
  });

  await manager.attach({
    requestId: "attach-pre-exit",
    clientId: "desktop-1",
    ptyId: summary.ptyId,
    mode: "control",
    sink: (msg) => {
      events.push(msg);
    },
  });

  const uuid = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  fake.emitData(`Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuid}\r\n`);
  fake.emitExit(0, null);
  await wait(40);

  const metaIdx = events.findIndex(
    (e) => e.type === "pty.meta_updated" && e.metadata.nativeSessionId === uuid,
  );
  const exitIdx = events.findIndex((e) => e.type === "pty.exited");
  assert.ok(metaIdx >= 0, "expected pty.meta_updated with rescued nativeSessionId");
  assert.ok(exitIdx > metaIdx, `expected pty.meta_updated (${metaIdx}) before pty.exited (${exitIdx})`);
  assert.equal(manager.inspect(summary.ptyId).metadata.nativeSessionId, uuid);
  assert.equal(manager.inspect(summary.ptyId).metadata.nativeSessionVerified, true);

  await manager.dispose();
});

test("onBeforePtyExited errors never block pty.exited or stop settlement", async () => {
  let fake!: FakePty;
  const events: ServerMessage[] = [];
  const manager = new ManagedPtyManager({
    spawnPty: (o) => {
      fake = new FakePty(o);
      return fake;
    },
    coalesceMs: 1,
    onBeforePtyExited: async () => {
      throw new Error("boom in pre-exit hook");
    },
  });

  const summary = await manager.spawn({ command: "codex", cwd: "/work", cols: 80, rows: 24 });
  await manager.attach({
    requestId: "attach-err",
    clientId: "desktop-1",
    ptyId: summary.ptyId,
    mode: "observe",
    sink: (msg) => {
      events.push(msg);
    },
  });

  fake.emitExit(0, null);
  await wait(40);
  assert.ok(events.some((e) => e.type === "pty.exited"));
  assert.equal(manager.inspect(summary.ptyId).state, "exited");

  await manager.dispose();
});

test("updateMetadata tracks observedAgent, deduplicates observedAt-only updates, and defensively clones", async () => {
  const manager = new ManagedPtyManager({
    spawnPty: (o) => new FakePty(o),
    coalesceMs: 1,
  });

  try {
    const summary = await manager.spawn({
      command: "/bin/zsh",
      cwd: "/work",
      cols: 80,
      rows: 24,
      metadata: { engine: "shell" },
    });

    const metaEvents: Extract<ServerMessage, { type: "pty.meta_updated" }>[] = [];
    await manager.attach({
      requestId: "attach-observed",
      clientId: "desktop-1",
      ptyId: summary.ptyId,
      mode: "observe",
      sink: (msg) => {
        if (msg.type === "pty.meta_updated") {
          metaEvents.push(msg);
        }
      },
    });

    // 1. Initial set emits pty.meta_updated and clones input defensively
    const firstInput: ObservedAgentSession = {
      engine: "codex",
      nativeSessionId: "01a2c091-fa9d-7cc1-b34b-476b461abb55",
      verified: false,
      observedAt: 1000,
    };
    const afterFirst = manager.updateMetadata(summary.ptyId, { observedAgent: firstInput });
    assert.equal(metaEvents.length, 1);
    assert.deepEqual(afterFirst.metadata.observedAgent, firstInput);
    assert.deepEqual(metaEvents[0]!.metadata.observedAgent, firstInput);

    // Mutating caller input, returned summary, inspect snapshot, and event payload MUST NOT mutate internal state
    firstInput.nativeSessionId = "mutated-input";
    firstInput.verified = true;
    afterFirst.metadata.observedAgent!.engine = "claude";
    const inspectedSnapshot = manager.inspect(summary.ptyId);
    inspectedSnapshot.metadata.observedAgent!.nativeSessionId = "mutated-inspect";
    metaEvents[0]!.metadata.observedAgent!.nativeSessionId = "mutated-event";

    assert.deepEqual(manager.inspect(summary.ptyId).metadata.observedAgent, {
      engine: "codex",
      nativeSessionId: "01a2c091-fa9d-7cc1-b34b-476b461abb55",
      verified: false,
      observedAt: 1000,
    });

    // 2. Identical (engine, nativeSessionId, verified) with a newer observedAt MUST NOT emit pty.meta_updated
    manager.updateMetadata(summary.ptyId, {
      observedAgent: {
        engine: "codex",
        nativeSessionId: "01a2c091-fa9d-7cc1-b34b-476b461abb55",
        verified: false,
        observedAt: 9999,
      },
    });
    assert.equal(metaEvents.length, 1);
    assert.equal(manager.inspect(summary.ptyId).metadata.observedAgent?.observedAt, 1000);

    // 3. Changing verified from false -> true emits pty.meta_updated
    manager.updateMetadata(summary.ptyId, {
      observedAgent: {
        engine: "codex",
        nativeSessionId: "01a2c091-fa9d-7cc1-b34b-476b461abb55",
        verified: true,
        observedAt: 2000,
      },
    });
    assert.equal(metaEvents.length, 2);
    assert.deepEqual(manager.inspect(summary.ptyId).metadata.observedAgent, {
      engine: "codex",
      nativeSessionId: "01a2c091-fa9d-7cc1-b34b-476b461abb55",
      verified: true,
      observedAt: 2000,
    });

    // 4. Changing nativeSessionId emits pty.meta_updated
    manager.updateMetadata(summary.ptyId, {
      observedAgent: {
        engine: "codex",
        nativeSessionId: "02b3d102-eb0e-7dd2-c45c-587c572bcc66",
        verified: true,
        observedAt: 3000,
      },
    });
    assert.equal(metaEvents.length, 3);
    assert.equal(
      manager.inspect(summary.ptyId).metadata.observedAgent?.nativeSessionId,
      "02b3d102-eb0e-7dd2-c45c-587c572bcc66",
    );

    // 5. Changing engine emits pty.meta_updated
    manager.updateMetadata(summary.ptyId, {
      observedAgent: {
        engine: "claude",
        nativeSessionId: "claude-sess-99",
        verified: true,
        observedAt: 4000,
      },
    });
    assert.equal(metaEvents.length, 4);
    assert.deepEqual(manager.inspect(summary.ptyId).metadata.observedAgent, {
      engine: "claude",
      nativeSessionId: "claude-sess-99",
      verified: true,
      observedAt: 4000,
    });

    // 6. Clearing observedAgent emits pty.meta_updated once and deduplicates repeat clears
    manager.updateMetadata(summary.ptyId, { observedAgent: undefined });
    assert.equal(metaEvents.length, 5);
    assert.equal(manager.inspect(summary.ptyId).metadata.observedAgent, undefined);

    manager.updateMetadata(summary.ptyId, { observedAgent: undefined });
    assert.equal(metaEvents.length, 5);
  } finally {
    await manager.dispose();
  }
});
