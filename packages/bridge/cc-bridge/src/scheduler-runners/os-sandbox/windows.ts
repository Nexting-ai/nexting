import { execFileSync as nodeExecFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeSandboxPath,
  canonicalizeSandboxPath,
  findExecutableOnPath,
  makeUnavailableCapability,
  type OsSandboxCapability,
  type OsSandboxDetectOptions,
  type OsSandboxPolicy,
  type OsSandboxWrapResult,
  type WindowsBuildVersion,
  type WindowsElevatedSandboxState,
  type WindowsSandboxTier,
} from "./types.js";

/** Fixed Resource Manager authority (S-1-9) prefix reserved for Nexting synthetic workspace SIDs. */
export const WINDOWS_SYNTHETIC_SID_PREFIX = "S-1-9-1314957381";
export const WINDOWS_FIREWALL_RULE_GROUP = "NextingAgentSandbox";
export const WINDOWS_SANDBOX_USER_PREFIX = "NextingSandbox_";

export type WindowsSandboxErrorClassification = {
  state: WindowsElevatedSandboxState;
  diagnosticCode: string;
  retryable: boolean;
  win32Code?: number;
  summary: string;
};

export type WindowsElevatedPlanStep = {
  id: string;
  title: string;
  action: string;
  verification: string;
};

export type WindowsElevatedSetupPlan = {
  mode: "windows-elevated";
  requiresElevation: true;
  automaticInvocationForbidden: true;
  rollbackOnFailure: true;
  firewallRuleGroup: string;
  sandboxUserPrefix: string;
  forbidsUserProfileRootAcl: true;
  steps: readonly WindowsElevatedPlanStep[];
};

export type WindowsElevatedUninstallPlan = {
  mode: "windows-elevated";
  atomic: true;
  requiresElevation: true;
  firewallRuleGroup: string;
  sandboxUserPrefix: string;
  steps: readonly WindowsElevatedPlanStep[];
};

export type WindowsSandboxDeps = {
  platform?: NodeJS.Platform;
  arch?: string;
  windowsBuild?: string | WindowsBuildVersion | null;
  mxcRunnerPath?: string;
  mxcPolicyEnabled?: boolean;
  probeMxcRunner?: (runnerPath: string) => boolean;
  elevatedRunnerPath?: string;
  powershellPath?: string;
  existsSync?: (p: string) => boolean;
  statSync?: (p: string) => { size: number; isFile(): boolean };
  readFileSync?: (p: string, encoding: BufferEncoding) => string;
  realpathSync?: (p: string) => string;
  execFileSync?: typeof nodeExecFileSync;
  mkdtempSync?: (prefix: string) => string;
  mkdirSync?: typeof fs.mkdirSync;
  writeFileSync?: typeof fs.writeFileSync;
  rmSync?: typeof fs.rmSync;
  env?: NodeJS.ProcessEnv;
  capability?: OsSandboxCapability;
  /** Override per-step temp directory; pass null in unit tests to skip writing files to disk. */
  stepTmpDir?: string | null;
  /** Deterministic nonce for synthetic SID generation (defaults to random UUID per wrap). */
  syntheticSidNonce?: string;
};

export function parseWindowsBuildVersion(raw: string | null | undefined): WindowsBuildVersion | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  const minor = Number.parseInt(match[2]!, 10);
  const build = Number.parseInt(match[3]!, 10);
  const ubr = match[4] !== undefined ? Number.parseInt(match[4], 10) : 0;
  if (![major, minor, build, ubr].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  return { major, minor, build, ubr, raw: `${major}.${minor}.${build}.${ubr}` };
}

/**
 * Native Microsoft Execution Containers (MXC) threshold:
 * Windows 11 24H2 >= 26100.9278, Windows 11 25H2 >= 26200.9278, or >= 26300.
 */
export function supportsWindowsMxcBuild(version: WindowsBuildVersion | string | null | undefined): boolean {
  const parsed = typeof version === "string" ? parseWindowsBuildVersion(version) : (version ?? null);
  if (!parsed) return false;
  if (parsed.major > 10) return true;
  if (parsed.major < 10) return false;
  if (parsed.build >= 26300) return true;
  if (parsed.build === 26200 && parsed.ubr >= 9278) return true;
  if (parsed.build === 26100 && parsed.ubr >= 9278) return true;
  return false;
}

export function detectWindowsBuildVersion(deps: WindowsSandboxDeps = {}): WindowsBuildVersion | null {
  if (deps.windowsBuild !== undefined) {
    return typeof deps.windowsBuild === "string"
      ? parseWindowsBuildVersion(deps.windowsBuild)
      : deps.windowsBuild;
  }
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") return null;
  const execFn = deps.execFileSync ?? nodeExecFileSync;
  try {
    const regOut = String(execFn("reg.exe", [
      "query",
      "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3_000 }));
    const buildMatch = regOut.match(/CurrentBuildNumber\s+REG_SZ\s+(\d+)/i);
    const ubrMatch = regOut.match(/\bUBR\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    const majorMatch = regOut.match(/CurrentMajorVersionNumber\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    const minorMatch = regOut.match(/CurrentMinorVersionNumber\s+REG_DWORD\s+0x([0-9a-f]+)/i);
    if (buildMatch) {
      const major = majorMatch ? Number.parseInt(majorMatch[1]!, 16) : 10;
      const minor = minorMatch ? Number.parseInt(minorMatch[1]!, 16) : 0;
      const build = Number.parseInt(buildMatch[1]!, 10);
      const ubr = ubrMatch ? Number.parseInt(ubrMatch[1]!, 16) : 0;
      return { major, minor, build, ubr, raw: `${major}.${minor}.${build}.${ubr}` };
    }
  } catch {
    // Fall back to os.release() when registry query is unavailable.
  }
  return parseWindowsBuildVersion(os.release());
}

/**
 * Generates a valid Win32 Resource Manager Synthetic SID (S-1-9-1314957381-r1-r2-r3).
 * Deterministic for a given (workspaceDir, nonce) pair.
 */
export function deriveWindowsSyntheticSid(workspaceDir: string, nonce = ""): string {
  assertSafeSandboxPath(workspaceDir, "workspace_dir");
  const normalized = workspaceDir.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const digest = crypto
    .createHash("sha256")
    .update(`nexting-win-sandbox\0${normalized}\0${nonce}`)
    .digest();
  const r1 = (digest.readUInt32BE(0) & 0x7fffffff) || 1;
  const r2 = (digest.readUInt32BE(4) & 0x7fffffff) || 1;
  const r3 = (digest.readUInt32BE(8) & 0x7fffffff) || 1;
  return `${WINDOWS_SYNTHETIC_SID_PREFIX}-${r1}-${r2}-${r3}`;
}

/**
 * Invariant guard: NEVER allow sandbox ACL writes on drive roots, C:\Users, C:\Users\<user>,
 * %USERPROFILE%, C:\Windows (or any subdir), C:\Program Files* (or any subdir), C:\ProgramData (or any subdir),
 * or UNC roots.
 */
export function isForbiddenWindowsAclTarget(rawPath: string, env?: NodeJS.ProcessEnv): boolean {
  const normalized = rawPath.trim().replace(/\//g, "\\").replace(/\\+$/, "");
  if (!normalized) return true;
  if (/^\\\\/.test(normalized)) return true;
  if (/^[a-z]:$/i.test(normalized)) return true;
  // Exact X:\Users or X:\Users\<username>
  if (/^[a-z]:\\users$/i.test(normalized)) return true;
  if (/^[a-z]:\\users\\[^\\]+$/i.test(normalized)) return true;
  // System roots and any subdirectory beneath them (Windows, Program Files, Program Files (x86), ProgramData, System Volume Information).
  if (/^[a-z]:\\(?:windows|program files|program files \(x86\)|programdata|system volume information)(?:\\|$)/i.test(normalized)) {
    return true;
  }
  const userProfile = (env?.USERPROFILE ?? process.env.USERPROFILE ?? "").trim().replace(/\//g, "\\").replace(/\\+$/, "");
  if (userProfile && normalized.toLowerCase() === userProfile.toLowerCase()) {
    return true;
  }
  return false;
}

export function assertSafeWindowsAclTarget(rawPath: string, env?: NodeJS.ProcessEnv): string {
  assertSafeSandboxPath(rawPath, "windows_acl_target");
  if (isForbiddenWindowsAclTarget(rawPath, env)) {
    throw new Error(`unsafe_windows_acl_target:${rawPath}`);
  }
  return rawPath;
}

export function classifyWindowsSandboxError(
  codeOrMsg: number | string | { code?: number | string; message?: string },
): WindowsSandboxErrorClassification {
  let codeNum: number | undefined;
  let text = "";
  const extractCodeFromText = (s: string): number | undefined => {
    const high = s.match(/\b(1223|740|1385|1450|1920)\b/);
    if (high) return Number.parseInt(high[1]!, 10);
    // Require explicit error-code phrasing for Win32 code 5 so version strings like "PowerShell 5.1" do not false-positive.
    const explicit5 = s.match(/(?:win32|error|err|code|exit|hresult)[\s:=#]+(?:0x0*5|5)\b/i);
    if (explicit5) return 5;
    return undefined;
  };
  if (typeof codeOrMsg === "number") {
    codeNum = codeOrMsg;
    text = String(codeOrMsg);
  } else if (typeof codeOrMsg === "string") {
    text = codeOrMsg;
    codeNum = extractCodeFromText(codeOrMsg);
  } else if (codeOrMsg && typeof codeOrMsg === "object") {
    if (typeof codeOrMsg.code === "number") codeNum = codeOrMsg.code;
    else if (typeof codeOrMsg.code === "string" && /^\d+$/.test(codeOrMsg.code)) codeNum = Number.parseInt(codeOrMsg.code, 10);
    text = `${codeOrMsg.code ?? ""} ${codeOrMsg.message ?? ""}`.trim();
    if (codeNum === undefined) {
      codeNum = extractCodeFromText(text);
    }
  }

  if (codeNum === 1223 || /ERROR_CANCELLED|operation was canceled by the user/i.test(text)) {
    return {
      state: "uac_cancelled",
      diagnosticCode: "WIN32_1223_UAC_CANCELLED",
      retryable: true,
      win32Code: 1223,
      summary: "User cancelled the UAC elevation prompt (Win32 1223).",
    };
  }
  if (codeNum === 740 || /ERROR_ELEVATION_REQUIRED|requires elevation/i.test(text)) {
    return {
      state: "uac_cancelled",
      diagnosticCode: "WIN32_740_ELEVATION_REQUIRED",
      retryable: true,
      win32Code: 740,
      summary: "Requested elevated sandbox operation requires explicit user UAC approval (Win32 740).",
    };
  }
  if (codeNum === 1385 || /ERROR_LOGON_TYPE_NOT_GRANTED|logon type/i.test(text)) {
    return {
      state: "blocked_gpo",
      diagnosticCode: "WIN32_1385_LOGON_POLICY",
      retryable: false,
      win32Code: 1385,
      summary: "Local or domain Group Policy blocks the requested logon type for elevated sandbox (Win32 1385).",
    };
  }
  if (codeNum === 1450 || /ERROR_NO_SYSTEM_RESOURCES|insufficient system resources/i.test(text)) {
    return {
      state: "blocked_gpo",
      diagnosticCode: "WIN32_1450_SYSTEM_RESOURCES",
      retryable: false,
      win32Code: 1450,
      summary: "System policy or desktop heap quota prevented sandbox startup (Win32 1450).",
    };
  }
  if (codeNum === 1920 || /ERROR_CANT_ACCESS_FILE|WindowsApps|MSIX/i.test(text)) {
    return {
      state: "path_inaccessible",
      diagnosticCode: "WIN32_1920_PATH_INACCESSIBLE",
      retryable: false,
      win32Code: 1920,
      summary: "Target executable or reparse point (such as WindowsApps/MSIX) is inaccessible to the sandbox principal (Win32 1920).",
    };
  }
  if (codeNum === 5 || /ERROR_ACCESS_DENIED|EACCES|access is denied/i.test(text)) {
    return {
      state: "av_blocked",
      diagnosticCode: "WIN32_5_ACCESS_DENIED",
      retryable: false,
      win32Code: 5,
      summary: "Access denied (Win32 5), often caused by endpoint protection or restricted ACLs.",
    };
  }
  return {
    state: "error",
    diagnosticCode: "WIN32_UNKNOWN_ERROR",
    retryable: false,
    ...(codeNum !== undefined ? { win32Code: codeNum } : {}),
    summary: text ? `Windows sandbox error: ${text.slice(0, 180)}` : "Unknown Windows sandbox error.",
  };
}

export function buildWindowsElevatedSetupPlan(options: {
  workspaceDirs?: readonly string[];
  offlineFirewall?: boolean;
} = {}): WindowsElevatedSetupPlan {
  const safeWorkspaces = (options.workspaceDirs ?? []).map(p => assertSafeWindowsAclTarget(p));
  return {
    mode: "windows-elevated",
    requiresElevation: true,
    automaticInvocationForbidden: true,
    rollbackOnFailure: true,
    firewallRuleGroup: WINDOWS_FIREWALL_RULE_GROUP,
    sandboxUserPrefix: WINDOWS_SANDBOX_USER_PREFIX,
    forbidsUserProfileRootAcl: true,
    steps: [
      {
        id: "create_sandbox_principal",
        title: "Create dedicated low-privilege local sandbox account",
        action: `Create local user prefixed with ${WINDOWS_SANDBOX_USER_PREFIX}, remove from Administrators/Users interactive groups, and store its generated secret using DPAPI CurrentUser scope.`,
        verification: "Verify account exists locally with non-admin membership and DPAPI secret decrypts under current user.",
      },
      {
        id: "validate_logon_policy",
        title: "Verify GPO logon policy and executable reachability",
        action: "Verify logon rights (diagnose Win32 1385/1450) and ensure target CLIs are not blocked by MSIX/WindowsApps reparse restrictions (Win32 1920).",
        verification: "Confirm non-interactive token logon succeeds without modifying C:\\Users root ACLs.",
      },
      {
        id: "configure_firewall_rules",
        title: "Configure tagged Windows Firewall outbound rules",
        action: options.offlineFirewall === false
          ? `Register empty firewall rule group ${WINDOWS_FIREWALL_RULE_GROUP} (network access enabled by policy).`
          : `Create outbound block rules for sandbox principal tagged under firewall group ${WINDOWS_FIREWALL_RULE_GROUP} for offline steps.`,
        verification: `Query Get-NetFirewallRule -Group '${WINDOWS_FIREWALL_RULE_GROUP}' to confirm exact expected rule set.`,
      },
      {
        id: "scope_workspace_acls",
        title: "Scope explicit workspace ACLs (zero C:\\Users ACL pollution)",
        action: safeWorkspaces.length > 0
          ? `Grant workspace-only Modify ACEs to sandbox principal on ${safeWorkspaces.length} approved workspace path(s); never modify C:\\Users or user profile root.`
          : "Defer per-step workspace ACL grants to execution time; never modify C:\\Users or user profile root.",
        verification: "Confirm C:\\Users and C:\\Users\\<user> DACLs remain bit-for-bit unchanged.",
      },
    ],
  };
}

export function buildWindowsElevatedUninstallPlan(options: {
  trackedWorkspaces?: readonly string[];
} = {}): WindowsElevatedUninstallPlan {
  const safeWorkspaces = (options.trackedWorkspaces ?? []).map(p => assertSafeWindowsAclTarget(p));
  return {
    mode: "windows-elevated",
    atomic: true,
    requiresElevation: true,
    firewallRuleGroup: WINDOWS_FIREWALL_RULE_GROUP,
    sandboxUserPrefix: WINDOWS_SANDBOX_USER_PREFIX,
    steps: [
      {
        id: "remove_firewall_rules",
        title: "Remove tagged Windows Firewall rules",
        action: `Remove all Windows Firewall rules in group ${WINDOWS_FIREWALL_RULE_GROUP}.`,
        verification: `Confirm Get-NetFirewallRule -Group '${WINDOWS_FIREWALL_RULE_GROUP}' returns zero rules.`,
      },
      {
        id: "revoke_workspace_acls",
        title: "Revoke workspace synthetic SID and sandbox user ACEs",
        action: safeWorkspaces.length > 0
          ? `Strip all ${WINDOWS_SYNTHETIC_SID_PREFIX}-* and ${WINDOWS_SANDBOX_USER_PREFIX}* ACEs from ${safeWorkspaces.length} tracked workspace(s).`
          : `Strip all ${WINDOWS_SYNTHETIC_SID_PREFIX}-* and ${WINDOWS_SANDBOX_USER_PREFIX}* ACEs from registered workspaces.`,
        verification: "Inspect explicit DACL entries on each workspace and confirm zero sandbox SIDs remain.",
      },
      {
        id: "clear_dpapi_secrets",
        title: "Delete DPAPI-protected sandbox credential blobs",
        action: "Shred and delete stored DPAPI credential files under local bridge state directory.",
        verification: "Confirm credential state file no longer exists on disk.",
      },
      {
        id: "remove_local_sandbox_users",
        title: "Delete local sandbox user accounts",
        action: `Remove all local accounts matching ${WINDOWS_SANDBOX_USER_PREFIX}* and any residual local profile folders created for them.`,
        verification: `Confirm Get-LocalUser '${WINDOWS_SANDBOX_USER_PREFIX}*' returns zero accounts.`,
      },
      {
        id: "verify_zero_orphaned_sids",
        title: "Audit zero orphaned sandbox SIDs",
        action: "Verify zero orphaned SIDs, zero firewall rules, and unchanged C:\\Users DACLs.",
        verification: "All post-uninstall invariant checks pass with zero residuals.",
      },
    ],
  };
}

function resolvePowershellBinary(deps: WindowsSandboxDeps): string | null {
  const exists = deps.existsSync ?? fs.existsSync;
  if (deps.powershellPath) return exists(deps.powershellPath) ? deps.powershellPath : null;
  const sysRoot = (deps.env ?? process.env).SystemRoot || "C:\\Windows";
  const builtIn = path.win32.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (exists(builtIn)) return builtIn;
  // Require Windows PowerShell (powershell.exe) whose .NET Framework runtime ships GetAccessControl/SetAccessControl.
  return findExecutableOnPath(
    ["powershell.exe"],
    (deps.env ?? process.env).PATH ?? (deps.env ?? process.env).Path,
    [],
    exists,
    true,
  );
}

export type ResolvedWindowsCmdShim = {
  command: string;
  prefixArgs: string[];
};

/**
 * Resolves standard npm/pnpm/yarn Windows `.cmd` shims (direct `.exe` or Node `.js`/`.mjs`/`.cjs` wrappers)
 * to a direct executable + prefix arguments so `CreateProcessAsUserW` bypasses `cmd.exe` completely.
 */
export function resolveWindowsCmdShim(
  command: string,
  deps: Pick<WindowsSandboxDeps, "existsSync" | "statSync" | "readFileSync" | "env"> = {},
): ResolvedWindowsCmdShim | null {
  if (!/\.(cmd|bat)$/i.test(command)) return null;
  const exists = deps.existsSync ?? fs.existsSync;
  if (!exists(command)) return null;
  const statFn = deps.statSync ?? ((p: string) => fs.statSync(p));
  const readFn = deps.readFileSync ?? ((p: string, enc: BufferEncoding) => fs.readFileSync(p, enc));
  let text = "";
  try {
    const st = statFn(command);
    if (!st.isFile() || st.size > 64 * 1024) return null;
    text = readFn(command, "utf8");
  } catch {
    return null;
  }

  const shimDir = path.win32.dirname(command);
  const resolveTarget = (rel: string): string | null => {
    if (!rel || /[%!\0\r\n"]/.test(rel)) return null;
    const cleaned = rel.replace(/^[/\\]+/, "");
    const resolved = path.win32.resolve(shimDir, cleaned);
    return exists(resolved) ? resolved : null;
  };

  // 1. Direct native .exe wrapper shim (for example `"%dp0%\node_modules\...\tool.exe" %*`).
  const exeMatch = text.match(/"(?:%dp0%|%~dp0)([^"\r\n]+\.exe)"[ \t]+%\*/i);
  if (exeMatch) {
    const exeTarget = resolveTarget(exeMatch[1]!);
    if (exeTarget) return { command: exeTarget, prefixArgs: [] };
  }

  // 2. Node.js script shim generated by npm/pnpm/yarn/cmd-shim:
  //    `"%_prog%" [nodeFlags] "%dp0%\node_modules\...\cli.js" %*`
  //    `"%~dp0\node.exe" [nodeFlags] "%~dp0\...\cli.js" %*`
  //    `node [nodeFlags] "%dp0%\...\cli.js" %*`
  const jsMatch = text.match(
    /(?:"%_prog%"|"(?:%dp0%|%~dp0)[^"\r\n]*node\.exe"|\bnode(?:\.exe)?)[ \t]+((?:--?[A-Za-z0-9._=-]+[ \t]+)*)"(?:%dp0%|%~dp0)([^"\r\n]+\.(?:[cm]?js))"[ \t]+%\*/i,
  );
  if (!jsMatch) return null;
  const scriptPath = resolveTarget(jsMatch[2]!);
  if (!scriptPath) return null;
  const rawFlags = (jsMatch[1] ?? "").trim();
  const nodeFlags = rawFlags ? rawFlags.split(/\s+/).filter(Boolean) : [];

  const adjacentNode = path.win32.join(shimDir, "node.exe");
  const nodeExe = exists(adjacentNode)
    ? adjacentNode
    : (process.platform === "win32" && /node\.exe$/i.test(process.execPath) && exists(process.execPath))
      ? process.execPath
      : findExecutableOnPath(
          ["node.exe"],
          (deps.env ?? process.env).PATH ?? (deps.env ?? process.env).Path,
          [],
          exists,
          true,
        ) ?? "node.exe";

  return { command: nodeExe, prefixArgs: [...nodeFlags, scriptPath] };
}

/**
 * Standard MSVC CommandLineToArgvW argument quoting.
 */
export function quoteWin32Arg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[ \t"\n\v]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg[i]!;
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes);
        backslashes = 0;
      }
      out += ch;
    }
  }
  if (backslashes > 0) out += "\\".repeat(backslashes * 2);
  return `${out}"`;
}

/**
 * BatBadBut-safe fail-closed escaping for unresolved `.cmd`/`.bat` files executed through `cmd.exe /d /s /c`.
 * Standard npm/pnpm/yarn `.cmd` shims are already resolved directly to `node.exe`/`.exe` via `resolveWindowsCmdShim`,
 * bypassing `cmd.exe` completely. For unresolved custom batch files, characters that can trigger environment expansion
 * or quote breakout (`\0`, `\r`, `\n`, `%`, `!`, `"`) fail closed with `unsafe_windows_batch_arg`, while spaces and
 * shell metacharacters (`& | < > ( ) ^ , ; =`) are cleanly preserved inside double quotes without caret-breaking spaces.
 */
export function escapeWindowsCmdFallbackArg(arg: string): string {
  if (/[\0\r\n%!"]/.test(arg)) {
    throw new Error("unsafe_windows_batch_arg");
  }
  if (arg.length === 0 || /[\s&|<>()^,;=]/.test(arg)) {
    return `"${arg}"`;
  }
  return arg;
}

export function buildWindowsCmdFallbackCommandLine(command: string, args: readonly string[]): string {
  const escapedCmd = escapeWindowsCmdFallbackArg(command);
  const parts = [escapedCmd, ...args.map(escapeWindowsCmdFallbackArg)];
  return `cmd.exe /d /s /c "${parts.join(" ")}"`;
}

export function probeWindowsMxc(deps: WindowsSandboxDeps = {}): OsSandboxCapability {
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    return makeUnavailableCapability(platform, "Windows MXC requires win32", "non_win32_platform", {
      windowsTier: "mxc",
      diagnosticCode: "NON_WIN32",
    });
  }
  const windowsBuild = detectWindowsBuildVersion(deps);
  if (!supportsWindowsMxcBuild(windowsBuild)) {
    return makeUnavailableCapability(
      platform,
      `Windows build ${windowsBuild?.raw ?? "unknown"} is below MXC minimum (26100.9278 / 26200.9278 / 26300+)`,
      "windows_build_below_mxc_threshold",
      {
        windowsTier: "mxc",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: "MXC_BUILD_TOO_OLD",
      },
    );
  }
  if (deps.mxcPolicyEnabled === false) {
    return makeUnavailableCapability(
      platform,
      "Windows MXC is disabled by host policy",
      "mxc_policy_disabled",
      {
        windowsTier: "mxc",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: "MXC_POLICY_DISABLED",
      },
    );
  }
  const exists = deps.existsSync ?? fs.existsSync;
  const runnerPath = deps.mxcRunnerPath ?? (deps.env ?? process.env).NEXTING_WINDOWS_MXC_RUNNER;
  if (!runnerPath || !exists(runnerPath)) {
    const arch = deps.arch ?? process.arch;
    return makeUnavailableCapability(
      platform,
      `Windows build ${windowsBuild!.raw} (${arch}) supports MXC, but no native MXC runner binary is configured`,
      "mxc_runner_unavailable",
      {
        windowsTier: "mxc",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: "MXC_RUNNER_UNAVAILABLE",
      },
    );
  }
  if (deps.probeMxcRunner && !deps.probeMxcRunner(runnerPath)) {
    return makeUnavailableCapability(
      platform,
      `Configured Windows MXC runner (${runnerPath}) failed capability check`,
      "mxc_runner_probe_failed",
      {
        windowsTier: "mxc",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: "MXC_RUNNER_PROBE_FAILED",
      },
    );
  }
  return {
    available: true,
    backend: "windows-mxc",
    platform: "win32",
    enforcesFilesystemWrite: true,
    enforcesNetworkBlock: true,
    enforcesProcessTreeCleanup: true,
    enforcesGitMetaProtection: true,
    enforcesReadDeny: true,
    windowsTier: "mxc",
    ...(windowsBuild ? { windowsBuild } : {}),
    detail: `Windows MXC native container (${windowsBuild!.raw}, ${runnerPath}) verified`,
  };
}

export function probeWindowsRestrictedToken(deps: WindowsSandboxDeps = {}): OsSandboxCapability {
  const platform = deps.platform ?? process.platform;
  const windowsBuild = detectWindowsBuildVersion(deps);
  if (platform !== "win32") {
    return makeUnavailableCapability(platform, "Windows Restricted Token sandbox requires win32", "non_win32_platform", {
      windowsTier: "restricted_token",
      diagnosticCode: "NON_WIN32",
    });
  }
  const ps = resolvePowershellBinary(deps);
  if (!ps) {
    return makeUnavailableCapability(
      platform,
      "powershell.exe not found for Windows Restricted Token runner",
      "powershell_missing",
      {
        windowsTier: "restricted_token",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: "POWERSHELL_MISSING",
      },
    );
  }
  const execFn = deps.execFileSync ?? nodeExecFileSync;
  try {
    const out = String(execFn(ps, [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(New-Object System.Security.Principal.SecurityIdentifier('S-1-1-0')).Value",
    ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 })).trim();
    if (out !== "S-1-1-0") {
      return makeUnavailableCapability(
        platform,
        `Unexpected PowerShell SecurityIdentifier probe output: "${out.slice(0, 80)}"`,
        "restricted_token_probe_mismatch",
        {
          windowsTier: "restricted_token",
          ...(windowsBuild ? { windowsBuild } : {}),
          diagnosticCode: "RESTRICTED_TOKEN_PROBE_MISMATCH",
        },
      );
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const classified = classifyWindowsSandboxError(msg);
    return makeUnavailableCapability(
      platform,
      `Windows Restricted Token PowerShell probe failed: ${msg.slice(0, 180)}`,
      "restricted_token_probe_failed",
      {
        windowsTier: "restricted_token",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: classified.diagnosticCode,
      },
    );
  }
  return {
    available: true,
    backend: "windows-restricted-token",
    platform: "win32",
    enforcesFilesystemWrite: true,
    enforcesNetworkBlock: false,
    enforcesProcessTreeCleanup: true,
    enforcesGitMetaProtection: true,
    enforcesReadDeny: false,
    windowsTier: "restricted_token",
    ...(windowsBuild ? { windowsBuild } : {}),
    detail: `Windows Restricted Token (DISABLE_MAX_PRIVILEGE|WRITE_RESTRICTED + Synthetic SID + Job Object via ${ps}) verified`,
  };
}

export function probeWindowsElevated(
  state: WindowsElevatedSandboxState = "unconfigured",
  deps: WindowsSandboxDeps = {},
): OsSandboxCapability {
  const platform = deps.platform ?? process.platform;
  const windowsBuild = detectWindowsBuildVersion(deps);
  if (platform !== "win32") {
    return makeUnavailableCapability(platform, "Windows Elevated sandbox requires win32", "non_win32_platform", {
      windowsTier: "elevated",
      diagnosticCode: "NON_WIN32",
    });
  }
  if (state !== "ready") {
    return makeUnavailableCapability(
      platform,
      `Windows Elevated sandbox is not ready (state=${state}); explicit user-approved setup is required`,
      `elevated_${state}`,
      {
        windowsTier: "elevated",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: `ELEVATED_${state.toUpperCase()}`,
      },
    );
  }
  const exists = deps.existsSync ?? fs.existsSync;
  const runnerPath = deps.elevatedRunnerPath ?? (deps.env ?? process.env).NEXTING_WINDOWS_ELEVATED_RUNNER;
  if (!runnerPath || !exists(runnerPath)) {
    return makeUnavailableCapability(
      platform,
      "Windows Elevated sandbox state is ready but no elevated runner binary is configured",
      "elevated_runner_missing",
      {
        windowsTier: "elevated",
        ...(windowsBuild ? { windowsBuild } : {}),
        diagnosticCode: "ELEVATED_RUNNER_MISSING",
      },
    );
  }
  return {
    available: true,
    backend: "windows-elevated",
    platform: "win32",
    enforcesFilesystemWrite: true,
    enforcesNetworkBlock: true,
    enforcesProcessTreeCleanup: true,
    enforcesGitMetaProtection: true,
    enforcesReadDeny: true,
    windowsTier: "elevated",
    ...(windowsBuild ? { windowsBuild } : {}),
    detail: `Windows Elevated sandbox (${runnerPath}) ready`,
  };
}

/**
 * Transparent 3-tier adaptive Windows sandbox resolver:
 *   Tier 1: windows-mxc (Win11 26100.9278 / 26200.9278 / 26300+)
 *   Tier 2: windows-restricted-token (zero-UAC default across all Win10 & Win11)
 *   Tier 3: windows-elevated (opt-in only when explicitly configured and state === "ready")
 *
 * When options.windowsPreferTier is set, it is honored strictly WITHOUT silent downgrade.
 */
export function detectWindowsSandboxCapability(
  options: Pick<OsSandboxDetectOptions, "platform" | "windowsPreferTier" | "windowsElevatedState" | "networkAccess"> = {},
  deps: WindowsSandboxDeps = {},
): OsSandboxCapability {
  const effectiveDeps: WindowsSandboxDeps = options.platform ? { ...deps, platform: options.platform } : deps;
  const platform = effectiveDeps.platform ?? process.platform;
  if (platform !== "win32") {
    return makeUnavailableCapability(platform, "Windows sandbox detection requires win32", "non_win32_platform", {
      windowsTier: "none",
      diagnosticCode: "NON_WIN32",
    });
  }

  const prefer = options.windowsPreferTier;
  const elevatedState = options.windowsElevatedState ?? "unconfigured";

  if (prefer === "none") {
    return makeUnavailableCapability(platform, "Windows sandbox explicitly disabled", "explicitly_disabled", {
      windowsTier: "none",
      diagnosticCode: "SANDBOX_DISABLED",
    });
  }
  if (prefer === "mxc") {
    return probeWindowsMxc(effectiveDeps);
  }
  if (prefer === "restricted_token") {
    return probeWindowsRestrictedToken(effectiveDeps);
  }
  if (prefer === "elevated") {
    return probeWindowsElevated(elevatedState, effectiveDeps);
  }

  // Adaptive resolution: Tier 1 (MXC) -> Tier 2 (Restricted Token) -> Tier 3 (Elevated only if ready) -> none.
  const mxc = probeWindowsMxc(effectiveDeps);
  if (mxc.available) return mxc;

  // If offline network isolation is explicitly requested and opt-in Elevated is already ready, prefer it over Tier 2.
  if (options.networkAccess === false && elevatedState === "ready") {
    const elevated = probeWindowsElevated(elevatedState, effectiveDeps);
    if (elevated.available) {
      return {
        ...elevated,
        fallbackReason: mxc.fallbackReason,
      };
    }
  }

  const restricted = probeWindowsRestrictedToken(effectiveDeps);
  if (restricted.available) {
    return {
      ...restricted,
      fallbackReason: mxc.fallbackReason,
    };
  }

  if (elevatedState === "ready") {
    const elevated = probeWindowsElevated(elevatedState, effectiveDeps);
    if (elevated.available) {
      return {
        ...elevated,
        fallbackReason: restricted.fallbackReason ?? mxc.fallbackReason,
      };
    }
  }

  return makeUnavailableCapability(
    platform,
    `No Windows sandbox tier available (mxc: ${mxc.detail}; restricted_token: ${restricted.detail})`,
    restricted.fallbackReason ?? mxc.fallbackReason ?? "windows_sandbox_unavailable",
    {
      windowsTier: "none",
      ...(restricted.windowsBuild ? { windowsBuild: restricted.windowsBuild } : mxc.windowsBuild ? { windowsBuild: mxc.windowsBuild } : {}),
      diagnosticCode: restricted.diagnosticCode ?? mxc.diagnosticCode,
    },
  );
}

/**
 * Self-contained Windows PowerShell 5.1+ / C# 5.0 runner implementing Tier 2:
 * - Zero admin / zero UAC / zero external compiler or native dependencies.
 * - Workspace-only Synthetic SID DACLs + Low Mandatory Integrity Labels (S:(ML;OICI;NW;;;LW)) on writableDirs,
 *   Medium Mandatory Integrity Labels (S:(ML;OICI;NW;;;ME) / S:(ML;;NW;;;ME)) on protected .git paths.
 *   Explicitly refuses drive roots, C:\Users, %USERPROFILE%, C:\Windows\*, C:\Program Files\*, C:\ProgramData\*.
 * - CreateRestrictedToken(DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED = 0x9) lowered to Low Mandatory Integrity Level
 *   (S-1-16-4096 via SetTokenInformation(TokenIntegrityLevel)) so NO_WRITE_UP blocks creating, editing, deleting,
 *   and renaming any file outside workspaceDir (+ step temp / explicit extraWritableDirs).
 * - Parent-held non-inheritable FILE_READ_DATA (0x0001) No-Share-Delete pin handles on .git, .git\hooks, .git\config
 *   preventing Rename-Item / Remove-Item while keeping .git\index.lock writable.
 * - Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000) attached while child is CREATE_SUSPENDED.
 * - Atomic finally block & `-RevokeOnly` mode that close pin handles, restore Mandatory Integrity Labels via
 *   SetNamedSecurityInfoW, strip every Synthetic SID ACE, and write revoked.ok sentinel.
 */
export function buildWindowsRestrictedRunnerScript(): string {
  return String.raw`param(
  [Parameter(Mandatory=$true)][string]$SpecPath,
  [switch]$RevokeOnly
)
$ErrorActionPreference = 'Stop'
$spec = Get-Content -LiteralPath $SpecPath -Raw -Encoding UTF8 | ConvertFrom-Json

$csharpSource = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;

public static class NextingRestrictedSandboxRunner
{
    private const uint TOKEN_ASSIGN_PRIMARY = 0x0001;
    private const uint TOKEN_DUPLICATE = 0x0002;
    private const uint TOKEN_QUERY = 0x0008;
    private const uint TOKEN_ADJUST_DEFAULT = 0x0080;
    private const uint DISABLE_MAX_PRIVILEGE = 0x00000001;
    private const uint WRITE_RESTRICTED = 0x00000008;
    private const uint SE_GROUP_LOGON_ID = 0xC0000000;
    private const uint SE_GROUP_INTEGRITY = 0x00000020;
    private const int TokenGroups = 2;
    private const int TokenIntegrityLevel = 25;

    private const int SE_FILE_OBJECT = 1;
    private const uint LABEL_SECURITY_INFORMATION = 0x00000010;
    private const uint UNPROTECTED_SACL_SECURITY_INFORMATION = 0x10000000;
    private const uint SDDL_REVISION_1 = 1;

    private const uint FILE_READ_DATA = 0x00000001;
    private const uint FILE_SHARE_READ = 0x00000001;
    private const uint FILE_SHARE_WRITE = 0x00000002;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

    private const uint CREATE_SUSPENDED = 0x00000004;
    private const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    private const uint STARTF_USESTDHANDLES = 0x00000100;
    private const uint HANDLE_FLAG_INHERIT = 0x00000001;
    private const uint INFINITE = 0xFFFFFFFF;

    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    private const int STD_INPUT_HANDLE = -10;
    private const int STD_OUTPUT_HANDLE = -11;
    private const int STD_ERROR_HANDLE = -12;

    [StructLayout(LayoutKind.Sequential)]
    private struct SID_AND_ATTRIBUTES
    {
        public IntPtr Sid;
        public uint Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TOKEN_MANDATORY_LABEL
    {
        public SID_AND_ATTRIBUTES Label;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFOW
    {
        public uint cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public uint dwX;
        public uint dwY;
        public uint dwXSize;
        public uint dwYSize;
        public uint dwXCountChars;
        public uint dwYCountChars;
        public uint dwFillAttribute;
        public uint dwFlags;
        public ushort wShowWindow;
        public ushort cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryLimit;
        public UIntPtr PeakJobMemoryLimit;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetStdHandle(int nStdHandle);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetHandleInformation(IntPtr hObject, uint dwMask, uint dwFlags);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(
        IntPtr TokenHandle,
        int TokenInformationClass,
        IntPtr TokenInformation,
        uint TokenInformationLength,
        out uint ReturnLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool SetTokenInformation(
        IntPtr TokenHandle,
        int TokenInformationClass,
        IntPtr TokenInformation,
        uint TokenInformationLength);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool CreateRestrictedToken(
        IntPtr ExistingTokenHandle,
        uint Flags,
        uint DisableSidCount,
        IntPtr SidsToDisable,
        uint DeletePrivilegeCount,
        IntPtr PrivilegesToDelete,
        uint RestrictedSidCount,
        IntPtr SidsToRestrict,
        out IntPtr NewTokenHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
        string StringSecurityDescriptor,
        uint StringSDRevision,
        out IntPtr SecurityDescriptor,
        out uint SecurityDescriptorSize);

    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetSecurityDescriptorSacl(
        IntPtr pSecurityDescriptor,
        out bool lpbSaclPresent,
        out IntPtr pSacl,
        out bool lpbSaclDefaulted);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern uint SetNamedSecurityInfoW(
        string pObjectName,
        int ObjectType,
        uint SecurityInfo,
        IntPtr psidOwner,
        IntPtr psidGroup,
        IntPtr pDacl,
        IntPtr pSacl);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CreateProcessAsUserW(
        IntPtr hToken,
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFOW lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(
        IntPtr hJob,
        int JobObjectInfoClass,
        IntPtr lpJobObjectInfo,
        uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint ResumeThread(IntPtr hThread);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    private static bool IsForbiddenAclTarget(string rawPath)
    {
        if (string.IsNullOrEmpty(rawPath)) return true;
        string norm = rawPath.Trim().Replace('/', '\\').TrimEnd('\\');
        if (norm.Length == 0 || norm.StartsWith("\\\\")) return true;
        if (Regex.IsMatch(norm, "^[A-Za-z]:$")) return true;
        if (Regex.IsMatch(norm, "^[A-Za-z]:\\\\users$", RegexOptions.IgnoreCase)) return true;
        if (Regex.IsMatch(norm, "^[A-Za-z]:\\\\users\\\\[^\\\\]+$", RegexOptions.IgnoreCase)) return true;
        if (Regex.IsMatch(norm, "^[A-Za-z]:\\\\(windows|program files|program files \\(x86\\)|programdata|system volume information)(\\\\|$)", RegexOptions.IgnoreCase)) return true;
        string userProfile = Environment.GetEnvironmentVariable("USERPROFILE");
        if (!string.IsNullOrEmpty(userProfile))
        {
            string normProfile = userProfile.Trim().Replace('/', '\\').TrimEnd('\\');
            if (string.Equals(norm, normProfile, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

    private static string QuoteWin32Arg(string arg)
    {
        if (arg == null) return "\"\"";
        if (arg.Length == 0) return "\"\"";
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return arg;
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0) sb.Append('\\', backslashes * 2);
        sb.Append('"');
        return sb.ToString();
    }

    private static string EscapeCmdBatchArg(string arg)
    {
        if (arg == null) arg = "";
        bool needsQuotes = (arg.Length == 0);
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\0' || c == '\r' || c == '\n' || c == '%' || c == '!' || c == '"')
            {
                throw new InvalidOperationException("unsafe_windows_batch_arg");
            }
            if (char.IsWhiteSpace(c) || c == '&' || c == '|' || c == '<' || c == '>' || c == '(' || c == ')' || c == '^' || c == ',' || c == ';' || c == '=')
            {
                needsQuotes = true;
            }
        }
        return needsQuotes ? ("\"" + arg + "\"") : arg;
    }

    private static string BuildCommandLine(string command, string[] args)
    {
        List<string> parts = new List<string>();
        bool isBatch = Regex.IsMatch(command, "\\.(cmd|bat)$", RegexOptions.IgnoreCase);
        if (isBatch)
        {
            StringBuilder inner = new StringBuilder();
            inner.Append(EscapeCmdBatchArg(command));
            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    inner.Append(' ');
                    inner.Append(EscapeCmdBatchArg(args[i]));
                }
            }
            return "cmd.exe /d /s /c \"" + inner.ToString() + "\"";
        }
        parts.Add(QuoteWin32Arg(command));
        if (args != null)
        {
            for (int i = 0; i < args.Length; i++) parts.Add(QuoteWin32Arg(args[i]));
        }
        return string.Join(" ", parts.ToArray());
    }

    private static IntPtr AllocSidBytes(SecurityIdentifier sid)
    {
        byte[] bytes = new byte[sid.BinaryLength];
        sid.GetBinaryForm(bytes, 0);
        IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
        Marshal.Copy(bytes, 0, ptr, bytes.Length);
        return ptr;
    }

    private static IntPtr FindLogonSidPointer(IntPtr tokenGroupsBuffer)
    {
        int count = Marshal.ReadInt32(tokenGroupsBuffer);
        int entrySize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
        int baseOffset = IntPtr.Size;
        for (int i = 0; i < count; i++)
        {
            IntPtr itemPtr = new IntPtr(tokenGroupsBuffer.ToInt64() + baseOffset + (long)i * entrySize);
            SID_AND_ATTRIBUTES saa = (SID_AND_ATTRIBUTES)Marshal.PtrToStructure(itemPtr, typeof(SID_AND_ATTRIBUTES));
            if ((saa.Attributes & SE_GROUP_LOGON_ID) == SE_GROUP_LOGON_ID && saa.Sid != IntPtr.Zero)
            {
                return saa.Sid;
            }
        }
        return IntPtr.Zero;
    }

    private static void SetMandatoryLabel(string targetPath, string sddl)
    {
        IntPtr pSd = IntPtr.Zero;
        try
        {
            uint sdSize = 0;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, SDDL_REVISION_1, out pSd, out sdSize))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "ConvertStringSecurityDescriptorToSecurityDescriptorW failed");
            }
            bool saclPresent = false;
            IntPtr pSacl = IntPtr.Zero;
            bool saclDefaulted = false;
            if (!GetSecurityDescriptorSacl(pSd, out saclPresent, out pSacl, out saclDefaulted) || !saclPresent)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "GetSecurityDescriptorSacl failed");
            }
            uint rc = SetNamedSecurityInfoW(
                targetPath,
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                IntPtr.Zero,
                IntPtr.Zero,
                IntPtr.Zero,
                pSacl);
            if (rc != 0)
            {
                throw new Win32Exception(unchecked((int)rc), "SetNamedSecurityInfoW(set label) failed for " + targetPath);
            }
        }
        finally
        {
            if (pSd != IntPtr.Zero) LocalFree(pSd);
        }
    }

    private static bool RestoreMandatoryLabel(string targetPath)
    {
        if (string.IsNullOrEmpty(targetPath)) return true;
        if (!Directory.Exists(targetPath) && !File.Exists(targetPath)) return true;
        uint rc = SetNamedSecurityInfoW(
            targetPath,
            SE_FILE_OBJECT,
            LABEL_SECURITY_INFORMATION | UNPROTECTED_SACL_SECURITY_INFORMATION,
            IntPtr.Zero,
            IntPtr.Zero,
            IntPtr.Zero,
            IntPtr.Zero);
        return rc == 0;
    }

    private static void OpenPinHandle(string targetPath, List<IntPtr> pinHandles)
    {
        if (string.IsNullOrEmpty(targetPath)) return;
        if (!Directory.Exists(targetPath) && !File.Exists(targetPath)) return;
        // FILE_READ_DATA (0x0001) without FILE_SHARE_DELETE causes NTFS to reject Rename/Delete with SHARING_VIOLATION
        // while keeping normal reads/writes to children like .git\index.lock allowed.
        IntPtr h = CreateFileW(
            targetPath,
            FILE_READ_DATA,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            IntPtr.Zero,
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            IntPtr.Zero);
        if (h != IntPtr.Zero && h != new IntPtr(-1))
        {
            pinHandles.Add(h);
        }
    }

    private static bool RevokeSidFromDir(string dirPath, SecurityIdentifier sid)
    {
        if (!Directory.Exists(dirPath)) return true;
        DirectoryInfo di = new DirectoryInfo(dirPath);
        DirectorySecurity sec = di.GetAccessControl(AccessControlSections.Access);
        AuthorizationRuleCollection rules = sec.GetAccessRules(true, false, typeof(SecurityIdentifier));
        bool changed = false;
        foreach (AuthorizationRule rule in rules)
        {
            FileSystemAccessRule fsRule = rule as FileSystemAccessRule;
            if (fsRule != null && fsRule.IdentityReference.Equals(sid))
            {
                sec.RemoveAccessRuleSpecific(fsRule);
                changed = true;
            }
        }
        if (changed) di.SetAccessControl(sec);
        return true;
    }

    private static bool RevokeSidFromFile(string filePath, SecurityIdentifier sid)
    {
        if (!File.Exists(filePath)) return true;
        FileInfo fi = new FileInfo(filePath);
        FileSecurity sec = fi.GetAccessControl(AccessControlSections.Access);
        AuthorizationRuleCollection rules = sec.GetAccessRules(true, false, typeof(SecurityIdentifier));
        bool changed = false;
        foreach (AuthorizationRule rule in rules)
        {
            FileSystemAccessRule fsRule = rule as FileSystemAccessRule;
            if (fsRule != null && fsRule.IdentityReference.Equals(sid))
            {
                sec.RemoveAccessRuleSpecific(fsRule);
                changed = true;
            }
        }
        if (changed) fi.SetAccessControl(sec);
        return true;
    }

    public static void RevokeOnly(
        string[] writableDirs,
        string[] denyWritePaths,
        string[] gitDirNoDeletePaths,
        string syntheticSidString,
        string sentinelPath)
    {
        SecurityIdentifier syntheticSid = new SecurityIdentifier(syntheticSidString);
        bool allClean = true;

        // Restore Mandatory Integrity Labels parent-first (writableDirs before child .git paths) so
        // child .git\hooks / .git\config inherit the restored parent SACL and never transiently inherit Low IL.
        if (writableDirs != null)
        {
            for (int i = 0; i < writableDirs.Length; i++)
            {
                string p = writableDirs[i];
                if (string.IsNullOrEmpty(p)) continue;
                try { if (!RestoreMandatoryLabel(p)) allClean = false; } catch { allClean = false; }
            }
        }
        if (denyWritePaths != null)
        {
            for (int i = 0; i < denyWritePaths.Length; i++)
            {
                string p = denyWritePaths[i];
                if (string.IsNullOrEmpty(p)) continue;
                try { if (!RestoreMandatoryLabel(p)) allClean = false; } catch { allClean = false; }
            }
        }
        if (gitDirNoDeletePaths != null)
        {
            for (int i = 0; i < gitDirNoDeletePaths.Length; i++)
            {
                string p = gitDirNoDeletePaths[i];
                if (string.IsNullOrEmpty(p)) continue;
                try { if (!RestoreMandatoryLabel(p)) allClean = false; } catch { allClean = false; }
            }
        }

        if (gitDirNoDeletePaths != null)
        {
            for (int i = gitDirNoDeletePaths.Length - 1; i >= 0; i--)
            {
                string p = gitDirNoDeletePaths[i];
                if (string.IsNullOrEmpty(p)) continue;
                try
                {
                    if (Directory.Exists(p)) RevokeSidFromDir(p, syntheticSid);
                    else if (File.Exists(p)) RevokeSidFromFile(p, syntheticSid);
                }
                catch { allClean = false; }
            }
        }
        if (denyWritePaths != null)
        {
            for (int i = denyWritePaths.Length - 1; i >= 0; i--)
            {
                string p = denyWritePaths[i];
                if (string.IsNullOrEmpty(p)) continue;
                try
                {
                    if (Directory.Exists(p)) RevokeSidFromDir(p, syntheticSid);
                    else if (File.Exists(p)) RevokeSidFromFile(p, syntheticSid);
                }
                catch { allClean = false; }
            }
        }
        if (writableDirs != null)
        {
            for (int i = writableDirs.Length - 1; i >= 0; i--)
            {
                string p = writableDirs[i];
                if (string.IsNullOrEmpty(p)) continue;
                try { RevokeSidFromDir(p, syntheticSid); } catch { allClean = false; }
            }
        }
        if (allClean && !string.IsNullOrEmpty(sentinelPath))
        {
            try { File.WriteAllText(sentinelPath, "revoked"); } catch { }
        }
    }

    public static int Run(
        string command,
        string[] args,
        string workingDirectory,
        string[] writableDirs,
        string[] denyWritePaths,
        string[] gitDirNoDeletePaths,
        string syntheticSidString,
        string sentinelPath)
    {
        SecurityIdentifier syntheticSid = new SecurityIdentifier(syntheticSidString);
        SecurityIdentifier everyoneSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null);
        SecurityIdentifier lowIlSid = new SecurityIdentifier("S-1-16-4096");

        List<string> grantedDirs = new List<string>();
        List<string> deniedDirs = new List<string>();
        List<string> deniedFiles = new List<string>();
        List<string> gitNoDeleteDirs = new List<string>();
        List<string> labeledPaths = new List<string>();
        List<IntPtr> pinHandles = new List<IntPtr>();

        IntPtr hProcessToken = IntPtr.Zero;
        IntPtr hRestrictedToken = IntPtr.Zero;
        IntPtr hJob = IntPtr.Zero;
        IntPtr tokenGroupsBuf = IntPtr.Zero;
        IntPtr pEveryoneSid = IntPtr.Zero;
        IntPtr pSyntheticSid = IntPtr.Zero;
        IntPtr sidsArrayBuf = IntPtr.Zero;
        IntPtr tmlBuf = IntPtr.Zero;
        IntPtr jobInfoBuf = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        ConsoleCancelEventHandler cancelHandler = delegate(object sender, ConsoleCancelEventArgs e)
        {
            e.Cancel = true;
            IntPtr activeJob = hJob;
            if (activeJob != IntPtr.Zero)
            {
                try { TerminateJobObject(activeJob, 1); } catch { }
            }
        };
        Console.CancelKeyPress += cancelHandler;

        try
        {
            if (writableDirs != null)
            {
                // Explicitly exclude DeleteSubdirectoriesAndFiles (FILE_DELETE_CHILD) so Deny Delete on .git cannot be bypassed.
                FileSystemRights workspaceWriteRights =
                    FileSystemRights.ReadAndExecute | FileSystemRights.Write | FileSystemRights.Delete;
                for (int i = 0; i < writableDirs.Length; i++)
                {
                    string target = writableDirs[i];
                    if (string.IsNullOrEmpty(target) || !Directory.Exists(target)) continue;
                    if (IsForbiddenAclTarget(target))
                    {
                        throw new InvalidOperationException("unsafe_windows_acl_target:" + target);
                    }
                    DirectoryInfo di = new DirectoryInfo(target);
                    DirectorySecurity sec = di.GetAccessControl(AccessControlSections.Access);
                    FileSystemAccessRule rule = new FileSystemAccessRule(
                        syntheticSid,
                        workspaceWriteRights,
                        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                        PropagationFlags.None,
                        AccessControlType.Allow);
                    sec.AddAccessRule(rule);
                    di.SetAccessControl(sec);
                    grantedDirs.Add(target);

                    // Lower workspace Mandatory Integrity Label to Low (S:(ML;OICI;NW;;;LW)) so the Low-IL child
                    // can write/delete inside workspaceDirs while NO_WRITE_UP blocks writes/deletes everywhere outside.
                    SetMandatoryLabel(target, "S:(ML;OICI;NW;;;LW)");
                    labeledPaths.Add(target);
                }
            }

            if (denyWritePaths != null)
            {
                for (int i = 0; i < denyWritePaths.Length; i++)
                {
                    string denyTarget = denyWritePaths[i];
                    if (string.IsNullOrEmpty(denyTarget)) continue;
                    if (Directory.Exists(denyTarget))
                    {
                        DirectoryInfo di = new DirectoryInfo(denyTarget);
                        DirectorySecurity sec = di.GetAccessControl(AccessControlSections.Access);
                        FileSystemAccessRule denyRule = new FileSystemAccessRule(
                            syntheticSid,
                            FileSystemRights.Write | FileSystemRights.Delete | FileSystemRights.DeleteSubdirectoriesAndFiles,
                            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                            PropagationFlags.None,
                            AccessControlType.Deny);
                        sec.AddAccessRule(denyRule);
                        di.SetAccessControl(sec);
                        deniedDirs.Add(denyTarget);

                        // Raise protected dir (.git\hooks) back to Medium IL so Low-IL child hits NO_WRITE_UP.
                        SetMandatoryLabel(denyTarget, "S:(ML;OICI;NW;;;ME)");
                        labeledPaths.Add(denyTarget);
                        OpenPinHandle(denyTarget, pinHandles);
                    }
                    else if (File.Exists(denyTarget))
                    {
                        FileInfo fi = new FileInfo(denyTarget);
                        FileSecurity sec = fi.GetAccessControl(AccessControlSections.Access);
                        FileSystemAccessRule denyRule = new FileSystemAccessRule(
                            syntheticSid,
                            FileSystemRights.Write | FileSystemRights.Delete,
                            AccessControlType.Deny);
                        sec.AddAccessRule(denyRule);
                        fi.SetAccessControl(sec);
                        deniedFiles.Add(denyTarget);

                        // Raise protected file (.git\config) back to Medium IL + pin against Rename/Delete.
                        SetMandatoryLabel(denyTarget, "S:(ML;;NW;;;ME)");
                        labeledPaths.Add(denyTarget);
                        OpenPinHandle(denyTarget, pinHandles);
                    }
                }
            }

            if (gitDirNoDeletePaths != null)
            {
                for (int i = 0; i < gitDirNoDeletePaths.Length; i++)
                {
                    string gitTarget = gitDirNoDeletePaths[i];
                    if (string.IsNullOrEmpty(gitTarget)) continue;
                    if (File.Exists(gitTarget))
                    {
                        // Worktree or submodule .git pointer file: Medium IL + Deny Write/Delete + pin handle.
                        FileInfo fi = new FileInfo(gitTarget);
                        FileSecurity sec = fi.GetAccessControl(AccessControlSections.Access);
                        FileSystemAccessRule denyRule = new FileSystemAccessRule(
                            syntheticSid,
                            FileSystemRights.Write | FileSystemRights.Delete,
                            AccessControlType.Deny);
                        sec.AddAccessRule(denyRule);
                        fi.SetAccessControl(sec);
                        deniedFiles.Add(gitTarget);

                        SetMandatoryLabel(gitTarget, "S:(ML;;NW;;;ME)");
                        labeledPaths.Add(gitTarget);
                        OpenPinHandle(gitTarget, pinHandles);
                    }
                    else if (Directory.Exists(gitTarget))
                    {
                        // Non-inherited Deny Delete + parent-held FILE_READ_DATA No-Share-Delete pin handle on .git dir
                        // blocks Rename-Item/Remove-Item (.git) with SHARING_VIOLATION while keeping .git\index.lock writable.
                        DirectoryInfo di = new DirectoryInfo(gitTarget);
                        DirectorySecurity sec = di.GetAccessControl(AccessControlSections.Access);
                        FileSystemAccessRule denyDelete = new FileSystemAccessRule(
                            syntheticSid,
                            FileSystemRights.Delete,
                            InheritanceFlags.None,
                            PropagationFlags.None,
                            AccessControlType.Deny);
                        sec.AddAccessRule(denyDelete);
                        di.SetAccessControl(sec);
                        gitNoDeleteDirs.Add(gitTarget);
                        OpenPinHandle(gitTarget, pinHandles);
                    }
                }
            }

            if (!OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_ASSIGN_PRIMARY | TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ADJUST_DEFAULT,
                out hProcessToken))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "OpenProcessToken failed");
            }

            uint needed = 0;
            GetTokenInformation(hProcessToken, TokenGroups, IntPtr.Zero, 0, out needed);
            IntPtr pLogonSid = IntPtr.Zero;
            if (needed > 0)
            {
                tokenGroupsBuf = Marshal.AllocHGlobal((int)needed);
                if (GetTokenInformation(hProcessToken, TokenGroups, tokenGroupsBuf, needed, out needed))
                {
                    pLogonSid = FindLogonSidPointer(tokenGroupsBuf);
                }
            }

            pEveryoneSid = AllocSidBytes(everyoneSid);
            pSyntheticSid = AllocSidBytes(syntheticSid);

            List<IntPtr> sidPointers = new List<IntPtr>();
            sidPointers.Add(pEveryoneSid);
            if (pLogonSid != IntPtr.Zero) sidPointers.Add(pLogonSid);
            sidPointers.Add(pSyntheticSid);

            int saaSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
            sidsArrayBuf = Marshal.AllocHGlobal(saaSize * sidPointers.Count);
            for (int i = 0; i < sidPointers.Count; i++)
            {
                SID_AND_ATTRIBUTES entry = new SID_AND_ATTRIBUTES();
                entry.Sid = sidPointers[i];
                entry.Attributes = 0;
                IntPtr dest = new IntPtr(sidsArrayBuf.ToInt64() + (long)i * saaSize);
                Marshal.StructureToPtr(entry, dest, false);
            }

            if (!CreateRestrictedToken(
                hProcessToken,
                DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
                0,
                IntPtr.Zero,
                0,
                IntPtr.Zero,
                (uint)sidPointers.Count,
                sidsArrayBuf,
                out hRestrictedToken))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateRestrictedToken failed");
            }

            // Lower restricted token to Low Mandatory Integrity Level (S-1-16-4096) so Windows MIC (NO_WRITE_UP)
            // enforces write, delete, and rename isolation across the entire filesystem without UAC.
            byte[] lowIlBytes = new byte[lowIlSid.BinaryLength];
            lowIlSid.GetBinaryForm(lowIlBytes, 0);
            int tmlSize = Marshal.SizeOf(typeof(TOKEN_MANDATORY_LABEL));
            int tmlTotalSize = tmlSize + lowIlBytes.Length;
            tmlBuf = Marshal.AllocHGlobal(tmlTotalSize);
            IntPtr pInlineLowIlSid = new IntPtr(tmlBuf.ToInt64() + tmlSize);
            Marshal.Copy(lowIlBytes, 0, pInlineLowIlSid, lowIlBytes.Length);
            TOKEN_MANDATORY_LABEL tml = new TOKEN_MANDATORY_LABEL();
            tml.Label.Sid = pInlineLowIlSid;
            tml.Label.Attributes = SE_GROUP_INTEGRITY;
            Marshal.StructureToPtr(tml, tmlBuf, false);
            if (!SetTokenInformation(hRestrictedToken, TokenIntegrityLevel, tmlBuf, (uint)tmlTotalSize))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetTokenInformation(TokenIntegrityLevel) failed");
            }

            hJob = CreateJobObjectW(IntPtr.Zero, null);
            if (hJob == IntPtr.Zero)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObjectW failed");
            }

            JOBOBJECT_EXTENDED_LIMIT_INFORMATION extInfo = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            extInfo.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int extSize = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            jobInfoBuf = Marshal.AllocHGlobal(extSize);
            Marshal.StructureToPtr(extInfo, jobInfoBuf, false);
            if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, jobInfoBuf, (uint)extSize))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject failed");
            }

            IntPtr hStdIn = GetStdHandle(STD_INPUT_HANDLE);
            IntPtr hStdOut = GetStdHandle(STD_OUTPUT_HANDLE);
            IntPtr hStdErr = GetStdHandle(STD_ERROR_HANDLE);
            if (hStdIn != IntPtr.Zero && hStdIn != new IntPtr(-1)) SetHandleInformation(hStdIn, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            if (hStdOut != IntPtr.Zero && hStdOut != new IntPtr(-1)) SetHandleInformation(hStdOut, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);
            if (hStdErr != IntPtr.Zero && hStdErr != new IntPtr(-1)) SetHandleInformation(hStdErr, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT);

            STARTUPINFOW si = new STARTUPINFOW();
            si.cb = (uint)Marshal.SizeOf(typeof(STARTUPINFOW));
            si.dwFlags = STARTF_USESTDHANDLES;
            si.hStdInput = hStdIn;
            si.hStdOutput = hStdOut;
            si.hStdError = hStdErr;

            StringBuilder cmdLine = new StringBuilder(BuildCommandLine(command, args));
            if (!CreateProcessAsUserW(
                hRestrictedToken,
                null,
                cmdLine,
                IntPtr.Zero,
                IntPtr.Zero,
                true,
                CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
                IntPtr.Zero,
                workingDirectory,
                ref si,
                out pi))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error(), "CreateProcessAsUserW failed");
            }

            if (!AssignProcessToJobObject(hJob, pi.hProcess))
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 1);
                throw new Win32Exception(err, "AssignProcessToJobObject failed");
            }

            if (ResumeThread(pi.hThread) == 0xFFFFFFFFu)
            {
                int err = Marshal.GetLastWin32Error();
                TerminateProcess(pi.hProcess, 1);
                TerminateJobObject(hJob, 1);
                throw new Win32Exception(err, "ResumeThread failed");
            }

            WaitForSingleObject(pi.hProcess, INFINITE);
            uint exitCode = 1;
            if (!GetExitCodeProcess(pi.hProcess, out exitCode)) exitCode = 1;
            return unchecked((int)exitCode);
        }
        finally
        {
            Console.CancelKeyPress -= cancelHandler;
            if (hJob != IntPtr.Zero)
            {
                try { TerminateJobObject(hJob, 1); } catch { }
                CloseHandle(hJob);
                hJob = IntPtr.Zero;
            }
            for (int i = pinHandles.Count - 1; i >= 0; i--)
            {
                try { CloseHandle(pinHandles[i]); } catch { }
            }
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (hRestrictedToken != IntPtr.Zero) CloseHandle(hRestrictedToken);
            if (hProcessToken != IntPtr.Zero) CloseHandle(hProcessToken);
            if (jobInfoBuf != IntPtr.Zero) Marshal.FreeHGlobal(jobInfoBuf);
            if (tmlBuf != IntPtr.Zero) Marshal.FreeHGlobal(tmlBuf);
            if (sidsArrayBuf != IntPtr.Zero) Marshal.FreeHGlobal(sidsArrayBuf);
            if (pSyntheticSid != IntPtr.Zero) Marshal.FreeHGlobal(pSyntheticSid);
            if (pEveryoneSid != IntPtr.Zero) Marshal.FreeHGlobal(pEveryoneSid);
            if (tokenGroupsBuf != IntPtr.Zero) Marshal.FreeHGlobal(tokenGroupsBuf);

            bool allRevoked = true;
            // Restore parent writableDirs labels before child .git labels so children inherit the clean parent SACL.
            for (int i = 0; i < labeledPaths.Count; i++)
            {
                try { if (!RestoreMandatoryLabel(labeledPaths[i])) allRevoked = false; } catch { allRevoked = false; }
            }
            for (int i = gitNoDeleteDirs.Count - 1; i >= 0; i--)
            {
                try { RevokeSidFromDir(gitNoDeleteDirs[i], syntheticSid); } catch { allRevoked = false; }
            }
            for (int i = deniedFiles.Count - 1; i >= 0; i--)
            {
                try { RevokeSidFromFile(deniedFiles[i], syntheticSid); } catch { allRevoked = false; }
            }
            for (int i = deniedDirs.Count - 1; i >= 0; i--)
            {
                try { RevokeSidFromDir(deniedDirs[i], syntheticSid); } catch { allRevoked = false; }
            }
            for (int i = grantedDirs.Count - 1; i >= 0; i--)
            {
                try { RevokeSidFromDir(grantedDirs[i], syntheticSid); } catch { allRevoked = false; }
            }
            if (allRevoked && !string.IsNullOrEmpty(sentinelPath))
            {
                try { File.WriteAllText(sentinelPath, "revoked"); } catch { }
            }
        }
    }
}
'@

if (-not ("NextingRestrictedSandboxRunner" -as [type])) {
  Add-Type -TypeDefinition $csharpSource -Language CSharp
}

[string[]]$writableDirs = @()
if ($spec.writableDirs) {
  $writableDirs = @($spec.writableDirs | ForEach-Object { [string]$_ })
}
[string[]]$denyWritePaths = @()
if ($spec.denyWritePaths) {
  $denyWritePaths = @($spec.denyWritePaths | ForEach-Object { [string]$_ })
}
[string[]]$gitDirNoDeletePaths = @()
if ($spec.gitDirNoDeletePaths) {
  $gitDirNoDeletePaths = @($spec.gitDirNoDeletePaths | ForEach-Object { [string]$_ })
}

if ($RevokeOnly) {
  [NextingRestrictedSandboxRunner]::RevokeOnly(
    $writableDirs,
    $denyWritePaths,
    $gitDirNoDeletePaths,
    [string]$spec.syntheticSid,
    [string]$spec.sentinelPath
  )
  [Environment]::Exit(0)
}

# Set isolated child TEMP/TMP AFTER Add-Type so csc.exe compiles outside the child-writable temp dir.
if ($spec.tempDir) {
  $env:TEMP = [string]$spec.tempDir
  $env:TMP = [string]$spec.tempDir
}

[string[]]$cmdArgs = @()
if ($spec.args) {
  $cmdArgs = @($spec.args | ForEach-Object { [string]$_ })
}

$code = [NextingRestrictedSandboxRunner]::Run(
  [string]$spec.command,
  $cmdArgs,
  [string]$spec.workspaceDir,
  $writableDirs,
  $denyWritePaths,
  $gitDirNoDeletePaths,
  [string]$spec.syntheticSid,
  [string]$spec.sentinelPath
)
[Environment]::Exit($code)
`;
}

export function wrapWindowsRestrictedToken(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: WindowsSandboxDeps = {},
): OsSandboxWrapResult {
  const capability = deps.capability ?? probeWindowsRestrictedToken(deps);
  if (!capability.available || capability.backend !== "windows-restricted-token") {
    return { command, args: [...args], capability };
  }
  assertSafeSandboxPath(command, "command");
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const existsFn = deps.existsSync ?? fs.existsSync;
  const execFn = deps.execFileSync ?? nodeExecFileSync;
  const workspaceReal = canonicalizeSandboxPath(policy.workspaceDir, realpathFn, true);
  assertSafeWindowsAclTarget(workspaceReal, deps.env);

  // Resolve standard npm/pnpm/yarn .cmd shims directly to node.exe/.exe to bypass cmd.exe completely.
  const resolvedShim = resolveWindowsCmdShim(command, deps);
  const effectiveCommand = resolvedShim ? resolvedShim.command : command;
  const effectiveArgs = resolvedShim ? [...resolvedShim.prefixArgs, ...args] : [...args];
  if (/\.(cmd|bat)$/i.test(effectiveCommand)) {
    // Validate unresolved batch fallback arguments early (reject CR/LF/NUL before spawn).
    buildWindowsCmdFallbackCommandLine(effectiveCommand, effectiveArgs);
  }

  const writableDirs: string[] = [workspaceReal];
  const seen = new Set<string>([workspaceReal.toLowerCase()]);
  for (const extra of policy.extraWritableDirs ?? []) {
    const canonical = canonicalizeSandboxPath(extra, realpathFn, true);
    assertSafeWindowsAclTarget(canonical, deps.env);
    if (!seen.has(canonical.toLowerCase())) {
      seen.add(canonical.toLowerCase());
      writableDirs.push(canonical);
    }
  }

  const denyWritePaths: string[] = [];
  const gitDirNoDeletePaths: string[] = [];
  if (policy.protectGitMeta !== false) {
    denyWritePaths.push(
      path.win32.join(workspaceReal, ".git", "hooks"),
      path.win32.join(workspaceReal, ".git", "config"),
    );
    gitDirNoDeletePaths.push(path.win32.join(workspaceReal, ".git"));
  }

  const nonce = deps.syntheticSidNonce ?? crypto.randomUUID();
  const syntheticSid = deriveWindowsSyntheticSid(workspaceReal, nonce);
  const ps = resolvePowershellBinary(deps) ?? "powershell.exe";

  const mkdtempFn = deps.mkdtempSync ?? (prefix => fs.mkdtempSync(prefix));
  const mkdirFn = deps.mkdirSync ?? fs.mkdirSync;
  const writeFn = deps.writeFileSync ?? fs.writeFileSync;
  const rmFn = deps.rmSync ?? fs.rmSync;

  let createdStepDir: string | null = null;
  let stepDir: string;
  let childTmpDir: string;
  if (deps.stepTmpDir === null) {
    stepDir = path.win32.join("C:\\Temp", "nac-win-sb-virtual");
    childTmpDir = path.win32.join(stepDir, "tmp");
  } else if (typeof deps.stepTmpDir === "string") {
    stepDir = deps.stepTmpDir;
    childTmpDir = path.win32.join(stepDir, "tmp");
  } else {
    createdStepDir = mkdtempFn(path.join(os.tmpdir(), "nac-win-sb-"));
    stepDir = createdStepDir;
    childTmpDir = path.join(stepDir, "tmp");
  }

  if (!seen.has(childTmpDir.toLowerCase())) {
    assertSafeWindowsAclTarget(childTmpDir, deps.env);
    seen.add(childTmpDir.toLowerCase());
    writableDirs.push(childTmpDir);
  }

  const joinPath = deps.stepTmpDir === null ? path.win32.join : path.join;
  const runnerScriptPath = joinPath(stepDir, "runner.ps1");
  const specJsonPath = joinPath(stepDir, "spec.json");
  const sentinelPath = joinPath(stepDir, "revoked.ok");

  if (deps.stepTmpDir !== null) {
    try {
      mkdirFn(childTmpDir, { recursive: true });
      writeFn(runnerScriptPath, buildWindowsRestrictedRunnerScript(), "utf8");
      writeFn(specJsonPath, JSON.stringify({
        command: effectiveCommand,
        args: effectiveArgs,
        workspaceDir: workspaceReal,
        writableDirs,
        denyWritePaths,
        gitDirNoDeletePaths,
        syntheticSid,
        tempDir: childTmpDir,
        sentinelPath,
      }, null, 2), "utf8");
    } catch (err) {
      if (createdStepDir) {
        try { rmFn(createdStepDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw err;
    }
  }

  let cleaned = false;
  const cleanup = deps.stepTmpDir !== null
    ? () => {
        if (cleaned) return;
        cleaned = true;
        try {
          if (!existsFn(sentinelPath)) {
            execFn(ps, [
              "-NoProfile",
              "-NonInteractive",
              "-ExecutionPolicy",
              "Bypass",
              "-File",
              runnerScriptPath,
              "-SpecPath",
              specJsonPath,
              "-RevokeOnly",
            ], { timeout: 15_000, stdio: "ignore", windowsHide: true });
          }
        } catch {
          // Best-effort deterministic ACE revocation when PowerShell was hard-killed (taskkill /F).
        }
        if (createdStepDir) {
          try { rmFn(createdStepDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    : undefined;

  return {
    command: ps,
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runnerScriptPath, "-SpecPath", specJsonPath],
    // Intentionally omit TEMP/TMP here so PowerShell Add-Type (csc.exe) compiles in host Medium-IL %TEMP%;
    // runner.ps1 sets $env:TEMP/$env:TMP to spec.tempDir AFTER Add-Type right before launching the Low-IL child.
    capability,
    ...(cleanup ? { cleanup } : {}),
  };
}

export function wrapWindowsMxc(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: WindowsSandboxDeps = {},
): OsSandboxWrapResult {
  const capability = deps.capability ?? probeWindowsMxc(deps);
  if (!capability.available || capability.backend !== "windows-mxc") {
    return { command, args: [...args], capability };
  }
  assertSafeSandboxPath(command, "command");
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const workspaceReal = canonicalizeSandboxPath(policy.workspaceDir, realpathFn, true);
  const runnerPath = deps.mxcRunnerPath ?? (deps.env ?? process.env).NEXTING_WINDOWS_MXC_RUNNER;
  if (!runnerPath) {
    return {
      command,
      args: [...args],
      capability: makeUnavailableCapability("win32", "MXC runner binary missing at wrap time", "mxc_runner_unavailable", {
        windowsTier: "mxc",
        ...(capability.windowsBuild ? { windowsBuild: capability.windowsBuild } : {}),
        diagnosticCode: "MXC_RUNNER_UNAVAILABLE",
      }),
    };
  }
  const mxcArgs: string[] = [
    "run",
    "--workspace", workspaceReal,
    ...(policy.networkAccess ? ["--network", "allow"] : ["--network", "deny"]),
  ];
  for (const extra of policy.extraWritableDirs ?? []) {
    mxcArgs.push("--writable", canonicalizeSandboxPath(extra, realpathFn, true));
  }
  mxcArgs.push("--", command, ...args);
  return { command: runnerPath, args: mxcArgs, capability };
}

export function wrapWindowsElevated(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: WindowsSandboxDeps = {},
): OsSandboxWrapResult {
  const capability = deps.capability ?? probeWindowsElevated(policy.windowsElevatedState ?? "unconfigured", deps);
  if (!capability.available || capability.backend !== "windows-elevated") {
    return { command, args: [...args], capability };
  }
  assertSafeSandboxPath(command, "command");
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const workspaceReal = canonicalizeSandboxPath(policy.workspaceDir, realpathFn, true);
  assertSafeWindowsAclTarget(workspaceReal);
  const runnerPath = deps.elevatedRunnerPath ?? (deps.env ?? process.env).NEXTING_WINDOWS_ELEVATED_RUNNER;
  if (!runnerPath) {
    return {
      command,
      args: [...args],
      capability: makeUnavailableCapability("win32", "Elevated runner binary missing at wrap time", "elevated_runner_missing", {
        windowsTier: "elevated",
        ...(capability.windowsBuild ? { windowsBuild: capability.windowsBuild } : {}),
        diagnosticCode: "ELEVATED_RUNNER_MISSING",
      }),
    };
  }
  const elevatedArgs: string[] = [
    "--workspace", workspaceReal,
    ...(policy.networkAccess ? ["--network", "allow"] : ["--network", "deny"]),
  ];
  for (const extra of policy.extraWritableDirs ?? []) {
    const canonical = canonicalizeSandboxPath(extra, realpathFn, true);
    assertSafeWindowsAclTarget(canonical);
    elevatedArgs.push("--writable", canonical);
  }
  elevatedArgs.push("--", command, ...args);
  return { command: runnerPath, args: elevatedArgs, capability };
}
