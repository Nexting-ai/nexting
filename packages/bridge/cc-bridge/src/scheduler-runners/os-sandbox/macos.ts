import { execFileSync as nodeExecFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeSandboxPath,
  canonicalizeSandboxPath,
  defaultSensitiveDenyReadPaths,
  filterSafeDenyReadPaths,
  makeUnavailableCapability,
  normalizeComparePath,
  type OsSandboxCapability,
  type OsSandboxPolicy,
  type OsSandboxWrapResult,
} from "./types.js";

export const MACOS_SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

export type MacOsSeatbeltDeps = {
  platform?: NodeJS.Platform;
  sandboxExecPath?: string;
  existsSync?: (p: string) => boolean;
  lstatSync?: (p: string) => { isFile(): boolean; isDirectory(): boolean };
  realpathSync?: (p: string) => string;
  execFileSync?: typeof nodeExecFileSync;
  mkdtempSync?: (prefix: string) => string;
  rmSync?: typeof fs.rmSync;
  env?: NodeJS.ProcessEnv;
  capability?: OsSandboxCapability;
  /** Override per-step temp directory; pass null to skip creating a dedicated temp dir. */
  stepTmpDir?: string | null;
};

export function escapeSbplString(value: string): string {
  assertSafeSandboxPath(value, "sbpl_path");
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function escapeSbplRegex(literalPath: string): string {
  assertSafeSandboxPath(literalPath, "sbpl_path");
  return literalPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/"/g, '\\"');
}

export function probeMacOsSeatbelt(deps: MacOsSeatbeltDeps = {}): OsSandboxCapability {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    return makeUnavailableCapability(platform, "macOS Seatbelt requires darwin", "non_darwin_platform", {
      diagnosticCode: "NON_DARWIN",
    });
  }
  const sandboxExec = deps.sandboxExecPath ?? MACOS_SANDBOX_EXEC_PATH;
  const exists = deps.existsSync ?? fs.existsSync;
  if (!exists(sandboxExec)) {
    return makeUnavailableCapability(platform, `Seatbelt binary missing at ${sandboxExec}`, "sandbox_exec_missing", {
      diagnosticCode: "SANDBOX_EXEC_MISSING",
    });
  }
  const execFn = deps.execFileSync ?? nodeExecFileSync;
  try {
    execFn(sandboxExec, ["-p", "(version 1)(allow default)", "/usr/bin/true"], {
      stdio: "ignore",
      timeout: 3_000,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return makeUnavailableCapability(
      platform,
      `macOS Seatbelt dry-run failed: ${msg.slice(0, 200)}`,
      "sandbox_exec_smoke_failed",
      { diagnosticCode: "SANDBOX_EXEC_SMOKE_FAILED" },
    );
  }
  return {
    available: true,
    backend: "macos-seatbelt",
    platform: "darwin",
    enforcesFilesystemWrite: true,
    enforcesNetworkBlock: true,
    enforcesProcessTreeCleanup: false,
    enforcesGitMetaProtection: true,
    enforcesReadDeny: true,
    detail: `macOS Seatbelt (${sandboxExec}) verified`,
  };
}

export function buildMacOsSeatbeltProfile(
  policy: OsSandboxPolicy,
  deps: Pick<MacOsSeatbeltDeps, "realpathSync" | "lstatSync" | "env"> = {},
): string {
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const workspaceReal = canonicalizeSandboxPath(policy.workspaceDir, realpathFn, false);

  const writableSeen = new Set<string>();
  const writableDirs: string[] = [];
  const pushWritable = (raw: string) => {
    const canonical = canonicalizeSandboxPath(raw, realpathFn, false);
    const key = normalizeComparePath(canonical, true, false);
    if (writableSeen.has(key)) return;
    writableSeen.add(key);
    writableDirs.push(canonical);
  };
  pushWritable(workspaceReal);
  for (const extra of policy.extraWritableDirs ?? []) {
    pushWritable(extra);
  }

  const allowWritePredicates = [
    ...writableDirs.map(dir => `(subpath "${escapeSbplString(dir)}")`),
    '(literal "/dev/null")',
    '(literal "/dev/tty")',
    '(literal "/dev/zero")',
    '(subpath "/dev/fd")',
  ];

  const clauses: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    `(allow file-write* ${allowWritePredicates.join(" ")})`,
  ];

  if (policy.protectGitMeta !== false) {
    const gitRoot = path.posix.join(workspaceReal, ".git");
    const gitHooks = path.posix.join(gitRoot, "hooks");
    const gitConfig = path.posix.join(gitRoot, "config");
    const rxWs = escapeSbplRegex(workspaceReal);
    const lstatFn = deps.lstatSync ?? ((p: string) => fs.lstatSync(p));
    let gitIsRegularFile = false;
    try {
      gitIsRegularFile = lstatFn(gitRoot).isFile();
    } catch {
      // .git may not exist yet in a fresh workspace
    }
    clauses.push(
      `(deny file-write* (subpath "${escapeSbplString(gitHooks)}") (literal "${escapeSbplString(gitConfig)}"))`,
      `(deny file-write* (regex #"^${rxWs}/\\.[Gg][Ii][Tt]/([Hh][Oo][Oo][Kk][Ss](/.*)?|[Cc][Oo][Nn][Ff][Ii][Gg])$"))`,
      `(deny file-write-unlink (literal "${escapeSbplString(gitRoot)}"))`,
      `(deny file-write-unlink (regex #"^${rxWs}/\\.[Gg][Ii][Tt]$"))`,
    );
    if (gitIsRegularFile) {
      clauses.push(
        `(deny file-write* (literal "${escapeSbplString(gitRoot)}"))`,
        `(deny file-write* (regex #"^${rxWs}/\\.[Gg][Ii][Tt]$"))`,
      );
    }
  }

  const rawDenyPaths = policy.denyReadPaths !== undefined
    ? policy.denyReadPaths
    : defaultSensitiveDenyReadPaths(deps.env, "darwin");
  const safeDenyPaths = filterSafeDenyReadPaths(rawDenyPaths, workspaceReal, "darwin", realpathFn);
  if (safeDenyPaths.length > 0) {
    const denyPredicates = safeDenyPaths.map(p => `(subpath "${escapeSbplString(p)}")`);
    clauses.push(`(deny file-read-data ${denyPredicates.join(" ")})`);
  }

  if (!policy.networkAccess) {
    clauses.push("(deny network-outbound)");
    clauses.push("(deny network-inbound)");
  }

  return clauses.join("\n");
}

export function wrapMacOsSeatbelt(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: MacOsSeatbeltDeps = {},
): OsSandboxWrapResult {
  const capability = deps.capability ?? probeMacOsSeatbelt(deps);
  if (!capability.available || capability.backend !== "macos-seatbelt") {
    return { command, args: [...args], capability };
  }

  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const mkdtempFn = deps.mkdtempSync ?? (prefix => fs.mkdtempSync(prefix));
  const rmFn = deps.rmSync ?? fs.rmSync;
  let createdStepTmpDir: string | null = null;
  let effectiveTmpDir: string | null = null;

  if (deps.stepTmpDir === undefined) {
    const tmpBase = canonicalizeSandboxPath(os.tmpdir(), realpathFn, false);
    createdStepTmpDir = mkdtempFn(path.join(tmpBase, "nac-sb-"));
    effectiveTmpDir = canonicalizeSandboxPath(createdStepTmpDir, realpathFn, false);
  } else if (typeof deps.stepTmpDir === "string") {
    effectiveTmpDir = canonicalizeSandboxPath(deps.stepTmpDir, realpathFn, false);
  }

  let profile: string;
  try {
    profile = buildMacOsSeatbeltProfile(
      {
        ...policy,
        extraWritableDirs: [
          ...(policy.extraWritableDirs ?? []),
          ...(effectiveTmpDir ? [effectiveTmpDir] : []),
        ],
      },
      deps,
    );
  } catch (err) {
    if (createdStepTmpDir) {
      try { rmFn(createdStepTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }

  let cleaned = false;
  const cleanup = createdStepTmpDir
    ? () => {
        if (cleaned) return;
        cleaned = true;
        try { rmFn(createdStepTmpDir!, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    : undefined;

  const sandboxExec = deps.sandboxExecPath ?? MACOS_SANDBOX_EXEC_PATH;
  return {
    command: sandboxExec,
    args: ["-p", profile, "--", command, ...args],
    ...(effectiveTmpDir ? { env: { TMPDIR: effectiveTmpDir, TEMP: effectiveTmpDir, TMP: effectiveTmpDir } } : {}),
    capability,
    ...(cleanup ? { cleanup } : {}),
  };
}
