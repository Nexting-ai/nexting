import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  codexOpenSessions,
  createParentPidLookup,
  extractAnyEngineExitFooter,
  extractCodexExitFooterSessionId,
  extractCodexSessionIdFromPath,
  extractExitFooterSessionId,
  extractNativeSessionIdFromResumeArgv,
  extractObservedAgentFromCommand,
  loadCodexSessions,
  loadReadOnlyClaudeSessions,
  reconcileExitedPtySession,
  reconcileManagedSessions,
  reconcileOscResumeSpec,
  resolveSessionForPtyPid,
  verifyCodexRolloutExists,
} from "../src/session-reconciler.js";
import {
  MANAGED_CLI_ENGINES,
  MANAGED_ENGINE_PROFILES,
  resolveAgentLaunchSpec,
} from "@nexting/managed-pty";
import { ManagedPtyManager, type PtyProcessHandle } from "@nexting/managed-pty/host";

test("Codex binds the rollout on the PTY process tree, not its sibling in the same folder", () => {
  const a = "019c7e1b-6b25-7a98-94bc-3a35b7c56401";
  const b = "019c7e1b-6b25-7a98-94bc-3a35b7c56402";
  const file = (id: string) => "n/tmp/sessions/rollout-2026-12-23T18-42-01-" + id + ".jsonl";
  const records = codexOpenSessions(["p11",file(a),"p12",file(b),"n/tmp/unrelated.jsonl"].join("\n"));
  assert.deepEqual(resolveSessionForPtyPid(10, records, pid => pid === 11 ? 10 : null), {state:"verified",sessionId:a});
  assert.deepEqual(resolveSessionForPtyPid(10, records, () => 10), {state:"ambiguous"});
  assert.deepEqual(resolveSessionForPtyPid(10, records, () => null), {state:"unknown"});
});

test("loadReadOnlyClaudeSessions honors CLAUDE_CONFIG_DIR when sessionsDir is omitted", () => {
  const base = mkdtempSync(path.join(tmpdir(), "claude-cfg-dir-"));
  const prev = process.env.CLAUDE_CONFIG_DIR;
  try {
    const sessionsDir = path.join(base, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      path.join(sessionsDir, "4242.json"),
      JSON.stringify({ pid: 4242, sessionId: "sess-custom-cfg", cwd: "/repo", kind: "interactive" }),
      "utf8",
    );
    process.env.CLAUDE_CONFIG_DIR = base;
    const loaded = loadReadOnlyClaudeSessions(undefined, (pid) => pid === 4242);
    assert.deepEqual(loaded, [{ pid: 4242, sessionId: "sess-custom-cfg", cwd: "/repo" }]);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
    rmSync(base, { recursive: true, force: true });
  }
});

test("codexOpenSessions and extractCodexSessionIdFromPath parse Windows backslash rollout paths", () => {
  const idA = "019c7e1b-6b25-7a98-94bc-3a35b7c56401";
  const idB = "019c7e1b-6b25-7a98-94bc-3a35b7c56402";
  const winPathA = `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-00-00-${idA}.jsonl`;
  const winPathB = `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-05-00-${idB}.jsonl`;

  assert.equal(extractCodexSessionIdFromPath(winPathA), idA);
  assert.equal(extractCodexSessionIdFromPath(`rollout-2026-12-28-${idB}.jsonl`), idB);
  assert.equal(extractCodexSessionIdFromPath("C:\\Users\\Alice\\.codex\\sessions\\unrelated.jsonl"), null);

  const output = [
    "p4100",
    `n${winPathA}`,
    "p4200",
    `n${winPathB}`,
    "nC:\\Users\\Alice\\.codex\\sessions\\unrelated.jsonl",
  ].join("\r\n");

  assert.deepEqual(codexOpenSessions(output), [
    { pid: 4100, sessionId: idA },
    { pid: 4200, sessionId: idB },
  ]);
});

test("win32 loadCodexSessions whitelists Codex holders, excludes non-Codex readers, and resolves multi-hop Windows descendant PTY sessions", async () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "reconciler-win32-")));
  const idA = "019c7e1b-6b25-7a98-94bc-3a35b7c56411";
  const idB = "019c7e1b-6b25-7a98-94bc-3a35b7c56422";
  try {
    const dayDir = path.join(dir, "sessions", "2026", "12", "28");
    mkdirSync(dayDir, { recursive: true });

    // 1. Zero rollout files -> short-circuits with 0 PowerShell spawns
    let emptyExecCalls = 0;
    const emptyRecords = await loadCodexSessions("win32", {
      codexHomeDir: dir,
      win32Exec: () => {
        emptyExecCalls += 1;
        return { status: 0, stdout: "" };
      },
    });
    assert.deepEqual(emptyRecords, []);
    assert.equal(emptyExecCalls, 0);

    // 2. Rollout files present -> probes Restart Manager, whitelists genuine Codex holders,
    //    and ignores editors / Nexting / Windows Search / cc-bridge / arbitrary node readers!
    const fileA = path.join(dayDir, `rollout-2026-12-28T10-00-00-${idA}.jsonl`);
    const fileB = path.join(dayDir, `rollout-2026-12-28T10-05-00-${idB}.jsonl`);
    writeFileSync(fileA, "{}\n", "utf8");
    writeFileSync(fileB, "{}\n", "utf8");

    let capturedInputPaths: string[] = [];
    const live = await loadCodexSessions("win32", {
      codexHomeDir: dir,
      win32Exec: (_file, _args, opts) => {
        if (opts.input !== undefined) {
          capturedInputPaths = JSON.parse(opts.input) as string[];
          return {
            status: 0,
            stdout: JSON.stringify({
              ok: true,
              entries: [
                { pid: 5020, command: "codex", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-00-00-${idA}.jsonl` },
                { pid: 6020, command: "node", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-05-00-${idB}.jsonl` },
                // Non-Codex background readers holding rollouts must be ignored:
                { pid: 5099, command: "Code", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-05-00-${idB}.jsonl` },
                { pid: 5098, command: "Nexting", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-05-00-${idB}.jsonl` },
                { pid: 5097, command: "SearchProtocolHost", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-00-00-${idA}.jsonl` },
                { pid: 5096, command: "node", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-05-00-${idB}.jsonl` },
                { pid: 5095, command: "node", path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28T10-05-00-${idB}.jsonl` },
              ],
            }),
          };
        }
        return {
          status: 0,
          stdout: JSON.stringify([
            { pid: 5020, ppid: 5010, name: "codex.exe", command: "C:\\Users\\Alice\\bin\\codex.exe" },
            {
              pid: 6020,
              ppid: 6000,
              name: "node.exe",
              command: `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js"`,
            },
            {
              pid: 5096,
              ppid: 5000,
              name: "node.exe",
              command: `"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\clients\\cc-bridge\\dist\\cli.js"`,
            },
            {
              pid: 5095,
              ppid: 5000,
              name: "node.exe",
              command: `"C:\\Program Files\\nodejs\\node.exe" -e "fs.openSync('rollout.jsonl')"`,
            },
          ]),
        };
      },
    });
    assert.equal(capturedInputPaths.length, 2);
    assert.deepEqual(live, [
      { pid: 5020, sessionId: idA },
      { pid: 6020, sessionId: idB },
    ]);

    // 3. Win32 parent PID lookup resolves multi-hop tree:
    // PTY 5000 (powershell.exe) -> 5010 (cmd.exe) -> 5020 (codex.exe)
    // Unrelated external tree: 6000 (wt.exe) -> 6020 (node.exe @openai/codex)
    let procCalls = 0;
    const parentOf = await createParentPidLookup("win32", {
      win32Exec: () => {
        procCalls += 1;
        return {
          status: 0,
          stdout: JSON.stringify([
            { pid: 5000, ppid: 900, name: "powershell.exe", command: "powershell.exe" },
            { pid: 5010, ppid: 5000, name: "cmd.exe", command: "cmd.exe /c codex.cmd" },
            { pid: 5020, ppid: 5010, name: "codex.exe", command: "codex.exe" },
            { pid: 6000, ppid: 900, name: "WindowsTerminal.exe", command: "WindowsTerminal.exe" },
            { pid: 6020, ppid: 6000, name: "node.exe", command: "node.exe @openai/codex/bin/codex.js" },
          ]),
        };
      },
    });

    assert.deepEqual(resolveSessionForPtyPid(5000, live, parentOf), {
      state: "verified",
      sessionId: idA,
    });
    assert.deepEqual(resolveSessionForPtyPid(6000, live, parentOf), {
      state: "verified",
      sessionId: idB,
    });
    assert.deepEqual(resolveSessionForPtyPid(7000, live, parentOf), { state: "unknown" });
    // Snapshot should be cached per lookup instance (single PowerShell call)
    assert.equal(procCalls, 1);

    // 4. Fail-closed probes return empty/null cleanly
    const failedLive = await loadCodexSessions("win32", {
      codexHomeDir: dir,
      win32Exec: () => ({ status: 1, stdout: "" }),
    });
    assert.deepEqual(failedLive, []);

    const failedParentOf = await createParentPidLookup("win32", {
      win32Exec: () => ({ status: null, error: new Error("ETIMEDOUT") }),
    });
    assert.equal(failedParentOf(5020), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractCodexExitFooterSessionId strictly parses Codex exit footers and resists scrollback spoofing", () => {
  const idA = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  const idB = "01a2c092-089f-72b3-8e02-adb803eca2e3";

  // 1. Codex 0.180+ daemon disconnect footer with trailing Token usage line
  assert.equal(
    extractCodexExitFooterSessionId([
      "Disconnected. No turn is running.",
      "To reconnect, run:",
      `  codex resume ${idA}`,
      "Token usage: total=5,499 input=5,484 (+ 11,392 cached) output=15",
    ]),
    idA,
  );

  // 2. Classic Codex exit footer with absolute path / Windows exe
  assert.equal(
    extractCodexExitFooterSessionId([
      "To continue this session, run:",
      `  /opt/homebrew/bin/codex resume ${idB.toUpperCase()}`,
    ]),
    idB,
  );
  assert.equal(
    extractCodexExitFooterSessionId([
      "To continue this session, run:",
      `  C:\\Users\\Alice\\bin\\codex.exe resume ${idA}`,
    ]),
    idA,
  );

  // 3. Distinct logical lines cannot be combined into a UUID. Real VT wraps are tested below.
  assert.equal(
    extractCodexExitFooterSessionId([
      "To reconnect, run:",
      "  codex resume 01a2c091-fa9d-7cc1-",
      "b34b-476b461abb55",
      "Token usage: total=100",
    ]),
    null,
  );

  // 4. Reject bare `codex resume <uuid>` without adjacent official header (LLM output / docs spoofing)
  assert.equal(
    extractCodexExitFooterSessionId([
      "Assistant: You can resume later with:",
      `  codex resume ${idA}`,
    ]),
    null,
  );

  // 5. Reject footer buried more than 12 non-empty lines above the bottom
  const buriedLines = [
    "To reconnect, run:",
    `  codex resume ${idA}`,
    ...Array.from({ length: 13 }, (_, idx) => `later output line ${idx}`),
  ];
  assert.equal(extractCodexExitFooterSessionId(buriedLines), null);

  // 6. Reject extra tokens or non-UUIDs
  assert.equal(
    extractCodexExitFooterSessionId([
      "To reconnect, run:",
      `  codex resume ${idA} --extra-flag`,
    ]),
    null,
  );
  assert.equal(
    extractCodexExitFooterSessionId(["To reconnect, run:", "  codex resume not-a-uuid"]),
    null,
  );
});

test("verifyCodexRolloutExists distinguishes persisted 1+-turn rollouts from 0-turn sessions", () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "codex-rollout-verify-")));
  const persistedId = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  const zeroTurnId = "01a2c097-fc9a-7632-95ea-1513d7da61a9";
  try {
    const dayDir = path.join(dir, "sessions", "2026", "12", "28");
    mkdirSync(dayDir, { recursive: true });
    writeFileSync(
      path.join(dayDir, `rollout-2026-12-28T22-52-02-${persistedId}.jsonl`),
      "{}\n",
      "utf8",
    );

    assert.equal(verifyCodexRolloutExists(persistedId, dir), true);
    assert.equal(verifyCodexRolloutExists(persistedId.toUpperCase(), dir), true);
    assert.equal(verifyCodexRolloutExists(zeroTurnId, dir), false);
    assert.equal(verifyCodexRolloutExists("not-a-uuid", dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractNativeSessionIdFromResumeArgv validates engine binary and resume flags", () => {
  const uuid = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  assert.equal(extractNativeSessionIdFromResumeArgv("codex", ["/opt/homebrew/bin/codex", "resume", uuid]), uuid);
  assert.equal(extractNativeSessionIdFromResumeArgv("codex", ["codex", "resume", "not-uuid"]), null);
  assert.equal(extractNativeSessionIdFromResumeArgv("codex", ["claude", "resume", uuid]), null);

  assert.equal(extractNativeSessionIdFromResumeArgv("claude", ["claude", "--resume", "sess-cc-1"]), "sess-cc-1");
  assert.equal(extractNativeSessionIdFromResumeArgv("claude", ["claude", "--session-id=sess-cc-2"]), "sess-cc-2");
  assert.equal(extractNativeSessionIdFromResumeArgv("claude", ["claude", "--resume", "--bad"]), null);

  assert.equal(extractNativeSessionIdFromResumeArgv("gemini", ["gemini", "--resume", "gem-1"]), "gem-1");
  assert.equal(extractNativeSessionIdFromResumeArgv("kimi", ["kimi", "--session", "kimi-1"]), "kimi-1");
  assert.equal(extractNativeSessionIdFromResumeArgv("pi", ["pi", "--session=pi-1"]), "pi-1");
  assert.equal(extractNativeSessionIdFromResumeArgv("opencode", ["opencode", "--session", "oc-1"]), "oc-1");
  assert.equal(extractNativeSessionIdFromResumeArgv("shell", ["zsh", "--session", "x"]), null);
});

test("reconcileExitedPtySession and reconcileOscResumeSpec enforce rollout verification and prevent duplicate claims", async () => {
  const uuidPersisted = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  const uuidZeroTurn = "01a2c097-fc9a-7632-95ea-1513d7da61a9";
  const emitByIdx: Array<{ data: (s: string) => void; exit: () => void }> = [];

  const manager = new ManagedPtyManager({
    coalesceMs: 1,
    spawnPty: (): PtyProcessHandle => {
      let onDataCb: ((d: string | Uint8Array) => void) | undefined;
      let onExitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      emitByIdx.push({
        data: (s) => onDataCb?.(s),
        exit: () => onExitCb?.({ exitCode: 0, signal: null }),
      });
      return {
        pid: 4000 + emitByIdx.length,
        onData: (cb) => {
          onDataCb = cb;
        },
        onExit: (cb) => {
          onExitCb = cb;
        },
        write() {},
        resize() {},
        kill() {
          onExitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  try {
    const ptyPersisted = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      cols: 128,
      rows: 50,
      metadata: { engine: "codex" },
    });
    const ptyZeroTurn = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      metadata: { engine: "codex" },
    });
    const ptySiblingOwner = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      metadata: { engine: "codex", nativeSessionId: uuidPersisted },
    });

    emitByIdx[0]!.data(`Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidPersisted}\r\n`);
    emitByIdx[1]!.data(`Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidZeroTurn}\r\n`);
    await new Promise((r) => setTimeout(r, 20));

    const verifyRollout = (id: string) => id === uuidPersisted;

    // 1. Blocked while another running PTY already owns uuidPersisted
    assert.equal(
      await reconcileExitedPtySession(manager, ptyPersisted.ptyId, { verifyCodexRollout: verifyRollout }),
      null,
    );
    assert.equal(
      reconcileOscResumeSpec(
        manager,
        ptyPersisted.ptyId,
        { argv: ["codex", "resume", uuidPersisted] },
        { verifyCodexRollout: verifyRollout },
      ),
      null,
    );

    // 2. Once sibling exits, persisted rollout UUID promotes cleanly; 0-turn UUID is still rejected!
    emitByIdx[2]!.exit();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(
      await reconcileExitedPtySession(manager, ptyZeroTurn.ptyId, { verifyCodexRollout: verifyRollout }),
      null,
    );
    assert.equal(manager.inspect(ptyZeroTurn.ptyId).metadata.nativeSessionId, undefined);

    assert.equal(
      await reconcileExitedPtySession(manager, ptyPersisted.ptyId, { verifyCodexRollout: verifyRollout }),
      uuidPersisted,
    );
    assert.equal(manager.inspect(ptyPersisted.ptyId).metadata.nativeSessionId, uuidPersisted);
    assert.equal(manager.inspect(ptyPersisted.ptyId).metadata.nativeSessionVerified, true);
  } finally {
    await manager.dispose();
  }
});

test("extractExitFooterSessionId and reconcileExitedPtySession generalize across claude, gemini, kimi, pi, and opencode", async () => {
  assert.equal(
    extractExitFooterSessionId("claude", [
      "Resume this session with:",
      "  claude --resume cc-sess-123",
    ]),
    "cc-sess-123",
  );
  assert.equal(
    extractExitFooterSessionId("gemini", [
      "To continue this session, run:",
      "  gemini --resume gem-sess-456",
    ]),
    "gem-sess-456",
  );
  assert.equal(
    extractExitFooterSessionId("kimi", [
      "To resume this session, run:",
      "  kimi --session kimi-sess-789",
    ]),
    "kimi-sess-789",
  );
  assert.equal(
    extractExitFooterSessionId("pi", [
      "To reconnect, run:",
      "  pi --session=pi-sess-001",
    ]),
    "pi-sess-001",
  );
  assert.equal(
    extractExitFooterSessionId("opencode", [
      "To continue this session, run:",
      "  opencode -s oc-sess-999",
    ]),
    "oc-sess-999",
  );
  // Reject cross-engine mismatch, bare commands without official footer header, and extra args
  assert.equal(
    extractExitFooterSessionId("gemini", [
      "Resume this session with:",
      "  claude --resume cc-sess-123",
    ]),
    null,
  );
  assert.equal(
    extractExitFooterSessionId("claude", ["Here is an example:", "  claude --resume cc-sess-123"]),
    null,
  );
  assert.equal(
    extractExitFooterSessionId("claude", [
      "Resume this session with:",
      "  claude --resume cc-sess-123 --extra",
    ]),
    null,
  );

  let dataCb: ((d: string | Uint8Array) => void) | undefined;
  const manager = new ManagedPtyManager({
    coalesceMs: 1,
    spawnPty: (): PtyProcessHandle => ({
      pid: 4501,
      onData: (cb) => {
        dataCb = cb;
      },
      onExit: () => {},
      write() {},
      resize() {},
      kill() {},
    }),
  });
  try {
    const geminiPty = await manager.spawn({
      command: "gemini",
      cwd: "/repo",
      cols: 120,
      rows: 48,
      metadata: { engine: "gemini" },
    });
    dataCb?.("To continue this session, run:\r\n  gemini --resume gem-live-42\r\n");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(await reconcileExitedPtySession(manager, geminiPty.ptyId), "gem-live-42");
    assert.equal(manager.inspect(geminiPty.ptyId).metadata.nativeSessionId, "gem-live-42");
    assert.equal(manager.inspect(geminiPty.ptyId).metadata.nativeSessionVerified, true);
  } finally {
    await manager.dispose();
  }
});

test("exit reconciliation follows VT soft wraps only, including split headers, flags and IDs", async () => {
  const id = "01a2c091-fa9d-7cc1-b34b-476b461abb55";
  for (const engine of MANAGED_CLI_ENGINES) {
    const launch = resolveAgentLaunchSpec({
      engine,
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: id,
    });
    const command = `  ${[launch.command, ...launch.args].join(" ")}`;
    const header = "To continue this session, run:";
    // The column immediately before the ID is the literal flag/ID separator.
    const prefix = command.slice(0, command.indexOf(id));
    assert.ok(prefix.endsWith(" "));
    for (const cols of [34, 10, prefix.length]) {
      let write!: (data: string) => void;
      let exit!: () => void;
      const manager = new ManagedPtyManager({
        spawnPty: (): PtyProcessHandle => ({
          pid: 4501,
          onData(cb) {
            write = cb;
          },
          onExit(cb) {
            exit = () => cb({ exitCode: 0, signal: null });
          },
          write() {},
          resize() {},
          kill() {
            exit();
          },
        }),
      });
      try {
        const { ptyId } = await manager.spawn({
          command: launch.command,
          cwd: "/repo",
          cols,
          rows: 15,
          metadata: { engine },
        });
        write(`${header}\r\n${command}\r\ndone\r\n`);
        const physical = await manager.readScreen(ptyId);
        assert.ok(physical.length > 3, `${engine} at ${cols} columns must really wrap`);
        assert.equal(
          await reconcileExitedPtySession(manager, ptyId, {
            verifyCodexRollout: (candidate) => candidate === id,
          }),
          id,
          `${engine} at ${cols} columns`,
        );
        assert.equal(manager.inspect(ptyId).metadata.nativeSessionId, id);
        assert.equal(manager.inspect(ptyId).metadata.nativeSessionVerified, true);
        assert.deepEqual(await manager.readScreen(ptyId), physical);
      } finally {
        await manager.dispose();
      }
    }
  }
});

test("every engine in MANAGED_CLI_ENGINES round-trips from resolveAgentLaunchSpec(resume) into argv and exit-footer extractors while rejecting spoofs", () => {
  const sampleUuid = "01a2c091-fa9d-7cc1-b34b-476b461abb55";

  for (const engine of MANAGED_CLI_ENGINES) {
    const profile = MANAGED_ENGINE_PROFILES[engine];
    const sessionId = engine === "codex" ? sampleUuid : `${engine}-sess-roundtrip-7`;
    const launch = resolveAgentLaunchSpec({
      engine,
      cwd: "/repo",
      mode: "resume",
      nativeSessionId: sessionId,
    });
    const argv = [launch.command, ...launch.args];

    assert.equal(extractNativeSessionIdFromResumeArgv(engine, argv), sessionId);
    assert.equal(
      extractExitFooterSessionId(engine, [
        "To continue this session, run:",
        `  ${argv.join(" ")}`,
      ]),
      sessionId,
    );

    // Every registered binary alias (including POSIX path and Windows .exe) is accepted
    for (const alias of profile.binaryAliases) {
      assert.equal(
        extractNativeSessionIdFromResumeArgv(engine, [`/usr/local/bin/${alias}`, ...launch.args]),
        sessionId,
      );
      assert.equal(
        extractExitFooterSessionId(engine, [
          "To reconnect, run:",
          `  C:\\Tools\\${alias}.exe ${launch.args.join(" ")}`,
        ]),
        sessionId,
      );
    }

    // Negative / spoof cases stay strictly rejected
    const otherEngine = MANAGED_CLI_ENGINES.find((e) => e !== engine)!;
    assert.equal(
      extractNativeSessionIdFromResumeArgv(engine, [
        MANAGED_ENGINE_PROFILES[otherEngine].command,
        ...launch.args,
      ]),
      null,
    );
    assert.equal(
      extractNativeSessionIdFromResumeArgv(engine, [launch.command, launch.args[0]!, "-bad-flag"]),
      null,
    );
    assert.equal(
      extractNativeSessionIdFromResumeArgv(engine, [
        launch.command,
        launch.args[0]!,
        `${sessionId}\x1b[0m`,
      ]),
      null,
    );
    assert.equal(
      extractExitFooterSessionId(engine, [
        "To continue this session, run:",
        `  ${argv.join(" ")}; rm -rf /`,
      ]),
      null,
    );
    assert.equal(
      extractExitFooterSessionId(engine, [
        "To continue this session, run:",
        `  ${argv.join(" ")} --unexpected-flag`,
      ]),
      null,
    );
    assert.equal(
      extractExitFooterSessionId(engine, ["Not an official footer:", `  ${argv.join(" ")}`]),
      null,
    );
  }

  // Non-CLI / unknown engines stay rejected
  assert.equal(
    extractExitFooterSessionId("shell", ["To continue this session, run:", "  zsh --session x"]),
    null,
  );
  assert.equal(
    extractExitFooterSessionId("unknown", [
      "To continue this session, run:",
      "  unknown --resume x",
    ]),
    null,
  );
});

test("extractAnyEngineExitFooter matches every managed CLI, picks the bottom-most footer, and rejects spoofs", () => {
  const uuidA = "01a2c091-fa9d-7cc1-b34b-476b461abb11";
  const uuidB = "01a2c091-fa9d-7cc1-b34b-476b461abb22";

  assert.deepEqual(
    extractAnyEngineExitFooter(["To reconnect, run:", `  codex resume ${uuidA}`]),
    { engine: "codex", sessionId: uuidA },
  );
  assert.deepEqual(
    extractAnyEngineExitFooter(["Resume this session with:", "  claude --resume cc-1"]),
    { engine: "claude", sessionId: "cc-1" },
  );
  assert.deepEqual(
    extractAnyEngineExitFooter(["To continue this session, run:", "  gemini --resume gem-1"]),
    { engine: "gemini", sessionId: "gem-1" },
  );
  assert.deepEqual(
    extractAnyEngineExitFooter(["To resume this session, run:", "  kimi --session kimi-1"]),
    { engine: "kimi", sessionId: "kimi-1" },
  );
  assert.deepEqual(
    extractAnyEngineExitFooter(["To continue this session, run:", "  pi --session=pi-1"]),
    { engine: "pi", sessionId: "pi-1" },
  );
  assert.deepEqual(
    extractAnyEngineExitFooter(["To continue this session, run:", "  opencode -s oc-1"]),
    { engine: "opencode", sessionId: "oc-1" },
  );

  // Bottom-most (most recent) footer wins when multiple engines appear in the tail 12 lines
  assert.deepEqual(
    extractAnyEngineExitFooter([
      "Resume this session with:",
      "  claude --resume cc-older",
      "zsh%",
      "To reconnect, run:",
      `  codex resume ${uuidB}`,
    ]),
    { engine: "codex", sessionId: uuidB },
  );

  // Codex still enforces its strict header set
  assert.equal(
    extractAnyEngineExitFooter(["Resume this session with:", `  codex resume ${uuidA}`]),
    null,
  );
  assert.equal(extractAnyEngineExitFooter(["Not a footer:", `  codex resume ${uuidA}`]), null);
});

test("extractObservedAgentFromCommand peels benign wrappers, extracts resume IDs, and excludes non-interactive or sudo invocations", () => {
  const uuid = "01a2c091-fa9d-7cc1-b34b-476b461abb55";

  // Direct CLIs (with and without resume session IDs)
  assert.deepEqual(extractObservedAgentFromCommand(`codex resume ${uuid}`), {
    engine: "codex",
    sessionId: uuid,
  });
  assert.deepEqual(extractObservedAgentFromCommand("claude --resume cc-sess-1"), {
    engine: "claude",
    sessionId: "cc-sess-1",
  });
  assert.deepEqual(extractObservedAgentFromCommand("gemini --resume gem-sess-1"), {
    engine: "gemini",
    sessionId: "gem-sess-1",
  });
  assert.deepEqual(extractObservedAgentFromCommand("kimi --session kimi-sess-1"), {
    engine: "kimi",
    sessionId: "kimi-sess-1",
  });
  assert.deepEqual(extractObservedAgentFromCommand("pi --session pi-sess-1"), {
    engine: "pi",
    sessionId: "pi-sess-1",
  });
  assert.deepEqual(extractObservedAgentFromCommand("opencode --session oc-sess-1"), {
    engine: "opencode",
    sessionId: "oc-sess-1",
  });
  assert.deepEqual(extractObservedAgentFromCommand("claude"), { engine: "claude" });
  assert.deepEqual(extractObservedAgentFromCommand("codex"), { engine: "codex" });

  // Benign wrappers + runtime value flags + quotes + Windows paths
  assert.deepEqual(
    extractObservedAgentFromCommand(`node /path/to/codex.js resume ${uuid}`),
    { engine: "codex", sessionId: uuid },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand(
      `env FOO=1 -u BAR node --no-warnings --import ./init.mjs "/opt/my dir/codex.js" resume ${uuid}`,
    ),
    { engine: "codex", sessionId: uuid },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand(
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice\\node_modules\\@openai\\codex\\bin\\codex.js" resume ${uuid}`,
    ),
    { engine: "codex", sessionId: uuid },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("npx -y @openai/codex@0.180.0 resume " + uuid),
    { engine: "codex", sessionId: uuid },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("python3 -m kimi_cli --session kimi-py-1"),
    { engine: "kimi", sessionId: "kimi-py-1" },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("uv run --project /repo kimi --session kimi-uv-1"),
    { engine: "kimi", sessionId: "kimi-uv-1" },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("uvx --from kimi-cli kimi --session kimi-uvx-1"),
    { engine: "kimi", sessionId: "kimi-uvx-1" },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("bun run /opt/pi.ts --session='pi-bun-1'"),
    { engine: "pi", sessionId: "pi-bun-1" },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("deno run --allow-all /opt/opencode.ts --session oc-deno-1"),
    { engine: "opencode", sessionId: "oc-deno-1" },
  );
  assert.deepEqual(
    extractObservedAgentFromCommand("tsx /opt/gemini.ts --resume gem-tsx-1"),
    { engine: "gemini", sessionId: "gem-tsx-1" },
  );

  // Non-interactive one-shot commands, daemon servers, sudo, and eval wrappers MUST return null
  assert.equal(extractObservedAgentFromCommand('claude -p "hi"'), null);
  assert.equal(extractObservedAgentFromCommand('codex exec "ls"'), null);
  assert.equal(extractObservedAgentFromCommand("codex --version"), null);
  assert.equal(extractObservedAgentFromCommand("kimi --help"), null);
  assert.equal(extractObservedAgentFromCommand('opencode run "x"'), null);
  assert.equal(extractObservedAgentFromCommand('gemini --prompt "hi"'), null);
  assert.equal(extractObservedAgentFromCommand(`sudo codex resume ${uuid}`), null);
  assert.equal(extractObservedAgentFromCommand("codex app-server --managed-daemon"), null);
  assert.equal(extractObservedAgentFromCommand("codex --profile work app-server"), null);
  assert.equal(extractObservedAgentFromCommand("codex -p work exec ls"), null);
  assert.deepEqual(extractObservedAgentFromCommand(`codex -p work resume ${uuid}`), {
    engine: "codex",
    sessionId: uuid,
  });
  assert.equal(extractObservedAgentFromCommand('node -e "console.log(\'codex\')"'), null);
  assert.equal(extractObservedAgentFromCommand("zsh -l"), null);
});

test("Same-CLI session switch A -> B updates via OSC 7577, exit footer precedence, and Codex direct-FD reconcile", async () => {
  const uuidA = "01a2c091-fa9d-7cc1-b34b-476b461abb11";
  const uuidB = "01a2c091-fa9d-7cc1-b34b-476b461abb22";
  const uuidZero = "01a2c091-fa9d-7cc1-b34b-476b461abb00";
  const uuidTaken = "01a2c091-fa9d-7cc1-b34b-476b461abb99";

  const emitByIdx: Array<{ data: (s: string) => void; exit: () => void; token: string }> = [];
  const manager = new ManagedPtyManager({
    coalesceMs: 1,
    spawnPty: (opts): PtyProcessHandle => {
      let onDataCb: ((d: string | Uint8Array) => void) | undefined;
      let onExitCb: ((e: { exitCode: number | null; signal: string | null }) => void) | undefined;
      const idx = emitByIdx.length;
      emitByIdx.push({
        data: (s) => onDataCb?.(s),
        exit: () => onExitCb?.({ exitCode: 0, signal: null }),
        token: opts.envOverrides?.OSC7577_TOKEN ?? "",
      });
      return {
        pid: 6000 + idx + 1,
        onData: (cb) => {
          onDataCb = cb;
        },
        onExit: (cb) => {
          onExitCb = cb;
        },
        write() {},
        resize() {},
        kill() {
          onExitCb?.({ exitCode: 0, signal: null });
        },
      };
    },
  });

  try {
    const verifyRollout = (id: string) => id !== uuidZero;

    // 1. reconcileOscResumeSpec overwrites existing A -> B, while rejecting 0-turn Codex & duplicate owner
    const codexOscPty = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      metadata: { engine: "codex", nativeSessionId: uuidA },
    });
    manager.updateMetadata(codexOscPty.ptyId, { nativeSessionVerified: true });
    await manager.spawn({
      command: "codex",
      cwd: "/repo",
      metadata: { engine: "codex", nativeSessionId: uuidTaken },
    });

    // No-op when same verified session is reported again
    assert.equal(
      reconcileOscResumeSpec(
        manager,
        codexOscPty.ptyId,
        { argv: ["codex", "resume", uuidA] },
        { verifyCodexRollout: verifyRollout },
      ),
      null,
    );

    // Rejects 0-turn Codex session
    assert.equal(
      reconcileOscResumeSpec(
        manager,
        codexOscPty.ptyId,
        { argv: ["codex", "resume", uuidZero] },
        { verifyCodexRollout: verifyRollout },
      ),
      null,
    );
    assert.equal(manager.inspect(codexOscPty.ptyId).metadata.nativeSessionId, uuidA);

    // Rejects session claimed by another running PTY
    assert.equal(
      reconcileOscResumeSpec(
        manager,
        codexOscPty.ptyId,
        { argv: ["codex", "resume", uuidTaken] },
        { verifyCodexRollout: verifyRollout },
      ),
      null,
    );
    assert.equal(manager.inspect(codexOscPty.ptyId).metadata.nativeSessionId, uuidA);

    // Allows verified overwrite A -> B
    assert.equal(
      reconcileOscResumeSpec(
        manager,
        codexOscPty.ptyId,
        { argv: ["codex", "resume", uuidB] },
        { verifyCodexRollout: verifyRollout },
      ),
      uuidB,
    );
    assert.equal(manager.inspect(codexOscPty.ptyId).metadata.nativeSessionId, uuidB);
    assert.equal(manager.inspect(codexOscPty.ptyId).metadata.nativeSessionVerified, true);

    // 2. reconcileExitedPtySession: exit footer B overrides earlier startup nativeSessionId A AND earlier resumeSpec.argv A
    const { createHash } = await import("node:crypto");
    const exitSwitchPty = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      cols: 120,
      rows: 40,
      metadata: { engine: "codex", nativeSessionId: uuidA },
    });
    manager.updateMetadata(exitSwitchPty.ptyId, { nativeSessionVerified: true });
    const nowSec = Math.floor(Date.now() / 1000);
    const argvB64 = ["codex", "resume", uuidA]
      .map((s) => Buffer.from(s).toString("base64"))
      .join(",");
    const body = `pid=6003:time=${nowSec}:argv=${argvB64}`;
    const mac = createHash("sha256").update(`${body}:${emitByIdx[2]!.token}`).digest("hex");
    emitByIdx[2]!.data(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
    emitByIdx[2]!.data(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidB}\r\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    // Verify stale resumeSpec still holds A before exit reconciliation
    assert.deepEqual(manager.inspect(exitSwitchPty.ptyId).metadata.resumeSpec?.argv, [
      "codex",
      "resume",
      uuidA,
    ]);
    // Free uuidB from codexOscPty so exitSwitchPty can legitimately switch to uuidB
    emitByIdx[0]!.exit();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(
      await reconcileExitedPtySession(manager, exitSwitchPty.ptyId, {
        verifyCodexRollout: verifyRollout,
      }),
      uuidB,
    );
    assert.equal(manager.inspect(exitSwitchPty.ptyId).metadata.nativeSessionId, uuidB);
    assert.equal(manager.inspect(exitSwitchPty.ptyId).metadata.nativeSessionVerified, true);

    // 3. reconcileManagedSessions updates Codex direct-FD session A -> B (and leaves 0-FD Codex untouched)
    const codexFdPty = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      metadata: { engine: "codex", nativeSessionId: uuidA },
    });
    manager.updateMetadata(codexFdPty.ptyId, { nativeSessionVerified: true });
    const codexDaemonPty = await manager.spawn({
      command: "codex",
      cwd: "/repo",
      metadata: { engine: "codex", nativeSessionId: uuidA },
    });
    manager.updateMetadata(codexDaemonPty.ptyId, { nativeSessionVerified: true });
    // Exit exitSwitchPty so uuidB is free
    emitByIdx[2]!.exit();
    await new Promise((r) => setTimeout(r, 15));

    await reconcileManagedSessions(manager, {
      loadSessions: () => [],
      loadCodexSessions: () => [{ pid: 6104, sessionId: uuidB }],
      parentOf: (pid) => (pid === 6104 ? codexFdPty.pid! : null),
    });

    assert.equal(manager.inspect(codexFdPty.ptyId).metadata.nativeSessionId, uuidB);
    assert.equal(manager.inspect(codexFdPty.ptyId).metadata.nativeSessionVerified, true);
    // Daemon-backed Codex PTY with 0 direct FDs remains untouched on uuidA
    assert.equal(manager.inspect(codexDaemonPty.ptyId).metadata.nativeSessionId, uuidA);
    assert.equal(manager.inspect(codexDaemonPty.ptyId).metadata.nativeSessionVerified, true);
  } finally {
    await manager.dispose();
  }
});

test("Running shell PTY observes OSC 7577, descendant CLI argv across all engines, bare Claude session files, and ignores non-interactive commands", async () => {
  const uuidA = "01a2c091-fa9d-7cc1-b34b-476b461abb11";
  const uuidB = "01a2c091-fa9d-7cc1-b34b-476b461abb22";
  let tickNow = 1_700_000_000_000;
  const nextNow = () => ++tickNow;

  const manager = new ManagedPtyManager({
    coalesceMs: 1,
    spawnPty: (): PtyProcessHandle => ({
      pid: 7001,
      onData() {},
      onExit() {},
      write() {},
      resize() {},
      kill() {},
    }),
  });

  try {
    const shellPty = await manager.spawn({
      command: "/bin/zsh",
      args: ["-l"],
      cwd: "/repo",
      metadata: { engine: "shell" },
    });
    const verifyRollout = (id: string) => id === uuidA || id === uuidB;

    // 1. OSC 7577 from claude / codex / kimi inside shell PTY sets observedAgent while keeping engine === "shell"
    assert.equal(
      reconcileOscResumeSpec(
        manager,
        shellPty.ptyId,
        { argv: ["claude", "--resume", "cc-osc-1"] },
        { verifyCodexRollout: verifyRollout, now: nextNow },
      ),
      "cc-osc-1",
    );
    assert.equal(manager.inspect(shellPty.ptyId).metadata.engine, "shell");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.nativeSessionId, undefined);
    assert.deepEqual(manager.inspect(shellPty.ptyId).metadata.observedAgent, {
      engine: "claude",
      nativeSessionId: "cc-osc-1",
      verified: true,
      observedAt: tickNow,
    });

    assert.equal(
      reconcileOscResumeSpec(
        manager,
        shellPty.ptyId,
        { argv: ["codex", "resume", uuidA] },
        { verifyCodexRollout: verifyRollout, now: nextNow },
      ),
      uuidA,
    );
    assert.equal(manager.inspect(shellPty.ptyId).metadata.engine, "shell");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "codex");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, uuidA);

    assert.equal(
      reconcileOscResumeSpec(
        manager,
        shellPty.ptyId,
        { argv: ["kimi", "--session", "kimi-osc-1"] },
        { verifyCodexRollout: verifyRollout, now: nextNow },
      ),
      "kimi-osc-1",
    );
    assert.equal(manager.inspect(shellPty.ptyId).metadata.engine, "shell");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "kimi");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, "kimi-osc-1");

    // 2. Descendant interactive CLI argv across all 6 engines + wrapped node /path/to/codex.js
    const descendantCases: Array<{
      command: string;
      expectedEngine: string;
      expectedId: string;
    }> = [
      { command: `codex resume ${uuidA}`, expectedEngine: "codex", expectedId: uuidA },
      { command: "claude --resume cc-arg-1", expectedEngine: "claude", expectedId: "cc-arg-1" },
      { command: "gemini --resume gem-arg-1", expectedEngine: "gemini", expectedId: "gem-arg-1" },
      { command: "kimi --session kimi-arg-1", expectedEngine: "kimi", expectedId: "kimi-arg-1" },
      { command: "pi --session pi-arg-1", expectedEngine: "pi", expectedId: "pi-arg-1" },
      { command: "opencode --session oc-arg-1", expectedEngine: "opencode", expectedId: "oc-arg-1" },
      {
        command: `node /path/to/codex.js resume ${uuidB}`,
        expectedEngine: "codex",
        expectedId: uuidB,
      },
    ];

    for (const tc of descendantCases) {
      await reconcileManagedSessions(manager, {
        listProcesses: () => [
          { pid: 7001, ppid: 1, command: "/bin/zsh -l" },
          { pid: 7002, ppid: 7001, command: tc.command },
        ],
        loadSessions: () => [],
        loadCodexSessions: () => [],
        verifyCodexRollout: verifyRollout,
        now: nextNow,
      });
      const meta = manager.inspect(shellPty.ptyId).metadata;
      assert.equal(meta.engine, "shell");
      assert.equal(meta.nativeSessionId, undefined);
      assert.equal(meta.observedAgent?.engine, tc.expectedEngine);
      assert.equal(meta.observedAgent?.nativeSessionId, tc.expectedId);
      assert.equal(meta.observedAgent?.verified, true);
    }

    // 3. Bare `claude` descendant matched via Claude session file
    await reconcileManagedSessions(manager, {
      listProcesses: () => [
        { pid: 7001, ppid: 1, command: "/bin/zsh -l" },
        { pid: 7010, ppid: 7001, command: "claude" },
      ],
      loadSessions: () => [{ pid: 7010, sessionId: "cc-bare-file-42", cwd: "/repo" }],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "claude");
    assert.equal(
      manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId,
      "cc-bare-file-42",
    );

    // 4. Non-interactive one-shot commands MUST be ignored and leave observedAgent unchanged
    const nonInteractiveCommands = [
      'claude -p "hi"',
      'codex exec "ls"',
      "codex --version",
      "kimi --help",
      'opencode run "x"',
    ];
    for (const cmd of nonInteractiveCommands) {
      await reconcileManagedSessions(manager, {
        listProcesses: () => [
          { pid: 7001, ppid: 1, command: "/bin/zsh -l" },
          { pid: 7020, ppid: 7001, command: cmd },
        ],
        loadSessions: () => [{ pid: 7020, sessionId: "should-never-bind" }],
        loadCodexSessions: () => [],
        verifyCodexRollout: verifyRollout,
        now: nextNow,
      });
      const meta = manager.inspect(shellPty.ptyId).metadata;
      assert.equal(meta.observedAgent?.engine, "claude");
      assert.equal(meta.observedAgent?.nativeSessionId, "cc-bare-file-42");
    }

    // 5. Ambiguous simultaneous interactive CLIs under one shell are skipped safely
    await reconcileManagedSessions(manager, {
      listProcesses: () => [
        { pid: 7001, ppid: 1, command: "/bin/zsh -l" },
        { pid: 7030, ppid: 7001, command: `codex resume ${uuidA}` },
        { pid: 7031, ppid: 7001, command: "gemini --resume gem-ambig" },
      ],
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "claude");
    assert.equal(
      manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId,
      "cc-bare-file-42",
    );
  } finally {
    await manager.dispose();
  }
});

test("Still-running shell captures bare Codex 0.180+ exit footer and prevents stale footer regression after live Claude session", async () => {
  const uuidA = "01a2c091-fa9d-7cc1-b34b-476b461abb11";
  const uuidZero = "01a2c091-fa9d-7cc1-b34b-476b461abb00";
  let emitData!: (chunk: string) => void;
  let tickNow = 1_700_000_100_000;
  const nextNow = () => ++tickNow;

  const manager = new ManagedPtyManager({
    coalesceMs: 1,
    spawnPty: (): PtyProcessHandle => ({
      pid: 7501,
      onData(cb) {
        emitData = cb;
      },
      onExit() {},
      write() {},
      resize() {},
      kill() {},
    }),
  });

  try {
    const shellPty = await manager.spawn({
      command: "/bin/zsh",
      args: ["-l"],
      cwd: "/repo",
      cols: 120,
      rows: 40,
      metadata: { engine: "shell" },
    });
    const verifyRollout = (id: string) => id === uuidA;
    const idleShellProcs = () => [{ pid: 7501, ppid: 1, command: "/bin/zsh -l" }];

    // 0. 0-turn Codex footer is rejected by rollout verification
    emitData(`Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidZero}\r\n`);
    await new Promise((r) => setTimeout(r, 20));
    await reconcileManagedSessions(manager, {
      listProcesses: idleShellProcs,
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent, undefined);

    // 1. Bare Codex 0.180+ exits back to still-running zsh prompt -> tail-12-line footer captured!
    emitData(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidA}\r\nzsh% \r\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    await reconcileManagedSessions(manager, {
      listProcesses: idleShellProcs,
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.engine, "shell");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "codex");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, uuidA);

    // 2. User runs live `claude --resume claude-B` in the same shell -> observedAgent updates to claude:claude-B
    await reconcileManagedSessions(manager, {
      listProcesses: () => [
        { pid: 7501, ppid: 1, command: "/bin/zsh -l" },
        { pid: 7502, ppid: 7501, command: "claude --resume claude-B" },
      ],
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "claude");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, "claude-B");

    // 3. Claude exits alt-screen without printing its own footer -> old Codex A footer is STILL in tail 12 lines!
    //    Anti-regression guard MUST keep observedAgent on claude:claude-B!
    await reconcileManagedSessions(manager, {
      listProcesses: idleShellProcs,
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "claude");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, "claude-B");

    // 4. Shell output pushes the stale Codex A footer out of tail 12 lines -> tracked footer key resets!
    emitData(Array.from({ length: 14 }, (_, idx) => `shell output line ${idx}\r\n`).join(""));
    await new Promise((r) => setTimeout(r, 20));
    await reconcileManagedSessions(manager, {
      listProcesses: idleShellProcs,
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    // Still claude:claude-B because no new footer appeared
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "claude");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, "claude-B");

    // 5. User later runs Codex A again and exits back to zsh -> fresh Codex A footer IS captured again!
    emitData(
      `Disconnected. No turn is running.\r\nTo reconnect, run:\r\n  codex resume ${uuidA}\r\nzsh% \r\n`,
    );
    await new Promise((r) => setTimeout(r, 20));
    await reconcileManagedSessions(manager, {
      listProcesses: idleShellProcs,
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: verifyRollout,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.engine, "codex");
    assert.equal(manager.inspect(shellPty.ptyId).metadata.observedAgent?.nativeSessionId, uuidA);
  } finally {
    await manager.dispose();
  }
});

test("reconcileExitedPtySession on shell PTY preserves stale-footer protection and falls back to resumeSpec", async () => {
  const { createHash } = await import("node:crypto");
  const uuidA = "01a2c091-fa9d-7cc1-b34b-476b461abb11";
  const emitByIdx: Array<{ data: (s: string) => void; token: string }> = [];
  let tickNow = 1_700_000_200_000;
  const nextNow = () => ++tickNow;

  const manager = new ManagedPtyManager({
    coalesceMs: 1,
    spawnPty: (opts): PtyProcessHandle => {
      let dataCb: ((d: string | Uint8Array) => void) | undefined;
      emitByIdx.push({
        data: (s) => dataCb?.(s),
        token: opts.envOverrides?.OSC7577_TOKEN ?? "",
      });
      return {
        pid: 7600 + emitByIdx.length,
        onData(cb) {
          dataCb = cb;
        },
        onExit() {},
        write() {},
        resize() {},
        kill() {},
      };
    },
  });

  try {
    // 1. Stale Codex A footer already seen -> live claude:B observed -> shell exits while Codex A footer is still visible
    const shellStale = await manager.spawn({
      command: "/bin/zsh",
      args: ["-l"],
      cwd: "/repo",
      cols: 120,
      rows: 40,
      metadata: { engine: "shell" },
    });
    emitByIdx[0]!.data(`To reconnect, run:\r\n  codex resume ${uuidA}\r\nzsh% \r\n`);
    await new Promise((r) => setTimeout(r, 20));

    await reconcileManagedSessions(manager, {
      listProcesses: () => [{ pid: shellStale.pid!, ppid: 1, command: "/bin/zsh -l" }],
      loadSessions: () => [],
      loadCodexSessions: () => [],
      verifyCodexRollout: (id) => id === uuidA,
      now: nextNow,
    });
    assert.equal(manager.inspect(shellStale.ptyId).metadata.observedAgent?.nativeSessionId, uuidA);

    reconcileOscResumeSpec(
      manager,
      shellStale.ptyId,
      { argv: ["claude", "--resume", "claude-newer"] },
      { now: nextNow },
    );
    assert.equal(
      manager.inspect(shellStale.ptyId).metadata.observedAgent?.nativeSessionId,
      "claude-newer",
    );

    // On shell exit, the stale Codex A footer still in scrollback MUST NOT overwrite claude-newer
    assert.equal(
      await reconcileExitedPtySession(manager, shellStale.ptyId, {
        verifyCodexRollout: (id) => id === uuidA,
        now: nextNow,
      }),
      null,
    );
    assert.equal(manager.inspect(shellStale.ptyId).metadata.engine, "shell");
    assert.equal(manager.inspect(shellStale.ptyId).metadata.observedAgent?.engine, "claude");
    assert.equal(
      manager.inspect(shellStale.ptyId).metadata.observedAgent?.nativeSessionId,
      "claude-newer",
    );

    // 2. Shell exiting with no exit footer falls back to resumeSpec.argv
    const shellResumeFallback = await manager.spawn({
      command: "/bin/zsh",
      args: ["-l"],
      cwd: "/repo",
      cols: 120,
      rows: 40,
      metadata: { engine: "shell" },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const argvB64 = ["kimi", "--session", "kimi-fallback-1"]
      .map((s) => Buffer.from(s).toString("base64"))
      .join(",");
    const body = `pid=${shellResumeFallback.pid}:time=${nowSec}:argv=${argvB64}`;
    const mac = createHash("sha256").update(`${body}:${emitByIdx[1]!.token}`).digest("hex");
    emitByIdx[1]!.data(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(
      await reconcileExitedPtySession(manager, shellResumeFallback.ptyId, { now: nextNow }),
      "kimi-fallback-1",
    );
    assert.equal(manager.inspect(shellResumeFallback.ptyId).metadata.engine, "shell");
    assert.equal(manager.inspect(shellResumeFallback.ptyId).metadata.observedAgent?.engine, "kimi");
    assert.equal(
      manager.inspect(shellResumeFallback.ptyId).metadata.observedAgent?.nativeSessionId,
      "kimi-fallback-1",
    );
  } finally {
    await manager.dispose();
  }
});

test("a shell running codex resume still probes the live rollout without a custom session loader", async () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "shell-probe-")));
  const idA = "019c7e1b-6b25-7a98-94bc-3a35b7c56411";
  const idB = "019c7e1b-6b25-7a98-94bc-3a35b7c56422";
  const manager = new ManagedPtyManager({
    spawnPty: () => {
      let stop = () => {};
      return {
        pid: 7841,
        onData() {},
        onExit(cb) { stop = () => cb({ exitCode: 0, signal: null }); },
        write() {},
        resize() {},
        kill() { stop(); },
      };
    },
  });
  try {
    const { ptyId } = await manager.spawn({
      command: "pwsh", args: [], cwd: dir, cols: 80, rows: 30, metadata: { engine: "shell" },
    });
    const day = path.join(dir, "sessions", "2026", "12", "28");
    mkdirSync(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-12-28T11-10-10-${idB}.jsonl`);
    writeFileSync(rollout, "{}\n");
    let calls = 0;
    await reconcileManagedSessions(manager, {
      platform: "win32",
      codexHomeDir: dir,
      win32Exec: (_command, _args, opts) => {
        if (opts.input === undefined) {
          return { status: 0, stdout: JSON.stringify([
            { pid: 7841, ppid: 1, name: "pwsh.exe", command: "pwsh.exe" },
            { pid: 7842, ppid: 7841, name: "codex.exe", command: `codex.exe resume ${idA}` },
          ]) };
        }
        calls++;
        return { status: 0, stdout: JSON.stringify({
          ok: true, entries: [{ pid: 7842, command: "codex", path: rollout }],
        }) };
      },
    });
    assert.equal(calls, 1);
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idB);
    // Losing a descriptor for one poll must not roll B back to the original argv A.
    await reconcileManagedSessions(manager, {
      listProcesses: () => [
        { pid: 7841, ppid: 1, command: "pwsh.exe" },
        { pid: 7842, ppid: 7841, command: `codex.exe resume ${idA}` },
      ],
      loadCodexSessions: () => [],
      verifyCodexRollout: () => true,
    });
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idB);
    // Ambiguous live evidence must not be replaced by the original argv ID.
    await reconcileManagedSessions(manager, {
      listProcesses: () => [
        { pid: 7841, ppid: 1, command: "pwsh.exe" },
        { pid: 7842, ppid: 7841, command: `codex.exe resume ${idA}` },
      ],
      loadCodexSessions: () => [{ pid: 7842, sessionId: idA }, { pid: 7842, sessionId: idB }],
      verifyCodexRollout: () => true,
    });
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idB);
    // A genuinely new command may still request A explicitly.
    await reconcileManagedSessions(manager, {
      listProcesses: () => [
        { pid: 7841, ppid: 1, command: "pwsh.exe" },
        { pid: 7843, ppid: 7841, command: `codex.exe resume ${idA}` },
      ],
      loadCodexSessions: () => [],
      verifyCodexRollout: () => true,
    });
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idA);
  } finally {
    await manager.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex wrapper and child honor the child's authenticated session switch, never a sibling", async () => {
  const { createHash } = await import("node:crypto");
  const idA = "019c7e1b-6b25-7a98-94bc-3a35b7c56411";
  const idB = "019c7e1b-6b25-7a98-94bc-3a35b7c56422";
  let emit: (data: string) => void = () => {};
  let token = "";
  const manager = new ManagedPtyManager({
    spawnPty(opts) {
      token = opts.envOverrides?.OSC7577_TOKEN ?? "";
      let stop = () => {};
      return {
        pid: 7900,
        onData(cb) { emit = cb; },
        onExit(cb) { stop = () => cb({ exitCode: 0, signal: null }); },
        write() {},
        resize() {},
        kill() { stop(); },
      };
    },
  });
  try {
    const { ptyId } = await manager.spawn({
      command: "/bin/zsh", args: [], cwd: "/repo", cols: 80, rows: 30, metadata: { engine: "shell" },
    });
    const argv = ["codex", "resume", idB].map(s => Buffer.from(s).toString("base64")).join(",");
    const body = `pid=7902:time=${Math.floor(Date.now() / 1000)}:argv=${argv}`;
    const mac = createHash("sha256").update(`${body}:${token}`).digest("hex");
    emit(`\x1b]7577;${body}:mac=${mac}\x1b\\`);
    await manager.readScreen(ptyId);
    assert.equal(manager.inspect(ptyId).metadata.resumeSpec?.pid, 7902);
    const scan = (ppid: number, executable: string, wrapperPid = 7901) =>
      reconcileManagedSessions(manager, {
        listProcesses: () => [
          { pid: 7900, ppid: 1, command: "zsh" },
          { pid: wrapperPid, ppid: 7900, command: `node /usr/local/bin/codex.js resume ${idA}` },
          { pid: 7902, ppid, command: executable },
        ],
        loadCodexSessions: () => [],
        verifyCodexRollout: () => true,
      });
    await scan(7901, `codex resume ${idA}`);
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idB);
    await scan(7901, "native-helper");
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idB);
    await scan(1, "native-helper", 7903);
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idA);
    // The shell still has an old OSC on file when the newer command exits silently.
    assert.equal(await reconcileExitedPtySession(manager, ptyId, { verifyCodexRollout: () => true }), null);
    assert.equal(manager.inspect(ptyId).metadata.observedAgent?.nativeSessionId, idA);
  } finally {
    await manager.dispose();
  }
});
