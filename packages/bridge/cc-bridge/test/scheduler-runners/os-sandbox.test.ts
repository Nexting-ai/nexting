import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLinuxBwrapArgs,
  buildLinuxLandlockExecScript,
  buildLinuxLandlockProbeScript,
  buildMacOsSeatbeltProfile,
  buildWindowsCmdFallbackCommandLine,
  buildWindowsElevatedSetupPlan,
  buildWindowsElevatedUninstallPlan,
  buildWindowsRestrictedRunnerScript,
  classifyWindowsSandboxError,
  createPortableStepRunner,
  defaultAcpPermissionPolicy,
  deriveWindowsSyntheticSid,
  detectOsSandbox,
  detectWindowsSandboxCapability,
  escapeSbplRegex,
  escapeSbplString,
  escapeWindowsCmdFallbackArg,
  isForbiddenWindowsAclTarget,
  LINUX_PR_SET_NO_NEW_PRIVS,
  LINUX_SYS_LANDLOCK_ADD_RULE,
  LINUX_SYS_LANDLOCK_CREATE_RULESET,
  LINUX_SYS_LANDLOCK_RESTRICT_SELF,
  MACOS_SANDBOX_EXEC_PATH,
  parseWindowsBuildVersion,
  piAllowedTools,
  probeLinuxBwrap,
  probeLinuxLandlock,
  probeMacOsSeatbelt,
  resolveEngineStateWritableDirs,
  resolveSandboxedCommandEngines,
  resolveWindowsCmdShim,
  supportsWindowsMxcBuild,
  WINDOWS_FIREWALL_RULE_GROUP,
  WINDOWS_SANDBOX_USER_PREFIX,
  WINDOWS_SYNTHETIC_SID_PREFIX,
  wrapCommandWithOsSandbox,
  wrapLinuxBwrap,
  wrapLinuxLandlock,
  wrapMacOsSeatbelt,
  wrapWindowsRestrictedToken,
  type OsSandboxCapability,
  type OsSandboxPolicy,
} from "../../src/scheduler-runners/index.js";
import { runOsSandboxLiveSmoke } from "../../src/scheduler-runners/os-sandbox/smoke.js";
import { createSchedulerRuntime } from "../../src/selfhost/scheduler-runtime.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => {
    child.exitCode = 0;
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    return true;
  });
  return child;
}

const okCli = (engine: string) => ({
  engine: engine as never,
  path: `/usr/local/bin/${engine}`,
  source: "path" as const,
});
const directEgress = () => ({ ok: true as const, engine: "pi" as const, mode: "direct" as const, evidence: "test" });

describe("OS-native command sandbox — macOS Seatbelt", () => {
  it("escapes SBPL strings safely and rejects NUL/newline/control characters", () => {
    expect(escapeSbplString('/Users/dev/my "repo"\\v1')).toBe('/Users/dev/my \\"repo\\"\\\\v1');
    expect(() => escapeSbplString("")).toThrow("invalid_sandbox_sbpl_path");
    expect(() => escapeSbplString("/tmp/bad\0path")).toThrow("invalid_sandbox_sbpl_path");
    expect(() => escapeSbplString("/tmp/bad\n(allow file-write*)")).toThrow("invalid_sandbox_sbpl_path");
    expect(() => escapeSbplString("/tmp/bad\rpath")).toThrow("invalid_sandbox_sbpl_path");
  });

  it("builds a complete SBPL profile and never denies workspace or system roots", () => {
    const profile = buildMacOsSeatbeltProfile(
      {
        workspaceDir: "/tmp/ws",
        extraWritableDirs: ["/tmp/step-tmp"],
        denyReadPaths: ["/Users/alice/.ssh", "/tmp/ws", "/tmp", "/", "/usr", "/Users/alice/.aws"],
        protectGitMeta: true,
        networkAccess: false,
      },
      { realpathSync: p => p },
    );
    expect(profile).toContain("(version 1)");
    expect(profile).toContain("(allow default)");
    expect(profile).toContain("(deny file-write*)");
    expect(profile).toContain('(subpath "/tmp/ws")');
    expect(profile).toContain('(subpath "/tmp/step-tmp")');
    expect(profile).toContain('(literal "/dev/null")');
    expect(profile).toContain('(subpath "/tmp/ws/.git/hooks")');
    expect(profile).toContain('(literal "/tmp/ws/.git/config")');
    expect(profile).toContain('(subpath "/Users/alice/.ssh")');
    expect(profile).toContain('(subpath "/Users/alice/.aws")');
    expect(profile).not.toContain('(deny file-read-data (subpath "/tmp/ws"))');
    expect(profile).not.toContain('(subpath "/")');
    expect(profile).not.toContain('(subpath "/usr")');
    expect(profile).toContain("(deny network-outbound)");
    expect(profile).toContain("(deny network-inbound)");

    const onlineProfile = buildMacOsSeatbeltProfile(
      { workspaceDir: "/tmp/ws", networkAccess: true, protectGitMeta: false, denyReadPaths: [] },
      { realpathSync: p => p },
    );
    expect(onlineProfile).not.toContain("(deny network-outbound)");
    expect(onlineProfile).not.toContain(".git/hooks");
  });

  it.skipIf(process.platform !== "darwin")("enforces real kernel filesystem, .git/hooks, deny-read, and offline network isolation via sandbox-exec", () => {
    const cap = probeMacOsSeatbelt();
    expect(cap).toMatchObject({
      available: true,
      backend: "macos-seatbelt",
      platform: "darwin",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
    });

    const root = makeTempDir("nac-seatbelt-real-");
    const ws = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    const secretDir = path.join(root, "secret-creds");
    fs.mkdirSync(path.join(ws, ".git", "hooks"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(secretDir, { recursive: true });
    fs.writeFileSync(path.join(ws, ".git", "config"), "[core]\n\tbare = false\n");
    fs.writeFileSync(path.join(secretDir, "id_rsa"), "PRIVATE_CRED_SENTINEL");

    const runNode = (code: string, policy: OsSandboxPolicy) => {
      const wrapped = wrapMacOsSeatbelt(process.execPath, ["-e", code], policy, { capability: cap });
      expect(wrapped.command).toBe(MACOS_SANDBOX_EXEC_PATH);
      expect(wrapped.args[0]).toBe("-p");
      expect(wrapped.args[2]).toBe("--");
      const tmpDir = wrapped.env?.TMPDIR;
      expect(tmpDir && fs.existsSync(tmpDir)).toBe(true);
      try {
        return spawnSync(wrapped.command, wrapped.args, {
          cwd: ws,
          env: { ...process.env, ...(wrapped.env ?? {}) },
          encoding: "utf8",
          timeout: 10_000,
        });
      } finally {
        wrapped.cleanup?.();
        if (tmpDir) expect(fs.existsSync(tmpDir)).toBe(false);
      }
    };

    const basePolicy: OsSandboxPolicy = {
      workspaceDir: ws,
      denyReadPaths: [secretDir],
      protectGitMeta: true,
      networkAccess: true,
    };

    // 1. Write inside workspaceDir succeeds.
    const okFile = path.join(ws, "hello.txt");
    const r1 = runNode(`require("node:fs").writeFileSync(${JSON.stringify(okFile)}, "ok-inside");`, basePolicy);
    expect(r1.status).toBe(0);
    expect(fs.readFileSync(okFile, "utf8")).toBe("ok-inside");

    // 2. Write outside workspaceDir fails with EPERM and does NOT create the file.
    const badFile = path.join(outside, "escape.txt");
    const r2 = runNode(`require("node:fs").writeFileSync(${JSON.stringify(badFile)}, "bad");`, basePolicy);
    expect(r2.status).not.toBe(0);
    expect(r2.stderr).toMatch(/EPERM|Operation not permitted/);
    expect(fs.existsSync(badFile)).toBe(false);

    // 3. Writing .git/hooks/pre-commit, .git/config, case-insensitive .GIT/config, and renaming .git ALL fail when protectGitMeta: true,
    //    while normal git writes (.git/index.lock) still succeed!
    const hookFile = path.join(ws, ".git", "hooks", "pre-commit");
    const r3a = runNode(`require("node:fs").writeFileSync(${JSON.stringify(hookFile)}, "#!/bin/sh\\n");`, basePolicy);
    expect(r3a.status).not.toBe(0);
    expect(r3a.stderr).toMatch(/EPERM|Operation not permitted/);
    expect(fs.existsSync(hookFile)).toBe(false);

    const gitCfg = path.join(ws, ".git", "config");
    const r3b = runNode(`require("node:fs").appendFileSync(${JSON.stringify(gitCfg)}, "\\n[core]\\n");`, basePolicy);
    expect(r3b.status).not.toBe(0);
    expect(fs.readFileSync(gitCfg, "utf8")).toBe("[core]\n\tbare = false\n");

    const upperGitCfg = path.join(ws, ".GIT", "CONFIG");
    const r3c = runNode(`require("node:fs").appendFileSync(${JSON.stringify(upperGitCfg)}, "\\n[core]\\n");`, basePolicy);
    expect(r3c.status).not.toBe(0);
    expect(fs.readFileSync(gitCfg, "utf8")).toBe("[core]\n\tbare = false\n");

    const upperHook = path.join(ws, ".GIT", "HOOKS", "post-checkout");
    const r3d = runNode(`require("node:fs").writeFileSync(${JSON.stringify(upperHook)}, "#!/bin/sh\\n");`, basePolicy);
    expect(r3d.status).not.toBe(0);
    expect(fs.existsSync(path.join(ws, ".git", "hooks", "post-checkout"))).toBe(false);

    const gitDir = path.join(ws, ".git");
    const gitRenamed = path.join(ws, ".git_old");
    const r3e = runNode(`require("node:fs").renameSync(${JSON.stringify(gitDir)}, ${JSON.stringify(gitRenamed)});`, basePolicy);
    expect(r3e.status).not.toBe(0);
    expect(r3e.stderr).toMatch(/EPERM|Operation not permitted/);
    expect(fs.existsSync(gitDir)).toBe(true);
    expect(fs.existsSync(gitRenamed)).toBe(false);

    const gitIndexLock = path.join(gitDir, "index.lock");
    const r3f = runNode(`const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(gitIndexLock)}, "ok"); fs.unlinkSync(${JSON.stringify(gitIndexLock)});`, basePolicy);
    expect(r3f.status).toBe(0);

    // Worktree .git regular file cannot be overwritten or unlinked.
    const wtWs = path.join(root, "worktree-ws");
    fs.mkdirSync(wtWs, { recursive: true });
    const wtGitFile = path.join(wtWs, ".git");
    fs.writeFileSync(wtGitFile, "gitdir: /tmp/main/.git/worktrees/wt1\n");
    const wtPolicy: OsSandboxPolicy = { workspaceDir: wtWs, protectGitMeta: true, networkAccess: true, denyReadPaths: [] };
    const r3g = runNode(`require("node:fs").writeFileSync(${JSON.stringify(wtGitFile)}, "gitdir: /evil\\n");`, wtPolicy);
    expect(r3g.status).not.toBe(0);
    expect(fs.readFileSync(wtGitFile, "utf8")).toBe("gitdir: /tmp/main/.git/worktrees/wt1\n");
    const r3h = runNode(`require("node:fs").unlinkSync(${JSON.stringify(wtGitFile)});`, wtPolicy);
    expect(r3h.status).not.toBe(0);
    expect(fs.existsSync(wtGitFile)).toBe(true);

    expect(escapeSbplRegex("/tmp/a.b(1)")).toBe("/tmp/a\\.b\\(1\\)");

    // 4. Reading inside denyReadPaths fails.
    const secretFile = path.join(secretDir, "id_rsa");
    const r4 = runNode(`console.log(require("node:fs").readFileSync(${JSON.stringify(secretFile)}, "utf8"));`, basePolicy);
    expect(r4.status).not.toBe(0);
    expect(r4.stdout).not.toContain("PRIVATE_CRED_SENTINEL");

    // 5. Offline mode (networkAccess: false) blocks outbound TCP cleanly.
    const r5 = runNode(
      `const net = require("node:net"); const s = net.connect(80, "1.1.1.1"); s.on("error", e => { console.error(e.code); process.exit(46); }); s.on("connect", () => process.exit(0));`,
      { ...basePolicy, networkAccess: false },
    );
    expect(r5.status).toBe(46);
    expect(r5.stderr).toContain("EPERM");

    // 6. Full standalone live smoke helper passes cleanly on macOS (including git_dir_rename_blocked & git_index_write_allowed).
    const smoke = runOsSandboxLiveSmoke({ baseDir: root });
    expect(smoke.ok).toBe(true);
    expect(smoke.capability).toMatchObject({
      backend: "macos-seatbelt",
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
    });
    expect(smoke.checks.map(c => c.name)).toContain("git_dir_rename_blocked");
    expect(smoke.checks.every(c => c.status === "pass")).toBe(true);
  });
});

describe("OS-native command sandbox — Linux bwrap & Landlock", () => {
  it("probes bwrap with --unshare-pid (honest fallback if pid namespace fails) and falls back to Landlock when AppArmor restricts userns", () => {
    const seenProbeArgs: string[][] = [];
    const okBwrap = probeLinuxBwrap({
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      existsSync: p => p === "/usr/bin/bwrap" || p === "/bin/true",
      execFileSync: ((_cmd: string, args: string[]) => { seenProbeArgs.push(args); return ""; }) as never,
    });
    expect(seenProbeArgs[0]).toContain("--unshare-pid");
    expect(okBwrap).toMatchObject({
      available: true,
      backend: "linux-bwrap",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
    });

    // If --unshare-pid fails but plain bwrap works, honestly report enforcesProcessTreeCleanup=false.
    const noPidBwrap = probeLinuxBwrap({
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      existsSync: p => p === "/usr/bin/bwrap" || p === "/bin/true",
      execFileSync: ((_cmd: string, args: string[]) => {
        if (args.includes("--unshare-pid")) throw new Error("pidns blocked");
        return "";
      }) as never,
    });
    expect(noPidBwrap).toMatchObject({
      available: true,
      backend: "linux-bwrap",
      enforcesProcessTreeCleanup: false,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
      fallbackReason: "bwrap_pid_namespace_unavailable",
    });

    // Simulate Ubuntu 24.04/26.04 kernel.apparmor_restrict_unprivileged_userns=1 failure.
    const usernsErr = Object.assign(new Error("Command failed"), {
      stderr: "bwrap: setting up uid map: Permission denied",
    });
    const blockedBwrap = probeLinuxBwrap({
      platform: "linux",
      bwrapPath: "/usr/bin/bwrap",
      existsSync: p => p === "/usr/bin/bwrap" || p === "/bin/true",
      execFileSync: (() => { throw usernsErr; }) as never,
    });
    expect(blockedBwrap).toMatchObject({
      available: false,
      backend: "none",
      enforcesFilesystemWrite: false,
      enforcesGitMetaProtection: false,
      enforcesReadDeny: false,
      fallbackReason: "bwrap_apparmor_userns_restricted",
      diagnosticCode: "BWRAP_USERNS_RESTRICTED",
    });

    // Unified detectOsSandbox falls back to Landlock and preserves bwrap fallbackReason.
    const fallback = detectOsSandbox(
      { platform: "linux" },
      {
        bwrapPath: "/usr/bin/bwrap",
        python3Path: "/usr/bin/python3",
        existsSync: p => p === "/usr/bin/bwrap" || p === "/bin/true" || p === "/usr/bin/python3",
        readFileSync: () => "capability,landlock,yama,apparmor\n",
        execFileSync: ((cmd: string) => {
          if (cmd === "/usr/bin/bwrap") throw usernsErr;
          return "5";
        }) as never,
      },
    );
    expect(fallback).toMatchObject({
      available: true,
      backend: "linux-landlock",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: false,
      enforcesProcessTreeCleanup: false,
      enforcesGitMetaProtection: false,
      enforcesReadDeny: false,
      fallbackReason: "bwrap_apparmor_userns_restricted",
    });
    expect(fallback.detail).toContain("ABI v5");
  });

  it("generates safe bwrap arguments including --unshare-pid, git worktree/rename protection, deny-read masks, --unshare-net, and consistent /tmp stepTmpDir", () => {
    const existingDirs = new Set(["/home/dev/repo", "/home/dev/repo/.git", "/home/dev/repo/.git/hooks", "/home/dev/.ssh", "/home/dev/.cache/pi"]);
    const existingFiles = new Set(["/home/dev/repo/.git/config", "/home/dev/.netrc"]);
    const { bwrapArgs } = buildLinuxBwrapArgs(
      "/usr/bin/pi-acp",
      ["--flag"],
      {
        workspaceDir: "/home/dev/repo",
        extraWritableDirs: ["/home/dev/.cache/pi"],
        denyReadPaths: ["/home/dev/.ssh", "/home/dev/.netrc", "/home/dev/repo", "/"],
        protectGitMeta: true,
        networkAccess: false,
      },
      {
        realpathSync: p => p,
        existsSync: p => existingDirs.has(p) || existingFiles.has(p),
        statSync: p => ({ isDirectory: () => existingDirs.has(p), isFile: () => existingFiles.has(p) }),
      },
    );

    expect(bwrapArgs.slice(0, 10)).toEqual(["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--die-with-parent", "--unshare-pid", "--tmpfs"]);
    expect(bwrapArgs).toContain("--unshare-net");
    expect(bwrapArgs).toEqual(expect.arrayContaining([
      "--bind", "/home/dev/repo", "/home/dev/repo",
      "--bind", "/home/dev/.cache/pi", "/home/dev/.cache/pi",
      "--bind", "/home/dev/repo/.git", "/home/dev/repo/.git",
      "--ro-bind", "/home/dev/repo/.git/hooks", "/home/dev/repo/.git/hooks",
      "--ro-bind", "/home/dev/repo/.git/config", "/home/dev/repo/.git/config",
      "--tmpfs", "/home/dev/.ssh", "--remount-ro", "/home/dev/.ssh",
      "--ro-bind", "/dev/null", "/home/dev/.netrc",
      "--chdir", "/home/dev/repo",
      "--", "/usr/bin/pi-acp", "--flag",
    ]));
    // .git itself MUST be bind-mounted BEFORE .git/hooks and .git/config so Linux VFS rejects rename(".git", ...) with EBUSY.
    expect(bwrapArgs.indexOf("/home/dev/repo/.git")).toBeLessThan(bwrapArgs.indexOf("/home/dev/repo/.git/hooks"));
    expect(bwrapArgs.indexOf("/home/dev/repo/.git")).toBeLessThan(bwrapArgs.indexOf("/home/dev/repo/.git/config"));

    // Worktree .git regular file gets mounted read-only directly.
    const wtArgs = buildLinuxBwrapArgs(
      "/usr/bin/node",
      ["-v"],
      { workspaceDir: "/home/dev/wt", protectGitMeta: true, networkAccess: true, denyReadPaths: [] },
      {
        realpathSync: p => p,
        existsSync: p => p === "/home/dev/wt" || p === "/home/dev/wt/.git",
        statSync: p => ({ isDirectory: () => p === "/home/dev/wt", isFile: () => p === "/home/dev/wt/.git" }),
      },
    ).bwrapArgs;
    expect(wtArgs).toEqual(expect.arrayContaining(["--ro-bind", "/home/dev/wt/.git", "/home/dev/wt/.git"]));

    // Online wrap omits --unshare-net; if capability reports enforcesProcessTreeCleanup=false, omits --unshare-pid.
    const online = wrapLinuxBwrap(
      "/usr/bin/pi-acp",
      [],
      { workspaceDir: "/home/dev/repo", networkAccess: true },
      {
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        stepTmpDir: null,
        realpathSync: p => p,
        existsSync: p => p === "/usr/bin/bwrap" || p === "/home/dev/repo",
        capability: {
          available: true,
          backend: "linux-bwrap",
          platform: "linux",
          enforcesFilesystemWrite: true,
          enforcesNetworkBlock: true,
          enforcesProcessTreeCleanup: false,
          enforcesGitMetaProtection: true,
          enforcesReadDeny: true,
          detail: "mock",
        },
      },
    );
    expect(online.args).not.toContain("--unshare-net");
    expect(online.args).not.toContain("--unshare-pid");

    // When ONLY extraWritableDirs or denyReadPaths is under /tmp, wrapLinuxBwrap creates stepTmpDir consistently!
    let createdTmp = false;
    const extraUnderTmpWrap = wrapLinuxBwrap(
      "/usr/bin/node",
      ["-v"],
      { workspaceDir: "/home/dev/repo", extraWritableDirs: ["/tmp/ext-cache"], networkAccess: true, denyReadPaths: [] },
      {
        platform: "linux",
        bwrapPath: "/usr/bin/bwrap",
        realpathSync: p => p,
        existsSync: p => p === "/usr/bin/bwrap" || p === "/home/dev/repo" || p === "/tmp/ext-cache" || p === "/tmp/nac-bwrap-mock",
        mkdtempSync: () => { createdTmp = true; return "/tmp/nac-bwrap-mock"; },
        rmSync: (() => {}) as never,
        capability: {
          available: true,
          backend: "linux-bwrap",
          platform: "linux",
          enforcesFilesystemWrite: true,
          enforcesNetworkBlock: true,
          enforcesProcessTreeCleanup: true,
          enforcesGitMetaProtection: true,
          enforcesReadDeny: true,
          detail: "mock",
        },
      },
    );
    expect(createdTmp).toBe(true);
    expect(extraUnderTmpWrap.args).not.toContain("--tmpfs");
    expect(extraUnderTmpWrap.env?.TMPDIR).toBe("/tmp/nac-bwrap-mock");
    extraUnderTmpWrap.cleanup?.();

    // Workspace under /tmp preserves read-only /tmp (no --tmpfs /tmp wipe) and isolates stepTmpDir.
    const underTmp = buildLinuxBwrapArgs(
      "/usr/bin/node",
      ["-e", "1"],
      { workspaceDir: "/tmp/test-run/ws", networkAccess: true, denyReadPaths: [] },
      {
        stepTmpDir: "/tmp/nac-bwrap-step",
        realpathSync: p => p,
        existsSync: p => p === "/tmp/test-run/ws" || p === "/tmp/nac-bwrap-step",
      },
    );
    expect(underTmp.bwrapArgs).not.toContain("--tmpfs");
    expect(underTmp.bwrapArgs).toEqual(expect.arrayContaining(["--bind", "/tmp/nac-bwrap-step", "/tmp/nac-bwrap-step"]));
    expect(underTmp.env?.TMPDIR).toBe("/tmp/nac-bwrap-step");
  });

  it("generates valid cross-arch (x86_64 & aarch64) Landlock Python syscall scripts with isolated -I mode and honest capability", () => {
    expect([LINUX_SYS_LANDLOCK_CREATE_RULESET, LINUX_SYS_LANDLOCK_ADD_RULE, LINUX_SYS_LANDLOCK_RESTRICT_SELF]).toEqual([444, 445, 446]);
    expect(LINUX_PR_SET_NO_NEW_PRIVS).toBe(38);

    const probeScript = buildLinuxLandlockProbeScript();
    const execScript = buildLinuxLandlockExecScript();
    expect(probeScript).toContain("SYS_CREATE = 444");
    expect(probeScript).toContain("SYS_RESTRICT = 446");
    expect(execScript).toContain("SYS_CREATE = 444");
    expect(execScript).toContain("SYS_ADD = 445");
    expect(execScript).toContain("SYS_RESTRICT = 446");
    expect(execScript).toContain("PR_SET_NO_NEW_PRIVS = 38");
    expect(execScript).toContain("_pack_ = 1");
    expect(execScript).toContain("REFER = 1 << 13");
    expect(execScript).toContain("TRUNCATE = 1 << 14");

    // Compile-check both Python scripts if python3 is present on the host.
    if (fs.existsSync("/usr/bin/python3")) {
      execFileSync("/usr/bin/python3", ["-I", "-c", `compile(${JSON.stringify(probeScript)}, "probe.py", "exec"); compile(${JSON.stringify(execScript)}, "exec.py", "exec")`]);
    }

    let probePyArgs: string[] = [];
    const landlockCap = probeLinuxLandlock({
      platform: "linux",
      python3Path: "/usr/bin/python3",
      existsSync: p => p === "/usr/bin/python3",
      readFileSync: () => "capability,landlock,apparmor",
      execFileSync: ((_cmd: string, args: string[]) => { probePyArgs = args; return "4"; }) as never,
    });
    expect(probePyArgs.slice(0, 4)).toEqual(["-I", "-W", "ignore::DeprecationWarning", "-c"]);
    expect(landlockCap).toMatchObject({
      available: true,
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: false,
      enforcesGitMetaProtection: false,
      enforcesReadDeny: false,
    });

    const wrapped = wrapLinuxLandlock(
      "/usr/bin/kimi",
      ["acp"],
      { workspaceDir: "/home/dev/repo", extraWritableDirs: ["/home/dev/.kimi-code"], networkAccess: true },
      {
        platform: "linux",
        python3Path: "/usr/bin/python3",
        stepTmpDir: "/tmp/ll-step",
        realpathSync: p => p,
        existsSync: p => p === "/usr/bin/python3",
        capability: landlockCap,
      },
    );
    expect(wrapped.command).toBe("/usr/bin/python3");
    expect(wrapped.args.slice(0, 4)).toEqual(["-I", "-W", "ignore::DeprecationWarning", "-c"]);
    const spec = JSON.parse(wrapped.args[5]!) as { workspaceDir: string; writableDirs: string[]; writableFiles: string[] };
    expect(spec.workspaceDir).toBe("/home/dev/repo");
    expect(spec.writableDirs).toEqual(["/home/dev/repo", "/home/dev/.kimi-code", "/tmp/ll-step"]);
    expect(spec.writableFiles).toContain("/dev/null");
    expect(wrapped.args.slice(6)).toEqual(["--", "/usr/bin/kimi", "acp"]);
  });
});

describe("OS-native command sandbox — Windows 3-tier adaptive architecture", () => {
  it("parses Windows build versions and evaluates MXC thresholds accurately", () => {
    expect(parseWindowsBuildVersion("10.0.19045.4529")).toEqual({ major: 10, minor: 0, build: 19045, ubr: 4529, raw: "10.0.19045.4529" });
    expect(parseWindowsBuildVersion("Microsoft Windows [Version 10.0.26300.10251]")).toEqual({ major: 10, minor: 0, build: 26300, ubr: 10251, raw: "10.0.26300.10251" });
    expect(parseWindowsBuildVersion("not-a-version")).toBeNull();

    expect(supportsWindowsMxcBuild("10.0.19045.4529")).toBe(false);
    expect(supportsWindowsMxcBuild("10.0.26100.9277")).toBe(false);
    expect(supportsWindowsMxcBuild("10.0.26100.9278")).toBe(true);
    expect(supportsWindowsMxcBuild("10.0.26200.9277")).toBe(false);
    expect(supportsWindowsMxcBuild("10.0.26200.9278")).toBe(true);
    expect(supportsWindowsMxcBuild("10.0.26300.0")).toBe(true);
    expect(supportsWindowsMxcBuild("10.0.26300.10251")).toBe(true);
  });

  it("resolves 3-tier adaptive Windows sandbox transparently without silent downgrade on explicit tier requests", () => {
    const psExe = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const mxcExe = "C:\\Program Files\\Nexting\\mxc-runner.exe";
    const elevExe = "C:\\Program Files\\Nexting\\elevated-runner.exe";

    // Tier 1 MXC selected when build >= 26100.9278 and MXC runner is available.
    const tier1 = detectWindowsSandboxCapability(
      { platform: "win32" },
      {
        windowsBuild: "10.0.26200.9278",
        mxcRunnerPath: mxcExe,
        existsSync: p => p === mxcExe || p === psExe,
        probeMxcRunner: () => true,
      },
    );
    expect(tier1).toMatchObject({
      available: true,
      backend: "windows-mxc",
      windowsTier: "mxc",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
    });

    // Adaptive fallback: build supports MXC, no MXC runner -> cleanly falls through to Tier 2 Restricted Token.
    const tier2Adaptive = detectWindowsSandboxCapability(
      { platform: "win32" },
      {
        windowsBuild: "10.0.26300.10251",
        powershellPath: psExe,
        existsSync: p => p === psExe,
        execFileSync: (() => "S-1-1-0\r\n") as never,
      },
    );
    expect(tier2Adaptive).toMatchObject({
      available: true,
      backend: "windows-restricted-token",
      windowsTier: "restricted_token",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: false,
      enforcesProcessTreeCleanup: true,
      fallbackReason: "mxc_runner_unavailable",
    });

    // Explicit windowsPreferTier="mxc" NEVER silently downgrades to Tier 2.
    const strictMxc = detectWindowsSandboxCapability(
      { platform: "win32", windowsPreferTier: "mxc" },
      {
        windowsBuild: "10.0.19045.4529",
        powershellPath: psExe,
        existsSync: p => p === psExe,
        execFileSync: (() => "S-1-1-0\r\n") as never,
      },
    );
    expect(strictMxc).toMatchObject({
      available: false,
      backend: "none",
      windowsTier: "mxc",
      enforcesFilesystemWrite: false,
      fallbackReason: "windows_build_below_mxc_threshold",
    });

    // Tier 3 Elevated is NEVER enabled when unconfigured (no automatic UAC).
    const unconfiguredElev = detectWindowsSandboxCapability(
      { platform: "win32", windowsPreferTier: "elevated", windowsElevatedState: "unconfigured" },
      { windowsBuild: "10.0.19045.4529" },
    );
    expect(unconfiguredElev).toMatchObject({
      available: false,
      backend: "none",
      windowsTier: "elevated",
      fallbackReason: "elevated_unconfigured",
    });

    // Offline step with opt-in Elevated ready selects Tier 3 to honor network isolation.
    const readyElevOffline = detectWindowsSandboxCapability(
      { platform: "win32", networkAccess: false, windowsElevatedState: "ready" },
      {
        windowsBuild: "10.0.19045.4529",
        elevatedRunnerPath: elevExe,
        powershellPath: psExe,
        existsSync: p => p === elevExe || p === psExe,
        execFileSync: (() => "S-1-1-0\r\n") as never,
      },
    );
    expect(readyElevOffline).toMatchObject({
      available: true,
      backend: "windows-elevated",
      windowsTier: "elevated",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
    });
  });

  it("classifies Win32 sandbox diagnostic error codes accurately without false-positiving version numbers like PowerShell 5.1", () => {
    expect(classifyWindowsSandboxError(1223)).toMatchObject({ state: "uac_cancelled", diagnosticCode: "WIN32_1223_UAC_CANCELLED", retryable: true });
    expect(classifyWindowsSandboxError(740)).toMatchObject({ state: "uac_cancelled", diagnosticCode: "WIN32_740_ELEVATION_REQUIRED", retryable: true });
    expect(classifyWindowsSandboxError(1385)).toMatchObject({ state: "blocked_gpo", diagnosticCode: "WIN32_1385_LOGON_POLICY", retryable: false });
    expect(classifyWindowsSandboxError(1450)).toMatchObject({ state: "blocked_gpo", diagnosticCode: "WIN32_1450_SYSTEM_RESOURCES", retryable: false });
    expect(classifyWindowsSandboxError("Win32 1920 WindowsApps MSIX")).toMatchObject({ state: "path_inaccessible", diagnosticCode: "WIN32_1920_PATH_INACCESSIBLE" });
    expect(classifyWindowsSandboxError({ code: 5, message: "Access is denied" })).toMatchObject({ state: "av_blocked", diagnosticCode: "WIN32_5_ACCESS_DENIED" });
    expect(classifyWindowsSandboxError("Win32 error 5: failed")).toMatchObject({ state: "av_blocked", diagnosticCode: "WIN32_5_ACCESS_DENIED" });
    // Version numbers containing "5" MUST NOT be misclassified as Win32 ERROR_ACCESS_DENIED (5).
    expect(classifyWindowsSandboxError("PowerShell 5.1 failed to start")).toMatchObject({ state: "error", diagnosticCode: "WIN32_UNKNOWN_ERROR" });
    expect(classifyWindowsSandboxError("unexpected failure")).toMatchObject({ state: "error", diagnosticCode: "WIN32_UNKNOWN_ERROR" });
  });

  it("enforces zero C:\\Users & system subdir ACL pollution invariant, deterministic SIDs, C# 5 compatibility, shim resolution, cmd.exe injection defense, and sentinel fallback revocation", () => {
    // Zero C:\Users / drive-root / system-subdir / custom USERPROFILE ACL pollution guardrails.
    for (const bad of [
      "C:\\", "C:\\Users", "C:\\Users\\alice", "C:\\Windows", "C:\\Windows\\System32",
      "C:\\Program Files", "C:\\Program Files\\nodejs", "C:\\Program Files (x86)\\Tool",
      "C:\\ProgramData", "C:\\ProgramData\\Nexting", "\\\\server\\share",
    ]) {
      expect(isForbiddenWindowsAclTarget(bad), bad).toBe(true);
    }
    expect(isForbiddenWindowsAclTarget("D:\\Profiles\\alice", { USERPROFILE: "D:\\Profiles\\alice" })).toBe(true);
    expect(isForbiddenWindowsAclTarget("D:\\Profiles\\alice\\repo", { USERPROFILE: "D:\\Profiles\\alice" })).toBe(false);
    for (const good of ["C:\\Users\\alice\\projects\\app", "D:\\work\\repo", "C:\\Users\\alice\\AppData\\Local\\Temp\\nac-win-sb-1\\tmp"]) {
      expect(isForbiddenWindowsAclTarget(good), good).toBe(false);
    }

    const sid1 = deriveWindowsSyntheticSid("C:\\Users\\Alice\\Repo", "nonce-1");
    const sid2 = deriveWindowsSyntheticSid("c:/users/alice/repo/", "nonce-1");
    const sid3 = deriveWindowsSyntheticSid("C:\\Users\\Alice\\Repo", "nonce-2");
    expect(sid1).toBe(sid2);
    expect(sid1).not.toBe(sid3);
    expect(sid1.startsWith(`${WINDOWS_SYNTHETIC_SID_PREFIX}-`)).toBe(true);

    const mockTier2Cap: OsSandboxCapability = {
      available: true,
      backend: "windows-restricted-token",
      platform: "win32",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: false,
      enforcesProcessTreeCleanup: true,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: false,
      windowsTier: "restricted_token",
      detail: "mock",
    };

    // Refuses wrapping if workspaceDir is C:\Users or C:\Users\<user> or C:\Windows\Temp.
    expect(() => wrapWindowsRestrictedToken("node.exe", ["-v"], { workspaceDir: "C:\\Users\\alice", networkAccess: true }, {
      platform: "win32",
      capability: mockTier2Cap,
      stepTmpDir: null,
      realpathSync: p => p,
    })).toThrow(/unsafe_windows_acl_target/);

    // Generates valid PowerShell + C# 5.0 P/Invoke runner script with Low-IL, Mandatory Labels, FILE_READ_DATA pin handles, and RevokeOnly.
    const script = buildWindowsRestrictedRunnerScript();
    expect(script).toContain("TOKEN_ADJUST_DEFAULT = 0x0080");
    expect(script).toContain("TokenIntegrityLevel = 25");
    expect(script).toContain("S-1-16-4096");
    expect(script).toContain("SetTokenInformation");
    expect(script).toContain("SetNamedSecurityInfoW");
    expect(script).toContain("S:(ML;OICI;NW;;;LW)");
    expect(script).toContain("S:(ML;OICI;NW;;;ME)");
    expect(script).toContain("S:(ML;;NW;;;ME)");
    expect(script).toContain("CreateFileW");
    expect(script).toContain("FILE_READ_DATA = 0x00000001");
    expect(script).toContain("DISABLE_MAX_PRIVILEGE = 0x00000001");
    expect(script).toContain("WRITE_RESTRICTED = 0x00000008");
    expect(script).toContain("DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED");
    expect(script).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000");
    expect(script).toContain("CREATE_SUSPENDED = 0x00000004");
    expect(script).toContain("CreateRestrictedToken");
    expect(script).toContain("CreateProcessAsUserW");
    expect(script).toContain("AssignProcessToJobObject");
    expect(script).toContain("TerminateProcess");
    expect(script).toContain("TerminateJobObject");
    expect(script).toContain("Console.CancelKeyPress");
    expect(script).toContain("[switch]$RevokeOnly");
    expect(script).toContain("RevokeOnly(");
    expect(script).toContain("RestoreMandatoryLabel");
    expect(script).toContain("gitDirNoDeletePaths");
    expect(script).toContain("sentinelPath");
    expect(script).toContain("RevokeSidFromDir");
    expect(script).toContain("IsForbiddenAclTarget");
    // $env:TEMP assignment happens AFTER Add-Type compiles C# so csc.exe stays outside child-writable tempDir.
    expect(script.indexOf("Add-Type -TypeDefinition")).toBeGreaterThan(-1);
    expect(script.indexOf("$env:TEMP = [string]$spec.tempDir")).toBeGreaterThan(script.indexOf("Add-Type -TypeDefinition"));
    // Ensure Windows PowerShell 5.1 C# 5.0 compiler compatibility (no C# 6+ out var / using var / null-conditional).
    expect(script).not.toMatch(/\bout\s+var\b/);
    expect(script).not.toMatch(/\busing\s+var\b/);
    expect(script).not.toContain("?.");

    // Resolve standard npm .cmd shim directly to node.exe + cli.js (bypassing cmd.exe, preserving JSON --settings and %COMSPEC% literally).
    const npmShimPath = "C:\\Users\\alice\\AppData\\Roaming\\npm\\pi-acp.cmd";
    const npmCliJs = "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\pi-acp\\dist\\cli.js";
    const npmNodeExe = "C:\\Users\\alice\\AppData\\Roaming\\npm\\node.exe";
    const npmShimContent = `@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pi-acp\\dist\\cli.js" %*\r\n`;
    const resolvedShim = resolveWindowsCmdShim(npmShimPath, {
      existsSync: p => p === npmShimPath || p === npmCliJs || p === npmNodeExe,
      statSync: () => ({ size: npmShimContent.length, isFile: () => true }),
      readFileSync: () => npmShimContent,
    });
    expect(resolvedShim).toEqual({ command: npmNodeExe, prefixArgs: [npmCliJs] });

    // Direct .exe wrapper shim resolves straight to .exe.
    const claudeCmd = "C:\\Users\\alice\\AppData\\Roaming\\npm\\claude.cmd";
    const claudeExe = "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe";
    const resolvedExeShim = resolveWindowsCmdShim(claudeCmd, {
      existsSync: p => p === claudeCmd || p === claudeExe,
      statSync: () => ({ size: 120, isFile: () => true }),
      readFileSync: () => `@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n`,
    });
    expect(resolvedExeShim).toEqual({ command: claudeExe, prefixArgs: [] });

    // BatBadBut-safe unresolved .cmd/.bat fallback: preserves paths/args with spaces cleanly and fails closed on % / ! / " / CR / LF / NUL.
    expect(buildWindowsCmdFallbackCommandLine("C:\\My Tools\\foo.cmd", ["hello world", "a&b", "plain"])).toBe(
      'cmd.exe /d /s /c ""C:\\My Tools\\foo.cmd" "hello world" "a&b" plain"',
    );
    expect(escapeWindowsCmdFallbackArg("foo & calc.exe")).toBe('"foo & calc.exe"');
    for (const unsafe of ["%COMSPEC%", "!PATH!", 'x" & calc.exe', '{"disableAllHooks":true}', "bad\r\ncalc.exe", "bad\0arg"]) {
      expect(() => escapeWindowsCmdFallbackArg(unsafe), unsafe).toThrow("unsafe_windows_batch_arg");
    }

    // Verify shim resolution + literal JSON --settings & %COMSPEC% preservation + sentinel-aware fallback cleanup().
    const writtenSpecs: Record<string, string> = {};
    const execCalls: Array<{ cmd: string; args: string[] }> = [];
    const removedDirs: string[] = [];
    let sentinelPresent = false;
    const stepBase = makeTempDir("nac-win-cleanup-test-");
    const wrapForCleanup = (hasSentinel: boolean) => {
      sentinelPresent = hasSentinel;
      execCalls.length = 0;
      removedDirs.length = 0;
      const stepSub = path.join(stepBase, hasSentinel ? "with-sentinel" : "no-sentinel");
      fs.mkdirSync(stepSub, { recursive: true });
      const res = wrapWindowsRestrictedToken(
        npmShimPath,
        ["--settings", '{"disableAllHooks":true}', "--literal", "%COMSPEC%"],
        { workspaceDir: "C:\\Users\\alice\\projects\\demo", networkAccess: true },
        {
          platform: "win32",
          powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
          capability: mockTier2Cap,
          realpathSync: p => p,
          mkdtempSync: () => stepSub,
          mkdirSync: (() => {}) as never,
          writeFileSync: ((p: string, data: string) => { writtenSpecs[p] = data; }) as never,
          existsSync: (p: string) => {
            if (p.endsWith("revoked.ok")) return sentinelPresent;
            return p === npmShimPath || p === npmCliJs || p === npmNodeExe || p.endsWith("powershell.exe");
          },
          statSync: () => ({ size: npmShimContent.length, isFile: () => true }),
          readFileSync: () => npmShimContent,
          execFileSync: ((cmd: string, args: string[]) => { execCalls.push({ cmd, args }); return ""; }) as never,
          rmSync: ((p: string) => { removedDirs.push(String(p)); }) as never,
        },
      );
      const specPath = res.args[res.args.indexOf("-SpecPath") + 1]!;
      const specObj = JSON.parse(writtenSpecs[specPath]!) as { command: string; args: string[]; gitDirNoDeletePaths: string[]; sentinelPath: string };
      expect(specObj.command).toBe(npmNodeExe);
      expect(specObj.args).toEqual([npmCliJs, "--settings", '{"disableAllHooks":true}', "--literal", "%COMSPEC%"]);
      expect(specObj.gitDirNoDeletePaths).toEqual(["C:\\Users\\alice\\projects\\demo\\.git"]);
      expect(specObj.sentinelPath.endsWith("revoked.ok")).toBe(true);
      res.cleanup?.();
    };

    // Normal exit (revoked.ok sentinel written by C# finally): skips -RevokeOnly fallback and removes stepDir.
    wrapForCleanup(true);
    expect(execCalls).toHaveLength(0);
    expect(removedDirs).toHaveLength(1);

    // Hard-killed exit (taskkill /F — revoked.ok missing): invokes -RevokeOnly fallback BEFORE removing stepDir.
    wrapForCleanup(false);
    expect(execCalls).toHaveLength(1);
    expect(execCalls[0]!.args).toEqual(expect.arrayContaining(["-File", "-SpecPath", "-RevokeOnly"]));
    expect(removedDirs).toHaveLength(1);

    // Verify virtual wrap produces PowerShell invocation without overriding parent TEMP before Add-Type
    // (runner.ps1 applies spec.tempDir after Add-Type right before spawning the Low-IL child).
    const wrapped = wrapWindowsRestrictedToken(
      "C:\\Program Files\\nodejs\\node.exe",
      ["-e", "console.log(1)"],
      { workspaceDir: "C:\\Users\\alice\\projects\\demo", networkAccess: true },
      {
        platform: "win32",
        powershellPath: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
        existsSync: () => true,
        capability: mockTier2Cap,
        stepTmpDir: null,
        realpathSync: p => p,
      },
    );
    expect(wrapped.command).toContain("powershell.exe");
    expect(wrapped.args).toEqual(expect.arrayContaining(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "-SpecPath"]));
    expect(wrapped.env).toBeUndefined();

    // Verify Tier 3 setup & atomic uninstall plans.
    const setupPlan = buildWindowsElevatedSetupPlan({ workspaceDirs: ["C:\\Users\\alice\\projects\\demo"] });
    expect(setupPlan.automaticInvocationForbidden).toBe(true);
    expect(setupPlan.forbidsUserProfileRootAcl).toBe(true);
    expect(setupPlan.firewallRuleGroup).toBe(WINDOWS_FIREWALL_RULE_GROUP);
    expect(setupPlan.sandboxUserPrefix).toBe(WINDOWS_SANDBOX_USER_PREFIX);
    expect(() => buildWindowsElevatedSetupPlan({ workspaceDirs: ["C:\\Users\\alice"] })).toThrow(/unsafe_windows_acl_target/);

    const uninstallPlan = buildWindowsElevatedUninstallPlan({ trackedWorkspaces: ["C:\\Users\\alice\\projects\\demo"] });
    expect(uninstallPlan.atomic).toBe(true);
    expect(uninstallPlan.steps.map(s => s.id)).toEqual([
      "remove_firewall_rules",
      "revoke_workspace_acls",
      "clear_dpapi_secrets",
      "remove_local_sandbox_users",
      "verify_zero_orphaned_sids",
    ]);
  });
});

describe("OS-native command sandbox — bridge runner & scheduler runtime integration", () => {
  it("computes Pi tool allowlist, engine state writable dirs, and expanded sandboxed command engines cleanly", () => {
    expect(piAllowedTools({ readOnly: true, restrictedScope: true, osSandboxed: true })).toBe("read,grep,find,ls");
    expect(piAllowedTools({ readOnly: false, restrictedScope: true, osSandboxed: false })).toBe("read,grep,find,ls,edit,write");
    expect(piAllowedTools({ readOnly: false, restrictedScope: true, osSandboxed: true })).toBe("read,grep,find,ls,edit,write,bash");

    // Engine state writable dirs cover all wrapped engines, honor overrides, and NEVER allow user home root.
    const fakeEnv = { HOME: "/home/alice", CLAUDE_CONFIG_DIR: "/home/alice/.claude-custom", XDG_DATA_HOME: "/home/alice/.xdg/data", XDG_STATE_HOME: "/home/alice/.xdg/state", XDG_CACHE_HOME: "/home/alice/.xdg/cache" };
    expect(resolveEngineStateWritableDirs("cc", "/work", fakeEnv, "linux").dirs).toEqual(["/home/alice/.claude-custom"]);
    expect(resolveEngineStateWritableDirs("opencode", "/work", fakeEnv, "linux").dirs).toEqual([
      "/home/alice/.xdg/data/opencode",
      "/home/alice/.xdg/state/opencode",
      "/home/alice/.xdg/cache/opencode",
    ]);
    expect(resolveEngineStateWritableDirs("cursor", "/work", fakeEnv, "linux").dirs).toEqual(["/home/alice/.cursor", "/home/alice/.config/cursor"]);
    expect(resolveEngineStateWritableDirs("grok", "/work", fakeEnv, "linux").dirs).toEqual(["/home/alice/.grok"]);
    expect(resolveEngineStateWritableDirs("hermes", "/work", fakeEnv, "linux").dirs).toEqual(["/home/alice/.hermes"]);
    expect(resolveEngineStateWritableDirs("openclaw", "/work", fakeEnv, "linux").dirs).toEqual(["/home/alice/.openclaw"]);
    expect(resolveEngineStateWritableDirs("antigravity", "/work", fakeEnv, "linux").dirs).toEqual(["/home/alice/.gemini/antigravity", "/home/alice/.antigravity"]);
    // Override pointing to HOME itself is stripped cleanly.
    expect(resolveEngineStateWritableDirs("kimi", "/work", { HOME: "/home/alice", KIMI_CODE_HOME: "/home/alice" }, "linux").dirs).toEqual([]);

    const okCap: OsSandboxCapability = {
      available: true,
      backend: "linux-bwrap",
      platform: "linux",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
      detail: "ok",
    };
    const expanded = resolveSandboxedCommandEngines(okCap, "linux");
    expect(expanded).toContain("codex");
    expect(expanded).toContain("cc");
    expect(expanded).toContain("pi");
    expect(expanded).toContain("kimi");
    expect(expanded).toContain("opencode");
    expect(expanded).toContain("cursor");
    expect(expanded).toContain("grok");

    expect(resolveSandboxedCommandEngines(null, "linux")).toEqual(["codex"]);
    expect(resolveSandboxedCommandEngines(null, "darwin")).toEqual(["codex", "cc"]);
  });

  it("wraps scoped ACP engine spawns with OS sandbox, allows safe execute calls, blocks dangerous & credential-reading commands when read-deny is absent, and runs cleanup", async () => {
    const cwd = makeTempDir("nac-acp-sandbox-");
    const opts = [{ optionId: "allow", name: "Allow", kind: "allow_once" as const }, { optionId: "deny", name: "Deny", kind: "reject_once" as const }];

    // Policy check: without osSandboxed, execute is rejected; with osSandboxed, safe execute is allowed while dangerous commands stay rejected.
    expect(defaultAcpPermissionPolicy(
      { sessionId: "s", options: opts, toolCall: { toolCallId: "1", kind: "execute", title: "Bash", rawInput: { command: "npm test" } } },
      { engine: "pi", cwd, readOnly: false, scope: ["src/**"], osSandboxed: false },
    )).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    expect(defaultAcpPermissionPolicy(
      { sessionId: "s", options: opts, toolCall: { toolCallId: "2", kind: "execute", title: "Bash", rawInput: { command: "npm test" } } },
      { engine: "pi", cwd, readOnly: false, scope: ["src/**"], osSandboxed: true, osSandboxEnforcesReadDeny: false },
    )).toEqual({ outcome: { outcome: "selected", optionId: "allow" } });

    expect(defaultAcpPermissionPolicy(
      { sessionId: "s", options: opts, toolCall: { toolCallId: "3", kind: "execute", title: "Bash", rawInput: { command: "git push origin main" } } },
      { engine: "pi", cwd, readOnly: false, scope: ["src/**"], osSandboxed: true, osSandboxEnforcesReadDeny: true },
    )).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    // Under Landlock / Windows Tier 2 (osSandboxEnforcesReadDeny: false), commands referencing ~/.ssh / ~/.aws / credentials are blocked!
    expect(defaultAcpPermissionPolicy(
      { sessionId: "s", options: opts, toolCall: { toolCallId: "4", kind: "execute", title: "Bash", rawInput: { command: "cat ~/.ssh/id_rsa" } } },
      { engine: "pi", cwd, readOnly: false, scope: ["src/**"], osSandboxed: true, osSandboxEnforcesReadDeny: false },
    )).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });
    expect(defaultAcpPermissionPolicy(
      { sessionId: "s", options: opts, toolCall: { toolCallId: "5", kind: "execute", title: "Bash", rawInput: { command: "type %USERPROFILE%\\.aws\\credentials" } } },
      { engine: "pi", cwd, readOnly: false, scope: ["src/**"], osSandboxed: true, osSandboxEnforcesReadDeny: false },
    )).toEqual({ outcome: { outcome: "selected", optionId: "deny" } });

    const cap: OsSandboxCapability = {
      available: true,
      backend: "macos-seatbelt",
      platform: "darwin",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: false,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
      detail: "mock",
    };
    const cleanupSpy = vi.fn();
    let capturedPolicy: OsSandboxPolicy | undefined;
    let spawnedBin = "";
    let spawnedArgs: string[] = [];
    const replies: Record<number, string> = {};

    const runner = createPortableStepRunner({
      platform: "darwin",
      allowedRoots: [cwd],
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      osSandbox: cap,
      wrapOsSandboxImpl: (cmd, args, policy) => {
        capturedPolicy = policy;
        return {
          command: "/usr/bin/sandbox-exec",
          args: ["-p", "(mock)", "--", cmd, ...args],
          env: { TMPDIR: "/tmp/mock-step" },
          capability: cap,
          cleanup: cleanupSpy,
        };
      },
      spawnImpl: ((bin: string, args: string[]) => {
        spawnedBin = bin;
        spawnedArgs = args;
        const c = makeFakeChild();
        let buf = "";
        const send = (msg: unknown) => c.stdout.write(JSON.stringify(msg) + "\n");
        c.stdin.on("data", chunk => {
          buf += String(chunk);
          for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
            else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-pi-sb" } });
            else if (msg.method === "session/prompt") {
              send({ jsonrpc: "2.0", id: 10, method: "session/request_permission", params: { sessionId: "sess-pi-sb", options: opts, toolCall: { toolCallId: "t1", kind: "execute", title: "bash", rawInput: { command: "npm test" } } } });
            } else if (msg.id === 10) {
              replies[10] = msg.result?.outcome?.optionId;
              send({ jsonrpc: "2.0", id: 11, method: "session/request_permission", params: { sessionId: "sess-pi-sb", options: opts, toolCall: { toolCallId: "t2", kind: "execute", title: "bash", rawInput: { command: "rm -rf /" } } } });
            } else if (msg.id === 11) {
              replies[11] = msg.result?.outcome?.optionId;
              send({ jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } });
            }
          }
        });
        return c;
      }) as never,
    });

    const res = await runner({ engine: "pi", cwd, prompt: "run tests", scope: ["src/**"] }, () => {}).done;
    expect(res.kind).toBe("done");
    expect(spawnedBin).toBe("/usr/bin/sandbox-exec");
    expect(spawnedArgs.slice(-1)).toEqual(["/usr/local/bin/pi-acp"]);
    expect(capturedPolicy).toMatchObject({ workspaceDir: cwd, networkAccess: true, protectGitMeta: true });
    expect(replies).toEqual({ 10: "allow", 11: "deny" });
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["protected", "write-only", "unavailable", "downgraded", "read-only"])(
    "native Pi only gets scoped shell access with active read/write confinement (%s)",
    async mode => {
      const cwd = makeTempDir("nac-pi-scoped-");
      const cap: OsSandboxCapability = {
        available: true, backend: "linux-bwrap", platform: "linux", enforcesFilesystemWrite: true,
        enforcesNetworkBlock: true, enforcesProcessTreeCleanup: true, enforcesGitMetaProtection: true,
        enforcesReadDeny: mode !== "write-only", detail: "mock",
      };
      const cleanup = vi.fn();
      const calls: string[][] = [];
      const runner = createPortableStepRunner({
        platform: "linux", allowedRoots: [cwd], resolveCliImpl: okCli, probeEgressImpl: directEgress,
        osSandbox: cap,
        wrapOsSandboxImpl: (cmd, args) => ({
          command: "/usr/bin/bwrap", args: ["--", cmd, ...args], cleanup,
          capability: { ...cap, available: mode !== "unavailable", enforcesReadDeny: cap.enforcesReadDeny && mode !== "downgraded" },
        }),
        spawnImpl: ((bin: string, args: string[]) => {
          calls.push([bin, ...args]);
          const child = makeFakeChild();
          setImmediate(() => {
            child.stdout.write(JSON.stringify({ type: "turn_end", message: {
              role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }],
            } }) + "\n");
            child.stdout.write(JSON.stringify({ type: "agent_end", messages: [] }) + "\n");
            child.exitCode = 0;
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          });
          return child;
        }) as never,
      });
      const result = await runner({ engine: "pi", model: "test", cwd, prompt: "run tests", scope: ["src/**"],
        readOnly: mode === "read-only" }, () => {}).done;
      if (mode === "downgraded") {
        expect(result).toEqual({ kind: "down", text: "pi_sandbox_capability_changed" });
        expect(calls).toHaveLength(0);
      } else {
        expect(result.kind).toBe("done");
        expect(calls).toHaveLength(1);
        const argv = calls[0]!;
        expect(argv).toContain("--tools");
        expect(argv[argv.indexOf("--tools") + 1]).toBe(mode === "read-only" ? "read,grep,find,ls" :
          mode === "protected" ? "read,grep,find,ls,edit,write,bash" : "read,grep,find,ls,edit,write");
        if (mode === "protected") expect(argv[0]).toBe("/usr/bin/bwrap");
      }
      expect(cleanup).toHaveBeenCalledTimes(mode === "read-only" ? 0 : 1);
    },
  );

  it("wraps scoped Linux Claude Code with outer OS sandbox so Bash works without macOS inner sandbox, and cleans up on exit", async () => {
    const cwd = makeTempDir("nac-cc-linux-sb-");
    const cap: OsSandboxCapability = {
      available: true,
      backend: "linux-bwrap",
      platform: "linux",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
      detail: "mock",
    };
    const cleanupSpy = vi.fn();
    let capturedArgs: string[] = [];
    const runner = createPortableStepRunner({
      platform: "linux",
      allowedRoots: [cwd],
      resolveCliImpl: okCli,
      probeEgressImpl: directEgress,
      osSandbox: cap,
      wrapOsSandboxImpl: (cmd, args) => ({
        command: "/usr/bin/bwrap",
        args: ["--ro-bind", "/", "/", "--", cmd, ...args],
        capability: cap,
        cleanup: cleanupSpy,
      }),
      spawnImpl: ((bin: string, args: string[]) => {
        expect(bin).toBe("/usr/bin/bwrap");
        capturedArgs = args;
        const c = makeFakeChild();
        setImmediate(() => {
          c.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }] } }) + "\n");
          c.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "tests green" }) + "\n");
          c.exitCode = 0;
          c.emit("exit", 0, null);
          c.emit("close", 0, null);
        });
        return c;
      }) as never,
    });

    const result = await runner({ engine: "cc", cwd, prompt: "run tests", scope: ["src/**"] }, () => {}).done;
    expect(result).toMatchObject({ kind: "done", text: "tests green" });
    const toolsIdx = capturedArgs.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(capturedArgs[toolsIdx + 1]).toBe("Read,Glob,Grep,Edit,Write,Bash");
    // Outer OS sandbox does not enable Claude Code's macOS-only inner sandbox settings block.
    const settingsIdx = capturedArgs.indexOf("--settings");
    expect(capturedArgs[settingsIdx + 1]).not.toContain('"sandbox":{"enabled":true');
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
  });

  it("wires SchedulerRuntime osSandbox into runnerFactory and expands sandboxedCommandEngines", async () => {
    const root = makeTempDir("nac-sched-rt-sb-");
    const workdir = path.join(root, "proj");
    fs.mkdirSync(workdir, { recursive: true });
    const now = Date.now();
    const okCap: OsSandboxCapability = {
      available: true,
      backend: "linux-bwrap",
      platform: "linux",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
      detail: "mock",
    };

    const ranEngines: string[] = [];
    const seenOsSandboxDeps: unknown[] = [];
    const runtime = createSchedulerRuntime(
      path.join(root, "state"),
      {
        osSandbox: okCap,
        allowedRoots: [workdir],
        quotaSources: {
          pi: async () => ({
            engine: "pi",
            plan: "API",
            sourceMode: "subscription",
            observedAt: now,
            sourceAt: now,
            windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
          }),
          cc: async () => ({
            engine: "cc",
            plan: "Max",
            sourceMode: "subscription",
            observedAt: now,
            sourceAt: now,
            windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
          }),
          codex: async () => ({
            engine: "codex",
            plan: "Plus",
            sourceMode: "subscription",
            observedAt: now,
            sourceAt: now,
            windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
          }),
        },
        runnerFactory: deps => {
          seenOsSandboxDeps.push(deps.osSandbox);
          return options => {
            ranEngines.push(options.engine);
            const usage = { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 };
            if (options.prompt.startsWith("你是规划员。")) {
              return {
                stop() {},
                done: Promise.resolve({
                  kind: "done",
                  usage,
                  costUsd: null,
                  text: JSON.stringify({
                    title: "测试 OS 沙箱",
                    order: { goal: "运行测试", deliverable: "ok.txt", done: ["测试通过"], scope: ["ok.txt"], askWhen: [] },
                    steps: [{ act: "运行单测", kind: "test", size: "S", brief: "执行测试", inputs: [], acceptance: "ok.txt 存在" }],
                  }),
                }),
              };
            }
            if (options.prompt.includes("动手之前先立一个承诺")) {
              return { stop() {}, done: Promise.resolve({ kind: "done", usage, costUsd: null, text: JSON.stringify({ make: "跑测试", minutes: 5, touch: ["ok.txt"], given: [] }) }) };
            }
            if (options.prompt.startsWith("你是检查员")) {
              return { stop() {}, done: Promise.resolve({ kind: "done", usage, costUsd: null, text: "结论：通过\n交回：核对完成。" }) };
            }
            fs.writeFileSync(path.join(options.cwd, "ok.txt"), "tested\n");
            return { stop() {}, done: Promise.resolve({ kind: "done", usage, costUsd: null, text: "交回：测试通过。" }) };
          };
        },
      },
      { canAskForTools: () => false },
    );
    cleanups.push(() => runtime.stop());

    expect(runtime.osSandbox).toEqual(okCap);
    expect(runtime.sandboxedCommandEngines).toContain("pi");
    expect(runtime.sandboxedCommandEngines).toContain("kimi");
    expect(runtime.sandboxedCommandEngines).toContain("opencode");
    expect(runtime.sandboxedCommandEngines).toContain("codex");
    const created = await runtime.kernel.create("用 Pi 跑测试", workdir, ["pi"]);
    const planDeadline = Date.now() + 5_000;
    while (runtime.kernel.works.get(created.id)?.status !== "planned" && Date.now() < planDeadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    const planned = runtime.kernel.works.get(created.id)!;
    expect(planned.status).toBe("planned");
    expect(planned.owner).toBe("pi");
    expect(runtime.kernel.go(created.id)).toBe(true);

    const deadline = Date.now() + 5_000;
    while (runtime.kernel.works.get(created.id)?.status !== "done" && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    const finalWork = runtime.kernel.works.get(created.id)!;
    expect(finalWork.status).toBe("done");
    const testStep = finalWork.steps.find(s => s.kind === "test");
    expect(testStep?.engine).toBe("pi");
    expect(ranEngines).toContain("pi");
    expect(seenOsSandboxDeps.length).toBeGreaterThan(0);
    expect(seenOsSandboxDeps.every(d => d === okCap)).toBe(true);

    // Contrast: with osSandbox explicitly disabled, runnerFactory receives osSandbox=false and sandboxedCommandEngines stays built-in only.
    const disabledRoot = makeTempDir("nac-sched-rt-nosb-");
    const disabledWorkdir = path.join(disabledRoot, "proj");
    fs.mkdirSync(disabledWorkdir, { recursive: true });
    const disabledSeenDeps: unknown[] = [];
    const disabledRuntime = createSchedulerRuntime(
      path.join(disabledRoot, "state"),
      {
        osSandbox: false,
        allowedRoots: [disabledWorkdir],
        quotaSources: {
          pi: async () => ({
            engine: "pi",
            plan: "API",
            sourceMode: "subscription",
            observedAt: now,
            sourceAt: now,
            windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
          }),
          codex: async () => ({
            engine: "codex",
            plan: "Plus",
            sourceMode: "subscription",
            observedAt: now,
            sourceAt: now,
            windows: [{ id: "five_hour", label: "5h", usedPercent: 10, resetsAt: now + 3_600_000, lengthMinutes: 300 }],
          }),
        },
        runnerFactory: deps => {
          disabledSeenDeps.push(deps.osSandbox);
          return options => {
            const usage = { input: 20, cacheRead: 0, cacheWrite: 0, output: 10 };
            if (options.prompt.startsWith("你是规划员。")) {
              return {
                stop() {},
                done: Promise.resolve({
                  kind: "done",
                  usage,
                  costUsd: null,
                  text: JSON.stringify({
                    title: "无沙箱回退",
                    order: { goal: "运行测试", deliverable: "ok.txt", done: ["测试通过"], scope: ["ok.txt"], askWhen: [] },
                    steps: [{ act: "运行单测", kind: "test", size: "S", brief: "执行测试", inputs: [], acceptance: "ok.txt 存在" }],
                  }),
                }),
              };
            }
            if (options.prompt.includes("动手之前先立一个承诺")) {
              return { stop() {}, done: Promise.resolve({ kind: "done", usage, costUsd: null, text: JSON.stringify({ make: "跑测试", minutes: 5, touch: ["ok.txt"], given: [] }) }) };
            }
            if (options.prompt.startsWith("你是检查员")) {
              return { stop() {}, done: Promise.resolve({ kind: "done", usage, costUsd: null, text: "结论：通过\n交回：核对完成。" }) };
            }
            fs.writeFileSync(path.join(options.cwd, "ok.txt"), "tested\n");
            return { stop() {}, done: Promise.resolve({ kind: "done", usage, costUsd: null, text: "交回：测试通过。" }) };
          };
        },
      },
      { canAskForTools: () => false },
    );
    cleanups.push(() => disabledRuntime.stop());
    expect(disabledRuntime.osSandbox).toBeNull();
    expect(disabledRuntime.sandboxedCommandEngines).not.toContain("pi");
    expect(disabledRuntime.sandboxedCommandEngines).toContain("codex");
    const disabledWork = await disabledRuntime.kernel.create("无沙箱测试", disabledWorkdir, ["pi"]);
    const dPlanDeadline = Date.now() + 5_000;
    while (disabledRuntime.kernel.works.get(disabledWork.id)?.status !== "planned" && Date.now() < dPlanDeadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    expect(disabledRuntime.kernel.works.get(disabledWork.id)?.status).toBe("planned");
    expect(disabledSeenDeps.length).toBeGreaterThan(0);
    expect(disabledSeenDeps.every(d => d === false)).toBe(true);
  });
});
