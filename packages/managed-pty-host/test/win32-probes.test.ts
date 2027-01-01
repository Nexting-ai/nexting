import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildWin32PowerShellEnv,
  encodePowerShellCommand,
  findCodexRolloutFiles,
  isCodexRolloutHolderProcess,
  parseWin32OpenFileHoldersJson,
  parseWin32ProcessesJson,
  probeWin32OpenFileHoldersWithStatus,
  resolveWin32PowerShellBin,
  snapshotWin32ProcessesWithStatus,
  WIN32_OPEN_FILE_PROBE_SCRIPT,
  WIN32_PROCESS_SNAPSHOT_SCRIPT,
  WIN32_RESTART_MANAGER_CSHARP,
} from "../src/win32-probes.js";

test("parseWin32ProcessesJson parses arrays, single objects, BOM, and preserves commandLineHidden", () => {
  const arr = parseWin32ProcessesJson(
    "\uFEFF" +
      JSON.stringify([
        {
          pid: 100,
          ppid: 4,
          start: "2026-12-28T02:00:00.0000000Z",
          name: "powershell.exe",
          command: "powershell.exe -NoLogo",
          commandLineHidden: false,
        },
        {
          pid: 200,
          ppid: 100,
          start: "2026-12-28T02:00:05.0000000Z",
          name: "codex.exe",
          command: "",
        },
        {
          pid: 201,
          ppid: 100,
          start: "2026-12-28T02:00:06.0000000Z",
          name: "claude.exe",
          command: "claude.exe",
          commandLineHidden: true,
        },
        { pid: 0, ppid: 0, name: "Idle", command: "Idle" },
      ]),
  );
  assert.equal(arr.ok, true);
  assert.deepEqual(arr.entries, [
    {
      pid: 100,
      ppid: 4,
      start: "2026-12-28T02:00:00.0000000Z",
      name: "powershell.exe",
      command: "powershell.exe -NoLogo",
    },
    {
      pid: 200,
      ppid: 100,
      start: "2026-12-28T02:00:05.0000000Z",
      name: "codex.exe",
      command: "codex.exe",
      commandLineHidden: true,
    },
    {
      pid: 201,
      ppid: 100,
      start: "2026-12-28T02:00:06.0000000Z",
      name: "claude.exe",
      command: "claude.exe",
      commandLineHidden: true,
    },
  ]);

  const single = parseWin32ProcessesJson(
    JSON.stringify({ ProcessId: 42, ParentProcessId: 1, Name: "claude.exe", CommandLine: "claude.exe --resume s1" }),
  );
  assert.equal(single.ok, true);
  assert.equal(single.entries.length, 1);
  assert.equal(single.entries[0]!.pid, 42);
  assert.equal(single.entries[0]!.command, "claude.exe --resume s1");
  assert.equal(single.entries[0]!.commandLineHidden, undefined);

  const nullCmd = parseWin32ProcessesJson(
    JSON.stringify({ ProcessId: 43, ParentProcessId: 1, Name: "codex.exe", CommandLine: null }),
  );
  assert.equal(nullCmd.ok, true);
  assert.equal(nullCmd.entries[0]!.command, "codex.exe");
  assert.equal(nullCmd.entries[0]!.commandLineHidden, true);

  assert.deepEqual(parseWin32ProcessesJson(""), { ok: false, entries: [] });
  assert.deepEqual(parseWin32ProcessesJson("[]"), { ok: false, entries: [] });
  assert.deepEqual(parseWin32ProcessesJson("{not json"), { ok: false, entries: [] });
});

test("PowerShell probe scripts guard detached Console encoding, use OpenStandardInput, omit -WindowStyle Hidden, pin PSModulePath, and dispose Process handles", () => {
  // P1 #3: safe detached GUI host handling
  assert.match(WIN32_PROCESS_SNAPSHOT_SCRIPT, /try\s*\{\s*\[Console\]::OutputEncoding\s*=/);
  assert.match(WIN32_PROCESS_SNAPSHOT_SCRIPT, /commandLineHidden\s*=\s*\(-not \$hasCmd\)/);
  assert.match(WIN32_OPEN_FILE_PROBE_SCRIPT, /try\s*\{\s*\[Console\]::InputEncoding\s*=/);
  assert.match(WIN32_OPEN_FILE_PROBE_SCRIPT, /try\s*\{\s*\[Console\]::OutputEncoding\s*=/);
  assert.match(
    WIN32_OPEN_FILE_PROBE_SCRIPT,
    /\[System\.IO\.StreamReader\]::new\(\[Console\]::OpenStandardInput\(\),\s*\[System\.Text\.Encoding\]::UTF8\)/,
  );
  assert.ok(!WIN32_OPEN_FILE_PROBE_SCRIPT.includes("[Console]::In.ReadToEnd()"));

  // P2 #3: deterministic IDisposable cleanup for Process.GetProcessById
  assert.match(
    WIN32_RESTART_MANAGER_CSHARP,
    /using\s*\(\s*var\s+p\s*=\s*System\.Diagnostics\.Process\.GetProcessById\(pid\)\s*\)/,
  );

  // P1 #3: PSModulePath pinned to PowerShell 5.1 built-in modules, stripping inherited PS7 path case-insensitively
  const env = buildWin32PowerShellEnv({
    SystemRoot: "C:\\Windows",
    psmodulepath: "C:\\Program Files\\PowerShell\\7\\Modules",
    PATH: "C:\\Windows\\System32",
  });
  assert.equal(env.PSModulePath, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules");
  assert.equal(env.psmodulepath, undefined);
  assert.equal(env.PATH, "C:\\Windows\\System32");
});

test("snapshotWin32ProcessesWithStatus runs async, omits -WindowStyle Hidden, pins PSModulePath, coalesces single-flight calls, and fails closed on errors", async () => {
  const calls: Array<{ file: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  const okRes = await snapshotWin32ProcessesWithStatus({
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules" },
    exec: async (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      assert.equal(opts.windowsHide, true);
      assert.equal(opts.encoding, "utf8");
      assert.ok(!args.includes("-WindowStyle"), "Must NOT pass -WindowStyle Hidden (stalls Electron GUI PowerShell 5.1)");
      assert.ok(!args.includes("Hidden"));
      assert.equal(opts.env?.PSModulePath, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules");
      return {
        status: 0,
        stdout: JSON.stringify([
          { pid: 500, ppid: 10, start: "2026-12-28T02:10:00Z", name: "node.exe", command: "node.exe cli.js" },
        ]),
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.entries.length, 1);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.args.includes("-EncodedCommand"));

  // Single-flight coalescing: 5 concurrent callers share 1 in-flight exec, then a subsequent call invokes fresh
  let concurrentExecCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sharedExec = async () => {
    concurrentExecCalls += 1;
    await gate;
    return {
      status: 0,
      stdout: JSON.stringify([{ pid: 700, ppid: 1, name: "codex.exe", command: "codex.exe" }]),
    };
  };
  const batchPromise = Promise.all(
    Array.from({ length: 5 }, () =>
      snapshotWin32ProcessesWithStatus({ platform: "win32", exec: sharedExec }),
    ),
  );
  release();
  const batch = await batchPromise;
  assert.equal(concurrentExecCalls, 1);
  assert.equal(batch.length, 5);
  assert.ok(batch.every((r) => r.ok && r.entries[0]?.pid === 700));

  // Subsequent call after settlement executes a fresh probe
  const next = await snapshotWin32ProcessesWithStatus({ platform: "win32", exec: sharedExec });
  assert.equal(concurrentExecCalls, 2);
  assert.equal(next.ok, true);

  const failed = await snapshotWin32ProcessesWithStatus({
    platform: "win32",
    exec: () => ({ status: 1, stdout: "" }),
  });
  assert.deepEqual(failed, { ok: false, entries: [] });

  const errored = await snapshotWin32ProcessesWithStatus({
    platform: "win32",
    exec: () => ({ status: null, error: new Error("ETIMEDOUT") }),
  });
  assert.deepEqual(errored, { ok: false, entries: [] });
});

test("parseWin32OpenFileHoldersJson and probeWin32OpenFileHoldersWithStatus handle empty, ok, dedupe, coalescing, and fail-closed", async () => {
  let execCalls = 0;
  const empty = await probeWin32OpenFileHoldersWithStatus([], {
    platform: "win32",
    exec: () => {
      execCalls += 1;
      return { status: 0, stdout: "" };
    },
  });
  assert.deepEqual(empty, { ok: true, entries: [] });
  assert.equal(execCalls, 0);

  let capturedInput: string | undefined;
  let capturedArgs: readonly string[] = [];
  const holders = await probeWin32OpenFileHoldersWithStatus(
    ["C:\\Users\\Sample\\.codex\\sessions\\rollout-abc.jsonl", "c:\\users\\sample\\.codex\\sessions\\rollout-abc.jsonl"],
    {
      platform: "win32",
      exec: (_file, args, opts) => {
        capturedArgs = args;
        capturedInput = opts.input;
        assert.equal(opts.windowsHide, true);
        assert.ok(!args.includes("-WindowStyle"));
        assert.equal(opts.env?.PSModulePath, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules");
        return {
          status: 0,
          stdout: JSON.stringify({
            ok: true,
            entries: [
              { pid: 901, command: "codex", path: "C:\\Users\\Sample\\.codex\\sessions\\rollout-abc.jsonl" },
              { pid: 901, command: "codex", path: "c:\\users\\sample\\.codex\\sessions\\rollout-abc.jsonl" },
              { pid: 902, command: "ChatGPT", path: "C:\\Users\\Sample\\.codex\\sessions\\rollout-abc.jsonl" },
            ],
          }),
        };
      },
    },
  );
  assert.ok(capturedArgs.includes("-EncodedCommand"));
  assert.equal(capturedInput, JSON.stringify(["C:\\Users\\Sample\\.codex\\sessions\\rollout-abc.jsonl"]));
  assert.equal(holders.ok, true);
  assert.equal(holders.entries.length, 2);
  assert.deepEqual(
    holders.entries.map((e) => e.pid),
    [901, 902],
  );

  // Single-flight coalescing across identical path sets (case- and order-insensitive)
  let openExecCalls = 0;
  let releaseOpen!: () => void;
  const openGate = new Promise<void>((resolve) => {
    releaseOpen = resolve;
  });
  const coalescedExec = async () => {
    openExecCalls += 1;
    await openGate;
    return {
      status: 0,
      stdout: JSON.stringify({ ok: true, entries: [{ pid: 905, command: "codex", path: "C:\\a.jsonl" }] }),
    };
  };
  const openBatch = Promise.all([
    probeWin32OpenFileHoldersWithStatus(["C:\\a.jsonl", "C:\\b.jsonl"], { platform: "win32", exec: coalescedExec }),
    probeWin32OpenFileHoldersWithStatus(["c:\\b.jsonl", "c:\\a.jsonl"], { platform: "win32", exec: coalescedExec }),
    probeWin32OpenFileHoldersWithStatus(["C:\\A.JSONL", "C:\\B.JSONL"], { platform: "win32", exec: coalescedExec }),
  ]);
  releaseOpen();
  const openResults = await openBatch;
  assert.equal(openExecCalls, 1);
  assert.ok(openResults.every((r) => r.ok && r.entries[0]?.pid === 905));

  assert.deepEqual(parseWin32OpenFileHoldersJson(JSON.stringify({ ok: false, entries: [] })), {
    ok: false,
    entries: [],
  });
  assert.deepEqual(parseWin32OpenFileHoldersJson("invalid-json"), { ok: false, entries: [] });

  const timedOut = await probeWin32OpenFileHoldersWithStatus(["C:\\tmp\\rollout.jsonl"], {
    platform: "win32",
    exec: () => ({ status: null, error: new Error("timeout") }),
  });
  assert.deepEqual(timedOut, { ok: false, entries: [] });
});

test("isCodexRolloutHolderProcess whitelists Codex/ChatGPT holders and excludes non-Codex readers", () => {
  const allowed: Array<[string, string | undefined, string | undefined]> = [
    ["codex", undefined, undefined],
    ["codex.exe", undefined, undefined],
    ["Codex", undefined, undefined],
    ["ChatGPT", undefined, undefined],
    ["ChatGPT.exe", "C:\\Program Files\\OpenAI\\ChatGPT\\ChatGPT.exe", "ChatGPT.exe"],
    ["OpenAI Codex", undefined, undefined],
    ["OpenAI Codex", "C:\\Program Files\\OpenAI Codex\\OpenAI Codex.exe", "OpenAI Codex.exe"],
    ["codex", "C:\\Users\\Nexting\\bin\\codex.exe resume 019b", "codex.exe"],
    [
      "node",
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Nexting\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" resume 019b`,
      "node.exe",
    ],
    ["codex-aarch64-pc-windows-msvc", undefined, "codex-aarch64-pc-windows-msvc.exe"],
    [
      "node",
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js" resume 019b`,
      "node.exe",
    ],
    [
      "node",
      `C:\\Program Files\\nodejs\\node.exe C:\\Users\\Sample User\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js resume 019b`,
      "node.exe",
    ],
    [
      "cmd",
      `cmd.exe /c "C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd" resume 019b`,
      "cmd.exe",
    ],
  ];
  for (const [holderCmd, fullCmd, procName] of allowed) {
    assert.equal(
      isCodexRolloutHolderProcess(holderCmd, fullCmd, procName),
      true,
      `Expected holder allowed: (${holderCmd}, ${fullCmd}, ${procName})`,
    );
  }

  const excluded: Array<[string, string | undefined, string | undefined]> = [
    ["Nexting", "C:\\Users\\Alice\\AppData\\Local\\Programs\\Nexting\\Nexting.exe", "Nexting.exe"],
    ["Code", "C:\\Program Files\\Microsoft VS Code\\Code.exe rollout.jsonl", "Code.exe"],
    ["SearchProtocolHost", "C:\\Windows\\System32\\SearchProtocolHost.exe", "SearchProtocolHost.exe"],
    ["notepad", "C:\\Windows\\System32\\notepad.exe rollout.jsonl", "notepad.exe"],
    ["powershell", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell.exe"],
    ["node", undefined, "node.exe"],
    ["node", `"C:\\Program Files\\nodejs\\node.exe" -e "fs.openSync('r.jsonl')"`, "node.exe"],
    [
      "node",
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\clients\\cc-bridge\\dist\\cli.js"`,
      "node.exe",
    ],
    [
      "node",
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\work\\clients\\cc-bridge\\dist\\codex-app-link.js"`,
      "node.exe",
    ],
    [
      "node",
      `"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice\\codex\\reader.js"`,
      "node.exe",
    ],
    ["codex-app-link", undefined, "codex-app-link.exe"],
  ];
  for (const [holderCmd, fullCmd, procName] of excluded) {
    assert.equal(
      isCodexRolloutHolderProcess(holderCmd, fullCmd, procName),
      false,
      `Expected holder excluded: (${holderCmd}, ${fullCmd}, ${procName})`,
    );
  }
});

test("findCodexRolloutFiles locates exact session IDs and recent rollouts bounded by maxFiles/maxAgeMs", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "win32-rollout-"));
  try {
    const dayDir = path.join(dir, "sessions", "2026", "12", "28");
    mkdirSync(dayDir, { recursive: true });
    const id1 = "11111111-2222-4333-8444-555555555555";
    const id2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const oldId = "99999999-8888-4777-8666-555555555555";
    const f1 = path.join(dayDir, `rollout-2026-12-28T10-00-00-${id1}.jsonl`);
    const f2 = path.join(dayDir, `rollout-2026-12-28T10-05-00-${id2}.jsonl`);
    const fOld = path.join(dayDir, `rollout-2026-12-20T10-00-00-${oldId}.jsonl`);
    writeFileSync(f1, "{}\n");
    writeFileSync(f2, "{}\n");
    writeFileSync(fOld, "{}\n");

    const now = Date.now();
    utimesSync(f1, (now - 10_000) / 1000, (now - 10_000) / 1000);
    utimesSync(f2, (now - 1_000) / 1000, (now - 1_000) / 1000);
    utimesSync(fOld, (now - 48 * 3600 * 1000) / 1000, (now - 48 * 3600 * 1000) / 1000);

    const exact = findCodexRolloutFiles({ nativeSessionId: id1, codexHomeDir: dir });
    assert.equal(exact.length, 1);
    assert.ok(exact[0]!.endsWith(path.basename(f1)));

    const recent = findCodexRolloutFiles({
      codexHomeDir: dir,
      maxFiles: 1,
      maxAgeMs: 24 * 3600 * 1000,
      nowMs: now,
    });
    assert.equal(recent.length, 1);
    assert.ok(recent[0]!.endsWith(path.basename(f2)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveWin32PowerShellBin prefers absolute SystemRoot binary and encodePowerShellCommand uses utf16le", () => {
  const abs = resolveWin32PowerShellBin(
    { SystemRoot: "C:\\Windows" },
    (p) => p === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.equal(abs, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(resolveWin32PowerShellBin({}, () => false), "powershell.exe");
  assert.equal(Buffer.from(encodePowerShellCommand("hi"), "base64").toString("utf16le"), "hi");
});
