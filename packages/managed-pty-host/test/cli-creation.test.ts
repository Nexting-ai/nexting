import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeOsc7577Mac } from "@nexting/managed-pty";
import { CliCreations, matchesNewLaunch, rejectRawResume } from "../src/cli-creation.js";
import { ManagedPtyDaemon } from "../src/daemon.js";
import { ManagedPtyClient } from "../src/ipc-client.js";
import { reconcileManagedSessions, type LiveSessionRecord } from "../src/session-reconciler.js";

test("a verified identity from a different launch is insufficient", () => {
  const id = "019c7e1b-6b25-7a98-94bc-3a35b7c56401";
  const issued = 0x019c7e1b6b25;
  assert.equal(matchesNewLaunch("codex", undefined, id, issued - 1, issued + 1), true);
  assert.equal(matchesNewLaunch("codex", undefined, id, issued + 1, issued + 100), false);
  assert.equal(matchesNewLaunch("codex", id, id, issued - 1, issued + 1), false);
  assert.equal(matchesNewLaunch("pi", "created", "switched", 1, 10), false);
  assert.equal(matchesNewLaunch("claude", "created", "created", 1, 10), true);
});

test("restart preserves only verified engine and daemon partition receipts", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pty-create-"));
  try {
    new CliCreations(dir).created("codex", "own");
    const current = new CliCreations(dir);
    assert.equal(current.owns("codex", "own"), true);
    assert.equal(current.owns("pi", "own"), false);
    assert.equal(new CliCreations(path.join(dir, "other")).owns("codex", "own"), false);
    const receipts = path.join(dir, "cli-creation-v1");
    writeFileSync(path.join(receipts, readdirSync(receipts)[0]!), "broken");
    assert.throws(() => current.require("codex", "own"), { code: "external_session_unavailable" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("all managed engines require structured admission for a direct resume", () => {
  for (const [engine, flag] of [["codex", "resume"], ["claude", "--resume"], ["pi", "--session"],
    ["kimi", "--session"], ["opencode", "-s"], ["gemini", "--resume"]] as const) {
    assert.throws(() => rejectRawResume(engine, [flag, "external"]), { code: "resume_requires_launch_session" });
    assert.doesNotThrow(() => rejectRawResume(engine, []));
  }
  // Short forms and, for Pi, the switch that opens an existing session for an ID it knows.
  for (const [engine, flag] of [["claude", "-r"], ["gemini", "-r"], ["kimi", "-S"], ["kimi", "-C"],
    ["pi", "--resume"], ["pi", "--session-id"]] as const) {
    assert.throws(() => rejectRawResume(engine, [flag, "external"]), { code: "resume_requires_launch_session" });
  }
  assert.doesNotThrow(() => rejectRawResume("claude", ["--session-id", "fresh"]));
  assert.doesNotThrow(() => rejectRawResume("gemini", ["-s"]));
});

test("a new launch cannot take the ID of a session that somebody else opened", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pty-taken-"));
  const [piSessionsDir, claudeProjectsDir] = [path.join(dir, "pi"), path.join(dir, "claude")];
  const external = "0e1b6a52-3d0c-4a55-9d55-0c6f6f0f9a00";
  for (const [root, name] of [[piSessionsDir, `2000-01-02T10-00-00-000Z_${external}.jsonl`],
    [claudeProjectsDir, `${external}.jsonl`]] as const) {
    mkdirSync(path.join(root, "-work-"), { recursive: true });
    writeFileSync(path.join(root, "-work-", name), "{}\n");
  }
  let started = 0;
  const daemon = new ManagedPtyDaemon({
    dir, reconcileIntervalMs: 0, foregroundSweepIntervalMs: 0, attachmentSweepIntervalMs: 0,
    transcriptReaderDirs: { piSessionsDir, claudeProjectsDir },
    spawnPty: () => {
      started += 1;
      let exited: (exit: { exitCode: number; signal: null }) => void = () => undefined;
      return { pid: 50_000 + started, onData: () => undefined, onExit: (cb) => { exited = cb; },
        write: () => undefined, resize: () => undefined, kill: () => exited({ exitCode: 0, signal: null }) };
    },
  });
  await daemon.start();
  const client = await ManagedPtyClient.connect({ dir, clientId: "phone", clientKind: "mobile_relay" });
  const launch = (engine: "pi" | "claude", nativeSessionId: string) =>
    client.launchSession({ engine, cwd: dir, mode: "new", nativeSessionId });
  try {
    // Pi opens the stored session. Claude Code only looks in the folder it starts in.
    for (const engine of ["pi", "claude"] as const) {
      await assert.rejects(launch(engine, external), { code: "external_session_unavailable" });
    }
    assert.equal(started, 0);
    await launch("pi", "0e1b6a52-3d0c-4a55-9d55-0c6f6f0f9a01");
    await launch("claude", "0e1b6a52-3d0c-4a55-9d55-0c6f6f0f9a01");
    assert.equal(started, 2);
  } finally {
    client.close();
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A program that sends no signed report still shows its session while it runs: Claude Code in
// the file for its own process, Codex in the record that it holds open.
test("the first session of a program opened here is its own, one from elsewhere never is", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pty-own-"));
  const live: { claude: LiveSessionRecord[]; codex: LiveSessionRecord[] } = { claude: [], codex: [] };
  let started = 0, token = "", print = (_data: string) => {}, exit = () => {};
  const daemon = new ManagedPtyDaemon({
    dir, reconcileIntervalMs: 0, foregroundSweepIntervalMs: 0, attachmentSweepIntervalMs: 0,
    occupancyDeps: { isAlive: () => true, loadClaudeSessions: () => [], listProcesses: () => [],
      listCodexOpenFiles: () => [], probeCodexDaemonThread: () => "not_found", codexHomeDir: path.join(dir, "codex") },
    reconcileSessions: (manager, onLiveSessions) => reconcileManagedSessions(manager, {
      loadSessions: () => live.claude, loadCodexSessions: () => live.codex, parentOf: () => null, onLiveSessions }),
    spawnPty: ({ envOverrides }) => {
      let exited: (exit: { exitCode: number; signal: null }) => void = () => undefined;
      token = envOverrides!.OSC7577_TOKEN!;
      exit = () => exited({ exitCode: 0, signal: null });
      return { pid: 60_000 + (started += 1), onData: (cb) => { print = cb; }, onExit: (cb) => { exited = cb; },
        write: () => undefined, resize: () => undefined, kill: exit };
    },
  });
  await daemon.start();
  const client = await ManagedPtyClient.connect({ dir, clientId: "desktop" });
  const launch = async (engine: "claude" | "codex") =>
    (await client.launchSession({ engine, cwd: dir, mode: "new" })).summary;
  const show = async (engine: "claude" | "codex", pid: number, sessionId: string) => {
    live[engine] = [{ pid, sessionId }];
    await (daemon as unknown as { reconcileOnce(): Promise<void> }).reconcileOnce();
  };
  const report = async ({ ptyId, pid }: { ptyId: string; pid?: number }, sessionId: string) => {
    const argv = ["codex", "resume", sessionId].map((arg) => Buffer.from(arg).toString("base64")).join(",");
    const body = `pid=${pid}:time=${Math.floor(Date.now() / 1000)}:argv=${argv}`;
    print(`\x1b]7577;${body}:mac=${computeOsc7577Mac(body, token)}\x1b\\`);
    while (!(await client.inspect(ptyId)).metadata.resumeSpec) await new Promise((done) => setTimeout(done, 5));
  };
  const end = async ({ ptyId }: { ptyId: string }) => {
    live.claude = live.codex = [];
    exit();
    while ((await client.inspect(ptyId)).state === "running") await new Promise((done) => setTimeout(done, 5));
  };
  const resume = (engine: "claude" | "codex", nativeSessionId: string) =>
    client.launchSession({ engine, cwd: dir, mode: "resume", nativeSessionId })
      .then(({ created }) => created ? "resumed" : "reused", (error: { code: string }) => error.code);
  const refused = "external_session_unavailable";
  // Codex puts the time of creation into its IDs.
  const issued = (at: number, tail = "01") =>
    at.toString(16).padStart(12, "0").replace(/^(.{8})/, "$1-") + "-7a98-94bc-3a35b7c564" + tail;
  try {
    const claude = await launch("claude");
    const [mine, other] = [claude.metadata.nativeSessionId!, "0e1b6a52-3d0c-4a55-9d55-0c6f6f0f9a02"];
    assert.equal(claude.args[claude.args.indexOf("--session-id") + 1], mine);
    await show("claude", claude.pid!, mine);
    await show("claude", claude.pid!, other);
    await end(claude);
    assert.equal(await resume("claude", mine), "resumed");
    assert.equal(await resume("claude", other), refused);

    const codex = await launch("codex");
    await show("codex", codex.pid!, issued(codex.createdAt));
    await end(codex);
    assert.equal(await resume("codex", issued(codex.createdAt)), "resumed");

    // An older session came first. Nothing that this terminal shows later counts either.
    const switched = await launch("codex");
    await show("codex", switched.pid!, issued(switched.createdAt - 60_000, "02"));
    await show("codex", switched.pid!, issued(switched.createdAt, "02"));
    await end(switched);
    assert.equal(await resume("codex", issued(switched.createdAt - 60_000, "02")), refused);
    assert.equal(await resume("codex", issued(switched.createdAt, "02")), refused);

    // Another terminal opened a session after this launch. It stays with that terminal.
    const empty = await launch("codex");
    await show("codex", 1, issued(empty.createdAt, "03"));
    await show("codex", empty.pid!, issued(empty.createdAt, "03"));
    await end(empty);
    assert.equal(await resume("codex", issued(empty.createdAt, "03")), refused);

    // A report can come before the record. The session that is opened then has to be that one.
    for (const [reported, shown, result] of [["04", "04", "resumed"], ["05", "06", refused]] as const) {
      const early = await launch("codex");
      await report(early, issued(early.createdAt, reported));
      assert.equal(new CliCreations(dir).owns("codex", issued(early.createdAt, reported)), false);
      await show("codex", early.pid!, issued(early.createdAt, shown));
      await end(early);
      assert.equal(await resume("codex", issued(early.createdAt, shown)), result);
    }
  } finally {
    client.close();
    await daemon.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
