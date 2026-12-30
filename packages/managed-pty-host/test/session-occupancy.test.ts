import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyCodexThreadReadResponse,
  isCodexCliManagedDaemonCommand,
  probeCodexManagedDaemonThreadStatus,
} from "../src/codex-daemon-probe.js";
import {
  buildDescendantChecker,
  hasOccupancyProbeFailure,
  matchesExternalCliCommand,
  parseLsofCodexRolloutHolders,
  parsePosixProcessCommands,
  probeSessionOccupancy,
  type ManagedPtySnapshotForOccupancy,
  type ProcessCommandEntry,
} from "../src/session-occupancy.js";

test("probeSessionOccupancy classifies all four states: idle_static, managed_here, external_occupied, dual_conflict", async () => {
  const fixedNow = 1_760_000_000_000;

  // 1. idle_static: no running managed PTY and no external live holder (exited PTY ignored)
  const exitedPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_exited_1",
    pid: 1001,
    state: "exited",
    metadata: { engine: "claude", nativeSessionId: "sess-alpha-01" },
  };
  const idleReport = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "sess-alpha-01",
    managedPtys: [exitedPty],
    deps: {
      clock: () => fixedNow,
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
    },
  });
  assert.equal(idleReport.state, "idle_static");
  assert.equal(idleReport.engine, "claude");
  assert.equal(idleReport.nativeSessionId, "sess-alpha-01");
  assert.equal(idleReport.checkedAt, fixedNow);
  assert.deepEqual(idleReport.holders, []);

  // 2. managed_here: exactly one running managed PTY owns the session
  const runningPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_live_1",
    pid: 2001,
    state: "running",
    metadata: { engine: "claude", nativeSessionId: "sess-alpha-01" },
  };
  const managedReport = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "sess-alpha-01",
    managedPtys: [runningPty],
    deps: {
      clock: () => fixedNow,
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
    },
  });
  assert.equal(managedReport.state, "managed_here");
  assert.equal(managedReport.holders.length, 1);
  assert.equal(managedReport.holders[0]?.kind, "managed_pty");
  assert.equal(managedReport.holders[0]?.ptyId, "pty_live_1");
  assert.equal(managedReport.holders[0]?.pid, 2001);

  // 3. external_occupied: exactly one external live holder
  const externalReport = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "sess-alpha-01",
    managedPtys: [],
    deps: {
      clock: () => fixedNow,
      isAlive: (pid) => pid === 4050,
      loadClaudeSessions: () => [{ pid: 4050, sessionId: "sess-alpha-01", cwd: "/tmp/work" }],
      listProcesses: () => [
        { pid: 4050, ppid: 1, command: "/usr/local/bin/claude --resume sess-alpha-01" },
      ],
    },
  });
  assert.equal(externalReport.state, "external_occupied");
  // Same external PID discovered via both session JSON and ps argv must deduplicate to 1 holder
  assert.equal(externalReport.holders.length, 1);
  assert.equal(externalReport.holders[0]?.kind, "external_cli");
  assert.equal(externalReport.holders[0]?.pid, 4050);
  assert.equal(externalReport.holders[0]?.source, "claude_session_file");

  // 4a. dual_conflict: managed PTY + external holder simultaneously
  const dualManagedAndExternal = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "sess-alpha-01",
    managedPtys: [runningPty],
    deps: {
      clock: () => fixedNow,
      isAlive: (pid) => pid === 4050,
      loadClaudeSessions: () => [{ pid: 4050, sessionId: "sess-alpha-01" }],
      listProcesses: () => [
        { pid: 2001, ppid: 1, command: "/bin/zsh -i" },
        { pid: 4050, ppid: 99, command: "claude --resume sess-alpha-01" },
      ],
    },
  });
  assert.equal(dualManagedAndExternal.state, "dual_conflict");
  assert.equal(dualManagedAndExternal.holders.length, 2);
  assert.deepEqual(
    dualManagedAndExternal.holders.map((h) => h.kind),
    ["managed_pty", "external_cli"],
  );

  // 4b. dual_conflict: two distinct external processes hold the same session
  const dualTwoExternals = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "sess-alpha-01",
    managedPtys: [],
    deps: {
      clock: () => fixedNow,
      isAlive: (pid) => pid === 4050 || pid === 4051,
      loadClaudeSessions: () => [
        { pid: 4050, sessionId: "sess-alpha-01" },
        { pid: 4051, sessionId: "sess-alpha-01" },
      ],
      listProcesses: () => [],
    },
  });
  assert.equal(dualTwoExternals.state, "dual_conflict");
  assert.equal(dualTwoExternals.holders.length, 2);

  // 4c. dual_conflict: two running managed PTYs hold the same session
  const dualTwoManaged = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "sess-alpha-01",
    managedPtys: [
      runningPty,
      {
        ptyId: "pty_live_2",
        pid: 2002,
        state: "running",
        metadata: {
          engine: "claude",
          resumeSpec: { pid: 2012, argv: ["claude", "--resume", "sess-alpha-01"] },
        },
      },
    ],
    deps: {
      clock: () => fixedNow,
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [],
    },
  });
  assert.equal(dualTwoManaged.state, "dual_conflict");
  assert.equal(dualTwoManaged.holders.length, 2);
  assert.equal(dualTwoManaged.holders[1]?.source, "managed_pty_resume_spec");
});

test("descendants of running managed PTYs are NEVER double-counted across Claude sessions, ps argv, and Codex lsof", async () => {
  // Multi-hop descendant chain under hosted PTY root PID 1000:
  // 1000 (zsh) -> 1010 (env) -> 1020 (node) -> 1030 (claude / codex)
  const processes: ProcessCommandEntry[] = [
    { pid: 1000, ppid: 500, command: "/bin/zsh -i" },
    { pid: 1010, ppid: 1000, command: "/usr/bin/env claude --resume claude-sess-99" },
    { pid: 1020, ppid: 1010, command: "/opt/homebrew/bin/node /opt/homebrew/bin/claude --resume claude-sess-99" },
    { pid: 1030, ppid: 1020, command: "claude --resume claude-sess-99" },
    // Second hosted PTY running codex
    { pid: 2000, ppid: 500, command: "/bin/zsh -i" },
    { pid: 2010, ppid: 2000, command: "/opt/homebrew/bin/codex resume 019b1234-5678-7abc-def0-1234567890ab" },
  ];

  const managedPtys: ManagedPtySnapshotForOccupancy[] = [
    {
      ptyId: "pty_claude_owned",
      pid: 1000,
      state: "running",
      metadata: { engine: "claude", nativeSessionId: "claude-sess-99" },
    },
    {
      ptyId: "pty_codex_owned",
      pid: 2000,
      state: "running",
      metadata: {
        engine: "codex",
        nativeSessionId: "019b1234-5678-7abc-def0-1234567890ab",
      },
    },
  ];

  // Claude descendant appears in BOTH ~/.claude/sessions AND ps argv
  const claudeReport = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "claude-sess-99",
    managedPtys,
    deps: {
      isAlive: () => true,
      loadClaudeSessions: () => [
        { pid: 1030, sessionId: "claude-sess-99", cwd: "/repo" },
      ],
      listProcesses: () => processes,
    },
  });
  assert.equal(claudeReport.state, "managed_here");
  assert.equal(claudeReport.holders.length, 1);
  assert.equal(claudeReport.holders[0]?.ptyId, "pty_claude_owned");

  // Codex descendant appears in BOTH lsof open FD AND ps argv
  const codexReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: "019b1234-5678-7abc-def0-1234567890ab",
    managedPtys,
    deps: {
      isAlive: () => true,
      listProcesses: () => processes,
      listCodexOpenFiles: () => [
        {
          pid: 2010,
          command: "codex",
          path: "/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23T09-00-00-019b1234-5678-7abc-def0-1234567890ab.jsonl",
        },
      ],
    },
  });
  assert.equal(codexReport.state, "managed_here");
  assert.equal(codexReport.holders.length, 1);
  assert.equal(codexReport.holders[0]?.ptyId, "pty_codex_owned");
});

test("detects external Codex ChatGPT/app-server open FDs as external_app and CLI open FDs as external_cli", async () => {
  const sessionId = "019b9999-aaaa-7bbb-cccc-1234567890ef";

  // ChatGPT desktop app holding rollout FD
  const chatgptReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      isAlive: (pid) => pid === 7001,
      listProcesses: () => [],
      listCodexOpenFiles: () => [
        {
          pid: 7001,
          command: "ChatGPT",
          path: `/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(chatgptReport.state, "external_occupied");
  assert.equal(chatgptReport.holders.length, 1);
  assert.equal(chatgptReport.holders[0]?.kind, "external_app");
  assert.equal(chatgptReport.holders[0]?.source, "codex_open_fd");
  assert.equal(chatgptReport.holders[0]?.pid, 7001);

  // Codex app-server daemon where lsof command is lowercase `codex` but ps shows `app-server`
  const appServerReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      isAlive: (pid) => pid === 7002,
      listProcesses: () => [
        {
          pid: 7002,
          ppid: 1,
          command:
            "/Users/alice/.codex/packages/app-server-daemon/releases/0.180.0/bin/codex app-server",
        },
      ],
      listCodexOpenFiles: () => [
        {
          pid: 7002,
          command: "codex",
          path: `/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(appServerReport.state, "external_occupied");
  assert.equal(appServerReport.holders[0]?.kind, "external_app");
  assert.equal(appServerReport.holders[0]?.source, "codex_open_fd");

  // External Codex CLI holding rollout FD -> external_cli
  const cliFdReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      isAlive: (pid) => pid === 7003,
      listProcesses: () => [
        { pid: 7003, ppid: 900, command: "/opt/homebrew/bin/codex resume " + sessionId },
      ],
      listCodexOpenFiles: () => [
        {
          pid: 7003,
          command: "codex",
          path: `/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(cliFdReport.state, "external_occupied");
  assert.equal(cliFdReport.holders.length, 1);
  assert.equal(cliFdReport.holders[0]?.kind, "external_cli");
  assert.equal(cliFdReport.holders[0]?.source, "codex_open_fd");

  // Dead PID from open FD probe is ignored
  const deadFdReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      isAlive: () => false,
      listProcesses: () => [],
      listCodexOpenFiles: () => [
        {
          pid: 7004,
          command: "Codex",
          path: `/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(deadFdReport.state, "idle_static");
  assert.deepEqual(deadFdReport.holders, []);
});

test("detects external CLI argv across claude, codex, pi, kimi, opencode, and gemini without partial-substring false positives", async () => {
  const cases: Array<{ engine: string; sessionId: string; command: string }> = [
    {
      engine: "claude",
      sessionId: "cl-1234",
      command: "/Users/me/.local/bin/claude --resume cl-1234",
    },
    {
      engine: "claude",
      sessionId: "cl-5678",
      command: "node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js --resume=cl-5678",
    },
    {
      engine: "codex",
      sessionId: "cx-1234",
      command: "/opt/homebrew/bin/codex resume \"cx-1234\"",
    },
    {
      engine: "pi",
      sessionId: "pi-9001",
      command: "env NODE_ENV=production node /usr/local/bin/pi --session='pi-9001'",
    },
    {
      engine: "kimi",
      sessionId: "km-4242",
      command: "python3 -m kimi_cli --session km-4242",
    },
    {
      engine: "opencode",
      sessionId: "oc-7777",
      command: "/usr/local/bin/opencode --session=oc-7777",
    },
    {
      engine: "gemini",
      sessionId: "gm-8888",
      command: "npx -y @google/gemini-cli@latest --resume gm-8888",
    },
  ];

  for (const [idx, tc] of cases.entries()) {
    const pid = 8100 + idx;
    const report = await probeSessionOccupancy({
      engine: tc.engine,
      nativeSessionId: tc.sessionId,
      managedPtys: [],
      deps: {
        isAlive: (p) => p === pid,
        loadClaudeSessions: () => [],
        listCodexOpenFiles: () => [],
        listProcesses: () => [{ pid, ppid: 1, command: tc.command }],
      },
    });
    assert.equal(report.state, "external_occupied", `Expected match for ${tc.engine}: ${tc.command}`);
    assert.equal(report.holders.length, 1);
    assert.equal(report.holders[0]?.kind, "external_cli");
    assert.equal(report.holders[0]?.source, "process_argv");
    assert.equal(report.holders[0]?.pid, pid);
  }

  // Negative cases: partial substring, path embedding, wrong engine, utilities, test runners, shell
  const falsePositiveChecks: Array<[string, string, string]> = [
    ["claude", "claude --resume cl-12345", "cl-1234"],
    ["claude", "claude --resume my-cl-1234", "cl-1234"],
    ["claude", "claude --resume /tmp/work/cl-1234/notes.md", "cl-1234"],
    ["claude", "claude --resume=prefix-cl-1234", "cl-1234"],
    ["claude", "claude --print \"inspect cl-1234 carefully\"", "cl-1234"],
    ["claude", "codex resume cl-1234", "cl-1234"],
    ["claude", "ps -axo pid=,ppid=,command= claude cl-1234", "cl-1234"],
    ["claude", "grep claude --resume cl-1234", "cl-1234"],
    ["claude", "rg claude cl-1234", "cl-1234"],
    ["claude", "node --test packages/managed-pty-host/test/session-occupancy.test.ts cl-1234", "cl-1234"],
    ["claude", "tsx --test session-occupancy.test.ts claude cl-1234", "cl-1234"],
    ["claude", "vitest run claude cl-1234", "cl-1234"],
    ["claude", "node -e \"console.log('claude', 'cl-1234')\"", "cl-1234"],
    ["shell", "claude --resume cl-1234", "cl-1234"],
    ["pi", "vim /tmp/pi-9001.txt", "pi-9001"],
  ];

  for (const [engine, command, sessionId] of falsePositiveChecks) {
    assert.equal(
      matchesExternalCliCommand(engine, command, sessionId),
      false,
      `Expected NO match for (${engine}, ${command}, ${sessionId})`,
    );
  }

  // Verify word `test` as an argument AFTER the CLI binary does NOT falsely trigger test-runner filter
  assert.equal(
    matchesExternalCliCommand("claude", "node /usr/local/bin/claude --resume cl-1234 test", "cl-1234"),
    true,
  );
});

test("buildDescendantChecker respects 8-hop limit and terminates safely on parent cycles", () => {
  // Build a 10-hop chain: 100 -> 101 -> ... -> 110
  const chain: ProcessCommandEntry[] = [];
  for (let p = 101; p <= 110; p++) {
    chain.push({ pid: p, ppid: p - 1, command: `proc-${p}` });
  }
  // Add a cycle: 201 -> 202 -> 201
  chain.push({ pid: 201, ppid: 202, command: "cycle-a" });
  chain.push({ pid: 202, ppid: 201, command: "cycle-b" });

  const isDescendant = buildDescendantChecker(chain);
  const root = new Set([100]);

  assert.equal(isDescendant(100, root), false); // self is checked separately via managedRootPids.has
  assert.equal(isDescendant(101, root), true); // 1 hop
  assert.equal(isDescendant(108, root), true); // 8 hops
  assert.equal(isDescendant(109, root), false); // 9 hops (beyond bound)
  assert.equal(isDescendant(201, root), false); // cycle terminates cleanly
  assert.equal(isDescendant(202, new Set([999])), false);
});

test("parsePosixProcessCommands and parseLsofCodexRolloutHolders parse real output formats cleanly", () => {
  const psSample = [
    "  101     1 /sbin/launchd",
    " 2042   101 /opt/homebrew/bin/codex resume 019b1234-5678",
    "bad line without pids",
    "    0     0 kernel_task",
    " 3001  2042 /usr/local/bin/claude --resume 'sess-xyz'",
  ].join("\n");

  const parsedPs = parsePosixProcessCommands(psSample);
  assert.deepEqual(parsedPs, [
    { pid: 101, ppid: 1, command: "/sbin/launchd" },
    { pid: 2042, ppid: 101, command: "/opt/homebrew/bin/codex resume 019b1234-5678" },
    { pid: 3001, ppid: 2042, command: "/usr/local/bin/claude --resume 'sess-xyz'" },
  ]);

  const targetId = "019b1234-5678";
  const lsofSample = [
    "p15186",
    "cChatGPT",
    "fcwd",
    "n/Users/alice",
    "f12",
    "n/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23T09-00-00-019b1234-5678.jsonl",
    "f13",
    // Duplicate FD to same file should deduplicate
    "n/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23T09-00-00-019b1234-5678.jsonl",
    "f14",
    // Partial prefix match must be rejected
    "n/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23T09-00-00-019b1234-56789.jsonl",
    "f15",
    // Non-jsonl file must be rejected
    "n/Users/alice/.codex/sessions/2026/12/23/rollout-019b1234-5678.log",
    "p30589",
    "ccodex",
    "f9",
    // Outside .codex directory must be rejected unless codexHomeDir matches
    "n/tmp/other/rollout-019b1234-5678.jsonl",
  ].join("\n");

  const holders = parseLsofCodexRolloutHolders(lsofSample, targetId);
  assert.deepEqual(holders, [
    {
      pid: 15186,
      command: "ChatGPT",
      path: "/Users/alice/.codex/sessions/2026/12/23/rollout-2026-12-23T09-00-00-019b1234-5678.jsonl",
    },
  ]);

  // Custom codexHomeDir matches rollout path inside that directory
  const customHolders = parseLsofCodexRolloutHolders(lsofSample, targetId, "/tmp/other");
  assert.equal(customHolders.length, 2);
  assert.equal(customHolders[1]?.pid, 30589);
});

test(
  "parseLsofCodexRolloutHolders matches symlinked CODEX_HOME whose realpath has no /.codex/ segment",
  { skip: process.platform === "win32" },
  () => {
    const base = mkdtempSync(path.join(tmpdir(), "occ-codex-link-"));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      const targetDir = path.join(base, "external-volume-store");
      const linkDir = path.join(base, "codex-home-symlink");
      mkdirSync(path.join(targetDir, "sessions", "2026", "12", "24"), { recursive: true });
      symlinkSync(targetDir, linkDir);

      const realTarget = realpathSync.native(targetDir);
      const sessionId = "019b7777-8888-7999-aaaa-1234567890cd";
      const rolloutRealPath = path.join(
        realTarget,
        "sessions",
        "2026",
        "12",
        "24",
        `rollout-2026-12-24-${sessionId}.jsonl`,
      );
      const lsofSample = ["p42420", "ccodex", "f11", `n${rolloutRealPath}`].join("\n");

      // Without CODEX_HOME or codexHomeDir, path outside /.codex/ does not match
      delete process.env.CODEX_HOME;
      assert.deepEqual(parseLsofCodexRolloutHolders(lsofSample, sessionId), []);

      // Passing symlinked codexHomeDir matches the kernel-resolved realpath from lsof!
      const viaArg = parseLsofCodexRolloutHolders(lsofSample, sessionId, linkDir);
      assert.equal(viaArg.length, 1);
      assert.equal(viaArg[0]?.pid, 42420);

      // Setting symlinked process.env.CODEX_HOME also matches!
      process.env.CODEX_HOME = linkDir;
      const viaEnv = parseLsofCodexRolloutHolders(lsofSample, sessionId);
      assert.equal(viaEnv.length, 1);
      assert.equal(viaEnv[0]?.pid, 42420);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test("probeSessionOccupancy attributes pre-reconcile managed PTY descendants to managed_here instead of false idle_static", async () => {
  const sessionId = "019b5555-6666-7777-8888-abcdef012345";
  const freshCodexPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_codex_fresh_1",
    pid: 5000,
    state: "running",
    // nativeSessionId not yet populated by the 5s reconciler!
    metadata: { engine: "codex" },
  };
  const processes: ProcessCommandEntry[] = [
    { pid: 5000, ppid: 500, command: "/bin/zsh -lic codex" },
    { pid: 5010, ppid: 5000, command: "/opt/homebrew/bin/codex" },
  ];

  const report = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [freshCodexPty],
    deps: {
      isAlive: (pid) => pid === 5000 || pid === 5010,
      listProcesses: () => processes,
      listCodexOpenFiles: () => [
        {
          pid: 5010,
          command: "codex",
          path: `/Users/alice/.codex/sessions/2026/12/24/rollout-${sessionId}.jsonl`,
        },
      ],
    },
  });

  assert.equal(report.state, "managed_here");
  assert.equal(report.holders.length, 1);
  assert.equal(report.holders[0]?.kind, "managed_pty");
  assert.equal(report.holders[0]?.ptyId, "pty_codex_fresh_1");
  assert.equal(report.holders[0]?.source, "managed_pty_descendant");

  // If an external app ALSO holds the same rollout simultaneously -> dual_conflict!
  const conflict = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [freshCodexPty],
    deps: {
      isAlive: (pid) => pid === 5000 || pid === 5010 || pid === 6099,
      listProcesses: () => processes,
      listCodexOpenFiles: () => [
        {
          pid: 5010,
          command: "codex",
          path: `/Users/alice/.codex/sessions/2026/12/24/rollout-${sessionId}.jsonl`,
        },
        {
          pid: 6099,
          command: "ChatGPT",
          path: `/Users/alice/.codex/sessions/2026/12/24/rollout-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(conflict.state, "dual_conflict");
  assert.equal(conflict.holders.length, 2);

  // If a user manually runs codex inside a plain `shell` managed PTY, treat it as external_occupied
  // rather than dropping it into false idle_static!
  const shellPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_shell_plain",
    pid: 7000,
    state: "running",
    metadata: { engine: "shell" },
  };
  const manualInShell = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [shellPty],
    deps: {
      isAlive: (pid) => pid === 7000 || pid === 7010,
      listProcesses: () => [
        { pid: 7000, ppid: 500, command: "/bin/zsh -l" },
        { pid: 7010, ppid: 7000, command: `/opt/homebrew/bin/codex resume ${sessionId}` },
      ],
      listCodexOpenFiles: () => [
        {
          pid: 7010,
          command: "codex",
          path: `/Users/alice/.codex/sessions/2026/12/24/rollout-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(manualInShell.state, "external_occupied");
  assert.equal(manualInShell.holders.length, 1);
  assert.equal(manualInShell.holders[0]?.kind, "external_cli");
  assert.equal(manualInShell.holders[0]?.pid, 7010);

  // If a running managed PTY is already bound to a DIFFERENT nativeSessionId, a nested child
  // holding `sessionId` MUST NOT be attributed to that PTY as managed_here; treat as external!
  const otherBoundCodexPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_codex_other_session",
    pid: 8000,
    state: "running",
    metadata: { engine: "codex", nativeSessionId: "019b0000-1111-2222-3333-444444444444" },
  };
  const nestedDifferentSession = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [otherBoundCodexPty],
    deps: {
      isAlive: (pid) => pid === 8000 || pid === 8010,
      listProcesses: () => [
        { pid: 8000, ppid: 500, command: "/opt/homebrew/bin/codex resume 019b0000-1111-2222-3333-444444444444" },
        { pid: 8010, ppid: 8000, command: `/opt/homebrew/bin/codex resume ${sessionId}` },
      ],
      listCodexOpenFiles: () => [
        {
          pid: 8010,
          command: "codex",
          path: `/Users/alice/.codex/sessions/2026/12/24/rollout-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(nestedDifferentSession.state, "external_occupied");
  assert.equal(nestedDifferentSession.holders.length, 1);
  assert.equal(nestedDifferentSession.holders[0]?.kind, "external_cli");
  assert.equal(nestedDifferentSession.holders[0]?.pid, 8010);
});

test("win32 cmd.exe shim unwrapping and claude.exe argv detection handle external occupancy and managed descendants", async () => {
  const codexId = "019b1234-5678-7abc-def0-1234567890ab";
  const claudeId = "win-claude-sess-42";

  // Positive cmd.exe / .exe / node.exe Windows command lines
  const positiveCases: Array<[string, string, string]> = [
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd" resume ${codexId}`, codexId],
    ["codex", `C:\\Windows\\System32\\cmd.exe /d /s /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId}`, codexId],
    ["codex", `cmd /q /k C:\\Users\\Alice\\codex.cmd resume ${codexId}`, codexId],
    ["codex", `cmd.exe /d /s /c "codex.cmd resume ${codexId}"`, codexId],
    ["codex", `cmd.exe /d /s /c ""C:\\Program Files\\npm\\codex.cmd" resume ${codexId}"`, codexId],
    [
      "codex",
      `cmd.exe /c "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" resume ${codexId}`,
      codexId,
    ],
    ["claude", `claude.exe --resume ${claudeId}`, claudeId],
    ["claude", `"C:\\Users\\Alice\\.local\\bin\\claude.exe" --resume=${claudeId}`, claudeId],
  ];

  for (const [engine, command, sessionId] of positiveCases) {
    assert.equal(
      matchesExternalCliCommand(engine, command, sessionId),
      true,
      `Expected win32 match for (${engine}, ${command})`,
    );
  }

  // Negative cases: shell chaining/redirection metacharacters and non-CLI cmd invocations must be rejected
  const rejectedCases: Array<[string, string, string]> = [
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId} && echo done`, codexId],
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId} & whoami`, codexId],
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId} | findstr ok`, codexId],
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId} ; echo hi`, codexId],
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId} > out.txt`, codexId],
    ["codex", `cmd.exe /c "C:\\Users\\Alice\\codex.cmd" resume ${codexId} < in.txt`, codexId],
    ["codex", `cmd.exe /d /s /c "codex.cmd resume ${codexId} && echo done"`, codexId],
    ["codex", `cmd.exe /c echo codex resume ${codexId}`, codexId],
    ["codex", `cmd.exe`, codexId],
    ["codex", `cmd.exe /c`, codexId],
  ];

  for (const [engine, command, sessionId] of rejectedCases) {
    assert.equal(
      matchesExternalCliCommand(engine, command, sessionId),
      false,
      `Expected win32 rejection for (${engine}, ${command})`,
    );
  }

  // External occupancy via cmd.exe shim and claude.exe
  const extCodex = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: codexId,
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: (pid) => pid === 4100,
      listCodexOpenFiles: () => [],
      listProcesses: () => [
        {
          pid: 4100,
          ppid: 1200,
          command: `cmd.exe /c "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd" resume ${codexId}`,
        },
      ],
    },
  });
  assert.equal(extCodex.state, "external_occupied");
  assert.equal(extCodex.holders.length, 1);
  assert.equal(extCodex.holders[0]?.kind, "external_cli");
  assert.equal(extCodex.holders[0]?.pid, 4100);
  assert.equal(extCodex.holders[0]?.source, "process_argv");

  const extClaude = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: claudeId,
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: (pid) => pid === 4200,
      loadClaudeSessions: () => [],
      listProcesses: () => [
        { pid: 4200, ppid: 1200, command: `claude.exe --resume ${claudeId}` },
      ],
    },
  });
  assert.equal(extClaude.state, "external_occupied");
  assert.equal(extClaude.holders.length, 1);
  assert.equal(extClaude.holders[0]?.kind, "external_cli");
  assert.equal(extClaude.holders[0]?.pid, 4200);

  // Managed descendant attribution on win32:
  // PTY root 3000 (powershell.exe) -> 3010 (cmd.exe /c codex.cmd) -> 3020 (codex.exe)
  const managedWinPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_win_codex_1",
    pid: 3000,
    state: "running",
    metadata: { engine: "codex" },
  };
  const managedWinReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: codexId,
    managedPtys: [managedWinPty],
    deps: {
      platform: "win32",
      isAlive: (pid) => pid === 3000 || pid === 3010 || pid === 3020,
      listCodexOpenFiles: () => [],
      listProcesses: () => [
        { pid: 3000, ppid: 800, command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" },
        {
          pid: 3010,
          ppid: 3000,
          command: `cmd.exe /c "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd" resume ${codexId}`,
        },
        { pid: 3020, ppid: 3010, command: `C:\\Users\\Alice\\bin\\codex.exe resume ${codexId}` },
      ],
    },
  });
  assert.equal(managedWinReport.state, "managed_here");
  assert.equal(managedWinReport.holders.length, 1);
  assert.equal(managedWinReport.holders[0]?.kind, "managed_pty");
  assert.equal(managedWinReport.holders[0]?.ptyId, "pty_win_codex_1");
  assert.equal(managedWinReport.holders[0]?.source, "managed_pty_descendant");
});

test("win32 Codex rollout path matching is case-insensitive and classifies ChatGPT.exe vs CLI holders accurately", async () => {
  const sessionId = "019b8888-aaaa-7bbb-cccc-1234567890ab";

  // Case-insensitive /.codex/ segment and Windows drive/case-mismatched custom codexHomeDir
  const lsofWindowsSample = [
    "p9101",
    "cChatGPT.exe",
    "f10",
    `nC:\\Users\\Alice\\.CODEX\\sessions\\2026\\12\\28\\rollout-2026-12-28-${sessionId}.jsonl`,
    "f11",
    // Duplicate path differing only in drive/folder casing should deduplicate for same PID
    `nc:\\users\\alice\\.codex\\sessions\\2026\\12\\28\\rollout-2026-12-28-${sessionId}.jsonl`,
    "p9102",
    "ccodex.exe",
    "f12",
    `nc:/users/alice/custom-codex/sessions/2026/12/28/rollout-2026-12-28-${sessionId.toUpperCase()}.JSONL`,
  ].join("\n");

  const defaultHolders = parseLsofCodexRolloutHolders(lsofWindowsSample, sessionId);
  assert.equal(defaultHolders.length, 1);
  assert.equal(defaultHolders[0]?.pid, 9101);

  const customHolders = parseLsofCodexRolloutHolders(
    lsofWindowsSample,
    sessionId,
    "C:\\Users\\Alice\\Custom-Codex",
  );
  assert.equal(customHolders.length, 2);
  assert.equal(customHolders[1]?.pid, 9102);

  // Holder classification: ChatGPT / ChatGPT.exe -> external_app; codex.exe / codex.cmd / node.exe ... codex.js -> external_cli
  const appHolder = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: (pid) => pid === 9201,
      listProcesses: () => [
        { pid: 9201, ppid: 500, command: "C:\\Program Files\\OpenAI\\ChatGPT\\ChatGPT.exe" },
      ],
      listCodexOpenFiles: () => [
        {
          pid: 9201,
          command: "ChatGPT.exe",
          path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-${sessionId}.jsonl`,
        },
      ],
    },
  });
  assert.equal(appHolder.state, "external_occupied");
  assert.equal(appHolder.holders[0]?.kind, "external_app");

  for (const [idx, cliCase] of [
    { command: "codex.exe", full: `C:\\Users\\Alice\\bin\\codex.exe resume ${sessionId}` },
    { command: "codex", full: `cmd.exe /c "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd" resume ${sessionId}` },
    {
      command: "node.exe",
      full: `C:\\Program Files\\nodejs\\node.exe C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js resume ${sessionId}`,
    },
  ].entries()) {
    const pid = 9300 + idx;
    const cliReport = await probeSessionOccupancy({
      engine: "codex",
      nativeSessionId: sessionId,
      managedPtys: [],
      deps: {
        platform: "win32",
        isAlive: (p) => p === pid,
        listProcesses: () => [{ pid, ppid: 500, command: cliCase.full }],
        listCodexOpenFiles: () => [
          {
            pid,
            command: cliCase.command,
            path: `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-${sessionId}.jsonl`,
          },
        ],
      },
    });
    assert.equal(cliReport.state, "external_occupied");
    assert.equal(cliReport.holders[0]?.kind, "external_cli");
  }
});

test("win32 probe wiring uses Win32 probes, short-circuits on zero rollouts, and emits fail-closed notes without legacy unavailable note", async () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "occ-win32-probe-")));
  const sessionId = "019b7777-1111-7222-8333-abcdef123456";
  try {
    const dayDir = path.join(dir, "sessions", "2026", "12", "28");
    mkdirSync(dayDir, { recursive: true });

    // 1. No rollout file on disk: process probe succeeds, open-file probe short-circuits (0 open-file spawns)
    let openFileProbeCalls = 0;
    let processProbeCalls = 0;
    const noRolloutReport = await probeSessionOccupancy({
      engine: "codex",
      nativeSessionId: sessionId,
      managedPtys: [],
      deps: {
        platform: "win32",
        codexHomeDir: dir,
        isAlive: () => true,
        win32Exec: (_file, _args, opts) => {
          if (opts.input !== undefined) {
            openFileProbeCalls += 1;
            return { status: 0, stdout: JSON.stringify({ ok: true, entries: [] }) };
          }
          processProbeCalls += 1;
          return {
            status: 0,
            stdout: JSON.stringify([
              { pid: 100, ppid: 4, name: "explorer.exe", command: "C:\\Windows\\explorer.exe" },
            ]),
          };
        },
      },
    });
    assert.equal(noRolloutReport.state, "idle_static");
    assert.equal(processProbeCalls, 1);
    assert.equal(openFileProbeCalls, 0);
    assert.equal(noRolloutReport.notes, undefined);

    // 2. Create rollout file on disk and verify both Win32 probes succeed end-to-end
    const rolloutPath = path.join(dayDir, `rollout-2026-12-28T10-00-00-${sessionId}.jsonl`);
    writeFileSync(rolloutPath, "{}\n", "utf8");

    let capturedOpenFilePaths: string[] = [];
    const okWin32Report = await probeSessionOccupancy({
      engine: "codex",
      nativeSessionId: sessionId,
      managedPtys: [],
      deps: {
        platform: "win32",
        codexHomeDir: dir,
        isAlive: (pid) => pid === 7777,
        win32Exec: (_file, _args, opts) => {
          if (opts.input !== undefined) {
            capturedOpenFilePaths = JSON.parse(opts.input) as string[];
            return {
              status: 0,
              stdout: JSON.stringify({
                ok: true,
                entries: [{ pid: 7777, command: "ChatGPT", path: capturedOpenFilePaths[0] }],
              }),
            };
          }
          return {
            status: 0,
            stdout: JSON.stringify([
              { pid: 7777, ppid: 500, name: "ChatGPT.exe", command: "C:\\Program Files\\ChatGPT\\ChatGPT.exe" },
            ]),
          };
        },
      },
    });
    assert.equal(capturedOpenFilePaths.length, 1);
    assert.equal(okWin32Report.state, "external_occupied");
    assert.equal(okWin32Report.holders.length, 1);
    assert.equal(okWin32Report.holders[0]?.kind, "external_app");
    assert.equal(okWin32Report.holders[0]?.pid, 7777);
    assert.equal(okWin32Report.notes, undefined);

    // 3. Fail-closed notes when both Win32 probes fail; never emit posix_process_probes_unavailable_on_win32
    const failedBoth = await probeSessionOccupancy({
      engine: "codex",
      nativeSessionId: sessionId,
      managedPtys: [],
      deps: {
        platform: "win32",
        codexHomeDir: dir,
        isAlive: () => false,
        win32Exec: () => ({ status: 1, stdout: "", error: new Error("ETIMEDOUT") }),
      },
    });
    assert.equal(failedBoth.state, "idle_static");
    assert.ok(failedBoth.notes?.includes("win32_process_probe_failed"));
    assert.ok(failedBoth.notes?.includes("win32_open_file_probe_failed"));
    assert.ok(!failedBoth.notes?.includes("posix_process_probes_unavailable_on_win32"));
    assert.ok(!failedBoth.notes?.includes("ps_probe_failed"));
    assert.ok(!failedBoth.notes?.includes("lsof_probe_failed"));
    assert.equal(hasOccupancyProbeFailure(failedBoth.notes), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("win32 Restart Manager whitelist ignores non-Codex background readers and prevents false external_occupied / dual_conflict", async () => {
  const sessionId = "019b7777-2222-7333-8444-abcdef123456";
  const rolloutPath = `C:\\Users\\Alice\\.codex\\sessions\\2026\\12\\28\\rollout-${sessionId}.jsonl`;
  const nonCodexProcesses: ProcessCommandEntry[] = [
    { pid: 7101, ppid: 500, name: "Nexting.exe", command: "C:\\Users\\Alice\\AppData\\Local\\Programs\\Nexting\\Nexting.exe" },
    { pid: 7102, ppid: 500, name: "Code.exe", command: "C:\\Program Files\\Microsoft VS Code\\Code.exe" },
    { pid: 7103, ppid: 500, name: "SearchProtocolHost.exe", command: "C:\\Windows\\System32\\SearchProtocolHost.exe" },
    { pid: 7104, ppid: 500, name: "node.exe", command: `"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\clients\\cc-bridge\\dist\\cli.js"` },
    { pid: 7105, ppid: 500, name: "node.exe", command: `"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\clients\\cc-bridge\\dist\\codex-app-link.js"` },
    { pid: 7106, ppid: 500, name: "node.exe", command: `"C:\\Program Files\\nodejs\\node.exe" -e "require('fs').openSync('${rolloutPath}', 'r')"` },
    { pid: 7107, ppid: 500, name: "notepad.exe", command: "C:\\Windows\\System32\\notepad.exe" },
  ];
  const nonCodexHolders = [
    { pid: 7101, command: "Nexting", path: rolloutPath },
    { pid: 7102, command: "Code", path: rolloutPath },
    { pid: 7103, command: "SearchProtocolHost", path: rolloutPath },
    { pid: 7104, command: "node", path: rolloutPath },
    { pid: 7105, command: "node", path: rolloutPath },
    { pid: 7106, command: "node", path: rolloutPath },
    { pid: 7107, command: "notepad", path: rolloutPath },
  ];

  // With no managed PTY and only non-Codex readers holding the file -> stays idle_static!
  const idleReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: () => true,
      listProcesses: () => nonCodexProcesses,
      listCodexOpenFiles: () => nonCodexHolders,
    },
  });
  assert.equal(idleReport.state, "idle_static");
  assert.deepEqual(idleReport.holders, []);
  assert.equal(idleReport.notes, undefined);

  // With a running managed PTY + non-Codex readers -> stays managed_here (NOT false dual_conflict)!
  const managedPty: ManagedPtySnapshotForOccupancy = {
    ptyId: "pty_win_managed",
    pid: 6000,
    state: "running",
    metadata: { engine: "codex", nativeSessionId: sessionId },
  };
  const managedReport = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [managedPty],
    deps: {
      platform: "win32",
      isAlive: () => true,
      listProcesses: () => nonCodexProcesses,
      listCodexOpenFiles: () => nonCodexHolders,
    },
  });
  assert.equal(managedReport.state, "managed_here");
  assert.equal(managedReport.holders.length, 1);
  assert.equal(managedReport.holders[0]?.ptyId, "pty_win_managed");
});

test("win32 elevated target engine process with hidden CommandLine emits win32_elevated_target_cmdline_hidden instead of silent idle_static", async () => {
  const sessionId = "019b7777-3333-7444-8555-abcdef123456";

  // Elevated codex.exe (CommandLine === null -> commandLineHidden: true) emits fail-closed note
  const elevatedCodex = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: () => true,
      listCodexOpenFiles: () => [],
      listProcesses: () => [
        { pid: 4, ppid: 0, name: "System", command: "System", commandLineHidden: true },
        { pid: 880, ppid: 4, name: "svchost.exe", command: "svchost.exe", commandLineHidden: true },
        { pid: 9501, ppid: 1200, name: "codex.exe", command: "codex.exe", commandLineHidden: true },
      ],
    },
  });
  assert.equal(elevatedCodex.state, "idle_static");
  assert.deepEqual(elevatedCodex.notes, ["win32_elevated_target_cmdline_hidden"]);
  assert.equal(hasOccupancyProbeFailure(elevatedCodex.notes), true);

  // Elevated claude.exe emits fail-closed note when querying claude, but NOT when querying codex
  const elevatedClaudeForClaude = await probeSessionOccupancy({
    engine: "claude",
    nativeSessionId: "cl-elev-1",
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: () => true,
      loadClaudeSessions: () => [],
      listProcesses: () => [
        { pid: 9502, ppid: 1200, name: "claude.exe", command: "claude.exe", commandLineHidden: true },
      ],
    },
  });
  assert.deepEqual(elevatedClaudeForClaude.notes, ["win32_elevated_target_cmdline_hidden"]);

  // Unrelated elevated Windows system processes (System, svchost.exe, explorer.exe, node.exe) do NOT trigger note
  const unrelatedElevated = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "win32",
      isAlive: () => true,
      listCodexOpenFiles: () => [],
      listProcesses: () => [
        { pid: 4, ppid: 0, name: "System", command: "System", commandLineHidden: true },
        { pid: 880, ppid: 4, name: "svchost.exe", command: "svchost.exe", commandLineHidden: true },
        { pid: 900, ppid: 4, name: "explorer.exe", command: "explorer.exe", commandLineHidden: true },
        { pid: 950, ppid: 4, name: "node.exe", command: "node.exe", commandLineHidden: true },
      ],
    },
  });
  assert.equal(unrelatedElevated.state, "idle_static");
  assert.equal(unrelatedElevated.notes, undefined);
  assert.equal(hasOccupancyProbeFailure(unrelatedElevated.notes), false);
});

test("isCodexCliManagedDaemonCommand strictly distinguishes shared CLI daemon from Desktop app-server and direct CLI", () => {
  assert.equal(
    isCodexCliManagedDaemonCommand(
      "/Users/alice/.codex/packages/app-server-daemon/releases/0.180.0-aarch64-apple-darwin/bin/codex app-server --listen unix:// --analytics-default-enabled --managed-daemon",
    ),
    true,
  );
  assert.equal(
    isCodexCliManagedDaemonCommand(
      "/Applications/ChatGPT.app/Contents/Resources/codex app-server --analytics-default-enabled",
    ),
    false,
  );
  assert.equal(
    isCodexCliManagedDaemonCommand(
      "/Applications/ChatGPT.app/Contents/Resources/codex app-server --managed-daemon",
    ),
    false,
  );
  assert.equal(
    isCodexCliManagedDaemonCommand(
      "/Applications/Codex.app/Contents/Resources/codex app-server --managed-daemon",
    ),
    false,
  );
  assert.equal(
    isCodexCliManagedDaemonCommand("/opt/homebrew/bin/codex resume 01a2c091-fa9d-7cc1-b34b-476b461abb55"),
    false,
  );
  assert.equal(
    isCodexCliManagedDaemonCommand("/Users/Alice Smith/bin/codex app-server --managed-daemon"),
    true,
  );
  assert.equal(isCodexCliManagedDaemonCommand("codex exec app-server --managed-daemon"), false);
  assert.equal(isCodexCliManagedDaemonCommand("/tmp/app-server/bin/codex --managed-daemon"), false);
  assert.equal(isCodexCliManagedDaemonCommand("codex app-server -- --managed-daemon"), false);
  assert.equal(isCodexCliManagedDaemonCommand("codex"), false);
  assert.equal(isCodexCliManagedDaemonCommand(undefined), false);
});

test("probeCodexManagedDaemonThreadStatus speaks read-only RFC 6455 WS over Unix socket and fails closed", async () => {
  assert.equal(classifyCodexThreadReadResponse({ result: { thread: { status: { type: "idle" } } } }), "idle");
  assert.equal(classifyCodexThreadReadResponse({ result: { thread: { status: { type: "notLoaded" } } } }), "notLoaded");
  assert.equal(classifyCodexThreadReadResponse({ result: { thread: { status: { type: "active" } } } }), "active");
  assert.equal(classifyCodexThreadReadResponse({ error: { message: "thread not loaded: abc" } }), "notLoaded");
  assert.equal(classifyCodexThreadReadResponse({ error: { message: "internal failure" } }), "unknown");

  if (process.platform === "win32") return;

  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "cx-ws-probe-")));
  const sockPath = path.join(dir, "control.sock");
  let nextReply: (threadId: string) => unknown = () => ({});
  let rejectInit = false;
  let badHandshake = false;
  const receivedMethods: string[] = [];

  function encodeServerTextFrame(text: string): Buffer {
    const payload = Buffer.from(text, "utf8");
    if (payload.length < 126) {
      return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    }
    const header = Buffer.allocUnsafe(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }

  const server = net.createServer((socket) => {
    let upgraded = false;
    let buf: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end === -1) return;
        const headers = buf.subarray(0, end).toString("latin1");
        buf = buf.subarray(end + 4);
        const keyMatch = /Sec-WebSocket-Key:\s*(\S+)/i.exec(headers);
        const accept = createHash("sha1")
          .update(`${keyMatch?.[1] ?? ""}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${badHandshake ? "invalid" : accept}\r\n\r\n`,
        );
        upgraded = true;
      }
      while (buf.length >= 6) {
        const lenByte = buf[1]! & 0x7f;
        let offset = 2;
        let payloadLen = lenByte;
        if (lenByte === 126) {
          if (buf.length < 8) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        }
        if (buf.length < offset + 4 + payloadLen) return;
        const mask = buf.subarray(offset, offset + 4);
        const raw = buf.subarray(offset + 4, offset + 4 + payloadLen);
        const decoded = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) decoded[i] = raw[i]! ^ mask[i & 3]!;
        buf = buf.subarray(offset + 4 + payloadLen);
        const req = JSON.parse(decoded.toString("utf8")) as { id: number; method: string; params?: { threadId?: string } };
        receivedMethods.push(req.method);
        if (req.method === "initialize") {
          const reply = rejectInit ? { error: { message: "unavailable" } } : { result: { codexHome: dir } };
          socket.write(encodeServerTextFrame(JSON.stringify({ id: req.id, ...reply })));
        } else if (req.method === "thread/read") {
          socket.write(encodeServerTextFrame(JSON.stringify({ id: req.id, ...(nextReply(req.params?.threadId ?? "") as object) })));
        }
      }
    });
  });

  try {
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));

    nextReply = (id) => ({ result: { thread: { id, status: { type: "idle" } } } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-1", { socketPath: sockPath }), "idle");

    nextReply = (id) => ({ result: { thread: { id, status: { type: "active" } } } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-2", { socketPath: sockPath }), "active");

    nextReply = () => ({ error: { message: "thread not loaded: tid-3" } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-3", { socketPath: sockPath }), "notLoaded");

    nextReply = () => ({ result: { thread: { id: "wrong", status: { type: "idle" } } } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-4", { socketPath: sockPath }), "unknown");
    nextReply = () => ({ error: { message: "configuration file does not exist" } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-5", { socketPath: sockPath }), "unknown");
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-6", { socketPath: "bad\0path" }), "unknown");

    nextReply = (id) => ({ result: { thread: { id, status: { type: "systemError" } } } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-7", { socketPath: sockPath }), "unknown");
    const before = receivedMethods.length;
    rejectInit = true;
    nextReply = (id) => ({ result: { thread: { id, status: { type: "idle" } } } });
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-8", { socketPath: sockPath }), "unknown");
    assert.deepEqual(receivedMethods.slice(before), ["initialize"]);
    rejectInit = false;
    badHandshake = true;
    assert.equal(await probeCodexManagedDaemonThreadStatus("tid-9", { socketPath: sockPath }), "unknown");
    assert.equal(receivedMethods.length, before + 1);

    assert.ok(receivedMethods.every((m) => m === "initialize" || m === "thread/read"));

    assert.equal(
      await probeCodexManagedDaemonThreadStatus("tid-4", { socketPath: path.join(dir, "missing.sock") }),
      "unknown",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("probeSessionOccupancy ignores idle CLI --managed-daemon cache and own active turn, while blocking external active/unknown and Desktop app", async () => {
  const sessionId = "01a2c0b3-d0cc-7290-9296-b01059ebb525";
  const rollout = `/Users/alice/.codex/sessions/2026/12/28/rollout-2026-12-28T23-28-59-${sessionId}.jsonl`;
  const cliDaemonCmd =
    "/Users/alice/.codex/packages/app-server-daemon/releases/0.180.0-aarch64-apple-darwin/bin/codex app-server --listen unix:// --analytics-default-enabled --managed-daemon";
  const desktopAppCmd =
    "/Applications/ChatGPT.app/Contents/Resources/codex app-server --analytics-default-enabled";

  const idleAfterExit = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "darwin",
      isAlive: () => true,
      listProcesses: () => [{ pid: 15630, ppid: 1, command: cliDaemonCmd }],
      listCodexOpenFiles: () => [{ pid: 15630, command: "codex", path: rollout }],
      probeCodexDaemonThread: () => "idle",
    },
  });
  assert.equal(idleAfterExit.state, "idle_static");
  assert.deepEqual(idleAfterExit.holders, []);

  const activeOurs = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [
      {
        ptyId: "pty_ours",
        pid: 39642,
        state: "running",
        metadata: { engine: "codex", nativeSessionId: sessionId },
      },
    ],
    deps: {
      platform: "darwin",
      isAlive: () => true,
      listProcesses: () => [
        { pid: 15630, ppid: 1, command: cliDaemonCmd },
        { pid: 39642, ppid: 1, command: "/opt/homebrew/bin/codex resume " + sessionId },
      ],
      listCodexOpenFiles: () => [{ pid: 15630, command: "codex", path: rollout }],
      probeCodexDaemonThread: () => "active",
    },
  });
  assert.equal(activeOurs.state, "managed_here");
  assert.equal(activeOurs.holders.length, 1);
  assert.equal(activeOurs.holders[0]?.ptyId, "pty_ours");

  const activeExternal = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "darwin",
      isAlive: () => true,
      listProcesses: () => [{ pid: 15630, ppid: 1, command: cliDaemonCmd }],
      listCodexOpenFiles: () => [{ pid: 15630, command: "codex", path: rollout }],
      probeCodexDaemonThread: () => "active",
    },
  });
  assert.equal(activeExternal.state, "external_occupied");
  assert.equal(activeExternal.holders[0]?.kind, "external_app");

  const unknownExternal = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "darwin",
      isAlive: () => true,
      listProcesses: () => [{ pid: 15630, ppid: 1, command: cliDaemonCmd }],
      listCodexOpenFiles: () => [{ pid: 15630, command: "codex", path: rollout }],
      probeCodexDaemonThread: () => "unknown",
    },
  });
  assert.equal(unknownExternal.state, "external_occupied");

  let daemonProbeCalls = 0;
  const desktopOccupied = await probeSessionOccupancy({
    engine: "codex",
    nativeSessionId: sessionId,
    managedPtys: [],
    deps: {
      platform: "darwin",
      isAlive: () => true,
      listProcesses: () => [{ pid: 40001, ppid: 1, command: desktopAppCmd }],
      listCodexOpenFiles: () => [{ pid: 40001, command: "codex", path: rollout }],
      probeCodexDaemonThread: () => {
        daemonProbeCalls += 1;
        return "idle";
      },
    },
  });
  assert.equal(desktopOccupied.state, "external_occupied");
  assert.equal(daemonProbeCalls, 0);
});
