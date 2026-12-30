import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import {
  ForegroundStatusGuard,
  isProcessGroupAlive,
  isShellProcessName,
  parsePosixPsTable,
  resolveForegroundPgid,
  resolveWin32ForegroundChild,
  snapshotPosixProcesses,
  snapshotProcesses,
  type ProcessEntry,
} from "../src/foreground-tracker.js";

function makeTable(entries: ProcessEntry[]): Map<number, ProcessEntry> {
  return new Map(entries.map((entry) => [entry.pid, entry]));
}

test("parsePosixPsTable parses realistic macOS and Linux ps output including multi-word lstart and negative tpgid", () => {
  const stdout = [
    "  PID  PPID  PGID TPGID STARTED",
    "    1     0     1    0 Tue Dec 22 10:21:06 2026    ",
    "  412     1   412   -1 Mon Jan  5 08:02:03 2026",
    " 3438  3436  3438 9156 Tue Dec 22 11:10:21 2026    ",
    " 9156  3438  9156 9156 Tue Dec 22 15:30:01 2026\r",
    " 9200  9156  9200 9200",
    "",
    "malformed line that should be skipped",
    "    0     0     0    0 Tue Dec 22 10:00:00 2026",
  ].join("\n");

  const table = parsePosixPsTable(stdout);
  assert.equal(table.size, 5);

  assert.deepEqual(table.get(1), {
    pid: 1,
    ppid: 0,
    pgid: 1,
    tpgid: 0,
    start: "Tue Dec 22 10:21:06 2026",
  });
  assert.deepEqual(table.get(412), {
    pid: 412,
    ppid: 1,
    pgid: 412,
    tpgid: -1,
    start: "Mon Jan  5 08:02:03 2026",
  });
  assert.deepEqual(table.get(3438), {
    pid: 3438,
    ppid: 3436,
    pgid: 3438,
    tpgid: 9156,
    start: "Tue Dec 22 11:10:21 2026",
  });
  assert.deepEqual(table.get(9156), {
    pid: 9156,
    ppid: 3438,
    pgid: 9156,
    tpgid: 9156,
    start: "Tue Dec 22 15:30:01 2026",
  });
  assert.deepEqual(table.get(9200), {
    pid: 9200,
    ppid: 9156,
    pgid: 9200,
    tpgid: 9200,
  });
  assert.equal(table.has(0), false);
});

test("resolveForegroundPgid returns root tpgid or falls back to a live descendant's positive tpgid", () => {
  const directTable = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: 250 },
    { pid: 250, ppid: 100, pgid: 250, tpgid: 250 },
  ]);
  assert.equal(resolveForegroundPgid(100, directTable), 250);

  // Wrapper root without controlling TTY (tpgid=0/-1) falls back to descendant's tpgid.
  const wrapperTable = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: -1 },
    { pid: 101, ppid: 100, pgid: 101, tpgid: 0 },
    { pid: 102, ppid: 101, pgid: 102, tpgid: 350 },
    { pid: 350, ppid: 102, pgid: 350, tpgid: 350 },
  ]);
  assert.equal(resolveForegroundPgid(100, wrapperTable), 350);

  // Cyclic ppid entries must not loop infinitely.
  const cyclicTable = makeTable([
    { pid: 100, ppid: 200, pgid: 100, tpgid: 0 },
    { pid: 200, ppid: 100, pgid: 200, tpgid: -1 },
  ]);
  assert.equal(resolveForegroundPgid(100, cyclicTable), null);
  assert.equal(resolveForegroundPgid(0, directTable), null);
});

test("ForegroundStatusGuard clears child-reported working/blocked/idle OSC 7501 status when child pgid dies", async () => {
  const table = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: 200, start: "Tue Dec 22 15:00:00 2026" },
    { pid: 200, ppid: 100, pgid: 200, tpgid: 200, start: "Tue Dec 22 15:01:00 2026" },
    { pid: 300, ppid: 1, pgid: 300, tpgid: 400, start: "Tue Dec 22 15:00:00 2026" },
    { pid: 400, ppid: 300, pgid: 400, tpgid: 400, start: "Tue Dec 22 15:02:00 2026" },
    { pid: 500, ppid: 1, pgid: 500, tpgid: 600, start: "Tue Dec 22 15:00:00 2026" },
    { pid: 600, ppid: 500, pgid: 600, tpgid: 600, start: "Tue Dec 22 15:03:00 2026" },
  ]);
  const aliveGroups = new Set<number>([100, 200, 300, 400, 500, 600]);

  const guard = new ForegroundStatusGuard({
    snapshotProcesses: () => table,
    isGroupAlive: (pgid) => aliveGroups.has(pgid),
    now: () => 1_700_000_000_000,
  });

  await guard.recordOscStatusReporter("pty-work", 100, "working");
  await guard.recordOscStatusReporter("pty-block", 300, "blocked");
  await guard.recordOscStatusReporter("pty-idle", 500, "idle");

  const running = new Set(["pty-work", "pty-block", "pty-idle"]);

  // While all child process groups are alive, nothing is stale.
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // Child pgids 200 (working) and 400 (blocked) exit via Ctrl+C/crash without state=clear.
  aliveGroups.delete(200);
  aliveGroups.delete(400);

  const firstSweep = await guard.sweep(running);
  assert.deepEqual(firstSweep.staleOscStatusPtyIds.sort(), ["pty-block", "pty-work"]);
  assert.deepEqual(firstSweep.staleResumeSpecs, []);

  // Subsequent sweep must not re-report already cleared PTYs.
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // Child-reported idle (pgid 600) also clears once its pgid exits.
  aliveGroups.delete(600);
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: ["pty-idle"],
    staleResumeSpecs: [],
  });
});

test("ForegroundStatusGuard preserves done and error OSC 7501 status across child process exit (rev 0.4)", async () => {
  const table = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: 200 },
    { pid: 200, ppid: 100, pgid: 200, tpgid: 200 },
    { pid: 300, ppid: 1, pgid: 300, tpgid: 400 },
    { pid: 400, ppid: 300, pgid: 400, tpgid: 400 },
    { pid: 500, ppid: 1, pgid: 500, tpgid: 600 },
    { pid: 600, ppid: 500, pgid: 600, tpgid: 600 },
  ]);
  const aliveGroups = new Set<number>([100, 200, 300, 400, 500, 600]);

  const guard = new ForegroundStatusGuard({
    snapshotProcesses: () => table,
    isGroupAlive: (pgid) => aliveGroups.has(pgid),
  });

  // Direct done & error reports, plus a working -> done transition before exit.
  await guard.recordOscStatusReporter("pty-done", 100, "done");
  await guard.recordOscStatusReporter("pty-error", 300, "error");
  await guard.recordOscStatusReporter("pty-transition", 500, "working");
  await guard.recordOscStatusReporter("pty-transition", 500, "done");

  aliveGroups.delete(200);
  aliveGroups.delete(400);
  aliveGroups.delete(600);

  const res = await guard.sweep(new Set(["pty-done", "pty-error", "pty-transition"]));
  assert.deepEqual(res.staleOscStatusPtyIds, []);
  assert.deepEqual(res.staleResumeSpecs, []);
});

test("ForegroundStatusGuard does not auto-clear status reported by the root shell itself (tpgid === rootPtyPid)", async () => {
  let table = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: 100 },
    { pid: 300, ppid: 1, pgid: 300, tpgid: 400 },
    { pid: 400, ppid: 300, pgid: 400, tpgid: 400 },
  ]);
  const aliveGroups = new Set<number>([100, 300, 400]);

  const guard = new ForegroundStatusGuard({
    snapshotProcesses: () => table,
    isGroupAlive: (pgid) => aliveGroups.has(pgid),
  });

  // Base shell itself reports working -> not tracked as a child foreground reporter.
  await guard.recordOscStatusReporter("pty-shell", 100, "working");

  // Child on pty-reverted reports working, then foreground returns to root shell which emits idle.
  await guard.recordOscStatusReporter("pty-reverted", 300, "working");
  table = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: 100 },
    { pid: 300, ppid: 1, pgid: 300, tpgid: 300 },
  ]);
  await guard.recordOscStatusReporter("pty-reverted", 300, "idle");

  // Even if old child pgid 400 is dead and group 100 probe were false, neither shell status is cleared.
  aliveGroups.delete(400);
  aliveGroups.delete(100);

  const res = await guard.sweep(new Set(["pty-shell", "pty-reverted"]));
  assert.deepEqual(res.staleOscStatusPtyIds, []);
});

test("ForegroundStatusGuard detects OSC 7577 owning-PID exit and PID reuse via start timestamp", async () => {
  let table: Map<number, ProcessEntry> | null = makeTable([
    { pid: 700, ppid: 100, pgid: 700, tpgid: 700, start: "Tue Dec 22 15:30:01 2026" },
    { pid: 800, ppid: 100, pgid: 800, tpgid: 800, start: "Tue Dec 22 15:31:00 2026" },
    { pid: 900, ppid: 100, pgid: 900, tpgid: 900, start: "Tue Dec 22 15:32:00 2026" },
  ]);

  const guard = new ForegroundStatusGuard({
    snapshotProcesses: () => table,
    isGroupAlive: () => true,
  });

  await guard.recordResumeOwner("pty-exited-owner", 700);
  await guard.recordResumeOwner("pty-reused-pid", 800);
  await guard.recordResumeOwner("pty-alive-owner", 900);

  const running = new Set(["pty-exited-owner", "pty-reused-pid", "pty-alive-owner"]);

  // All owners alive with matching start timestamps.
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // Process snapshot temporarily unavailable -> stay conservative (do not falsely clear!).
  table = null;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // PID 700 exited; PID 800 was recycled by an unrelated process with a newer lstart; PID 900 still live.
  table = makeTable([
    { pid: 800, ppid: 1, pgid: 800, tpgid: 0, start: "Tue Dec 22 16:05:44 2026" },
    { pid: 900, ppid: 100, pgid: 900, tpgid: 900, start: "Tue Dec 22 15:32:00 2026" },
  ]);

  const res = await guard.sweep(running);
  assert.deepEqual(res.staleOscStatusPtyIds, []);
  assert.deepEqual(
    res.staleResumeSpecs.sort((a, b) => a.ptyId.localeCompare(b.ptyId)),
    [
      { ptyId: "pty-exited-owner", ownerPid: 700 },
      { ptyId: "pty-reused-pid", ownerPid: 800 },
    ],
  );

  // Already-cleared entries are not reported again; PID 900 remains untouched.
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
});

test("ForegroundStatusGuard prunes exited PTYs, handles explicit clears, lazy start latching, and never throws", async () => {
  let table: Map<number, ProcessEntry> | null = makeTable([
    { pid: 100, ppid: 1, pgid: 100, tpgid: 200, start: "Tue Dec 22 15:00:00 2026" },
    { pid: 200, ppid: 100, pgid: 200, tpgid: 200, start: "Tue Dec 22 15:01:00 2026" },
    { pid: 300, ppid: 1, pgid: 300, tpgid: 400, start: "Tue Dec 22 15:00:00 2026" },
    { pid: 400, ppid: 300, pgid: 400, tpgid: 400, start: "Tue Dec 22 15:01:00 2026" },
    { pid: 500, ppid: 1, pgid: 500, tpgid: 600, start: "Tue Dec 22 15:00:00 2026" },
    { pid: 600, ppid: 500, pgid: 600, tpgid: 600, start: "Tue Dec 22 15:01:00 2026" },
  ]);

  let snapshotCalls = 0;
  const guard = new ForegroundStatusGuard({
    snapshotProcesses: () => {
      snapshotCalls += 1;
      return table;
    },
    isGroupAlive: () => false,
  });

  await guard.recordOscStatusReporter("pty-pruned", 100, "working");
  await guard.recordResumeOwner("pty-pruned", 200);
  await guard.recordOscStatusReporter("pty-removed", 300, "blocked");
  await guard.recordResumeOwner("pty-removed", 400);
  await guard.recordOscStatusReporter("pty-cleared", 500, "working");
  await guard.recordResumeOwner("pty-cleared", 600);

  guard.removePty("pty-removed");
  guard.clearOscStatusReporter("pty-cleared");
  guard.clearResumeOwner("pty-cleared");

  const callsBeforeSweep = snapshotCalls;
  // pty-pruned is not in runningPtyIds (pruned); pty-cleared was explicitly cleared.
  const res = await guard.sweep(new Set(["pty-cleared"]));
  assert.deepEqual(res, { staleOscStatusPtyIds: [], staleResumeSpecs: [] });
  // No resume owners remain after pruning/clearing, so sweep avoids spawning ps unnecessarily.
  assert.equal(snapshotCalls, callsBeforeSweep);

  // Lazy start-time latching: recordResumeOwner during transient null snapshot still catches later PID reuse.
  table = null;
  await guard.recordResumeOwner("pty-lazy", 777);
  table = makeTable([
    { pid: 777, ppid: 1, pgid: 777, tpgid: 777, start: "Tue Dec 22 15:10:00 2026" },
  ]);
  assert.deepEqual(await guard.sweep(new Set(["pty-lazy"])), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
  table = makeTable([
    { pid: 777, ppid: 1, pgid: 777, tpgid: 777, start: "Tue Dec 22 16:40:00 2026" },
  ]);
  assert.deepEqual(await guard.sweep(new Set(["pty-lazy"])), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [{ ptyId: "pty-lazy", ownerPid: 777 }],
  });

  // Never-throws guarantee when injected OS probes throw.
  const throwingGuard = new ForegroundStatusGuard({
    snapshotProcesses: () => {
      throw new Error("ps exploded");
    },
    isGroupAlive: () => {
      throw new Error("kill exploded");
    },
  });
  await throwingGuard.recordOscStatusReporter("pty-throw", 100, "working");
  await throwingGuard.recordResumeOwner("pty-throw", 200);
  assert.deepEqual(await throwingGuard.sweep(new Set(["pty-throw"])), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
});

test("Cross-platform helpers: win32 conservative behavior, shell detection, and invalid pgid safety", () => {
  assert.equal(snapshotPosixProcesses("win32"), null);
  assert.equal(isProcessGroupAlive(999_999, "win32"), true);
  assert.equal(isProcessGroupAlive(0, "darwin"), false);
  assert.equal(isProcessGroupAlive(1, "darwin"), false);
  assert.equal(isProcessGroupAlive(-42, "linux"), false);

  for (const shell of [
    "powershell.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "pwsh.exe",
    "cmd.exe",
    "CMD.EXE",
    "/bin/bash",
    "bash.exe",
    "/bin/zsh",
    "/bin/sh",
  ]) {
    assert.equal(isShellProcessName(shell), true, `Expected shell: ${shell}`);
  }
  for (const agent of ["claude.exe", "codex.exe", "node.exe", "git.exe", "rg.exe", "", undefined]) {
    assert.equal(isShellProcessName(agent), false, `Expected non-shell: ${String(agent)}`);
  }
});

test("resolveWin32ForegroundChild distinguishes shell roots from direct agent roots and stops before short-lived tool children", () => {
  // Root shell with only Windows ConPTY helper children -> treated as root-reported (null).
  const infraOnlyTable = makeTable([
    { pid: 1000, ppid: 500, pgid: 1000, tpgid: -1, name: "powershell.exe" },
    { pid: 1004, ppid: 1000, pgid: 1004, tpgid: -1, name: "conhost.exe" },
    { pid: 1008, ppid: 1000, pgid: 1008, tpgid: -1, name: "OpenConsole.exe" },
  ]);
  assert.equal(resolveWin32ForegroundChild(1000, infraOnlyTable), null);

  // P2 #1: Direct agent root PTYs (`claude.exe` / `codex.exe`) MUST NOT lock onto short-lived tool children (`git.exe` / `rg.exe`)!
  const directAgentTable = makeTable([
    { pid: 1000, ppid: 500, pgid: 1000, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 1004, ppid: 1000, pgid: 1004, tpgid: -1, name: "conhost.exe" },
    { pid: 2000, ppid: 1000, pgid: 2000, tpgid: -1, name: "git.exe", start: "2026-12-28T02:01:00.0000000Z" },
    { pid: 2001, ppid: 1000, pgid: 2001, tpgid: -1, name: "rg.exe", start: "2026-12-28T02:01:01.0000000Z" },
    { pid: 3000, ppid: 500, pgid: 3000, tpgid: -1, name: "codex.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 3100, ppid: 3000, pgid: 3100, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:02:00.0000000Z" },
    { pid: 3200, ppid: 3100, pgid: 3200, tpgid: -1, name: "rg.exe", start: "2026-12-28T02:02:01.0000000Z" },
  ]);
  assert.equal(resolveWin32ForegroundChild(1000, directAgentTable), null);
  assert.equal(resolveWin32ForegroundChild(3000, directAgentTable), null);

  // Nested shell chain: powershell.exe -> cmd.exe -> claude.exe -> git.exe (MUST pick claude.exe, NOT git.exe!)
  const nestedTable = makeTable([
    { pid: 1000, ppid: 500, pgid: 1000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 1004, ppid: 1000, pgid: 1004, tpgid: -1, name: "CONHOST.EXE", start: "2026-12-28T02:00:00.1000000Z" },
    { pid: 2000, ppid: 1000, pgid: 2000, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:01:00.0000000Z" },
    { pid: 3000, ppid: 2000, pgid: 3000, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:02:00.0000000Z" },
    { pid: 3004, ppid: 3000, pgid: 3004, tpgid: -1, name: "OpenConsole.exe", start: "2026-12-28T02:02:00.1000000Z" },
    { pid: 4000, ppid: 3000, pgid: 4000, tpgid: -1, name: "git.exe", start: "2026-12-28T02:02:05.0000000Z" },
  ]);
  assert.deepEqual(resolveWin32ForegroundChild(1000, nestedTable), {
    pid: 3000,
    ppid: 2000,
    pgid: 3000,
    tpgid: -1,
    name: "claude.exe",
    start: "2026-12-28T02:02:00.0000000Z",
  });

  // Deterministic tie-breaker at the same max depth: highest PID wins regardless of table order.
  const tieTable = makeTable([
    { pid: 1000, ppid: 500, pgid: 1000, tpgid: -1, name: "pwsh.exe" },
    { pid: 2400, ppid: 1000, pgid: 2400, tpgid: -1, name: "node.exe" },
    { pid: 2100, ppid: 1000, pgid: 2100, tpgid: -1, name: "python.exe" },
  ]);
  assert.equal(resolveWin32ForegroundChild(1000, tieTable)?.pid, 2400);

  // Cycle safety (100 -> 200 -> 100 terminates and picks 200) and invalid root PIDs.
  const cyclicTable = makeTable([
    { pid: 100, ppid: 200, pgid: 100, tpgid: -1, name: "powershell.exe" },
    { pid: 200, ppid: 100, pgid: 200, tpgid: -1, name: "cmd.exe" },
  ]);
  assert.equal(resolveWin32ForegroundChild(100, cyclicTable)?.pid, 200);
  assert.equal(resolveWin32ForegroundChild(0, nestedTable), null);
  assert.equal(resolveWin32ForegroundChild(-5, nestedTable), null);

  // Bounded hop walk: a 20-level nested shell chain stops at the configured hop limit (16).
  const deepEntries: ProcessEntry[] = [
    { pid: 100, ppid: 1, pgid: 100, tpgid: -1, name: "powershell.exe" },
  ];
  for (let i = 1; i <= 20; i++) {
    deepEntries.push({
      pid: 100 + i,
      ppid: 100 + i - 1,
      pgid: 100 + i,
      tpgid: -1,
      name: "cmd.exe",
    });
  }
  assert.equal(resolveWin32ForegroundChild(100, makeTable(deepEntries))?.pid, 116);
});

test("ForegroundStatusGuard on win32 protects direct agent PTYs from premature tool-exit clears and guards stale async snapshots", async () => {
  let table: Map<number, ProcessEntry> = makeTable([
    // Direct agent PTY: codex.exe -> git.exe (short-lived tool)
    { pid: 8000, ppid: 100, pgid: 8000, tpgid: -1, name: "codex.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 8100, ppid: 8000, pgid: 8100, tpgid: -1, name: "git.exe", start: "2026-12-28T02:00:05Z" },
    // Direct agent launched via cmd.exe shim with metadata.engine='codex'
    { pid: 8500, ppid: 100, pgid: 8500, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 8600, ppid: 8500, pgid: 8600, tpgid: -1, name: "rg.exe", start: "2026-12-28T02:00:05Z" },
    // Interactive shell PTY: powershell.exe -> claude.exe -> git.exe
    { pid: 9000, ppid: 100, pgid: 9000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 9100, ppid: 9000, pgid: 9100, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:00:01Z" },
    { pid: 9200, ppid: 9100, pgid: 9200, tpgid: -1, name: "git.exe", start: "2026-12-28T02:00:05Z" },
  ]);

  let snapshotCalls = 0;
  const guard = new ForegroundStatusGuard({
    platform: "win32",
    snapshotProcesses: () => {
      snapshotCalls += 1;
      return table;
    },
  });

  // 1. Direct agent PTY (even without rootMeta): does not track git.exe
  await guard.recordOscStatusReporter("pty-direct", 8000, "working");
  // 2. Direct agent PTY with engine metadata: skips snapshot entirely!
  const callsBeforeMeta = snapshotCalls;
  await guard.recordOscStatusReporter("pty-direct-shim", 8500, "blocked", {
    engine: "codex",
    command: "cmd.exe",
  });
  assert.equal(snapshotCalls, callsBeforeMeta);
  // 3. Interactive shell running claude.exe -> git.exe: tracks claude.exe (9100), NOT git.exe (9200)
  await guard.recordOscStatusReporter("pty-shell-agent", 9000, "working", {
    engine: "shell",
    command: "powershell.exe",
  });

  // All short-lived tools (8100 git.exe, 8600 rg.exe, 9200 git.exe) finish while agents stay running!
  table = makeTable([
    { pid: 8000, ppid: 100, pgid: 8000, tpgid: -1, name: "codex.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 8500, ppid: 100, pgid: 8500, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 9000, ppid: 100, pgid: 9000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 9100, ppid: 9000, pgid: 9100, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:00:01Z" },
  ]);
  const running = new Set(["pty-direct", "pty-direct-shim", "pty-shell-agent"]);
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // Once claude.exe (9100) inside the interactive shell exits, ONLY pty-shell-agent clears!
  table = makeTable([
    { pid: 8000, ppid: 100, pgid: 8000, tpgid: -1, name: "codex.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 8500, ppid: 100, pgid: 8500, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:00:00Z" },
    { pid: 9000, ppid: 100, pgid: 9000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00Z" },
  ]);
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: ["pty-shell-agent"],
    staleResumeSpecs: [],
  });

  // Stale async snapshot race: `working` snapshot in flight when `done` arrives must NOT resurrect `working`!
  let releaseSlowSnapshot!: () => void;
  const slowGate = new Promise<void>((resolve) => {
    releaseSlowSnapshot = resolve;
  });
  let raceTable = makeTable([
    { pid: 9000, ppid: 100, pgid: 9000, tpgid: -1, name: "powershell.exe" },
    { pid: 9100, ppid: 9000, pgid: 9100, tpgid: -1, name: "claude.exe" },
  ]);
  const raceGuard = new ForegroundStatusGuard({
    platform: "win32",
    snapshotProcesses: async () => {
      await slowGate;
      return raceTable;
    },
  });
  const pendingWorking = raceGuard.recordOscStatusReporter("pty-race", 9000, "working");
  await raceGuard.recordOscStatusReporter("pty-race", 9000, "done");
  releaseSlowSnapshot();
  await pendingWorking;
  raceTable = makeTable([{ pid: 9000, ppid: 100, pgid: 9000, tpgid: -1, name: "powershell.exe" }]);
  assert.deepEqual(await raceGuard.sweep(new Set(["pty-race"])), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
});

test("ForegroundStatusGuard on win32 tracks transient OSC 7501 child PID + CreationDate, clears on exit/reuse, preserves done/error, and stays conservative on null snapshot", async () => {
  let table: Map<number, ProcessEntry> | null = makeTable([
    // pty-exit: powershell -> cmd -> claude (will exit)
    { pid: 1000, ppid: 100, pgid: 1000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 1004, ppid: 1000, pgid: 1004, tpgid: -1, name: "conhost.exe", start: "2026-12-28T02:00:00.1000000Z" },
    { pid: 1100, ppid: 1000, pgid: 1100, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:01:00.0000000Z" },
    { pid: 1200, ppid: 1100, pgid: 1200, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:02:00.0000000Z" },
    // pty-reuse: powershell -> codex (PID will be recycled with different CreationDate)
    { pid: 2000, ppid: 100, pgid: 2000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 2200, ppid: 2000, pgid: 2200, tpgid: -1, name: "codex.exe", start: "2026-12-28T02:03:00.0000000Z" },
    // pty-lazy: child initially lacks start timestamp, latches on first sweep, then gets recycled
    { pid: 3000, ppid: 100, pgid: 3000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 3200, ppid: 3000, pgid: 3200, tpgid: -1, name: "pi.exe" },
    // pty-done / pty-error / pty-transition: done & error survive child exit
    { pid: 4000, ppid: 100, pgid: 4000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 4200, ppid: 4000, pgid: 4200, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:04:00.0000000Z" },
    { pid: 5000, ppid: 100, pgid: 5000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 5200, ppid: 5000, pgid: 5200, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:04:00.0000000Z" },
    { pid: 6000, ppid: 100, pgid: 6000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 6200, ppid: 6000, pgid: 6200, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:04:00.0000000Z" },
    // pty-root-only: only conhost.exe beneath root shell -> not tracked for auto-clear
    { pid: 7000, ppid: 100, pgid: 7000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 7004, ppid: 7000, pgid: 7004, tpgid: -1, name: "conhost.exe", start: "2026-12-28T02:00:00.1000000Z" },
  ]);

  let snapshotCalls = 0;
  const guard = new ForegroundStatusGuard({
    platform: "win32",
    snapshotProcesses: () => {
      snapshotCalls += 1;
      return table;
    },
    now: () => 1_700_000_000_000,
  });

  await guard.recordOscStatusReporter("pty-exit", 1000, "working");
  await guard.recordOscStatusReporter("pty-reuse", 2000, "working");
  await guard.recordOscStatusReporter("pty-lazy", 3000, "blocked");
  await guard.recordOscStatusReporter("pty-done", 4000, "done");
  await guard.recordOscStatusReporter("pty-error", 5000, "error");
  await guard.recordOscStatusReporter("pty-transition", 6000, "working");
  await guard.recordOscStatusReporter("pty-transition", 6000, "done");
  await guard.recordOscStatusReporter("pty-root-only", 7000, "working");

  const running = new Set([
    "pty-exit",
    "pty-reuse",
    "pty-lazy",
    "pty-done",
    "pty-error",
    "pty-transition",
    "pty-root-only",
  ]);

  // All tracked children alive; also latch start for pid 3200 during this sweep.
  table = makeTable([
    ...table.values(),
    { pid: 3200, ppid: 3000, pgid: 3200, tpgid: -1, name: "pi.exe", start: "2026-12-28T02:03:30.0000000Z" },
  ]);
  const callsBeforeAliveSweep = snapshotCalls;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
  assert.equal(snapshotCalls, callsBeforeAliveSweep + 1);

  // Snapshot returns null -> stay conservative and do not clear anything.
  table = null;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // 1200 exits; 2200 and 3200 are recycled with newer CreationDate; 4200/5200/6200 exit (done/error survive);
  // 7004 (conhost.exe) exits (was never tracked).
  table = makeTable([
    { pid: 1000, ppid: 100, pgid: 1000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 1100, ppid: 1000, pgid: 1100, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:01:00.0000000Z" },
    { pid: 2000, ppid: 100, pgid: 2000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 2200, ppid: 1, pgid: 2200, tpgid: -1, name: "notepad.exe", start: "2026-12-28T02:15:00.0000000Z" },
    { pid: 3000, ppid: 100, pgid: 3000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 3200, ppid: 1, pgid: 3200, tpgid: -1, name: "other.exe", start: "2026-12-28T02:16:00.0000000Z" },
    { pid: 4000, ppid: 100, pgid: 4000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 5000, ppid: 100, pgid: 5000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 6000, ppid: 100, pgid: 6000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 7000, ppid: 100, pgid: 7000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
  ]);

  const sweepRes = await guard.sweep(running);
  assert.deepEqual(sweepRes.staleOscStatusPtyIds.sort(), ["pty-exit", "pty-lazy", "pty-reuse"]);
  assert.deepEqual(sweepRes.staleResumeSpecs, []);

  // Once all tracked transient reporters are cleared, sweep performs ZERO snapshots.
  const callsAfterClear = snapshotCalls;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
  assert.equal(snapshotCalls, callsAfterClear);
});

test("ForegroundStatusGuard on win32 tracks OSC 7577 resumeOwners via CreationDate, shares one snapshot per sweep, and skips snapshots when idle", async () => {
  let table: Map<number, ProcessEntry> | null = makeTable([
    { pid: 1000, ppid: 100, pgid: 1000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 1500, ppid: 1000, pgid: 1500, tpgid: -1, name: "codex.exe", start: "2026-12-28T02:10:00.1234567Z" },
    { pid: 2000, ppid: 100, pgid: 2000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 2500, ppid: 2000, pgid: 2500, tpgid: -1, name: "claude.exe", start: "2026-12-28T02:11:00.7654321Z" },
    { pid: 3000, ppid: 100, pgid: 3000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 3500, ppid: 3000, pgid: 3500, tpgid: -1, name: "pi.exe", start: "2026-12-28T02:12:00.0000000Z" },
  ]);

  let snapshotCalls = 0;
  const guard = new ForegroundStatusGuard({
    platform: "win32",
    snapshotProcesses: () => {
      snapshotCalls += 1;
      return table;
    },
  });

  // Zero snapshots when nothing is tracked.
  assert.deepEqual(await guard.sweep(new Set(["pty-1", "pty-2", "pty-3"])), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
  assert.equal(snapshotCalls, 0);

  await guard.recordOscStatusReporter("pty-1", 1000, "working");
  await guard.recordResumeOwner("pty-1", 1500);
  await guard.recordResumeOwner("pty-2", 2500);
  await guard.recordResumeOwner("pty-3", 3500);

  const running = new Set(["pty-1", "pty-2", "pty-3"]);

  // Both oscReporters (trackByProcessSnapshot) and resumeOwners share ONE snapshot per sweep.
  const callsBeforeSharedSweep = snapshotCalls;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
  assert.equal(snapshotCalls, callsBeforeSharedSweep + 1);

  // Conservative on null snapshot.
  table = null;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });

  // 1500 exits (evicting both pty-1 oscReporter and pty-1 resumeOwner in one shared sweep);
  // 2500 is recycled with a different ISO CreationDate; 3500 stays alive.
  table = makeTable([
    { pid: 1000, ppid: 100, pgid: 1000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 2000, ppid: 100, pgid: 2000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 2500, ppid: 1, pgid: 2500, tpgid: -1, name: "cmd.exe", start: "2026-12-28T02:45:00.0000000Z" },
    { pid: 3000, ppid: 100, pgid: 3000, tpgid: -1, name: "powershell.exe", start: "2026-12-28T02:00:00.0000000Z" },
    { pid: 3500, ppid: 3000, pgid: 3500, tpgid: -1, name: "pi.exe", start: "2026-12-28T02:12:00.0000000Z" },
  ]);

  const callsBeforeEvictSweep = snapshotCalls;
  const res = await guard.sweep(running);
  assert.equal(snapshotCalls, callsBeforeEvictSweep + 1);
  assert.deepEqual(res.staleOscStatusPtyIds, ["pty-1"]);
  assert.deepEqual(
    res.staleResumeSpecs.sort((a, b) => a.ptyId.localeCompare(b.ptyId)),
    [
      { ptyId: "pty-1", ownerPid: 1500 },
      { ptyId: "pty-2", ownerPid: 2500 },
    ],
  );

  // Removing remaining tracked PTY means subsequent sweep takes zero snapshots.
  guard.removePty("pty-3");
  const callsBeforeIdleSweep = snapshotCalls;
  assert.deepEqual(await guard.sweep(running), {
    staleOscStatusPtyIds: [],
    staleResumeSpecs: [],
  });
  assert.equal(snapshotCalls, callsBeforeIdleSweep);
});

test(
  "Real OS smoke test: snapshotPosixProcesses finds current process and isProcessGroupAlive tracks a real child pgid",
  { skip: process.platform === "win32" },
  async () => {
    const table = snapshotPosixProcesses();
    assert.ok(table, "snapshotPosixProcesses() must return a process table on macOS/Linux");

    const crossPlatformTable = await snapshotProcesses();
    assert.ok(crossPlatformTable?.has(process.pid), "snapshotProcesses() must delegate on macOS/Linux");

    const self = table.get(process.pid);
    assert.ok(self, `Current PID ${process.pid} must appear in ps table`);
    assert.equal(self.pid, process.pid);
    assert.ok(Number.isInteger(self.ppid) && self.ppid >= 0);
    assert.ok(Number.isInteger(self.pgid) && self.pgid > 0);
    assert.ok(
      typeof self.start === "string" && self.start.length >= 10,
      `Expected valid lstart string for current process, got: ${String(self.start)}`,
    );

    // Spawn a detached child so it becomes leader of its own process group (pgid === child.pid).
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    assert.ok(child.pid && child.pid > 1);
    const childPgid = child.pid;

    try {
      assert.equal(isProcessGroupAlive(childPgid), true);

      const exited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
      process.kill(-childPgid, "SIGKILL");
      await exited;

      assert.equal(isProcessGroupAlive(childPgid), false);
    } finally {
      try {
        process.kill(-childPgid, "SIGKILL");
      } catch {
        // Already exited
      }
    }
  },
);
