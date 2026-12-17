import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type OsSandboxBackendId =
  | "macos-seatbelt"
  | "linux-bwrap"
  | "linux-landlock"
  | "windows-mxc"
  | "windows-restricted-token"
  | "windows-elevated"
  | "none";

export type WindowsSandboxTier = "mxc" | "restricted_token" | "elevated" | "none";

export type WindowsElevatedSandboxState =
  | "unconfigured"
  | "ready"
  | "blocked_gpo"
  | "uac_cancelled"
  | "av_blocked"
  | "path_inaccessible"
  | "error";

export type WindowsBuildVersion = {
  major: number;
  minor: number;
  build: number;
  ubr: number;
  raw: string;
};

export type OsSandboxPolicy = {
  /** Workspace root directory (canonicalized, writable). */
  workspaceDir: string;
  /** Additional writable directories (for example per-step temp dir or engine session dir). */
  extraWritableDirs?: readonly string[];
  /** Sensitive paths to deny reading (defaults to ~/.ssh, ~/.aws, ~/.gnupg when safe and outside workspace). */
  denyReadPaths?: readonly string[];
  /** Protect <workspace>/.git/hooks, <workspace>/.git/config, and .git rename/replace where backend supports it (default: true). */
  protectGitMeta?: boolean;
  /**
   * Allow outbound/inbound network.
   * Threat model: outer coding-agent CLI wraps set `networkAccess: true` so the agent process can reach its LLM API,
   * while the OS backend confines filesystem writes to workspaceDir (+ explicit state/temp dirs). On backends where
   * `enforcesReadDeny` is false (Linux Landlock, Windows Tier 2), callers must combine this with command-level
   * credential guards against exfiltration. Offline subcommands set `networkAccess: false`.
   */
  networkAccess: boolean;
  /** Optional explicit Windows sandbox tier override (honored without silent downgrade). */
  windowsPreferTier?: WindowsSandboxTier;
  /** Optional pre-probed elevated sandbox state for Windows Tier 3 resolution. */
  windowsElevatedState?: WindowsElevatedSandboxState;
};

export type OsSandboxCapability = {
  available: boolean;
  backend: OsSandboxBackendId;
  platform: NodeJS.Platform;
  enforcesFilesystemWrite: boolean;
  enforcesNetworkBlock: boolean;
  enforcesProcessTreeCleanup: boolean;
  /** True iff the OS backend enforces .git/hooks, .git/config, and .git rename/replace write protection. */
  enforcesGitMetaProtection: boolean;
  /** True iff the OS backend enforces denyReadPaths at the OS/kernel level. */
  enforcesReadDeny: boolean;
  detail: string;
  fallbackReason?: string;
  windowsTier?: WindowsSandboxTier;
  windowsBuild?: WindowsBuildVersion;
  diagnosticCode?: string;
};

export type OsSandboxWrapResult = {
  command: string;
  args: string[];
  env?: Record<string, string>;
  capability: OsSandboxCapability;
  cleanup?: () => Promise<void> | void;
};

export type OsSandboxDetectOptions = {
  platform?: NodeJS.Platform;
  windowsPreferTier?: WindowsSandboxTier;
  windowsElevatedState?: WindowsElevatedSandboxState;
  networkAccess?: boolean;
  env?: NodeJS.ProcessEnv;
};

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const POSIX_PROTECTED_SYSTEM_PATHS = new Set([
  "/",
  "/bin",
  "/sbin",
  "/usr",
  "/usr/bin",
  "/usr/lib",
  "/usr/local",
  "/etc",
  "/lib",
  "/lib64",
  "/dev",
  "/proc",
  "/sys",
  "/var",
  "/tmp",
  "/private",
  "/private/tmp",
  "/private/var",
  "/private/etc",
  "/system",
  "/library",
  "/applications",
  "/opt",
  "/home",
  "/users",
]);

const WIN_PROTECTED_SYSTEM_RE = /^(?:[a-z]:\\?|[a-z]:\\(?:windows|program files|program files \(x86\)|programdata|users|system volume information))$/i;

export function assertSafeSandboxPath(raw: string, label = "path"): string {
  if (typeof raw !== "string" || !raw.trim() || CONTROL_CHAR_RE.test(raw)) {
    throw new Error(`invalid_sandbox_${label}`);
  }
  return raw;
}

export function canonicalizeSandboxPath(
  targetPath: string,
  realpathFn: (p: string) => string = fs.realpathSync,
  win32 = false,
): string {
  assertSafeSandboxPath(targetPath);
  const pathApi = win32 ? path.win32 : path.posix;
  const resolved = win32 ? pathApi.resolve(targetPath) : path.resolve(targetPath);
  if (win32 && process.platform !== "win32") {
    return resolved;
  }
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathFn(cursor);
      return tail.length > 0 ? pathApi.join(real, ...tail) : real;
    } catch {
      const parent = pathApi.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.unshift(pathApi.basename(cursor));
      cursor = parent;
    }
  }
}

export function normalizeComparePath(p: string, caseInsensitive: boolean, win32 = false): string {
  const sep = win32 ? "\\" : "/";
  const trimmed = p.length > (win32 ? 3 : 1) ? p.replace(/[\\/]+$/, "") : p;
  const normalized = win32 ? trimmed.replace(/\//g, sep) : trimmed;
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

export function isSameOrAncestorPath(ancestor: string, target: string, caseInsensitive: boolean, win32 = false): boolean {
  const a = normalizeComparePath(ancestor, caseInsensitive, win32);
  const t = normalizeComparePath(target, caseInsensitive, win32);
  if (a === t) return true;
  const sep = win32 ? "\\" : "/";
  const prefix = a.endsWith(sep) ? a : `${a}${sep}`;
  return t.startsWith(prefix);
}

export function resolveUserHome(env?: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const fromEnv = platform === "win32"
    ? (env?.USERPROFILE ?? env?.HOME)
    : env?.HOME;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    return os.homedir();
  } catch {
    return "";
  }
}

export function defaultSensitiveDenyReadPaths(
  env?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const home = resolveUserHome(env, platform);
  if (!home) return [];
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  return [
    pathApi.join(home, ".ssh"),
    pathApi.join(home, ".aws"),
    pathApi.join(home, ".gnupg"),
  ];
}

export function filterSafeDenyReadPaths(
  candidates: readonly string[],
  canonicalWorkspaceDir: string,
  platform: NodeJS.Platform,
  realpathFn: (p: string) => string = fs.realpathSync,
): string[] {
  const win32 = platform === "win32";
  const caseInsensitive = platform === "darwin" || platform === "win32";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (typeof raw !== "string" || !raw.trim() || CONTROL_CHAR_RE.test(raw)) continue;
    const canonical = canonicalizeSandboxPath(raw, realpathFn, win32);
    const cmp = normalizeComparePath(canonical, true, win32);
    if (win32) {
      if (WIN_PROTECTED_SYSTEM_RE.test(cmp)) continue;
    } else {
      if (POSIX_PROTECTED_SYSTEM_PATHS.has(cmp)) continue;
    }
    // Never deny the workspace itself or any ancestor of the workspace.
    if (isSameOrAncestorPath(canonical, canonicalWorkspaceDir, caseInsensitive, win32)) continue;
    const dedupKey = normalizeComparePath(canonical, caseInsensitive, win32);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(canonical);
  }
  return out;
}

export function makeUnavailableCapability(
  platform: NodeJS.Platform,
  detail: string,
  fallbackReason: string,
  extra: Partial<Pick<OsSandboxCapability, "windowsTier" | "windowsBuild" | "diagnosticCode">> = {},
): OsSandboxCapability {
  return {
    available: false,
    backend: "none",
    platform,
    enforcesFilesystemWrite: false,
    enforcesNetworkBlock: false,
    enforcesProcessTreeCleanup: false,
    enforcesGitMetaProtection: false,
    enforcesReadDeny: false,
    detail,
    fallbackReason,
    ...extra,
  };
}

export function findExecutableOnPath(
  names: readonly string[],
  envPath: string | undefined,
  extraDirs: readonly string[] = [],
  existsFn: (p: string) => boolean = fs.existsSync,
  win32 = false,
): string | null {
  const sep = win32 ? ";" : ":";
  const pathApi = win32 ? path.win32 : path.posix;
  const dirs = [
    ...(envPath ? envPath.split(sep).filter(Boolean) : []),
    ...extraDirs,
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      try {
        if (existsFn(candidate)) return candidate;
      } catch {
        // Skip unreadable directory entries
      }
    }
  }
  return null;
}
