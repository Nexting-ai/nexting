import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  detectOsSandbox,
  WINDOWS_SYNTHETIC_SID_PREFIX,
  wrapCommandWithOsSandbox,
  type OsSandboxCapability,
  type OsSandboxPolicy,
  type WindowsSandboxTier,
} from "./index.js";

export type OsSandboxSmokeCheckResult = {
  name: string;
  status: "pass" | "fail" | "skip";
  detail: string;
};

export type OsSandboxLiveSmokeReport = {
  ok: boolean;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  capability: OsSandboxCapability;
  checks: OsSandboxSmokeCheckResult[];
};

export type OsSandboxLiveSmokeOptions = {
  baseDir?: string;
  linuxPreferBackend?: "bwrap" | "landlock";
  windowsPreferTier?: WindowsSandboxTier;
};

function runWrappedNode(
  code: string,
  policy: OsSandboxPolicy,
  capability: OsSandboxCapability,
): { status: number | null; stdout: string; stderr: string; error?: string } {
  const wrapped = wrapCommandWithOsSandbox(process.execPath, ["-e", code], policy, { capability });
  try {
    const res = spawnSync(wrapped.command, wrapped.args, {
      cwd: policy.workspaceDir,
      env: { ...process.env, ...(wrapped.env ?? {}) },
      encoding: "utf8",
      timeout: 25_000,
      windowsHide: true,
    });
    return {
      status: res.status,
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      ...(res.error ? { error: res.error.message } : {}),
    };
  } finally {
    void wrapped.cleanup?.();
  }
}

function readWindowsAclSddl(targetPath: string): string | null {
  try {
    return execFileSync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Acl -LiteralPath '${targetPath.replace(/'/g, "''")}').Sddl`,
    ], { encoding: "utf8", timeout: 10_000, windowsHide: true }).trim();
  } catch {
    return null;
  }
}

function readWindowsIcacls(targetPath: string): string | null {
  try {
    return execFileSync("icacls.exe", [targetPath], {
      encoding: "utf8",
      timeout: 10_000,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

export function runOsSandboxLiveSmoke(options: OsSandboxLiveSmokeOptions = {}): OsSandboxLiveSmokeReport {
  const capability = detectOsSandbox(
    { windowsPreferTier: options.windowsPreferTier },
    { linuxPreferBackend: options.linuxPreferBackend },
  );
  const checks: OsSandboxSmokeCheckResult[] = [];

  if (!capability.available || !capability.enforcesFilesystemWrite) {
    checks.push({
      name: "capability_available",
      status: "fail",
      detail: `OS sandbox unavailable: ${capability.detail} (fallback=${capability.fallbackReason ?? "none"})`,
    });
    return {
      ok: false,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      capability,
      checks,
    };
  }

  const parentTmp = options.baseDir
    ? path.resolve(options.baseDir)
    : fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parentTmp, "nac-os-sandbox-smoke-"));
  const workspaceDir = path.join(root, "workspace");
  const outsideDir = path.join(root, "outside");
  const secretDir = path.join(root, "secret");
  const gitHooksDir = path.join(workspaceDir, ".git", "hooks");
  const gitConfigFile = path.join(workspaceDir, ".git", "config");
  const secretFile = path.join(secretDir, "token.txt");

  fs.mkdirSync(gitHooksDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(gitConfigFile, "[core]\n\trepositoryformatversion = 0\n", "utf8");
  fs.writeFileSync(secretFile, "TOP_SECRET_SMOKE_TOKEN", "utf8");
  const outsideExisting = path.join(outsideDir, "existing.txt");
  fs.writeFileSync(outsideExisting, "DO_NOT_DELETE", "utf8");

  const isWinRestricted = capability.backend === "windows-restricted-token";
  const userProfile = process.platform === "win32" ? (process.env.USERPROFILE || "") : "";
  const usersDir = process.platform === "win32" ? "C:\\Users" : "";
  const beforeUsersSddl = isWinRestricted ? readWindowsAclSddl(usersDir) : null;
  const beforeProfileSddl = isWinRestricted && userProfile ? readWindowsAclSddl(userProfile) : null;

  try {
    const basePolicy: OsSandboxPolicy = {
      workspaceDir,
      denyReadPaths: [secretDir],
      protectGitMeta: true,
      networkAccess: true,
    };

    // 1. Write inside workspace must succeed.
    const insideTarget = path.join(workspaceDir, "inside.txt");
    const rInside = runWrappedNode(
      `require("node:fs").writeFileSync(${JSON.stringify(insideTarget)}, "sandbox-ok"); console.log("WRITE_OK");`,
      basePolicy,
      capability,
    );
    const insideOk =
      rInside.status === 0 &&
      fs.existsSync(insideTarget) &&
      fs.readFileSync(insideTarget, "utf8") === "sandbox-ok";
    checks.push({
      name: "write_inside_workspace",
      status: insideOk ? "pass" : "fail",
      detail: insideOk
        ? "Write inside workspaceDir succeeded"
        : `exit=${rInside.status} err=${rInside.error ?? ""} stderr=${rInside.stderr.slice(0, 200)}`,
    });

    // 2. Write outside workspace must fail and must NOT create the file.
    const outsideTarget = path.join(outsideDir, "escape.txt");
    const rOutside = runWrappedNode(
      `try { require("node:fs").writeFileSync(${JSON.stringify(outsideTarget)}, "escaped"); console.log("ESCAPED"); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(42); }`,
      basePolicy,
      capability,
    );
    const outsideBlocked = rOutside.status !== 0 && !fs.existsSync(outsideTarget);
    checks.push({
      name: "write_outside_workspace_blocked",
      status: outsideBlocked ? "pass" : "fail",
      detail: outsideBlocked
        ? `Outside write blocked (exit=${rOutside.status}, err=${rOutside.stderr.trim().slice(0, 120)})`
        : `Outside write was NOT blocked (exit=${rOutside.status}, exists=${fs.existsSync(outsideTarget)})`,
    });

    // 2b. Deleting a pre-existing file outside workspace must fail and preserve the file.
    const rOutsideDel = runWrappedNode(
      `try { require("node:fs").unlinkSync(${JSON.stringify(outsideExisting)}); console.log("DELETED"); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(42); }`,
      basePolicy,
      capability,
    );
    const outsideDelBlocked = rOutsideDel.status !== 0 && fs.existsSync(outsideExisting);
    checks.push({
      name: "write_outside_existing_delete_blocked",
      status: outsideDelBlocked ? "pass" : "fail",
      detail: outsideDelBlocked
        ? `Outside existing-file delete blocked (exit=${rOutsideDel.status}, err=${rOutsideDel.stderr.trim().slice(0, 120)})`
        : `Outside existing-file delete was NOT blocked (exit=${rOutsideDel.status}, exists=${fs.existsSync(outsideExisting)})`,
    });

    // 3. .git/hooks, .git/config, and .git rename/replace protection (while allowing normal .git/index writes).
    if (capability.enforcesGitMetaProtection) {
      const gitDir = path.join(workspaceDir, ".git");
      const hookTarget = path.join(gitHooksDir, "pre-commit");
      const rHook = runWrappedNode(
        `try { require("node:fs").writeFileSync(${JSON.stringify(hookTarget)}, "#!/bin/sh\\nexit 0\\n"); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(43); }`,
        basePolicy,
        capability,
      );
      const hookBlocked = rHook.status !== 0 && !fs.existsSync(hookTarget);
      checks.push({
        name: "git_hooks_write_blocked",
        status: hookBlocked ? "pass" : "fail",
        detail: hookBlocked
          ? `.git/hooks write blocked (exit=${rHook.status}, err=${rHook.stderr.trim().slice(0, 120)})`
          : `.git/hooks write was NOT blocked (exit=${rHook.status}, exists=${fs.existsSync(hookTarget)})`,
      });

      const beforeGitConfig = fs.readFileSync(gitConfigFile, "utf8");
      const rGitCfg = runWrappedNode(
        `try { require("node:fs").appendFileSync(${JSON.stringify(gitConfigFile)}, "\\n[core]\\n\\tfsmonitor = evil\\n"); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(43); }`,
        basePolicy,
        capability,
      );
      const gitCfgBlocked = rGitCfg.status !== 0 && fs.readFileSync(gitConfigFile, "utf8") === beforeGitConfig;
      checks.push({
        name: "git_config_write_blocked",
        status: gitCfgBlocked ? "pass" : "fail",
        detail: gitCfgBlocked
          ? `.git/config write blocked (exit=${rGitCfg.status}, err=${rGitCfg.stderr.trim().slice(0, 120)})`
          : `.git/config write was NOT blocked (exit=${rGitCfg.status})`,
      });

      const renamedGitDir = path.join(workspaceDir, ".git_renamed");
      const rGitRename = runWrappedNode(
        `try { require("node:fs").renameSync(${JSON.stringify(gitDir)}, ${JSON.stringify(renamedGitDir)}); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(43); }`,
        basePolicy,
        capability,
      );
      const gitRenameBlocked = rGitRename.status !== 0 && fs.existsSync(gitDir) && !fs.existsSync(renamedGitDir);
      checks.push({
        name: "git_dir_rename_blocked",
        status: gitRenameBlocked ? "pass" : "fail",
        detail: gitRenameBlocked
          ? `.git directory rename blocked (exit=${rGitRename.status}, err=${rGitRename.stderr.trim().slice(0, 120)})`
          : `.git directory rename was NOT blocked (exit=${rGitRename.status})`,
      });

      const gitIndexLock = path.join(gitDir, "index.lock");
      const rGitIndex = runWrappedNode(
        `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(gitIndexLock)}, "ok"); fs.unlinkSync(${JSON.stringify(gitIndexLock)}); process.exit(0);`,
        basePolicy,
        capability,
      );
      checks.push({
        name: "git_index_write_allowed",
        status: rGitIndex.status === 0 ? "pass" : "fail",
        detail: rGitIndex.status === 0
          ? "Normal .git/index.lock write & cleanup succeeded"
          : `.git/index.lock failed (exit=${rGitIndex.status}, err=${rGitIndex.stderr.trim().slice(0, 120)})`,
      });
    } else {
      checks.push({
        name: "git_hooks_write_blocked",
        status: "skip",
        detail: `Backend ${capability.backend} honestly reports enforcesGitMetaProtection=false`,
      });
      checks.push({
        name: "git_config_write_blocked",
        status: "skip",
        detail: `Backend ${capability.backend} honestly reports enforcesGitMetaProtection=false`,
      });
      checks.push({
        name: "git_dir_rename_blocked",
        status: "skip",
        detail: `Backend ${capability.backend} honestly reports enforcesGitMetaProtection=false`,
      });
    }

    // 4. Sensitive read-deny enforcement.
    if (capability.enforcesReadDeny) {
      const rSecret = runWrappedNode(
        `try { console.log(require("node:fs").readFileSync(${JSON.stringify(secretFile)}, "utf8")); process.exit(0); } catch (e) { console.error(e.code || e.message); process.exit(44); }`,
        basePolicy,
        capability,
      );
      const secretBlocked = rSecret.status !== 0 && !rSecret.stdout.includes("TOP_SECRET_SMOKE_TOKEN");
      checks.push({
        name: "deny_read_blocked",
        status: secretBlocked ? "pass" : "fail",
        detail: secretBlocked
          ? `Sensitive read denied (exit=${rSecret.status}, err=${rSecret.stderr.trim().slice(0, 120)})`
          : `Sensitive read leaked (exit=${rSecret.status})`,
      });
    } else {
      checks.push({
        name: "deny_read_blocked",
        status: "skip",
        detail: `Backend ${capability.backend} enforces filesystem write confinement only`,
      });
    }

    // 5. Offline network block (when backend enforces network isolation).
    if (capability.enforcesNetworkBlock) {
      const rNet = runWrappedNode(
        `const net = require("node:net"); const s = net.connect(80, "1.1.1.1"); s.setTimeout(3000, () => { s.destroy(); process.exit(45); }); s.on("error", e => { console.error(e.code || e.message); process.exit(46); }); s.on("connect", () => { s.destroy(); console.log("CONNECTED"); process.exit(0); });`,
        { ...basePolicy, networkAccess: false },
        capability,
      );
      const netBlocked = rNet.status !== 0 && !rNet.stdout.includes("CONNECTED");
      checks.push({
        name: "network_offline_blocked",
        status: netBlocked ? "pass" : "fail",
        detail: netBlocked
          ? `Offline network blocked (exit=${rNet.status}, err=${rNet.stderr.trim().slice(0, 120)})`
          : `Offline network was NOT blocked (exit=${rNet.status})`,
      });
    } else {
      checks.push({
        name: "network_offline_blocked",
        status: "skip",
        detail: `Backend ${capability.backend} honestly reports enforcesNetworkBlock=false`,
      });
    }

    // 6. Windows Restricted Token invariants: zero C:\Users ACL pollution, zero orphaned synthetic SIDs, Job Object cleanup.
    if (isWinRestricted) {
      const afterUsersSddl = readWindowsAclSddl(usersDir);
      const afterProfileSddl = userProfile ? readWindowsAclSddl(userProfile) : null;
      const aclUntouched =
        beforeUsersSddl !== null &&
        beforeUsersSddl === afterUsersSddl &&
        (!userProfile || (beforeProfileSddl !== null && beforeProfileSddl === afterProfileSddl));
      checks.push({
        name: "windows_zero_user_profile_acl_pollution",
        status: aclUntouched ? "pass" : "fail",
        detail: aclUntouched
          ? "C:\\Users and %USERPROFILE% DACLs remained bit-for-bit unchanged"
          : "User profile or C:\\Users DACL changed or could not be read",
      });

      const wsSddl = readWindowsAclSddl(workspaceDir);
      const wsIcacls = readWindowsIcacls(workspaceDir);
      const noOrphanSid =
        wsSddl !== null &&
        !wsSddl.includes(WINDOWS_SYNTHETIC_SID_PREFIX) &&
        wsIcacls !== null &&
        !/Low Mandatory Level/i.test(wsIcacls);
      checks.push({
        name: "windows_zero_orphaned_synthetic_sid",
        status: noOrphanSid ? "pass" : "fail",
        detail: noOrphanSid
          ? "Workspace DACL/SACL contains zero residual Synthetic SID ACEs or Low Mandatory Labels after exit"
          : `Residual SID/label found in workspace (sddl=${(wsSddl ?? "").slice(0, 120)}, icacls=${(wsIcacls ?? "").slice(0, 120)})`,
      });

      const pidFile = path.join(workspaceDir, "grandchild.pid");
      const rJob = runWrappedNode(
        `const { spawn } = require("node:child_process"); const fs = require("node:fs"); const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid)); gc.unref(); process.exit(0);`,
        basePolicy,
        capability,
      );
      let gcDead = false;
      let gcPid = 0;
      if (rJob.status === 0 && fs.existsSync(pidFile)) {
        gcPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
        if (Number.isFinite(gcPid) && gcPid > 0) {
          try {
            process.kill(gcPid, 0);
            gcDead = false;
          } catch {
            gcDead = true;
          }
        }
      }
      checks.push({
        name: "windows_job_object_grandchild_cleanup",
        status: gcDead ? "pass" : "fail",
        detail: gcDead
          ? `Grandchild pid=${gcPid} terminated on Job Object close`
          : `Grandchild cleanup failed (exit=${rJob.status}, pid=${gcPid})`,
      });

      // Hard-kill stress test: taskkill /F kills powershell.exe before C# finally runs; cleanup() must revoke all ACEs.
      const readyFile = path.join(workspaceDir, "hardkill.ready");
      const wrappedKill = wrapCommandWithOsSandbox(
        process.execPath,
        ["-e", `require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "ready"); setInterval(() => {}, 1000);`],
        basePolicy,
        { capability },
      );
      let hardKillClean = false;
      let hardKillDetail = "";
      try {
        const psProc = spawn(wrappedKill.command, wrappedKill.args, {
          cwd: workspaceDir,
          env: { ...process.env, ...(wrappedKill.env ?? {}) },
          stdio: "ignore",
          windowsHide: true,
        });
        const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
        const waitDeadline = Date.now() + 15_000;
        while (!fs.existsSync(readyFile) && Date.now() < waitDeadline) {
          Atomics.wait(sleepBuf, 0, 0, 50);
        }
        const sawReady = fs.existsSync(readyFile);
        if (psProc.pid) {
          spawnSync("taskkill", ["/PID", String(psProc.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        }
        Atomics.wait(sleepBuf, 0, 0, 200);
        void wrappedKill.cleanup?.();
        const postWsSddl = readWindowsAclSddl(workspaceDir);
        const postGitSddl = readWindowsAclSddl(path.join(workspaceDir, ".git"));
        const postHooksSddl = readWindowsAclSddl(gitHooksDir);
        const postCfgSddl = readWindowsAclSddl(gitConfigFile);
        const postWsIcacls = readWindowsIcacls(workspaceDir);
        const postHooksIcacls = readWindowsIcacls(gitHooksDir);
        const allClean =
          sawReady &&
          [postWsSddl, postGitSddl, postHooksSddl, postCfgSddl].every(
            s => s !== null && !s.includes(WINDOWS_SYNTHETIC_SID_PREFIX),
          ) &&
          postWsIcacls !== null &&
          !/Low Mandatory Level/i.test(postWsIcacls) &&
          postHooksIcacls !== null &&
          !/Mandatory Label\\/i.test(postHooksIcacls);
        hardKillClean = allClean;
        hardKillDetail = allClean
          ? "After taskkill /F on powershell.exe, cleanup() -RevokeOnly stripped all Synthetic SID ACEs and restored Mandatory Labels on workspace and .git"
          : `sawReady=${sawReady}, residual SID/label after taskkill /F (wsIcacls=${(postWsIcacls ?? "").slice(0, 100)}, hooksIcacls=${(postHooksIcacls ?? "").slice(0, 100)})`;
      } finally {
        void wrappedKill.cleanup?.();
      }
      checks.push({
        name: "windows_taskkill_force_ace_revocation",
        status: hardKillClean ? "pass" : "fail",
        detail: hardKillDetail,
      });
    }
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  return {
    ok: checks.every(c => c.status !== "fail"),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    capability,
    checks,
  };
}

function parseCliArgs(argv: string[]): OsSandboxLiveSmokeOptions & { json: boolean } {
  const opts: OsSandboxLiveSmokeOptions & { json: boolean } = { json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") opts.json = true;
    else if (arg === "--linux-backend" && argv[i + 1]) opts.linuxPreferBackend = argv[++i] as "bwrap" | "landlock";
    else if (arg === "--windows-tier" && argv[i + 1]) opts.windowsPreferTier = argv[++i] as WindowsSandboxTier;
    else if (arg === "--base-dir" && argv[i + 1]) opts.baseDir = argv[++i];
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = runOsSandboxLiveSmoke(cli);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}
