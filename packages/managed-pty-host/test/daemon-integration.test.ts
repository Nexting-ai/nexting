import { CliCreations } from "../src/cli-creation.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { ManagedPtyClientSession, ManagedPtyError, type ServerMessage } from "@nexting/managed-pty";
import { HeadlessVtHost } from "@nexting/managed-pty/host";
import {
  ManagedPtyDaemon,
  probeCodexNoDaemonSupport,
  resolveBundledAgentRuntimePaths,
} from "../src/daemon.js";
import { MANAGED_PTY_DAEMON_VERSION } from "../src/daemon-lifecycle.js";
import { isProcessAlive } from "../src/endpoint.js";
import { ensureDaemonRunning, ManagedPtyClient } from "../src/ipc-client.js";
import { reconcileManagedSessions } from "../src/session-reconciler.js";

// Keep socket paths short even in deep worktrees.
const RUNTIME_BASE = tmpdir();

function makeIsolatedDir(label: string): string {
  mkdirSync(RUNTIME_BASE, { recursive: true });
  // Keep Unix socket path short (< 103 bytes on macOS): use a concise subdir name
  const shortId = randomUUID().slice(0, 8);
  const dir = path.join(RUNTIME_BASE, `t-${label}-${shortId}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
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

test("Real daemon + real OS PTY survives client disconnect, syncs wide control + narrow observe, and restores Alt-Screen TUI", async () => {
  const dir = makeIsolatedDir("real");
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    coalesceMs: 10,
    resizeDebounceMs: 10,
    readyAfterFirstOutputMs: 100,
    submitDelayMs: 20,
  });

  try {
    const desc = await daemon.start();
    assert.ok(existsSync(desc.socketPath));

    // 1. Client A connects and spawns a real interactive `/bin/sh` PTY
    const clientA = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-window-A",
      clientKind: "desktop",
    });

    const spawned = await clientA.spawn({
      command: "/bin/sh",
      args: ["-i"],
      cwd: dir,
      cols: 120,
      rows: 30,
      metadata: { engine: "shell", label: "persist-test", workspaceId: "ws-main" },
    });
    assert.ok(spawned.pid && spawned.pid > 0);
    assert.equal(spawned.cols, 120);
    assert.equal(spawned.rows, 30);

    // Attach Client A as control
    const attachedA = await clientA.attach({
      ptyId: spawned.ptyId,
      mode: "control",
      cols: 120,
      rows: 30,
    });
    assert.equal(attachedA.mode, "control");

    // Set stateful shell var + emit title + OSC 7501 + Alt-Screen TUI frame
    // Split marker across %s so shell stdin echo never false-triggers waitForScreen!
    const setupCmd =
      "export NEXTING_PERSIST_TOKEN=survived_99; " +
      "printf '\\033]0;Nexting Agent Live\\007'; " +
      "printf '\\033]7501;state=working:app=test-tui\\033\\\\'; " +
      "printf '\\033[?1049h\\033[2J\\033[1;1H\\033[38;2;80;220;120m=== HOSTED TUI SCREEN ===\\033[0m\\033[3;1HStatus: LIVE_%s_OK' 'SYNC'\r";
    clientA.sendInput({
      ptyId: spawned.ptyId,
      attachEpoch: attachedA.attachEpoch,
      seq: "1",
      data: setupCmd,
    });

    await waitForScreen(clientA, spawned.ptyId, "LIVE_SYNC_OK");

    // 2. Hard-disconnect Client A (simulating Electron crash/reload!)
    clientA.close();
    await wait(50);

    // Verify PTY process is STILL ALIVE inside daemon!
    assert.equal(isProcessAlive(spawned.pid), true, "PTY child must survive client disconnect");

    // 3. Brand-new Client B (Desktop reconnected) + Client C (Mobile observer) attach simultaneously!
    const clientB = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-window-B",
      clientKind: "desktop",
    });
    const clientC = await ManagedPtyClient.connect({
      dir,
      clientId: "mobile-observer-C",
      clientKind: "mobile_relay",
    });

    const status = await clientB.status();
    assert.equal(status.runningPtyCount, 1);

    // Client B attaches as control (120x30), Client C attaches as observe (attempts narrow 44x20 -> ignored!)
    const paintBChunks: Uint8Array[] = [];
    const dataBChunks: Uint8Array[] = [];
    const sessionB = new ManagedPtyClientSession({
      onPaint(bytes) {
        paintBChunks.push(bytes);
      },
      onData(bytes) {
        dataBChunks.push(bytes);
      },
      onSendCredit(ack) {
        if (sessionB.currentPtyId && sessionB.currentAttachEpoch) {
          clientB.credit(sessionB.currentPtyId, sessionB.currentAttachEpoch, ack);
        }
      },
      onRequestResync() {},
    });
    const unsubB = clientB.onMessage((m) => sessionB.handleMessage(m));

    const paintCChunks: Uint8Array[] = [];
    const dataCChunks: Uint8Array[] = [];
    const sessionC = new ManagedPtyClientSession({
      onPaint(bytes) {
        paintCChunks.push(bytes);
      },
      onData(bytes) {
        dataCChunks.push(bytes);
      },
      onSendCredit(ack) {
        if (sessionC.currentPtyId && sessionC.currentAttachEpoch) {
          clientC.credit(sessionC.currentPtyId, sessionC.currentAttachEpoch, ack);
        }
      },
      onRequestResync() {},
    });
    const unsubC = clientC.onMessage((m) => sessionC.handleMessage(m));

    const attachedB = await clientB.attach({
      ptyId: spawned.ptyId,
      mode: "control",
      cols: 120,
      rows: 30,
    });
    sessionB.handleMessage(attachedB);

    const attachedC = await clientC.attach({
      ptyId: spawned.ptyId,
      mode: "observe",
      cols: 44,
      rows: 20,
    });
    sessionC.handleMessage(attachedC);

    // Geometry must remain 120x30 (NOT squished by mobile observer!)
    assert.equal(attachedC.mode, "observe");
    assert.equal(attachedC.cols, 120);
    assert.equal(attachedC.rows, 30);
    assert.equal(attachedC.metadata.title, "Nexting Agent Live");
    assert.equal(attachedC.metadata.oscStatus?.state, "working");
    // Verify initial paint fired exactly ONCE (no double-paint from listener + manual call!)
    assert.equal(paintBChunks.length, 1);
    assert.equal(paintCChunks.length, 1);

    // Hydrate an independent headless VT emulator for Client C from its initial paint!
    const mobileTerm = new HeadlessVtHost({
      cols: 120,
      rows: 30,
      onQueryReply() {},
    });
    await mobileTerm.ingest(Buffer.concat(paintCChunks));
    const mobileInitialSnap = await mobileTerm.capturePaint({ historyLines: 0 });
    assert.equal(mobileInitialSnap.altScreen, true);
    const mobileInitialLines = await mobileTerm.readScreenText(30);
    assert.ok(
      mobileInitialLines.some((l) => l.includes("=== HOSTED TUI SCREEN ===")),
      `Missing alt-screen header in mobile viewer:\n${mobileInitialLines.join("\n")}`,
    );
    assert.ok(
      mobileInitialLines.some((l) => l.includes("Status: LIVE_SYNC_OK")),
      `Missing alt-screen status in mobile viewer:\n${mobileInitialLines.join("\n")}`,
    );

    // Exit alt-screen and prove the shell variable survived Client A's death AND syncs live to BOTH B and C!
    const seq = sessionB.nextInputSeq();
    clientB.sendInput({
      ptyId: spawned.ptyId,
      attachEpoch: attachedB.attachEpoch,
      seq,
      data: "printf '\\033[?1049l'; printf 'CHECK=%s\\n' \"$NEXTING_PERSIST_TOKEN\"\r",
    });

    await waitForScreen(clientB, spawned.ptyId, "CHECK=survived_99");
    await wait(60);

    // Feed live delta frames received by mobile observer C into mobileTerm!
    await mobileTerm.ingest(Buffer.concat(dataCChunks));
    const mobileAfterSnap = await mobileTerm.capturePaint({ historyLines: 0 });
    assert.equal(mobileAfterSnap.altScreen, false);
    const mobileAfterLines = await mobileTerm.readScreenText(50);
    assert.ok(
      mobileAfterLines.some((l) => l.includes("CHECK=survived_99")),
      `Mobile observer missed live sync output:\n${mobileAfterLines.join("\n")}`,
    );

    // 4. Safe shutdown guard: shutdown(false) refuses while PTY is running!
    await assert.rejects(
      () => clientB.shutdown(false),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "active_ptys_running",
    );

    // Stop PTY explicitly and verify clean exit
    await assert.rejects(() => clientC.stop(spawned.ptyId), { code: "controller_changed" });
    assert.equal((await clientB.stop(spawned.ptyId)).state, "exited");
    await wait(120);
    assert.equal(
      clientB.inspect ? (await clientB.inspect(spawned.ptyId)).state : "exited",
      "exited",
    );

    mobileTerm.dispose();
    unsubB();
    unsubC();
    clientB.close();
    clientC.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon rejects unauthorized tokens and reconciles read-only Claude session metadata via PID ancestry", async () => {
  const dir = makeIsolatedDir("auth");
  const sessionsDir = path.join(dir, "fake-claude-sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    spawnPty: () => {
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 1000,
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
    const desc = await daemon.start();

    // Corrupt descriptor token temporarily to verify auth rejection
    const badDir = makeIsolatedDir("badtok");
    writeFileSync(
      path.join(badDir, "daemon.json"),
      JSON.stringify({ ...desc, token: "0".repeat(64) }),
      { mode: 0o600 },
    );
    await assert.rejects(
      () => ManagedPtyClient.connect({ dir: badDir, clientId: "intruder" }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "unauthorized",
    );
    rmSync(badDir, { recursive: true, force: true });

    // Spawn mock PTY (pid 1000) and verify read-only PID-ancestry session reconciliation (child pid 1002 -> 1001 -> 1000)
    const client = await ManagedPtyClient.connect({ dir, clientId: "tester" });
    const summary = await client.spawn({
      command: "claude",
      cwd: dir,
      metadata: { engine: "claude" },
    });

    const metaEvents: ServerMessage[] = [];
    const unsub = client.onMessage((m) => {
      if (m.type === "pty.meta_updated") metaEvents.push(m);
    });
    await client.attach({ ptyId: summary.ptyId, mode: "observe" });

    await reconcileManagedSessions(daemon.manager, {
      loadSessions: () => [{ pid: 1002, sessionId: "sess-abc-123", cwd: dir }],
      parentOf: (pid) => (pid === 1002 ? 1001 : pid === 1001 ? 1000 : null),
    });
    await wait(30);

    const updated = await client.inspect(summary.ptyId);
    assert.equal(updated.metadata.nativeSessionId, "sess-abc-123");
    assert.equal(updated.metadata.nativeSessionVerified, true);
    assert.ok(metaEvents.length >= 1, "Meta update must broadcast to attached viewers");

    unsub();
    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Real OS PTY answers OSC 7501;? probe, verifies signed OSC 7577 resume, and auto-clears latched status when child exits", async () => {
  const dir = makeIsolatedDir("osc7501-7577");
  const childScriptPath = path.join(dir, "osc-agent.mjs");
  const probeLogPath = path.join(dir, "probe-reply.txt");
  const releaseFlagPath = path.join(dir, "release.flag");

  // Simulates a modern CLI coding agent (Claude Code 2.1.295+ / Pi 1.1.0+) launched
  // inside an interactive shell: probes OSC 7501;? + DA1, emits OSC 7501 blocked
  // status + signed OSC 7577 resume + forged OSC 7577, then exits WITHOUT sending clear!
  writeFileSync(
    childScriptPath,
    [
      'import { createHash } from "node:crypto";',
      'import { existsSync, writeFileSync } from "node:fs";',
      "const probeLog = process.argv[2];",
      "const releaseFlag = process.argv[3];",
      "const workDir = process.argv[4];",
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "process.stdin.resume();",
      'let reply = "";',
      'process.stdin.on("data", (chunk) => { reply += chunk.toString("utf8"); });',
      "// 1. Probe OSC 7501;? followed by DA1 sentinel (per spec)",
      'process.stdout.write("\\x1b]7501;?\\x1b\\\\\\x1b[c");',
      "await new Promise((r) => setTimeout(r, 250));",
      'writeFileSync(probeLog, reply, "utf8");',
      "// 2. Emit OSC 7501 blocked status",
      'const msgB64 = Buffer.from("Approve bash?").toString("base64");',
      "process.stdout.write(`\\x1b]7501;state=blocked:kind=permission:app=claude-code:msg=${msgB64}\\x1b\\\\`);",
      "// 3. Emit valid signed OSC 7577 resume using $OSC7577_TOKEN",
      'const tok = process.env.OSC7577_TOKEN || "";',
      "const nowSec = Math.floor(Date.now() / 1000);",
      'const argvB64 = ["claude", "--resume", "sess-7577"].map((s) => Buffer.from(s).toString("base64")).join(",");',
      'const cwdB64 = Buffer.from(workDir).toString("base64");',
      "const body = `pid=${process.pid}:time=${nowSec}:argv=${argvB64}:cwd=${cwdB64}`;",
      'const mac = createHash("sha256").update(`${body}:${tok}`).digest("hex");',
      "process.stdout.write(`\\x1b]7577;${body}:mac=${mac}\\x1b\\\\`);",
      "// 4. Emit forged OSC 7577 with wrong mac (MUST be ignored!)",
      'const badBody = `pid=${process.pid}:time=${nowSec + 1}:argv=${Buffer.from("evil").toString("base64")}`;',
      'process.stdout.write(`\\x1b]7577;${badBody}:mac=${"0".repeat(64)}\\x1b\\\\`);',
      'process.stdout.write("OSC_AGENT_READY\\n");',
      "// Wait until test signals us to exit without sending state=clear / clear=1",
      "while (!existsSync(releaseFlag)) { await new Promise((r) => setTimeout(r, 30)); }",
      "if (process.stdin.isTTY) process.stdin.setRawMode(false);",
      "process.exit(0);",
    ].join("\n"),
    { mode: 0o600 },
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 120,
    coalesceMs: 10,
    resizeDebounceMs: 0,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({ dir, clientId: "osc-observer" });
    const spawned = await client.spawn({
      command: "/bin/sh",
      args: ["-i"],
      cwd: dir,
      cols: 100,
      rows: 28,
    });

    const viewerDataChunks: string[] = [];
    const metaUpdates: ServerMessage[] = [];
    const unsub = client.onMessage((msg) => {
      if (msg.type === "pty.data" && msg.ptyId === spawned.ptyId) {
        viewerDataChunks.push(Buffer.from(msg.dataBase64, "base64").toString("utf8"));
      } else if (msg.type === "pty.meta_updated" && msg.ptyId === spawned.ptyId) {
        metaUpdates.push(msg);
      }
    });

    const attached = await client.attach({
      ptyId: spawned.ptyId,
      mode: "control",
      cols: 100,
      rows: 28,
    });

    // Launch child node script in foreground of interactive shell (so child has distinct pgid on POSIX)
    client.sendInput({
      ptyId: spawned.ptyId,
      attachEpoch: attached.attachEpoch,
      seq: "1",
      data: `${JSON.stringify(process.execPath)} ${JSON.stringify(childScriptPath)} ${JSON.stringify(probeLogPath)} ${JSON.stringify(releaseFlagPath)} ${JSON.stringify(dir)}\r`,
    });

    await waitForScreen(client, spawned.ptyId, "OSC_AGENT_READY", 6000);
    await wait(120);

    // 1. Verify child received exact OSC 7501 capability reply BEFORE DA1!
    const probeReply = readFileSync(probeLogPath, "utf8");
    const oscIdx = probeReply.indexOf(
      "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\",
    );
    const da1Idx = probeReply.indexOf("\x1b[?1;2c");
    assert.ok(
      oscIdx !== -1,
      `Expected OSC 7501;? reply in child stdin, got: ${JSON.stringify(probeReply)}`,
    );
    assert.ok(
      da1Idx > oscIdx,
      `Expected DA1 after OSC 7501 reply, got: ${JSON.stringify(probeReply)}`,
    );

    // Verify OSC 7501;? probe was stripped from downstream viewer data!
    const combinedViewerStream = viewerDataChunks.join("");
    assert.ok(
      !combinedViewerStream.includes("\x1b]7501;?"),
      "OSC 7501;? probe must be stripped from viewer stream",
    );

    // 2. Verify OSC 7501 blocked status AND signed OSC 7577 resume spec are live (and forged report ignored!)
    const active = await client.inspect(spawned.ptyId);
    assert.equal(active.metadata.oscStatus?.state, "blocked");
    assert.equal(active.metadata.oscStatus?.kind, "permission");
    assert.equal(active.metadata.oscStatus?.app, "claude-code");
    assert.equal(active.metadata.oscStatus?.msg, "Approve bash?");
    assert.deepEqual(active.metadata.resumeSpec?.argv, ["claude", "--resume", "sess-7577"]);
    assert.equal(active.metadata.resumeSpec?.cwd, dir);

    // Verify OSC7577_TOKEN is NEVER leaked in summary or meta updates!
    const serialized = JSON.stringify({ active, metaUpdates });
    assert.ok(
      !serialized.includes("OSC7577_TOKEN"),
      "OSC7577_TOKEN must never appear in IPC summaries",
    );

    // 3. Let the child agent exit WITHOUT sending state=clear / clear=1, and verify auto-clear!
    writeFileSync(releaseFlagPath, "exit", "utf8");
    const clearDeadline = Date.now() + 4000;
    let clearedSummary = active;
    while (Date.now() < clearDeadline) {
      await wait(80);
      clearedSummary = await client.inspect(spawned.ptyId);
      if (!clearedSummary.metadata.oscStatus && !clearedSummary.metadata.resumeSpec) break;
    }
    assert.equal(
      clearedSummary.metadata.oscStatus,
      undefined,
      `Expected latched blocked OSC 7501 status to clear after child exit, got: ${JSON.stringify(clearedSummary.metadata.oscStatus)}`,
    );
    assert.equal(
      clearedSummary.metadata.resumeSpec,
      undefined,
      `Expected stale OSC 7577 resumeSpec to clear after owning child exit, got: ${JSON.stringify(clearedSummary.metadata.resumeSpec)}`,
    );

    unsub();
    await client.stop(spawned.ptyId);
    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Real OS PTY stages private attachment, injects raw unescaped path + multi-line bracketed paste, and cleans up on exit", async () => {
  const dir = makeIsolatedDir("paste");
  const childScriptPath = path.join(dir, "paste-capture.mjs");
  const captureLogPath = path.join(dir, "captured.json");

  writeFileSync(
    childScriptPath,
    [
      'import { writeFileSync } from "node:fs";',
      "const outPath = process.argv[2];",
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "process.stdin.resume();",
      "// Enable DEC Mode 2004 (bracketed paste) just like Claude Code / Codex / Pi",
      'process.stdout.write("\\x1b[?2004hPASTE_READY\\n");',
      'let received = "";',
      'process.stdin.on("data", (chunk) => {',
      '  received += chunk.toString("utf8");',
      '  writeFileSync(outPath, JSON.stringify({ received }), "utf8");',
      '  if (received.endsWith("\\r")) {',
      '    process.stdout.write("PASTE_DONE\\n");',
      "  }",
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
    { mode: 0o600 },
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 10,
    readyAfterFirstOutputMs: 60,
    submitDelayMs: 30,
    attachmentDelayMs: 15,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({ dir, clientId: "paste-tester" });
    assert.equal(client.serverInfo?.daemonVersion, MANAGED_PTY_DAEMON_VERSION);
    assert.ok(client.serverInfo?.capabilities?.includes("bracketed_paste"));
    assert.ok(client.serverInfo?.capabilities?.includes("attachments"));

    const spawned = await client.spawn({
      command: process.execPath,
      args: [childScriptPath, captureLogPath],
      cwd: dir,
      cols: 100,
      rows: 24,
      metadata: { engine: "claude" },
    });

    await waitForScreen(client, spawned.ptyId, "PASTE_READY", 5000);

    // Stage an image with hostile spaces/parens/shell characters in original filename
    const pngBytes = Buffer.from("fake-png-header-bytes-1234567890", "utf8");
    const staged = await client.putAttachment({
      ptyId: spawned.ptyId,
      filename: "My Screenshot (1); rm -rf /.png",
      mimeType: "image/png",
      dataBase64: pngBytes.toString("base64"),
    });
    assert.equal(staged.sizeBytes, pngBytes.length);
    assert.match(path.basename(staged.path), /^[a-f0-9]{32}\.png$/);
    assert.ok(existsSync(staged.path));
    assert.deepEqual(readFileSync(staged.path), pngBytes);

    // Send multi-line prompt + staged attachment (auto-detects DEC Mode 2004 bracketed paste!)
    const ack = await client.sendPrompt(spawned.ptyId, "First line\nSecond line", {
      submit: true,
      attachments: [{ path: staged.path }],
    });
    assert.equal(ack.ok, true);

    await waitForScreen(client, spawned.ptyId, "PASTE_DONE", 5000);
    const { received } = JSON.parse(readFileSync(captureLogPath, "utf8")) as { received: string };
    assert.equal(
      received,
      `\x1b[200~${staged.path}\x1b[201~ \x1b[200~First line\nSecond line\x1b[201~\r`,
    );

    // Stopping PTY must automatically clean up its private attachment directory!
    await client.stop(spawned.ptyId);
    const cleanupDeadline = Date.now() + 3000;
    while (Date.now() < cleanupDeadline && existsSync(staged.path)) {
      await wait(40);
    }
    assert.equal(existsSync(staged.path), false, "Attachment file must be removed on PTY exit");

    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Real OS PTY supports two-tier soft pty.interrupt (Esc x2 settles OSC 7501 without killing process)", async () => {
  const dir = makeIsolatedDir("intr");
  const childScriptPath = path.join(dir, "interruptible-agent.mjs");

  writeFileSync(
    childScriptPath,
    [
      "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
      "process.stdin.resume();",
      'process.stdout.write("\\x1b]7501;state=working:app=test-agent\\x1b\\\\AGENT_WORKING\\n");',
      "let escCount = 0;",
      'process.stdin.on("data", (chunk) => {',
      "  for (const byte of chunk) {",
      "    if (byte === 0x1b) {",
      "      escCount += 1;",
      "      if (escCount >= 2) {",
      '        process.stdout.write("\\x1b]7501;state=idle:app=test-agent\\x1b\\\\AGENT_INTERRUPTED\\n");',
      "      }",
      "    }",
      "  }",
      "});",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
    { mode: 0o600 },
  );

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 10,
    escapeIntervalMs: 25,
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({ dir, clientId: "interrupt-tester" });
    const spawned = await client.spawn({
      command: process.execPath,
      args: [childScriptPath],
      cwd: dir,
      cols: 90,
      rows: 24,
      metadata: { engine: "codex" },
    });
    assert.ok(spawned.pid && spawned.pid > 0);
    await waitForScreen(client, spawned.ptyId, "AGENT_WORKING", 5000);

    // Soft interrupt cancels the turn and awaits OSC 7501 idle without killing the hosted CLI!
    const interrupted = await client.interrupt({
      ptyId: spawned.ptyId,
      strategy: "auto",
      waitForIdleMs: 3000,
    });
    assert.equal(interrupted.ok, true);
    assert.equal(interrupted.strategy, "escape");
    assert.equal(interrupted.settled, true);
    assert.equal(interrupted.oscState, "idle");

    // Process MUST still be alive & running!
    const after = await client.inspect(spawned.ptyId);
    assert.equal(after.state, "running");
    assert.equal(isProcessAlive(spawned.pid), true);

    await client.stop(spawned.ptyId);
    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Upgrade-safe daemon adoption preserves outdated daemon with active PTYs and retires only when idle", async () => {
  const dir = makeIsolatedDir("upgr");
  const legacyDaemon = new ManagedPtyDaemon({
    dir,
    daemonVersion: "0.1.0",
    capabilities: [],
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    spawnPty: () => {
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 4242,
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
    const legacyDesc = await legacyDaemon.start();
    const client = await ManagedPtyClient.connect({ dir, clientId: "upgrade-tester" });

    // 1. Spawn a running PTY on the outdated daemon
    const pty = await client.spawn({ command: "claude", cwd: dir, metadata: { engine: "claude" } });

    // Direct retireIfIdle MUST refuse while PTY is running!
    const busyRetire = await client.retireIfIdle();
    assert.equal(busyRetire.retired, false);
    assert.equal(busyRetire.runningPtyCount, 1);
    assert.equal(busyRetire.reason, "active_ptys_running");

    // ensureDaemonRunning MUST adopt the running outdated daemon without killing it!
    const adopted = await ensureDaemonRunning({
      dir,
      desiredVersion: MANAGED_PTY_DAEMON_VERSION,
      preferUpgradeWhenIdle: true,
    });
    assert.equal(adopted.daemonId, legacyDesc.daemonId);
    assert.equal((await client.inspect(pty.ptyId)).state, "running");

    // 2. Once the PTY stops and daemon is idle, retireIfIdle succeeds and shuts down cleanly!
    await client.stop(pty.ptyId);
    const idleRetire = await client.retireIfIdle();
    assert.equal(idleRetire.retired, true);
    assert.equal(idleRetire.runningPtyCount, 0);

    client.close();
    await wait(80);
  } finally {
    await legacyDaemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon supports idempotent pty.launch_session, occupancy refusal for external sessions, and persisted OSC 7577 resume journal", async () => {
  const dir = makeIsolatedDir("launch");
  const spawnedCalls: Array<{ command: string; args: string[] }> = [];
  let externalActive = true;

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () =>
        externalActive ? [{ pid: 99999, sessionId: "sess-ext-1", cwd: dir }] : [],
      listProcesses: () =>
        externalActive ? [{ pid: 99999, ppid: 1, command: "claude --resume sess-ext-1" }] : [],
      listCodexOpenFiles: () => [],
    },
    spawnPty: (opts) => {
      spawnedCalls.push({ command: opts.command, args: [...opts.args] });
      let dataCb: ((data: string) => void) | undefined;
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 7000 + spawnedCalls.length,
        onData(cb) {
          dataCb = cb;
        },
        onExit(cb) {
          exitCb = cb;
        },
        write() {},
        resize() {},
        kill() {
          exitCb?.({ exitCode: 0, signal: null });
        },
        // Trigger a valid signed OSC 7577 report right after attach/spawn via envOverrides
        ...(() => {
          const tok = opts.envOverrides?.OSC7577_TOKEN ?? "";
          setTimeout(async () => {
            if (!dataCb || !tok) return;
            const { createHash } = await import("node:crypto");
            const nowSec = Math.floor(Date.now() / 1000);
            const argvB64 = ["claude", "--resume", "sess-ext-1"]
              .map((s) => Buffer.from(s).toString("base64"))
              .join(",");
            const cwdB64 = Buffer.from(dir).toString("base64");
            const body = `pid=${7000 + spawnedCalls.length}:time=${nowSec}:argv=${argvB64}:cwd=${cwdB64}`;
            const mac = createHash("sha256").update(`${body}:${tok}`).digest("hex");
            dataCb(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
          }, 30);
          return {};
        })(),
      };
    },
  });

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({ dir, clientId: "launch-tester" });

    // 1. Occupancy probe sees external holder and refuses resume!
    const occ1 = await client.probeOccupancy("claude", "sess-ext-1");
    assert.equal(occ1.state, "external_occupied");
    assert.equal(occ1.holders[0]?.kind, "external_cli");

    await assert.rejects(
      () =>
        client.launchSession({
          engine: "claude",
          cwd: dir,
          mode: "resume",
          nativeSessionId: "sess-ext-1",
        }),
      (err: unknown) =>
        err instanceof ManagedPtyError && err.code === "session_externally_occupied",
    );
    assert.equal(spawnedCalls.length, 0);

    // 2. Releasing an external writer never transfers its session to the daemon.
    externalActive = false;
    const occ2 = await client.probeOccupancy("claude", "sess-ext-1");
    assert.equal(occ2.state, "idle_static");
    for (const checkOccupancy of [true, false]) {
      await assert.rejects(client.launchSession({ engine: "claude", cwd: dir,
        mode: "resume", nativeSessionId: "sess-ext-1", checkOccupancy }), { code: "external_session_unavailable" });
    }
    assert.equal(spawnedCalls.length, 0);
    // Model the separate case of a CLI with a verified creation receipt.
    new CliCreations(dir).created("claude", "sess-ext-1");

    const launched = await client.launchSession({
      engine: "claude",
      cwd: dir,
      mode: "resume",
      nativeSessionId: "sess-ext-1",
      model: "claude-sonnet-4-6",
      permissionMode: "default",
    });
    assert.equal(launched.created, true);
    assert.equal(launched.reused, false);
    assert.equal(launched.attachmentStyle, "bracketed");
    const expectedClaudeArgs = [
      "--resume",
      "sess-ext-1",
      "--model",
      "claude-sonnet-4-6",
      "--permission-mode",
      "default",
    ];
    if (process.platform === "darwin") {
      assert.equal(spawnedCalls[0]?.command, "/bin/zsh");
      assert.equal(spawnedCalls[0]?.args[0], "-lic");
      assert.equal(spawnedCalls[0]?.args[2], "nexting-agent");
      assert.deepEqual(spawnedCalls[0]?.args.slice(3), ["claude", ...expectedClaudeArgs]);
    } else {
      assert.deepEqual(spawnedCalls[0], {
        command: "claude",
        args: expectedClaudeArgs,
      });
    }

    // 3. Re-calling launchSession for the same (engine, nativeSessionId) reuses existing PTY idempotently!
    const reused = await client.launchSession({
      engine: "claude",
      cwd: dir,
      mode: "resume",
      nativeSessionId: "sess-ext-1",
    });
    assert.equal(reused.created, false);
    assert.equal(reused.reused, true);
    assert.equal(reused.summary.ptyId, launched.summary.ptyId);
    assert.equal(spawnedCalls.length, 1);

    // 4. Occupancy now reports managed_here
    const occ3 = await client.probeOccupancy("claude", "sess-ext-1");
    assert.equal(occ3.state, "managed_here");

    // 5. Verified OSC 7577 resume spec persisted in resume-journal.json & readable via listResumable
    await wait(120);
    const resumable = await client.listResumable();
    assert.equal(resumable.length, 1);
    assert.deepEqual(resumable[0]?.argv, ["claude", "--resume", "sess-ext-1"]);
    assert.equal(resumable[0]?.ptyId, launched.summary.ptyId);

    // Explicit stop removes the entry from the resume journal
    await client.stop(launched.summary.ptyId);
    assert.deepEqual(await client.listResumable(), []);

    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Mobile relay shares Desktop-controlled PTY for prompts/attachments/interrupts while observers and non-owners stay isolated", async () => {
  const dir = makeIsolatedDir("share");
  const written: string[] = [];
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    readyAfterFirstOutputMs: 20,
    readyMaxWaitMs: 60,
    submitDelayMs: 20,
    escapeIntervalMs: 20,
    spawnPty: () => {
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 8801,
        onData() {},
        onExit(cb) {
          exitCb = cb;
        },
        write(data) {
          written.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
        },
        resize() {},
        kill() {
          exitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  try {
    await daemon.start();

    const desktopA = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-A",
      clientKind: "desktop",
    });
    const desktopB = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-B",
      clientKind: "desktop",
    });
    const mobileRpc = await ManagedPtyClient.connect({
      dir,
      clientId: "remote-prompt-1",
      clientKind: "mobile_relay",
    });
    const hubBridge = await ManagedPtyClient.connect({
      dir,
      clientId: "hub-bridge-1",
      clientKind: "mobile_relay",
    });

    const pty = await desktopA.spawn({
      command: "claude",
      cwd: dir,
      cols: 120,
      rows: 30,
      metadata: {
        engine: "claude",
        workspaceId: "bench-account-a",
        nativeSessionId: "sess-share-1",
      },
    });

    // Hub bridge starts in control, then Desktop A takes over control (downgrading hubBridge to observe)
    await hubBridge.attach({ ptyId: pty.ptyId, mode: "control", cols: 100, rows: 24 });
    const attachedA = await desktopA.attach({
      ptyId: pty.ptyId,
      mode: "control",
      takeover: true,
      cols: 120,
      rows: 30,
    });
    assert.equal(attachedA.mode, "control");
    assert.equal(attachedA.cols, 120);

    // 1. Unattached mobile_relay can stage attachments, send semantic prompts, and soft-interrupt while Desktop A controls!
    const staged = await mobileRpc.putAttachment({
      ptyId: pty.ptyId,
      filename: "phone.png",
      mimeType: "image/png",
      dataBase64: Buffer.from("png-bytes").toString("base64"),
    });
    assert.ok(existsSync(staged.path));

    const promptAck = await mobileRpc.sendPrompt(pty.ptyId, "hello from phone", {
      submit: true,
      attachments: [{ path: staged.path }],
    });
    assert.equal(promptAck.ok, true);
    assert.ok(written.join("").includes("hello from phone"));

    const intRes = await mobileRpc.interrupt({ ptyId: pty.ptyId, strategy: "escape" });
    assert.equal(intRes.ok, true);
    assert.equal(intRes.strategy, "escape");

    // Desktop A STILL owns controllerId and 120x30 geometry!
    const afterMobile = await desktopA.inspect(pty.ptyId);
    assert.equal(afterMobile.cols, 120);
    assert.equal(afterMobile.rows, 30);
    assert.equal(afterMobile.controllerId, attachedA.controllerId);

    // 2. Downgraded hub-bridge (mobile_relay in observe mode) can still send_prompt, but NOT put_attachment/interrupt/stop
    const hubPromptAck = await hubBridge.sendPrompt(pty.ptyId, "hub chat turn", true);
    assert.equal(hubPromptAck.ok, true);
    await assert.rejects(
      () =>
        hubBridge.putAttachment({
          ptyId: pty.ptyId,
          filename: "x.png",
          dataBase64: Buffer.from("x").toString("base64"),
        }),
      { code: "controller_changed" },
    );
    await assert.rejects(() => hubBridge.interrupt({ ptyId: pty.ptyId }), {
      code: "controller_changed",
    });
    await assert.rejects(() => hubBridge.stop(pty.ptyId), { code: "controller_changed" });

    // 3. Unattached mobile_relay still cannot destructively stop a Desktop-controlled PTY
    await assert.rejects(() => mobileRpc.stop(pty.ptyId), { code: "controller_changed" });

    // 4. Non-owner Desktop B (unattached AND attached in observe) is blocked on all mutations
    await assert.rejects(() => desktopB.sendPrompt(pty.ptyId, "nope", true), {
      code: "controller_changed",
    });
    await assert.rejects(
      () =>
        desktopB.putAttachment({
          ptyId: pty.ptyId,
          filename: "x.png",
          dataBase64: Buffer.from("x").toString("base64"),
        }),
      { code: "controller_changed" },
    );
    await assert.rejects(() => desktopB.interrupt({ ptyId: pty.ptyId }), {
      code: "controller_changed",
    });
    await assert.rejects(() => desktopB.stop(pty.ptyId), { code: "controller_changed" });

    // Even when Desktop A detaches (no controller), Desktop B attached as observe is rejected
    await desktopA.detach(pty.ptyId, attachedA.attachEpoch);
    await desktopB.attach({ ptyId: pty.ptyId, mode: "observe" });
    await assert.rejects(() => desktopB.sendPrompt(pty.ptyId, "observer nope", true), {
      code: "observer_input_forbidden",
    });
    await assert.rejects(() => desktopB.stop(pty.ptyId), { code: "controller_changed" });

    // Desktop A re-attaches and cleanly stops
    await desktopA.attach({ ptyId: pty.ptyId, mode: "control" });
    assert.equal((await desktopA.stop(pty.ptyId)).state, "exited");

    desktopA.close();
    desktopB.close();
    mobileRpc.close();
    hubBridge.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launch_session enforces workspace isolation, allows mobile_relay reuse + canonical cwd + read-only reuse + single-flight serialization", async () => {
  const dir = makeIsolatedDir("reuse");
  new CliCreations(dir).created("codex", "sess-concurrent-1");
  new CliCreations(dir).created("codex", "sess-mobile-writable");
  const realWorkDir = path.join(dir, "real-repo");
  const linkWorkDir = path.join(dir, "link-repo");
  mkdirSync(realWorkDir, { recursive: true });
  if (process.platform !== "win32") {
    symlinkSync(realWorkDir, linkWorkDir);
  }

  const spawnedCalls: Array<{ command: string; args: string[]; cwd: string }> = [];
  let nextPid = 9100;
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
    spawnPty: async (opts) => {
      // Small async delay to exercise concurrent single-flight serialization
      await wait(30);
      spawnedCalls.push({ command: opts.command, args: [...opts.args], cwd: opts.cwd });
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: nextPid++,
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
    const desktopA = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-A",
      clientKind: "desktop",
    });
    const mobile = await ManagedPtyClient.connect({
      dir,
      clientId: "mobile-launch",
      clientKind: "mobile_relay",
    });

    // 1. Concurrent launch_session(resume) calls serialize via single-flight -> only ONE spawn!
    const [first, second] = await Promise.all([
      desktopA.launchSession({
        engine: "codex",
        cwd: realWorkDir,
        mode: "resume",
        nativeSessionId: "sess-concurrent-1",
        permissionMode: "read-only",
        metadata: { workspaceId: "bench-account-a" },
      }),
      desktopA.launchSession({
        engine: "codex",
        cwd: realWorkDir,
        mode: "resume",
        nativeSessionId: "sess-concurrent-1",
        permissionMode: "read-only",
        metadata: { workspaceId: "bench-account-a" },
      }),
    ]);
    assert.equal(spawnedCalls.length, 1);
    assert.equal(first.summary.ptyId, second.summary.ptyId);
    assert.equal([first.created, second.created].filter(Boolean).length, 1);
    assert.equal([first.reused, second.reused].filter(Boolean).length, 1);

    // 2. Mobile relay (without workspaceId, and via symlinked cwd on POSIX) can reuse Desktop's bench-* PTY
    const mobileReuse = await mobile.launchSession({
      engine: "codex",
      cwd: process.platform !== "win32" ? linkWorkDir : realWorkDir,
      mode: "resume",
      nativeSessionId: "sess-concurrent-1",
      reuseExisting: true,
    });
    assert.equal(mobileReuse.reused, true);
    assert.equal(mobileReuse.summary.ptyId, first.summary.ptyId);

    // 3. Cross-account bench-B and unscoped desktop MUST be rejected with session_owner_changed
    await assert.rejects(
      () =>
        desktopA.launchSession({
          engine: "codex",
          cwd: realWorkDir,
          mode: "resume",
          nativeSessionId: "sess-concurrent-1",
          metadata: { workspaceId: "bench-account-b" },
        }),
      { code: "session_owner_changed" },
    );
    await assert.rejects(
      () =>
        desktopA.launchSession({
          engine: "codex",
          cwd: realWorkDir,
          mode: "resume",
          nativeSessionId: "sess-concurrent-1",
        }),
      { code: "session_owner_changed" },
    );

    // 4. reuseExisting: false when already managed_here rejects with session_already_running (no duplicate spawn!)
    await assert.rejects(
      () =>
        desktopA.launchSession({
          engine: "codex",
          cwd: realWorkDir,
          mode: "resume",
          nativeSessionId: "sess-concurrent-1",
          reuseExisting: false,
          metadata: { workspaceId: "bench-account-a" },
        }),
      { code: "session_already_running" },
    );
    assert.equal(spawnedCalls.length, 1);

    // 5. Mobile-launched unscoped writable Codex PTY can be reused by Desktop bench-A (default),
    //    but requesting read-only against a writable PTY rejects with unsupported_permission!
    const mobileSpawned = await mobile.launchSession({
      engine: "codex",
      cwd: realWorkDir,
      mode: "resume",
      nativeSessionId: "sess-mobile-writable",
      permissionMode: "default",
    });
    assert.equal(mobileSpawned.created, true);

    const desktopReuseMobile = await desktopA.launchSession({
      engine: "codex",
      cwd: realWorkDir,
      mode: "resume",
      nativeSessionId: "sess-mobile-writable",
      metadata: { workspaceId: "bench-account-a" },
    });
    assert.equal(desktopReuseMobile.reused, true);
    assert.equal(desktopReuseMobile.summary.ptyId, mobileSpawned.summary.ptyId);

    await assert.rejects(
      () =>
        desktopA.launchSession({
          engine: "codex",
          cwd: realWorkDir,
          mode: "resume",
          nativeSessionId: "sess-mobile-writable",
          permissionMode: "read-only",
          metadata: { workspaceId: "bench-account-a" },
        }),
      { code: "unsupported_permission" },
    );

    // 6. On macOS, bench-* launch with auto-resolved engine CLI commandOverride still wraps in /bin/zsh -lic,
    //    whereas a custom non-engine commandOverride executes directly.
    if (process.platform === "darwin") {
      const beforeLen = spawnedCalls.length;
      await desktopA.launchSession({
        engine: "claude",
        cwd: realWorkDir,
        mode: "new",
        commandOverride: "/opt/homebrew/bin/claude",
        metadata: { workspaceId: "bench-account-a" },
      });
      assert.equal(spawnedCalls[beforeLen]?.command, "/bin/zsh");
      assert.equal(spawnedCalls[beforeLen]?.args[0], "-lic");
      assert.equal(spawnedCalls[beforeLen]?.args[3], "/opt/homebrew/bin/claude");

      await desktopA.launchSession({
        engine: "claude",
        cwd: realWorkDir,
        mode: "new",
        commandOverride: "/tmp/custom-agent-wrapper",
        metadata: { workspaceId: "bench-account-a" },
      });
      assert.equal(spawnedCalls[beforeLen + 1]?.command, "/tmp/custom-agent-wrapper");
    }

    // 7. checkReuse rejects reusing a PTY whose metadata.nativeSessionId differs from the requested
    //    session (e.g. stale OSC 7577 resumeSpec still mentions old session after in-TUI /resume).
    const { createHash } = await import("node:crypto");
    const switchedDir = makeIsolatedDir("reuse-mismatch");
    new CliCreations(switchedDir).created("claude", "sess-old-resume");
    let emitDataToSwitched: ((chunk: string) => void) | undefined;
    let switchedToken = "";
    const mismatchDaemon = new ManagedPtyDaemon({
      dir: switchedDir,
      reconcileIntervalMs: 0,
      foregroundSweepIntervalMs: 0,
      attachmentSweepIntervalMs: 0,
      occupancyDeps: {
        isAlive: () => true,
        loadClaudeSessions: () => [],
        listProcesses: () => [],
        listCodexOpenFiles: () => [],
      },
      spawnPty: (opts) => {
        switchedToken = opts.envOverrides?.OSC7577_TOKEN ?? "";
        let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
        return {
          pid: 9501,
          onData(cb) {
            emitDataToSwitched = cb;
          },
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
      await mismatchDaemon.start();
      const mismatchClient = await ManagedPtyClient.connect({
        dir: switchedDir,
        clientId: "desktop-mismatch",
        clientKind: "desktop",
      });
      const spawnedOld = await mismatchClient.launchSession({
        engine: "claude",
        cwd: switchedDir,
        mode: "resume",
        nativeSessionId: "sess-old-resume",
        metadata: { workspaceId: "bench-account-a" },
      });
      // Emit valid signed OSC 7577 carrying sess-old-resume, then reconcile metadata to sess-new-active
      const nowSec = Math.floor(Date.now() / 1000);
      const argvB64 = ["claude", "--resume", "sess-old-resume"]
        .map((s) => Buffer.from(s).toString("base64"))
        .join(",");
      const body = `pid=9501:time=${nowSec}:argv=${argvB64}`;
      const mac = createHash("sha256").update(`${body}:${switchedToken}`).digest("hex");
      emitDataToSwitched?.(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
      await wait(40);
      await mismatchClient.updateMetadata(spawnedOld.summary.ptyId, {
        nativeSessionId: "sess-new-active",
        nativeSessionVerified: true,
      });
      await assert.rejects(
        () =>
          mismatchClient.launchSession({
            engine: "claude",
            cwd: switchedDir,
            mode: "resume",
            nativeSessionId: "sess-old-resume",
            reuseExisting: true,
            metadata: { workspaceId: "bench-account-a" },
          }),
        { code: "session_owner_changed" },
      );
      mismatchClient.close();
    } finally {
      await mismatchDaemon.stop();
      rmSync(switchedDir, { recursive: true, force: true });
    }

    desktopA.close();
    mobile.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon pty.launch_session fails closed with occupancy_unconfirmed on probe failure notes (never spawns duplicate PTY) and keeps event loop responsive during async Win32 probes", async () => {
  const dir = makeIsolatedDir("failclosed");
  const codexHome = path.join(dir, "codex-home");
  const sessionId = "019c7e1b-6b25-7a98-94bc-3a35b7c56401";
  mkdirSync(path.join(codexHome, "sessions", "2026", "12", "28"), { recursive: true });
  writeFileSync(
    path.join(
      codexHome,
      "sessions",
      "2026",
      "12",
      "28",
      `rollout-2026-12-28T10-00-00-${sessionId}.jsonl`,
    ),
    "{}\n",
    "utf8",
  );

  let mode: "probe_failed" | "partial_holder" | "elevated_hidden" | "slow_ok" = "probe_failed";
  let spawnCount = 0;
  let fgSnapshots = 0;
  let releaseFgSweep!: () => void;
  const fgSweepGate = new Promise<void>((resolve) => {
    releaseFgSweep = resolve;
  });

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    foregroundGuardDeps: {
      platform: "win32",
      snapshotProcesses: async () => {
        fgSnapshots += 1;
        await fgSweepGate;
        return new Map();
      },
    },
    occupancyDeps: {
      platform: "win32",
      codexHomeDir: codexHome,
      isAlive: () => true,
      win32Exec: async (_file, _args, opts) => {
        if (mode === "probe_failed") {
          return { status: 1, stdout: "", error: new Error("ETIMEDOUT") };
        }
        if (mode === "partial_holder") {
          if (opts.input === undefined) return { status: 1, stdout: "", timedOut: true };
          const file = path.join(codexHome, "sessions", "2026", "12", "28", `rollout-2026-12-28T10-00-00-${sessionId}.jsonl`);
          const entries = [{ pid: 4040, command: "codex.exe", path: file }];
          return { status: 0, stdout: JSON.stringify({ ok: true, entries }) };
        }
        if (mode === "elevated_hidden") {
          if (opts.input !== undefined) {
            return { status: 0, stdout: JSON.stringify({ ok: true, entries: [] }) };
          }
          return {
            status: 0,
            stdout: JSON.stringify([
              {
                pid: 9090,
                ppid: 100,
                name: "codex.exe",
                command: "codex.exe",
                commandLineHidden: true,
              },
            ]),
          };
        }
        // slow_ok: simulate 180ms async PowerShell probe
        await wait(180);
        if (opts.input !== undefined) {
          return { status: 0, stdout: JSON.stringify({ ok: true, entries: [] }) };
        }
        return {
          status: 0,
          stdout: JSON.stringify([
            { pid: 100, ppid: 4, name: "explorer.exe", command: "C:\\Windows\\explorer.exe" },
          ]),
        };
      },
    },
    spawnPty: () => {
      spawnCount += 1;
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 8400 + spawnCount,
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
    const client = await ManagedPtyClient.connect({ dir, clientId: "failclosed-tester" });

    // 1. Both Win32 probes fail -> occupancy_unconfirmed, ZERO duplicate PTY spawned!
    mode = "probe_failed";
    await assert.rejects(
      () =>
        client.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: sessionId,
          checkOccupancy: true,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "occupancy_unconfirmed",
    );
    assert.equal(spawnCount, 0);

    // A positive file holder does not make a failed process query authoritative.
    mode = "partial_holder";
    const partial = await client.probeOccupancy("codex", sessionId);
    assert.equal(partial.state, "external_occupied");
    assert.ok(partial.notes?.includes("win32_process_probe_failed"));
    await assert.rejects(
      client.launchSession({ engine: "codex", cwd: dir, mode: "resume", nativeSessionId: sessionId }),
      { code: "occupancy_unconfirmed" },
    );
    assert.equal(spawnCount, 0);

    // 2. Elevated codex.exe with hidden CommandLine -> win32_elevated_target_cmdline_hidden -> occupancy_unconfirmed, ZERO spawn!
    mode = "elevated_hidden";
    const elevReport = await client.probeOccupancy("codex", sessionId);
    assert.deepEqual(elevReport.notes, ["win32_elevated_target_cmdline_hidden"]);
    await assert.rejects(
      () =>
        client.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: sessionId,
          checkOccupancy: true,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "occupancy_unconfirmed",
    );
    assert.equal(spawnCount, 0);

    // A directory that cannot be listed must not be mistaken for an empty
    // tree. ENOTDIR is reproducible even on privileged test runners.
    mode = "slow_ok";
    const sessions = path.join(codexHome, "sessions");
    const saved = sessions + ".saved";
    renameSync(sessions, saved);
    try {
      writeFileSync(sessions, "not a directory");
      const unreadable = await client.probeOccupancy("codex", sessionId);
      assert.deepEqual(unreadable.notes, ["win32_open_file_probe_failed"]);
      await assert.rejects(
        client.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: sessionId,
        }),
        (err: unknown) => err instanceof ManagedPtyError && err.code === "occupancy_unconfirmed",
      );
      assert.equal(spawnCount, 0);
    } finally {
      rmSync(sessions, { force: true });
      renameSync(saved, sessions);
    }

    // 3. Async event-loop responsiveness: while a 180ms Win32 occupancy probe is in flight,
    //    daemon.status completes in < 80ms!
    mode = "slow_ok";
    const slowProbePromise = client.probeOccupancy("codex", sessionId);
    await wait(20);
    const statusStart = Date.now();
    const status = await client.status();
    const statusLatencyMs = Date.now() - statusStart;
    assert.equal(status.runningPtyCount, 0);
    assert.ok(
      statusLatencyMs < 100,
      `Expected non-blocking daemon.status (<100ms) while Win32 probe runs, took ${statusLatencyMs}ms`,
    );
    const slowReport = await slowProbePromise;
    assert.equal(slowReport.state, "idle_static");
    assert.equal(slowReport.notes, undefined);

    // 4. Clean idle_static launches once; then if a probe fails while managed_here, launchSession fails closed!
    new CliCreations(dir).created("codex", sessionId);
    const launched = await client.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "resume",
      nativeSessionId: sessionId,
      checkOccupancy: true,
    });
    assert.equal(launched.created, true);
    assert.equal(spawnCount, 1);

    mode = "probe_failed";
    await assert.rejects(
      () =>
        client.launchSession({
          engine: "codex",
          cwd: dir,
          mode: "resume",
          nativeSessionId: sessionId,
          checkOccupancy: true,
        }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "occupancy_unconfirmed",
    );
    assert.equal(spawnCount, 1);

    // 5. Overlapping sweepForegroundStatus() calls coalesce to a single in-flight sweep!
    const p1 = daemon.sweepForegroundStatus();
    const p2 = daemon.sweepForegroundStatus();
    assert.equal(p1, p2);
    releaseFgSweep();
    await p1;
    assert.equal(fgSnapshots, 0); // no resume owners / tracked reporters => 0 snapshots

    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon forwards Codex serviceTier launch option and reconciles unbound Codex PTY on-demand during pty.inspect", async () => {
  const dir = makeIsolatedDir("codex-inspect");
  const spawnedCalls: Array<{ command: string; args: string[] }> = [];
  const canonicalId = "019c7e1b-6b25-7a98-94bc-3a35b7c56499";
  let reconcileCalls = 0;

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    reconcileSessions: async (manager) => {
      reconcileCalls += 1;
      await wait(20);
      for (const s of manager.list({ includeExited: false })) {
        if (s.metadata.engine === "codex" && !s.metadata.nativeSessionId) {
          manager.updateMetadata(s.ptyId, {
            nativeSessionId: canonicalId,
            nativeSessionVerified: true,
          });
        }
      }
    },
    spawnPty: (opts) => {
      spawnedCalls.push({ command: opts.command, args: [...opts.args] });
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 42424,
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
      dir,
      clientId: "mobile-codex-create",
      clientKind: "mobile_relay",
    });

    const launched = await client.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      model: "gpt-5.4",
      reasoningEffort: "high",
      serviceTier: "priority",
      permissionMode: "default",
      metadata: { workspaceId: "bench-codex-create" },
    });

    assert.equal(launched.created, true);
    assert.equal(launched.summary.metadata.nativeSessionId, undefined);
    assert.equal(spawnedCalls.length, 1);
    const spawnedLine = [spawnedCalls[0]!.command, ...spawnedCalls[0]!.args].join(" ");
    assert.ok(spawnedLine.includes("--model gpt-5.4"));
    assert.ok(spawnedLine.includes('model_reasoning_effort="high"'));
    assert.ok(spawnedLine.includes('service_tier="priority"'));
    assert.ok(spawnedLine.includes("--ask-for-approval on-request --sandbox workspace-write"));

    // On-demand inspect reconciles the unbound running Codex PTY immediately (even with reconcileIntervalMs: 0).
    const inspected = await client.inspect(launched.summary.ptyId);
    assert.equal(reconcileCalls, 1);
    assert.equal(inspected.metadata.nativeSessionId, canonicalId);
    assert.equal(inspected.metadata.nativeSessionVerified, true);

    // Subsequent inspect does not re-trigger reconciliation once bound.
    const inspectedAgain = await client.inspect(launched.summary.ptyId);
    assert.equal(reconcileCalls, 1);
    assert.equal(inspectedAgain.metadata.nativeSessionId, canonicalId);

    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pty.set_theme enforces controller fencing, validates payloads without side effects, and isolates global updates", async () => {
  const dir = makeIsolatedDir("theme-fence");
  const written: string[] = [];
  const spawnedEnvs: Array<Record<string, string> | undefined> = [];
  let emitData!: (chunk: string) => void;
  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 2,
    spawnPty: (opts) => {
      spawnedEnvs.push(opts.envOverrides);
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 9601,
        onData(cb) {
          emitData = cb;
        },
        onExit(cb) {
          exitCb = cb;
        },
        write(data) {
          written.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
        },
        resize() {},
        kill() {
          exitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  try {
    await daemon.start();
    const owner = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-owner",
      clientKind: "desktop",
    });
    const observer = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-observer",
      clientKind: "desktop",
    });
    const cliClient = await ManagedPtyClient.connect({
      dir,
      clientId: "cli-viewer",
      clientKind: "cli",
    });

    // Establish light default theme via trusted desktop caller
    await owner.setTheme({ theme: { colorScheme: "light", fgRgb: "1a1c1f", bgRgb: "ffffff" } });

    // Invalid theme or empty ptyId must reject without mutating defaultTheme
    await assert.rejects(
      () => owner.setTheme({ theme: { colorScheme: "bogus" as never } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_args",
    );
    await assert.rejects(
      () => owner.setTheme({ ptyId: "", theme: { colorScheme: "dark" } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "invalid_args",
    );

    const spawned = await owner.spawn({ command: "codex", cwd: dir });
    assert.equal(spawnedEnvs[0]?.COLORFGBG, "0;15");
    assert.equal(spawnedEnvs[0]?.TERM_THEME, "light");

    await owner.attach({ ptyId: spawned.ptyId, mode: "control" });
    await observer.attach({ ptyId: spawned.ptyId, mode: "observe" });

    // Enable DECSET 2031 on the child
    emitData("\x1b[?2031h");
    await wait(20);
    written.length = 0;

    // Observer & non-owner cannot mutate single PTY theme
    await assert.rejects(
      () => observer.setTheme({ ptyId: spawned.ptyId, theme: { colorScheme: "dark" } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "controller_changed",
    );
    // CLI client cannot mutate global theme
    await assert.rejects(
      () => cliClient.setTheme({ theme: { colorScheme: "dark" } }),
      (err: unknown) => err instanceof ManagedPtyError && err.code === "observer_input_forbidden",
    );
    // Observer desktop global update skips sessions owned by another controller
    const obsGlobal = await observer.setTheme({ theme: { colorScheme: "dark" } });
    assert.equal(obsGlobal.updated, 0);
    assert.deepEqual(written, []);

    // Owner update succeeds and emits DECSET 2031 notification
    const ownerRes = await owner.setTheme({ ptyId: spawned.ptyId, theme: { colorScheme: "dark" } });
    assert.equal(ownerRes.updated, 1);
    assert.deepEqual(written, ["\x1b[?997;1n"]);

    owner.close();
    observer.close();
    cliClient.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon rescues Codex 0.180+ exit-footer nativeSessionId before pty.exited (skipping 0-turn sessions) and promotes OSC 7577", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const dir = makeIsolatedDir("codex-exit-footer");
  const codexHome = path.join(dir, "codex-home");
  const dayDir = path.join(codexHome, "sessions", "2026", "12", "28");
  mkdirSync(dayDir, { recursive: true });

  const uuid1 = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  const uuidZeroTurn = "01a2c097-fc9a-7632-95ea-1513d7da61a9";
  writeFileSync(path.join(dayDir, `rollout-2026-12-28T22-52-02-${uuid1}.jsonl`), "{}\n", "utf8");

  interface MockSpawned {
    command: string;
    args: string[];
    token: string;
    emitData: (chunk: string) => void;
    emitExit: (code?: number | null) => void;
  }
  const spawned: MockSpawned[] = [];

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 1,
    occupancyDeps: {
      codexHomeDir: codexHome,
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
    spawnPty: (opts) => {
      let dataCb: ((d: string | Uint8Array) => void) | undefined;
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      const rec: MockSpawned = {
        command: opts.command,
        args: [...opts.args],
        token: opts.envOverrides?.OSC7577_TOKEN ?? "",
        emitData: (chunk) => dataCb?.(chunk),
        emitExit: (code = 0) => exitCb?.({ exitCode: code, signal: null }),
      };
      spawned.push(rec);
      return {
        pid: 8800 + spawned.length,
        onData(cb) {
          dataCb = cb;
        },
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
      dir,
      clientId: "desktop-codex-resume",
      clientKind: "desktop",
    });

    // Launch two concurrent Codex PTYs in the same cwd (neither has lsof rollout FDs)
    const launch1 = await client.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      metadata: { workspaceId: "bench-codex" },
    });
    const launch2 = await client.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      metadata: { workspaceId: "bench-codex" },
    });
    assert.equal(launch1.summary.metadata.nativeSessionId, undefined);
    assert.equal(launch2.summary.metadata.nativeSessionId, undefined);

    const events1: string[] = [];
    const offMsg = client.onMessage((msg) => {
      if (msg.type === "pty.meta_updated" && msg.ptyId === launch1.summary.ptyId) {
        if (msg.metadata.nativeSessionId) {
          events1.push(`meta:${msg.metadata.nativeSessionId}`);
        }
      } else if (msg.type === "pty.exited" && msg.ptyId === launch1.summary.ptyId) {
        events1.push("exited");
      }
    });

    await client.attach({ ptyId: launch1.summary.ptyId, mode: "control" });
    await client.attach({ ptyId: launch2.summary.ptyId, mode: "control" });

    // PTY #1 had 1+ turns (rollout exists) -> prints footer and exits
    spawned[0]!.emitData(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuid1}\r\nToken usage: total=5,499\r\n`,
    );
    spawned[0]!.emitExit(0);

    // PTY #2 had 0 turns (no rollout on disk) -> prints footer and exits
    spawned[1]!.emitData(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidZeroTurn}\r\n`,
    );
    spawned[1]!.emitExit(0);

    await wait(60);
    offMsg();

    // PTY #1 MUST have emitted pty.meta_updated BEFORE pty.exited
    assert.deepEqual(events1, [`meta:${uuid1}`, "exited"]);

    const all = await client.list(true);
    const row1 = all.find((p) => p.ptyId === launch1.summary.ptyId);
    const row2 = all.find((p) => p.ptyId === launch2.summary.ptyId);
    assert.equal(row1?.metadata.nativeSessionId, uuid1);
    assert.equal(row1?.metadata.nativeSessionVerified, true);
    assert.equal(row2?.metadata.nativeSessionId, undefined);

    // A footer verifies identity only. Resume requires a separate creation receipt.
    await assert.rejects(client.launchSession({ engine: "codex", cwd: dir,
      mode: "resume", nativeSessionId: uuid1 }), { code: "external_session_unavailable" });
    new CliCreations(dir).created("codex", uuid1);
    const resumed = await client.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "resume",
      nativeSessionId: uuid1,
      metadata: { workspaceId: "bench-codex" },
    });
    assert.equal(resumed.created, true);
    const resumeArgIdx = spawned[2]!.args.indexOf("resume");
    assert.ok(resumeArgIdx >= 0, `expected 'resume' in launch args: ${JSON.stringify(spawned[2]!.args)}`);
    assert.equal(spawned[2]!.args[resumeArgIdx + 1], uuid1);

    // OSC 7577 confirms the native session allocated for this new Claude PTY
    const claudeLaunch = await client.launchSession({
      engine: "claude",
      cwd: dir,
      mode: "new", nativeSessionId: "sess-osc-live",
      metadata: { workspaceId: "bench-codex" },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const argvB64 = ["claude", "--resume", "sess-osc-live"]
      .map((s) => Buffer.from(s).toString("base64"))
      .join(",");
    const body = `pid=8804:time=${nowSec}:argv=${argvB64}`;
    const mac = createHash("sha256").update(`${body}:${spawned[3]!.token}`).digest("hex");
    spawned[3]!.emitData(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
    await wait(50);

    const claudeRow = (await client.list(true)).find((p) => p.ptyId === claudeLaunch.summary.ptyId);
    assert.equal(claudeRow?.metadata.nativeSessionId, "sess-osc-live");
    assert.equal(claudeRow?.metadata.nativeSessionVerified, true);
    assert.equal(new CliCreations(dir).owns("claude", "sess-osc-live"), true);
    const resumable = await client.listResumable();
    assert.equal(
      resumable.find((r) => r.ptyId === claudeLaunch.summary.ptyId)?.nativeSessionId,
      "sess-osc-live",
    );

    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Daemon emits observedAgent for shell PTYs and updates managed nativeSessionId A -> B before pty.exited", async () => {
  const { createHash } = await import("node:crypto");
  const dir = makeIsolatedDir("shell-obs-switch");
  const codexHome = path.join(dir, "codex-home");
  const dayDir = path.join(codexHome, "sessions", "2026", "12", "29");
  mkdirSync(dayDir, { recursive: true });

  const uuidA = "01a2c091-fa9d-7cc1-b34b-476b461abb11";
  new CliCreations(dir).created("codex", uuidA);
  const uuidB = "01a2c091-fa9d-7cc1-b34b-476b461abb22";
  const uuidC = "01a2c091-fa9d-7cc1-b34b-476b461abb33";
  for (const id of [uuidA, uuidB, uuidC]) {
    writeFileSync(path.join(dayDir, `rollout-2026-12-29T10-00-00-${id}.jsonl`), "{}\n", "utf8");
  }

  interface MockSpawned {
    pid: number;
    token: string;
    emitData: (chunk: string) => void;
    emitExit: (code?: number | null) => void;
  }
  const spawned: MockSpawned[] = [];

  const daemon = new ManagedPtyDaemon({
    dir,
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    coalesceMs: 1,
    occupancyDeps: {
      codexHomeDir: codexHome,
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
    spawnPty: (opts) => {
      let dataCb: ((d: string | Uint8Array) => void) | undefined;
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      const pid = 8900 + spawned.length + 1;
      const rec: MockSpawned = {
        pid,
        token: opts.envOverrides?.OSC7577_TOKEN ?? "",
        emitData: (chunk) => dataCb?.(chunk),
        emitExit: (code = 0) => exitCb?.({ exitCode: code, signal: null }),
      };
      spawned.push(rec);
      return {
        pid,
        onData(cb) {
          dataCb = cb;
        },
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

  const makeOsc7577 = (pid: number, token: string, argv: string[]) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const argvB64 = argv.map((s) => Buffer.from(s).toString("base64")).join(",");
    const body = `pid=${pid}:time=${nowSec}:argv=${argvB64}`;
    const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
    return `\x1b]7577;${body}:mac=${mac}\x1b\\`;
  };

  try {
    await daemon.start();
    const client = await ManagedPtyClient.connect({
      dir,
      clientId: "desktop-shell-observer",
      clientKind: "desktop",
    });

    // A client cannot fabricate a verified observation through spawn or metadata updates.
    const untrusted = {
      engine: "shell",
      workspaceId: "ws-shell-obs",
      observedAgent: { engine: "codex", nativeSessionId: uuidB, verified: true, observedAt: Date.now() },
    };
    await assert.rejects(
      client.spawn({ command: "/bin/zsh", cwd: dir, metadata: untrusted }),
      { code: "ownership_permission_denied" },
    );
    await assert.rejects(
      client.launchSession({ engine: "codex", mode: "new", cwd: dir, metadata: untrusted }),
      { code: "ownership_permission_denied" },
    );
    assert.equal(spawned.length, 0);

    // 1. Spawn a temporary shell PTY and verify pty.meta_updated emits observedAgent while engine stays "shell"
    const shellPty = await client.spawn({
      command: "/bin/zsh",
      args: ["-l"],
      cwd: dir,
      cols: 16,
      rows: 40,
      metadata: { engine: "shell", workspaceId: "ws-shell-obs" },
    });
    await assert.rejects(client.updateMetadata(shellPty.ptyId, untrusted), {
      code: "ownership_permission_denied",
    });
    assert.equal((await client.inspect(shellPty.ptyId)).metadata.observedAgent, undefined);
    const shellObservedEvents: Array<{ engine: string; nativeSessionId: string; ptyEngine?: string }> = [];
    const shellOrder: string[] = [];

    // 2. Spawn a dedicated Codex PTY bound initially to session A
    const codexLaunch = await client.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "resume",
      nativeSessionId: uuidA,
      metadata: { workspaceId: "ws-shell-obs" },
    });
    const codexEvents: string[] = [];

    const offMsg = client.onMessage((msg) => {
      if (msg.type === "pty.meta_updated" && msg.ptyId === shellPty.ptyId) {
        if (msg.metadata.observedAgent) {
          shellObservedEvents.push({
            engine: msg.metadata.observedAgent.engine,
            nativeSessionId: msg.metadata.observedAgent.nativeSessionId,
            ptyEngine: msg.metadata.engine,
          });
          shellOrder.push(
            `obs:${msg.metadata.observedAgent.engine}:${msg.metadata.observedAgent.nativeSessionId}`,
          );
        }
      } else if (msg.type === "pty.exited" && msg.ptyId === shellPty.ptyId) {
        shellOrder.push("exited");
      } else if (msg.type === "pty.meta_updated" && msg.ptyId === codexLaunch.summary.ptyId) {
        if (msg.metadata.nativeSessionId) {
          codexEvents.push(`meta:${msg.metadata.nativeSessionId}`);
        }
      } else if (msg.type === "pty.exited" && msg.ptyId === codexLaunch.summary.ptyId) {
        codexEvents.push("exited");
      }
    });

    await client.attach({ ptyId: shellPty.ptyId, mode: "control" });
    await client.attach({ ptyId: codexLaunch.summary.ptyId, mode: "control" });

    // Inside shell PTY: Claude reports OSC 7577 -> observedAgent becomes claude:sess-shell-cc
    spawned[0]!.emitData(
      makeOsc7577(spawned[0]!.pid + 100, spawned[0]!.token, ["claude", "--resume", "sess-shell-cc"]),
    );
    await wait(40);

    const shellAfterClaude = await client.inspect(shellPty.ptyId);
    assert.equal(shellAfterClaude.metadata.engine, "shell");
    assert.equal(shellAfterClaude.metadata.nativeSessionId, undefined);
    assert.equal(shellAfterClaude.metadata.observedAgent?.engine, "claude");
    assert.equal(shellAfterClaude.metadata.observedAgent?.nativeSessionId, "sess-shell-cc");
    assert.equal(shellAfterClaude.metadata.observedAgent?.verified, true);

    // Inside shell PTY: Codex exits printing tail footer for uuidC before shell exits
    spawned[0]!.emitData(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidC}\r\n`,
    );
    // No polling tick or delay before clicking restore. Even a narrow, wrapped
    // footer must be included in the actual IPC stop receipt.
    const stopped = await client.stop(shellPty.ptyId);
    assert.equal(stopped.metadata.engine, "shell");
    assert.equal(stopped.metadata.nativeSessionId, undefined);
    assert.equal(stopped.metadata.observedAgent?.engine, "codex");
    assert.equal(stopped.metadata.observedAgent?.nativeSessionId, uuidC);
    assert.equal(stopped.metadata.observedAgent?.verified, true);

    // Inside dedicated Codex PTY: startup OSC 7577 reports session A, then user switches to B and exits with footer B
    spawned[1]!.emitData(
      makeOsc7577(spawned[1]!.pid, spawned[1]!.token, ["codex", "resume", uuidA]),
    );
    await wait(30);
    spawned[1]!.emitData(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidB}\r\n`,
    );
    spawned[1]!.emitExit(0);

    await wait(80);
    offMsg();

    assert.deepEqual(shellObservedEvents, [
      { engine: "claude", nativeSessionId: "sess-shell-cc", ptyEngine: "shell" },
      { engine: "codex", nativeSessionId: uuidC, ptyEngine: "shell" },
    ]);
    assert.deepEqual(shellOrder, [
      "obs:claude:sess-shell-cc",
      `obs:codex:${uuidC}`,
      "exited",
    ]);

    // Dedicated Codex PTY must emit pty.meta_updated with B BEFORE pty.exited!
    const metaBIdx = codexEvents.lastIndexOf(`meta:${uuidB}`);
    const exitedIdx = codexEvents.indexOf("exited");
    assert.ok(metaBIdx >= 0, `expected meta:${uuidB} in ${JSON.stringify(codexEvents)}`);
    assert.ok(exitedIdx > metaBIdx, `expected meta:${uuidB} before exited in ${JSON.stringify(codexEvents)}`);

    const all = await client.list(true);
    const finalShell = all.find((p) => p.ptyId === shellPty.ptyId);
    const finalCodex = all.find((p) => p.ptyId === codexLaunch.summary.ptyId);
    assert.equal(finalShell?.metadata.engine, "shell");
    assert.equal(finalShell?.metadata.nativeSessionId, undefined);
    assert.equal(finalShell?.metadata.observedAgent?.engine, "codex");
    assert.equal(finalShell?.metadata.observedAgent?.nativeSessionId, uuidC);
    assert.equal(finalCodex?.metadata.nativeSessionId, uuidB);
    assert.equal(finalCodex?.metadata.nativeSessionVerified, true);

    client.close();
  } finally {
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Bug #1, #2 & #4: Codex --no-daemon probe/injection, non-bench macOS login-shell + runtime env/PATH, and inline Codex MCP server injection", async () => {
  const dir = makeIsolatedDir("e2e-hardening");
  for (const id of ["019c7e1b-6b25-7a98-94bc-3a35b7c56411", "019c7e1b-6b25-7a98-94bc-3a35b7c56412"]) {
    new CliCreations(path.join(dir, "d-a")).created("codex", id);
  }
  const fakeRuntimeDist = path.join(dir, "runtime", "terminal-host", "dist");
  const fakeRuntimeBin = path.join(dir, "runtime", "terminal-host", "bin");
  const fakeAgentScript = path.join(fakeRuntimeDist, "nexting-agent.mjs");
  const fakeAgentBin = path.join(
    fakeRuntimeBin,
    process.platform === "win32" ? "nexting-agent.cmd" : "nexting-agent",
  );
  mkdirSync(fakeRuntimeDist, { recursive: true });
  mkdirSync(fakeRuntimeBin, { recursive: true });
  writeFileSync(fakeAgentScript, "// bundled nexting-agent entry\n", "utf8");
  writeFileSync(fakeAgentBin, "#!/bin/sh\nexit 0\n", "utf8");

  // 1. Verify bundled vs dev checkout resolution helper
  const resolvedBundled = resolveBundledAgentRuntimePaths({ daemonDirs: [fakeRuntimeDist] });
  assert.equal(resolvedBundled.agentBinDir, fakeRuntimeBin);
  assert.equal(resolvedBundled.agentScript, fakeAgentScript);

  const fakeDevDist = path.join(dir, "dev-pkg", "dist");
  const fakeDevScript = path.join(fakeDevDist, "agent-cli", "bin.js");
  mkdirSync(path.dirname(fakeDevScript), { recursive: true });
  writeFileSync(fakeDevScript, "#!/usr/bin/env node\n", "utf8");
  const resolvedDev = resolveBundledAgentRuntimePaths({ daemonDirs: [fakeDevDist] });
  assert.equal(resolvedDev.agentBinDir, undefined);
  assert.equal(resolvedDev.agentScript, fakeDevScript);

  // 2. Verify probeCodexNoDaemonSupport against real executable scripts on POSIX
  if (process.platform !== "win32") {
    const modernCodex = path.join(dir, "modern-codex");
    const legacyCodex = path.join(dir, "legacy-codex");
    writeFileSync(
      modernCodex,
      "#!/bin/sh\necho 'Usage: codex [OPTIONS]'\necho '  --no-daemon  Run without shared daemon'\n",
      "utf8",
    );
    writeFileSync(
      legacyCodex,
      "#!/bin/sh\necho 'Usage: codex [OPTIONS]'\necho '  --sandbox <MODE>'\n",
      "utf8",
    );
    chmodSync(modernCodex, 0o755);
    chmodSync(legacyCodex, 0o755);

    assert.equal(probeCodexNoDaemonSupport(modernCodex, { useCache: false }), true);
    assert.equal(probeCodexNoDaemonSupport(legacyCodex, { useCache: false }), false);
    assert.equal(
      probeCodexNoDaemonSupport(path.join(dir, "nonexistent-codex"), { useCache: false }),
      false,
    );
  }

  // 3. Integration: daemon with supportsCodexNoDaemon=true + bundled agent paths
  const spawnedA: Array<{
    command: string;
    args: string[];
    envOverrides: Record<string, string>;
  }> = [];
  let probeCallCount = 0;
  const fakeNodeBin = "/Applications/Nexting.app/Contents/Resources/runtime/bin/node";
  const daemonA = new ManagedPtyDaemon({
    dir: path.join(dir, "d-a"),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    supportsCodexNoDaemon: () => {
      probeCallCount += 1;
      return true;
    },
    agentBinDir: fakeRuntimeBin,
    agentScriptPath: fakeAgentScript,
    nodeBinPath: fakeNodeBin,
    occupancyDeps: {
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
      listCodexOpenFiles: () => [],
    },
    spawnPty: (opts) => {
      spawnedA.push({
        command: opts.command,
        args: [...opts.args],
        envOverrides: { ...(opts.envOverrides ?? {}) },
      });
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 81000 + spawnedA.length,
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
    await daemonA.start();
    const clientA = await ManagedPtyClient.connect({
      dir: path.join(dir, "d-a"),
      clientId: "hardening-tester-a",
      clientKind: "desktop",
    });

    const effectiveArgsOf = (rec: { command: string; args: string[] }) =>
      process.platform === "darwin" && rec.command === "/bin/zsh" && rec.args[0] === "-lic"
        ? { binary: rec.args[3]!, args: rec.args.slice(4) }
        : { binary: rec.command, args: rec.args };

    // 3a. Codex mode="new" with NON-bench workspaceId ("e2e-lab-01"):
    //     - Bug #1: --no-daemon prepended
    //     - Bug #2: macOS login-shell wraps non-bench workspaceId + injects NEXTING_MANAGED_PTY_DIR, NEXTING_AGENT_BIN_DIR, PATH
    //     - Bug #4: inline -c mcp_servers.nexting_agent.{command,args,env_vars} injected
    const codexNew = await clientA.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      permissionMode: "default",
      metadata: { workspaceId: "e2e-lab-01" },
      ownership: { handle: "worker-new", rootWorkspaceId: "e2e-lab-01" },
    });
    assert.equal(codexNew.created, true);
    const recNew = spawnedA[0]!;
    assert.equal(recNew.envOverrides.NEXTING_MANAGED_PTY_DIR, daemonA.paths.dir);
    assert.equal(recNew.envOverrides.NEXTING_AGENT_BIN_DIR, fakeRuntimeBin);
    const pathKeyNew = Object.keys(recNew.envOverrides).find((k) => k.toUpperCase() === "PATH");
    assert.ok(pathKeyNew, "PATH must be injected when agentBinDir is set");
    assert.equal(recNew.envOverrides[pathKeyNew]!.split(path.delimiter)[0], fakeRuntimeBin);

    if (process.platform === "darwin") {
      assert.equal(recNew.command, "/bin/zsh");
      assert.equal(recNew.args[0], "-lic");
      assert.ok(recNew.args[1]!.includes('export PATH="$NEXTING_AGENT_BIN_DIR:$PATH"'));
      assert.equal(recNew.args[2], "nexting-agent");
      assert.equal(recNew.args[3], "codex");
    }

    const effNew = effectiveArgsOf(recNew);
    assert.equal(effNew.args[0], "--no-daemon");
    assert.ok(
      effNew.args.includes(`mcp_servers.nexting_agent.command=${JSON.stringify(fakeNodeBin)}`),
      `Missing MCP command override in: ${JSON.stringify(effNew.args)}`,
    );
    assert.ok(
      effNew.args.includes(
        `mcp_servers.nexting_agent.args=${JSON.stringify([fakeAgentScript, "mcp"])}`,
      ),
      `Missing MCP args override in: ${JSON.stringify(effNew.args)}`,
    );
    const envVarsEntry = effNew.args.find((a) => a.startsWith("mcp_servers.nexting_agent.env_vars="));
    assert.ok(envVarsEntry, "Missing MCP env_vars override");
    const parsedEnvVars = JSON.parse(
      envVarsEntry.slice("mcp_servers.nexting_agent.env_vars=".length),
    ) as string[];
    assert.deepEqual(parsedEnvVars, [
      "NEXTING_MEMBER_TOKEN",
      "NEXTING_MANAGED_PTY_ID",
      "NEXTING_WORKSPACE_ID",
      "NEXTING_MEMBER_HANDLE",
      "NEXTING_ACCESS_PROFILE",
      "NEXTING_MANAGED_PTY_DIR",
      "NEXTING_DAEMON_SOCKET",
    ]);

    // 3b. Codex mode="resume" ALSO gets --no-daemon BEFORE `resume <uuid>`, AND capability probe is cached (still 1 call!)
    const codexResume = await clientA.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "resume",
      nativeSessionId: "019c7e1b-6b25-7a98-94bc-3a35b7c56411",
      metadata: { workspaceId: "global-main" },
    });
    assert.equal(codexResume.created, true);
    assert.equal(probeCallCount, 1, "supportsCodexNoDaemon probe must be cached per command");
    const effResume = effectiveArgsOf(spawnedA[1]!);
    assert.deepEqual(effResume.args.slice(0, 3), [
      "--no-daemon",
      "resume",
      "019c7e1b-6b25-7a98-94bc-3a35b7c56411",
    ]);

    // 3c. Non-engine commandOverride (fake test script) gets NEITHER --no-daemon, NOR MCP -c flags, NOR macOS zsh wrapper!
    const fakeOverride = await clientA.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      commandOverride: "/tmp/fake-codex-harness",
      metadata: { workspaceId: "e2e-lab-01" },
    });
    assert.equal(fakeOverride.created, true);
    const recFake = spawnedA[2]!;
    assert.equal(recFake.command, "/tmp/fake-codex-harness");
    assert.equal(recFake.args.includes("--no-daemon"), false);
    assert.equal(
      recFake.args.some((a) => a.includes("mcp_servers.nexting_agent")),
      false,
    );

    // 3d. engine="shell" is NEVER wrapped in macOS login-shell snippet, and non-bench claude IS wrapped on darwin!
    const shellLaunch = await clientA.launchSession({
      engine: "shell",
      cwd: dir,
      mode: "new",
      metadata: { workspaceId: "e2e-lab-01" },
    });
    assert.equal(shellLaunch.created, true);
    assert.notEqual(spawnedA[3]!.args[2], "nexting-agent");

    const claudeLaunch = await clientA.launchSession({
      engine: "claude",
      cwd: dir,
      mode: "new",
      metadata: { workspaceId: "e2e-lab-01" },
    });
    assert.equal(claudeLaunch.created, true);
    if (process.platform === "darwin") {
      assert.equal(spawnedA[4]!.command, "/bin/zsh");
      assert.equal(spawnedA[4]!.args[0], "-lic");
      assert.equal(spawnedA[4]!.args[3], "claude");
    }

    // 3e. Nobody sits at a phone-launched PTY to answer an update menu. The setting goes
    //     to that child only. A global change would reach the user's own desktop terminal.
    const updateSetting = "check_for_update_on_startup=false";
    assert.equal(effNew.args.includes(updateSetting), false);
    assert.equal(effResume.args.includes(updateSetting), false);
    const mobile = await ManagedPtyClient.connect({
      dir: path.join(dir, "d-a"),
      clientId: "hardening-tester-phone",
      clientKind: "mobile_relay",
    });
    try {
      for (const mode of ["new", "resume"] as const) {
        const launched = await mobile.launchSession({
          engine: "codex",
          mode,
          cwd: dir,
          permissionMode: "default",
          ...(mode === "resume"
            ? { nativeSessionId: "019c7e1b-6b25-7a98-94bc-3a35b7c56412" }
            : {}),
          metadata: { workspaceId: "global-main" },
        });
        assert.equal(launched.created, true);
        const { args } = effectiveArgsOf(spawnedA.at(-1)!);
        assert.equal(args.filter((arg) => arg === updateSetting).length, 1);
        assert.equal(args[args.indexOf(updateSetting) - 1], "-c");
        assert.equal(args[args.indexOf("--ask-for-approval") + 1], "on-request");
        assert.equal(args[args.indexOf("--sandbox") + 1], "workspace-write");
        assert.equal(args.includes("resume"), mode === "resume");
      }
      // Neither another engine nor a test script in place of Codex gets a Codex setting.
      await mobile.launchSession({ engine: "claude", mode: "new", cwd: dir });
      assert.equal(spawnedA.at(-1)!.args.includes(updateSetting), false);
      await mobile.launchSession({
        engine: "codex",
        mode: "new",
        cwd: dir,
        commandOverride: "/tmp/fake-codex-harness",
      });
      assert.deepEqual(spawnedA.at(-1)!.args, []);
    } finally {
      mobile.close();
    }

    clientA.close();
  } finally {
    await daemonA.stop();
  }

  // 4. Legacy Codex (<0.180, supportsCodexNoDaemon=false) & injectCodexMcp=false omit both flags cleanly
  const spawnedB: Array<{ command: string; args: string[] }> = [];
  const daemonB = new ManagedPtyDaemon({
    dir: path.join(dir, "d-b"),
    reconcileIntervalMs: 0,
    foregroundSweepIntervalMs: 0,
    attachmentSweepIntervalMs: 0,
    supportsCodexNoDaemon: () => false,
    agentBinDir: null,
    agentScriptPath: fakeAgentScript,
    injectCodexMcp: false,
    spawnPty: (opts) => {
      spawnedB.push({ command: opts.command, args: [...opts.args] });
      let exitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      return {
        pid: 82000 + spawnedB.length,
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
    await daemonB.start();
    const clientB = await ManagedPtyClient.connect({
      dir: path.join(dir, "d-b"),
      clientId: "hardening-tester-b",
      clientKind: "desktop",
    });
    await clientB.launchSession({
      engine: "codex",
      cwd: dir,
      mode: "new",
      metadata: { workspaceId: "e2e-legacy" },
    });
    const flatB = [spawnedB[0]!.command, ...spawnedB[0]!.args];
    assert.equal(flatB.includes("--no-daemon"), false);
    assert.equal(
      flatB.some((a) => a.includes("mcp_servers.nexting_agent")),
      false,
    );
    clientB.close();
  } finally {
    await daemonB.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
