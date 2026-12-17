import { execFileSync as nodeExecFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertSafeSandboxPath,
  canonicalizeSandboxPath,
  defaultSensitiveDenyReadPaths,
  filterSafeDenyReadPaths,
  findExecutableOnPath,
  isSameOrAncestorPath,
  makeUnavailableCapability,
  type OsSandboxCapability,
  type OsSandboxPolicy,
  type OsSandboxWrapResult,
} from "./types.js";

/** Identical Linux kernel UAPI syscall numbers on x86_64 and aarch64. */
export const LINUX_SYS_LANDLOCK_CREATE_RULESET = 444;
export const LINUX_SYS_LANDLOCK_ADD_RULE = 445;
export const LINUX_SYS_LANDLOCK_RESTRICT_SELF = 446;
export const LINUX_PR_SET_NO_NEW_PRIVS = 38;
export const LINUX_LANDLOCK_CREATE_RULESET_VERSION = 1;
export const LINUX_LANDLOCK_RULE_PATH_BENEATH = 1;

export type LinuxSandboxDeps = {
  platform?: NodeJS.Platform;
  bwrapPath?: string;
  python3Path?: string;
  lsmPath?: string;
  existsSync?: (p: string) => boolean;
  statSync?: (p: string) => { isDirectory(): boolean; isFile(): boolean };
  readFileSync?: (p: string, encoding: BufferEncoding) => string;
  realpathSync?: (p: string) => string;
  execFileSync?: typeof nodeExecFileSync;
  mkdtempSync?: (prefix: string) => string;
  rmSync?: typeof fs.rmSync;
  env?: NodeJS.ProcessEnv;
  capability?: OsSandboxCapability;
  /** Override per-step temp directory; pass null to avoid creating a dedicated temp dir. */
  stepTmpDir?: string | null;
};

const USERNS_DENIED_RE = /uid map|userns|namespace|operation not permitted|permission denied|apparmor/i;

function resolveBwrapBinary(deps: LinuxSandboxDeps): string | null {
  const exists = deps.existsSync ?? fs.existsSync;
  if (deps.bwrapPath) return exists(deps.bwrapPath) ? deps.bwrapPath : null;
  return findExecutableOnPath(
    ["bwrap"],
    (deps.env ?? process.env).PATH,
    ["/usr/bin", "/bin", "/usr/local/bin"],
    exists,
    false,
  );
}

function resolvePython3Binary(deps: LinuxSandboxDeps): string | null {
  const exists = deps.existsSync ?? fs.existsSync;
  if (deps.python3Path) return exists(deps.python3Path) ? deps.python3Path : null;
  return findExecutableOnPath(
    ["python3"],
    (deps.env ?? process.env).PATH,
    ["/usr/bin", "/bin", "/usr/local/bin"],
    exists,
    false,
  );
}

function extractExecErrorText(error: unknown): string {
  if (!error || typeof error !== "object") return String(error ?? "");
  const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const parts = [
    Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : typeof err.stderr === "string" ? err.stderr : "",
    typeof err.message === "string" ? err.message : "",
  ].filter(Boolean);
  return parts.join(" ").trim();
}

export function probeLinuxBwrap(deps: LinuxSandboxDeps = {}): OsSandboxCapability {
  const platform = deps.platform ?? process.platform;
  if (platform !== "linux") {
    return makeUnavailableCapability(platform, "Linux bubblewrap requires linux", "non_linux_platform", {
      diagnosticCode: "NON_LINUX",
    });
  }
  const bwrap = resolveBwrapBinary(deps);
  if (!bwrap) {
    return makeUnavailableCapability(platform, "bwrap binary not found on PATH", "bwrap_not_installed", {
      diagnosticCode: "BWRAP_MISSING",
    });
  }
  const exists = deps.existsSync ?? fs.existsSync;
  const trueBin = exists("/bin/true") ? "/bin/true" : "/usr/bin/true";
  const execFn = deps.execFileSync ?? nodeExecFileSync;
  const baseSmokeArgs = ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
  try {
    execFn(bwrap, [...baseSmokeArgs, "--unshare-pid", "--", trueBin], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3_000,
    });
    return {
      available: true,
      backend: "linux-bwrap",
      platform: "linux",
      enforcesFilesystemWrite: true,
      enforcesNetworkBlock: true,
      enforcesProcessTreeCleanup: true,
      enforcesGitMetaProtection: true,
      enforcesReadDeny: true,
      detail: `Linux bubblewrap (${bwrap}) verified (pid namespace enabled)`,
    };
  } catch (pidError) {
    // Retry without --unshare-pid in case PID namespaces are restricted while mount/net namespaces work.
    try {
      execFn(bwrap, [...baseSmokeArgs, "--", trueBin], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3_000,
      });
      return {
        available: true,
        backend: "linux-bwrap",
        platform: "linux",
        enforcesFilesystemWrite: true,
        enforcesNetworkBlock: true,
        enforcesProcessTreeCleanup: false,
        enforcesGitMetaProtection: true,
        enforcesReadDeny: true,
        fallbackReason: "bwrap_pid_namespace_unavailable",
        detail: `Linux bubblewrap (${bwrap}) verified (without --unshare-pid)`,
      };
    } catch (error) {
      const errText = extractExecErrorText(error) || extractExecErrorText(pidError);
      const usernsBlocked = USERNS_DENIED_RE.test(errText);
      return makeUnavailableCapability(
        platform,
        usernsBlocked
          ? `bwrap unprivileged userns blocked (likely AppArmor restrict_unprivileged_userns): ${errText.slice(0, 180)}`
          : `bwrap smoke probe failed: ${errText.slice(0, 180)}`,
        usernsBlocked ? "bwrap_apparmor_userns_restricted" : "bwrap_smoke_failed",
        { diagnosticCode: usernsBlocked ? "BWRAP_USERNS_RESTRICTED" : "BWRAP_SMOKE_FAILED" },
      );
    }
  }
}

export function buildLinuxLandlockProbeScript(): string {
  return [
    "import ctypes, os, sys",
    `SYS_CREATE = ${LINUX_SYS_LANDLOCK_CREATE_RULESET}`,
    `SYS_RESTRICT = ${LINUX_SYS_LANDLOCK_RESTRICT_SELF}`,
    `PR_SET_NO_NEW_PRIVS = ${LINUX_PR_SET_NO_NEW_PRIVS}`,
    `VERSION_FLAG = ${LINUX_LANDLOCK_CREATE_RULESET_VERSION}`,
    "class RulesetAttr(ctypes.Structure):",
    '    _fields_ = [("handled_access_fs", ctypes.c_uint64)]',
    "libc = ctypes.CDLL(None, use_errno=True)",
    "libc.syscall.restype = ctypes.c_long",
    "libc.prctl.restype = ctypes.c_int",
    "abi = libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.c_void_p(0), ctypes.c_size_t(0), ctypes.c_uint32(VERSION_FLAG))",
    "if abi < 1:",
    "    sys.exit(2)",
    "attr = RulesetAttr(handled_access_fs=(1 << 1))",
    "fd = libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr)), ctypes.c_uint32(0))",
    "if fd < 0:",
    "    sys.exit(3)",
    "try:",
    "    if libc.prctl(ctypes.c_int(PR_SET_NO_NEW_PRIVS), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:",
    "        sys.exit(4)",
    "    if libc.syscall(ctypes.c_long(SYS_RESTRICT), ctypes.c_int(fd), ctypes.c_uint32(0)) != 0:",
    "        sys.exit(5)",
    "finally:",
    "    os.close(fd)",
    "sys.stdout.write(str(int(abi)))",
  ].join("\n");
}

export function buildLinuxLandlockExecScript(): string {
  return [
    "import ctypes, json, os, sys",
    `SYS_CREATE = ${LINUX_SYS_LANDLOCK_CREATE_RULESET}`,
    `SYS_ADD = ${LINUX_SYS_LANDLOCK_ADD_RULE}`,
    `SYS_RESTRICT = ${LINUX_SYS_LANDLOCK_RESTRICT_SELF}`,
    `PR_SET_NO_NEW_PRIVS = ${LINUX_PR_SET_NO_NEW_PRIVS}`,
    `VERSION_FLAG = ${LINUX_LANDLOCK_CREATE_RULESET_VERSION}`,
    `RULE_PATH_BENEATH = ${LINUX_LANDLOCK_RULE_PATH_BENEATH}`,
    "WRITE_FILE = 1 << 1",
    "DIR_WRITE_V1 = WRITE_FILE | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 7) | (1 << 8) | (1 << 9) | (1 << 10) | (1 << 11) | (1 << 12)",
    "REFER = 1 << 13",
    "TRUNCATE = 1 << 14",
    "class RulesetAttr(ctypes.Structure):",
    '    _fields_ = [("handled_access_fs", ctypes.c_uint64)]',
    "class PathBeneathAttr(ctypes.Structure):",
    "    _pack_ = 1",
    '    _fields_ = [("allowed_access", ctypes.c_uint64), ("parent_fd", ctypes.c_int32)]',
    "libc = ctypes.CDLL(None, use_errno=True)",
    "libc.syscall.restype = ctypes.c_long",
    "libc.prctl.restype = ctypes.c_int",
    "def check(rc, label):",
    "    if rc < 0:",
    "        err = ctypes.get_errno()",
    '        raise OSError(err, f"{label} failed: {os.strerror(err)}")',
    "    return rc",
    "spec = json.loads(sys.argv[1])",
    'if len(sys.argv) < 4 or sys.argv[2] != "--":',
    '    sys.stderr.write("landlock_invalid_argv\\n")',
    "    sys.exit(125)",
    "cmd = sys.argv[3:]",
    "abi = check(libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.c_void_p(0), ctypes.c_size_t(0), ctypes.c_uint32(VERSION_FLAG)), 'landlock_abi')",
    "dir_write = DIR_WRITE_V1",
    "file_write = WRITE_FILE",
    "if abi >= 2:",
    "    dir_write |= REFER",
    "if abi >= 3:",
    "    dir_write |= TRUNCATE",
    "    file_write |= TRUNCATE",
    "attr = RulesetAttr(handled_access_fs=dir_write)",
    "ruleset_fd = check(libc.syscall(ctypes.c_long(SYS_CREATE), ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr)), ctypes.c_uint32(0)), 'landlock_create_ruleset')",
    'o_path = getattr(os, "O_PATH", 0o10000000) | os.O_CLOEXEC',
    "def add_rule(p, required=False):",
    "    if not os.path.exists(p):",
    "        if required:",
    "            raise FileNotFoundError(p)",
    "        return",
    "    mask = dir_write if os.path.isdir(p) else file_write",
    "    try:",
    "        fd = os.open(p, o_path)",
    "    except OSError:",
    "        if required:",
    "            raise",
    "        return",
    "    try:",
    "        pb = PathBeneathAttr(allowed_access=mask, parent_fd=fd)",
    "        check(libc.syscall(ctypes.c_long(SYS_ADD), ctypes.c_int(ruleset_fd), ctypes.c_uint32(RULE_PATH_BENEATH), ctypes.byref(pb), ctypes.c_uint32(0)), f'landlock_add_rule({p})')",
    "    finally:",
    "        os.close(fd)",
    "try:",
    '    ws = spec.get("workspaceDir", "")',
    '    for d in spec.get("writableDirs", []):',
    "        add_rule(d, required=(d == ws))",
    '    for f in spec.get("writableFiles", []):',
    "        add_rule(f, required=False)",
    "    check(libc.prctl(ctypes.c_int(PR_SET_NO_NEW_PRIVS), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)), 'prctl_no_new_privs')",
    "    check(libc.syscall(ctypes.c_long(SYS_RESTRICT), ctypes.c_int(ruleset_fd), ctypes.c_uint32(0)), 'landlock_restrict_self')",
    "finally:",
    "    os.close(ruleset_fd)",
    "if ws and os.path.isdir(ws):",
    "    os.chdir(ws)",
    "os.execvp(cmd[0], cmd)",
  ].join("\n");
}

export function probeLinuxLandlock(deps: LinuxSandboxDeps = {}): OsSandboxCapability {
  const platform = deps.platform ?? process.platform;
  if (platform !== "linux") {
    return makeUnavailableCapability(platform, "Linux Landlock requires linux", "non_linux_platform", {
      diagnosticCode: "NON_LINUX",
    });
  }
  const lsmPath = deps.lsmPath ?? "/sys/kernel/security/lsm";
  const readFn = deps.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));
  let lsmList = "";
  try {
    lsmList = readFn(lsmPath, "utf8").trim();
  } catch {
    return makeUnavailableCapability(platform, `Cannot read ${lsmPath} to detect Landlock LSM`, "landlock_lsm_unreadable", {
      diagnosticCode: "LANDLOCK_LSM_UNREADABLE",
    });
  }
  const activeLsms = lsmList.split(",").map(s => s.trim()).filter(Boolean);
  if (!activeLsms.includes("landlock")) {
    return makeUnavailableCapability(
      platform,
      `Landlock not active in kernel LSM list (${lsmList || "empty"})`,
      "landlock_not_enabled",
      { diagnosticCode: "LANDLOCK_NOT_ENABLED" },
    );
  }
  const python3 = resolvePython3Binary(deps);
  if (!python3) {
    return makeUnavailableCapability(
      platform,
      "Landlock LSM is active but python3 is not available for syscall wrapper",
      "landlock_python3_missing",
      { diagnosticCode: "PYTHON3_MISSING" },
    );
  }
  const execFn = deps.execFileSync ?? nodeExecFileSync;
  let abiText = "";
  try {
    // -I (isolated mode) prevents cwd/PYTHONPATH/user-site hijacking before Landlock is active.
    const out = execFn(python3, ["-I", "-W", "ignore::DeprecationWarning", "-c", buildLinuxLandlockProbeScript()], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 3_000,
    });
    abiText = String(out ?? "").trim();
  } catch (error) {
    const errText = extractExecErrorText(error);
    return makeUnavailableCapability(
      platform,
      `Landlock syscall smoke failed: ${errText.slice(0, 180)}`,
      "landlock_smoke_failed",
      { diagnosticCode: "LANDLOCK_SMOKE_FAILED" },
    );
  }
  const abi = Number.parseInt(abiText, 10);
  if (!Number.isFinite(abi) || abi < 1) {
    return makeUnavailableCapability(
      platform,
      `Landlock probe returned unexpected ABI version "${abiText}"`,
      "landlock_invalid_abi",
      { diagnosticCode: "LANDLOCK_INVALID_ABI" },
    );
  }
  return {
    available: true,
    backend: "linux-landlock",
    platform: "linux",
    enforcesFilesystemWrite: true,
    enforcesNetworkBlock: false,
    enforcesProcessTreeCleanup: false,
    enforcesGitMetaProtection: false,
    enforcesReadDeny: false,
    detail: `Linux Landlock LSM (ABI v${abi}) via ${python3} verified`,
  };
}

function resolveLinuxBwrapPathLayout(
  command: string,
  policy: OsSandboxPolicy,
  deps: Pick<LinuxSandboxDeps, "realpathSync" | "env"> = {},
): { workspaceReal: string; extraReals: string[]; safeDenyPaths: string[]; anyUnderTmp: boolean } {
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const workspaceReal = canonicalizeSandboxPath(policy.workspaceDir, realpathFn, false);

  const extraReals: string[] = [];
  const seenWritable = new Set<string>([workspaceReal]);
  for (const extra of policy.extraWritableDirs ?? []) {
    const canonical = canonicalizeSandboxPath(extra, realpathFn, false);
    if (seenWritable.has(canonical)) continue;
    seenWritable.add(canonical);
    extraReals.push(canonical);
  }

  const rawDenyPaths = policy.denyReadPaths !== undefined
    ? policy.denyReadPaths
    : defaultSensitiveDenyReadPaths(deps.env, "linux");
  const safeDenyPaths = filterSafeDenyReadPaths(rawDenyPaths, workspaceReal, "linux", realpathFn);

  const anyUnderTmp =
    isSameOrAncestorPath("/tmp", workspaceReal, false, false) ||
    (command.startsWith("/") && isSameOrAncestorPath("/tmp", command, false, false)) ||
    extraReals.some(d => isSameOrAncestorPath("/tmp", d, false, false)) ||
    safeDenyPaths.some(d => isSameOrAncestorPath("/tmp", d, false, false));

  return { workspaceReal, extraReals, safeDenyPaths, anyUnderTmp };
}

export function buildLinuxBwrapArgs(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: Pick<LinuxSandboxDeps, "existsSync" | "statSync" | "realpathSync" | "env"> & {
    stepTmpDir?: string | null;
    usePidNamespace?: boolean;
  } = {},
): { bwrapArgs: string[]; env?: Record<string, string> } {
  assertSafeSandboxPath(command, "command");
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const exists = deps.existsSync ?? fs.existsSync;
  const statFn = deps.statSync ?? ((p: string) => fs.statSync(p));
  const { workspaceReal, extraReals, safeDenyPaths, anyUnderTmp } = resolveLinuxBwrapPathLayout(command, policy, deps);

  const writableReals = [...extraReals];
  const stepTmpReal = deps.stepTmpDir ? canonicalizeSandboxPath(deps.stepTmpDir, realpathFn, false) : null;
  if (stepTmpReal && stepTmpReal !== workspaceReal && !writableReals.includes(stepTmpReal)) {
    writableReals.push(stepTmpReal);
  }

  const bwrapArgs: string[] = [
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--die-with-parent",
  ];
  if (deps.usePidNamespace !== false) {
    bwrapArgs.push("--unshare-pid");
  }

  let env: Record<string, string> | undefined;
  if (!anyUnderTmp && !stepTmpReal) {
    bwrapArgs.push("--tmpfs", "/tmp");
    env = { TMPDIR: "/tmp", TEMP: "/tmp", TMP: "/tmp" };
  } else if (stepTmpReal) {
    env = { TMPDIR: stepTmpReal, TEMP: stepTmpReal, TMP: stepTmpReal };
  }

  bwrapArgs.push("--bind", workspaceReal, workspaceReal);

  for (const dir of writableReals) {
    if (exists(dir)) {
      bwrapArgs.push("--bind", dir, dir);
    }
  }

  if (policy.protectGitMeta !== false) {
    const gitRoot = path.posix.join(workspaceReal, ".git");
    const gitHooks = path.posix.join(gitRoot, "hooks");
    const gitConfig = path.posix.join(gitRoot, "config");
    let gitStat: { isDirectory(): boolean; isFile(): boolean } | null = null;
    if (exists(gitRoot)) {
      try { gitStat = statFn(gitRoot); } catch { gitStat = null; }
    }
    if (gitStat?.isFile()) {
      // Git worktree or submodule pointer file ("gitdir: ..."): mount read-only to block tamper/rename.
      bwrapArgs.push("--ro-bind", gitRoot, gitRoot);
    } else if (gitStat?.isDirectory()) {
      // Mount .git itself as a writable bind mountpoint so Linux VFS unconditionally rejects
      // rename(".git", ...) and rmdir(".git") with EBUSY while still allowing .git/index.lock & objects writes.
      bwrapArgs.push("--bind", gitRoot, gitRoot);
      if (exists(gitHooks)) {
        bwrapArgs.push("--ro-bind", gitHooks, gitHooks);
      }
      if (exists(gitConfig)) {
        bwrapArgs.push("--ro-bind", gitConfig, gitConfig);
      }
    } else {
      if (exists(gitHooks)) {
        bwrapArgs.push("--ro-bind", gitHooks, gitHooks);
      }
      if (exists(gitConfig)) {
        bwrapArgs.push("--ro-bind", gitConfig, gitConfig);
      }
    }
  }

  for (const denyPath of safeDenyPaths) {
    if (!exists(denyPath)) continue;
    try {
      const st = statFn(denyPath);
      if (st.isDirectory()) {
        bwrapArgs.push("--tmpfs", denyPath, "--remount-ro", denyPath);
      } else if (st.isFile()) {
        bwrapArgs.push("--ro-bind", "/dev/null", denyPath);
      }
    } catch {
      // Skip paths that vanish between exists and stat
    }
  }

  if (!policy.networkAccess) {
    bwrapArgs.push("--unshare-net");
  }

  bwrapArgs.push("--chdir", workspaceReal, "--", command, ...args);
  return { bwrapArgs, ...(env ? { env } : {}) };
}

export function wrapLinuxBwrap(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: LinuxSandboxDeps = {},
): OsSandboxWrapResult {
  const capability = deps.capability ?? probeLinuxBwrap(deps);
  if (!capability.available || capability.backend !== "linux-bwrap") {
    return { command, args: [...args], capability };
  }
  const bwrap = resolveBwrapBinary(deps) ?? "/usr/bin/bwrap";
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const mkdtempFn = deps.mkdtempSync ?? (prefix => fs.mkdtempSync(prefix));
  const rmFn = deps.rmSync ?? fs.rmSync;
  const { anyUnderTmp } = resolveLinuxBwrapPathLayout(command, policy, deps);

  const needsStepTmp =
    deps.stepTmpDir !== null && (typeof deps.stepTmpDir === "string" || anyUnderTmp);

  let createdStepTmp: string | null = null;
  let effectiveStepTmp: string | null = null;
  if (typeof deps.stepTmpDir === "string") {
    effectiveStepTmp = canonicalizeSandboxPath(deps.stepTmpDir, realpathFn, false);
  } else if (needsStepTmp) {
    const tmpBase = canonicalizeSandboxPath(os.tmpdir(), realpathFn, false);
    createdStepTmp = mkdtempFn(path.join(tmpBase, "nac-bwrap-"));
    effectiveStepTmp = canonicalizeSandboxPath(createdStepTmp, realpathFn, false);
  }

  let built: { bwrapArgs: string[]; env?: Record<string, string> };
  try {
    built = buildLinuxBwrapArgs(command, args, policy, {
      ...deps,
      stepTmpDir: effectiveStepTmp,
      usePidNamespace: capability.enforcesProcessTreeCleanup,
    });
  } catch (err) {
    if (createdStepTmp) {
      try { rmFn(createdStepTmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }

  let cleaned = false;
  const cleanup = createdStepTmp
    ? () => {
        if (cleaned) return;
        cleaned = true;
        try { rmFn(createdStepTmp!, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    : undefined;

  return {
    command: bwrap,
    args: built.bwrapArgs,
    ...(built.env ? { env: built.env } : {}),
    capability,
    ...(cleanup ? { cleanup } : {}),
  };
}

export function wrapLinuxLandlock(
  command: string,
  args: readonly string[],
  policy: OsSandboxPolicy,
  deps: LinuxSandboxDeps = {},
): OsSandboxWrapResult {
  const capability = deps.capability ?? probeLinuxLandlock(deps);
  if (!capability.available || capability.backend !== "linux-landlock") {
    return { command, args: [...args], capability };
  }
  assertSafeSandboxPath(command, "command");
  const python3 = resolvePython3Binary(deps) ?? "/usr/bin/python3";
  const realpathFn = deps.realpathSync ?? fs.realpathSync;
  const mkdtempFn = deps.mkdtempSync ?? (prefix => fs.mkdtempSync(prefix));
  const rmFn = deps.rmSync ?? fs.rmSync;
  const workspaceReal = canonicalizeSandboxPath(policy.workspaceDir, realpathFn, false);

  let createdStepTmp: string | null = null;
  let effectiveStepTmp: string | null = null;
  if (deps.stepTmpDir === undefined) {
    const tmpBase = canonicalizeSandboxPath(os.tmpdir(), realpathFn, false);
    createdStepTmp = mkdtempFn(path.join(tmpBase, "nac-ll-"));
    effectiveStepTmp = canonicalizeSandboxPath(createdStepTmp, realpathFn, false);
  } else if (typeof deps.stepTmpDir === "string") {
    effectiveStepTmp = canonicalizeSandboxPath(deps.stepTmpDir, realpathFn, false);
  }

  const writableDirs: string[] = [];
  const seen = new Set<string>();
  const addWritable = (raw: string) => {
    const canonical = canonicalizeSandboxPath(raw, realpathFn, false);
    if (seen.has(canonical)) return;
    seen.add(canonical);
    writableDirs.push(canonical);
  };
  try {
    addWritable(workspaceReal);
    for (const extra of policy.extraWritableDirs ?? []) addWritable(extra);
    if (effectiveStepTmp) addWritable(effectiveStepTmp);
  } catch (err) {
    if (createdStepTmp) {
      try { rmFn(createdStepTmp, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    throw err;
  }

  const spec = JSON.stringify({
    workspaceDir: workspaceReal,
    writableDirs,
    writableFiles: ["/dev/null", "/dev/zero", "/dev/tty"],
  });

  let cleaned = false;
  const cleanup = createdStepTmp
    ? () => {
        if (cleaned) return;
        cleaned = true;
        try { rmFn(createdStepTmp!, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    : undefined;

  return {
    command: python3,
    args: ["-I", "-W", "ignore::DeprecationWarning", "-c", buildLinuxLandlockExecScript(), spec, "--", command, ...args],
    ...(effectiveStepTmp ? { env: { TMPDIR: effectiveStepTmp, TEMP: effectiveStepTmp, TMP: effectiveStepTmp } } : {}),
    capability,
    ...(cleanup ? { cleanup } : {}),
  };
}
