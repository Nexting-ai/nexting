import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";

export type Verify = { ok: boolean | null; facts: string[] };
export type DirMark = {
  sig: string;
  files?: Record<string, string>;
  head?: string;
  prefix?: string;
  repoTop?: string;
  subHeads?: Record<string, string>;
};
export type GitVerifyContext = {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxScanEntries?: number;
  maxFileBytes?: number;
  trackTask?: (reaped: Promise<void>, abort: () => void) => void;
};

const IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "__pycache__"]);
const BLOCKED_HOME_PATHS = [
  ".ssh", ".gnupg", ".aws", ".kube", ".claude", ".codex", ".cursor", ".cursor-agent",
  ".grok", ".kimi", ".kimi-code", ".hermes", ".openclaw", ".opencode", ".pi",
  "Library/Keychains", "Library/Application Support",
] as const;
const BLOCKED_SYSTEM_ROOTS = [
  "/etc", "/private/etc", "/var", "/private/var", "/tmp", "/private/tmp", "/private",
  "/usr", "/bin", "/sbin", "/dev", "/proc", "/sys", "/cores", "/boot", "/root",
  "/run", "/System", "/Library",
  "C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData",
] as const;
const GIT_SAFE_ENV_KEYS = ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"] as const;
const MAX_GIT_STDOUT_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_VERIFY_FILE_BYTES = 64 * 1024 * 1024;

const realpathNative = (p: string): string => (realpathSync.native ? realpathSync.native(p) : realpathSync(p));
const normPathCmp = (p: string) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);

function splitRawSegments(raw: string): string[] {
  const sepRe = process.platform === "win32" ? /[\\/]+/ : /\/+/;
  return raw.split(sepRe).filter(Boolean);
}

function canonicalizeExistingPrefix(absInput: string): string {
  const abs = path.resolve(absInput);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const lst = lstatSync(cur);
      if (!lst.isSymbolicLink()) return path.join(realpathNative(cur), ...tail);
    } catch { /* walk up */ }
    const next = path.dirname(cur);
    if (next === cur) break;
    tail.unshift(path.basename(cur));
    cur = next;
  }
  return abs;
}

function walkPhysicalOrNull(baseDir: string, inputPath: string): string | null {
  if (typeof inputPath !== "string" || inputPath.includes("\0")) return null;
  let cur: string;
  let queue: string[];
  if (path.isAbsolute(inputPath)) {
    const parsed = path.parse(inputPath);
    cur = parsed.root;
    queue = splitRawSegments(inputPath.slice(parsed.root.length));
  } else {
    cur = baseDir;
    queue = splitRawSegments(inputPath);
  }
  let symlinkHops = 0;
  let missingAnchor: string | null = null;
  const missingTail: string[] = [];
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      if (missingAnchor !== null) return null;
      try {
        cur = path.dirname(realpathNative(cur));
      } catch {
        cur = path.dirname(cur);
      }
      continue;
    }
    if (missingAnchor !== null) {
      missingTail.push(seg);
      continue;
    }
    const nextPath = path.join(cur, seg);
    let lst: Stats;
    try {
      lst = lstatSync(nextPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        missingAnchor = canonicalizeExistingPrefix(cur);
        missingTail.push(seg);
        continue;
      }
      return null;
    }
    const isLeaf = queue.length === 0;
    if (lst.isSymbolicLink()) {
      if (++symlinkHops > 40) return null;
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(nextPath);
      } catch {
        return null;
      }
      if (!linkTarget || linkTarget.includes("\0")) return null;
      if (path.isAbsolute(linkTarget)) {
        const parsedLink = path.parse(linkTarget);
        cur = parsedLink.root;
        queue = [...splitRawSegments(linkTarget.slice(parsedLink.root.length)), ...queue];
      } else {
        queue = [...splitRawSegments(linkTarget), ...queue];
      }
      continue;
    }
    if (!isLeaf && !lst.isDirectory()) return null;
    cur = nextPath;
  }
  return missingAnchor !== null ? path.join(missingAnchor, ...missingTail) : canonicalizeExistingPrefix(cur);
}

function resolveCanonicalOrAbs(target: string): string {
  return walkPhysicalOrNull(process.cwd(), target) ?? canonicalizeExistingPrefix(target);
}

export function relativeIfSameOrUnder(candidate: string, base: string): string | null {
  const cleanBase = base.length > 1 ? base.replace(process.platform === "win32" ? /[\\/]+$/ : /\/+$/, "") : base;
  if (candidate === cleanBase) return "";
  const sepStripRe = process.platform === "win32" ? /^[\\/]+/ : /^\/+/;
  const hasPrefix =
    candidate.startsWith(cleanBase === "/" ? "/" : `${cleanBase}/`) ||
    (process.platform === "win32" && candidate.startsWith(`${cleanBase}\\`));
  if (hasPrefix) {
    return candidate.slice(cleanBase === "/" ? 1 : cleanBase.length).replace(sepStripRe, "");
  }
  try {
    const sb = lstatSync(cleanBase);
    if (!sb.isSymbolicLink()) {
      const segments: string[] = [];
      let cur = candidate;
      while (true) {
        try {
          const sc = lstatSync(cur);
          if (!sc.isSymbolicLink() && sc.dev === sb.dev && sc.ino === sb.ino) {
            return segments.join(path.sep);
          }
        } catch { /* non-existent child segment */ }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        segments.unshift(path.basename(cur));
        cur = parent;
      }
    }
  } catch { /* virtual non-existent base */ }
  return null;
}

function isSameOrUnderBlockedPrefix(candidate: string, prefix: string): boolean {
  if (relativeIfSameOrUnder(candidate, prefix) !== null) return true;
  const c = normPathCmp(candidate), b = normPathCmp(prefix);
  return c === b || c.startsWith(b + path.sep) || c.startsWith(b + "/");
}

export function canonicalWorkdir(
  cwd: string,
  opts: { home?: string; forbiddenRoots?: readonly string[]; allowedRoots?: readonly string[] } = {},
): string {
  if (typeof cwd !== "string" || !cwd.trim() || !path.isAbsolute(cwd)) throw new Error("workdir_must_be_absolute");
  const phys = walkPhysicalOrNull(process.cwd(), cwd);
  if (!phys) throw new Error("workdir_invalid");
  const st = statSync(phys);
  if (!st.isDirectory()) throw new Error("workdir_not_directory");
  const stRaw = statSync(cwd);
  if (!stRaw.isDirectory() || stRaw.dev !== st.dev || stRaw.ino !== st.ino) throw new Error("workdir_invalid");
  const resolved = realpathNative(phys);
  if (resolved === path.parse(resolved).root) throw new Error("workdir_root_forbidden");
  if (opts.forbiddenRoots?.length) {
    for (const bad of opts.forbiddenRoots) {
      if (!bad) continue;
      const cb = resolveCanonicalOrAbs(bad);
      if (relativeIfSameOrUnder(resolved, cb) !== null) throw new Error("workdir_scratch_forbidden");
    }
  }
  const homeRaw = opts.home ?? os.homedir(), homeReal = resolveCanonicalOrAbs(homeRaw);
  const relHome = relativeIfSameOrUnder(resolved, homeReal);
  if (relHome === "") throw new Error("workdir_home_root_forbidden");
  for (const sub of BLOCKED_HOME_PATHS) {
    if (isSameOrUnderBlockedPrefix(resolved, path.join(homeReal, sub))) throw new Error("workdir_sensitive_forbidden");
    if (relHome !== null) {
      const nr = normPathCmp(relHome.split(path.sep).join("/")), ns = normPathCmp(sub);
      if (nr === ns || nr.startsWith(`${ns}/`)) throw new Error("workdir_sensitive_forbidden");
    }
  }
  if (relHome !== null) {
    const first = normPathCmp(relHome).split(/[\\/]/)[0] ?? "";
    if (first.startsWith(".nexting") || first.startsWith(".cursor") || first.startsWith(".claude") || first.startsWith(".codex") || first.startsWith(".kimi")) {
      throw new Error("workdir_sensitive_forbidden");
    }
  }
  if (opts.allowedRoots?.length) {
    for (const allowed of opts.allowedRoots) {
      if (typeof allowed !== "string" || !allowed.trim() || !path.isAbsolute(allowed)) continue;
      const ca = resolveCanonicalOrAbs(allowed);
      if (ca === path.parse(ca).root) continue;
      if (BLOCKED_SYSTEM_ROOTS.some(sys => relativeIfSameOrUnder(ca, sys) === "" || normPathCmp(ca) === normPathCmp(sys))) continue;
      if (relativeIfSameOrUnder(resolved, ca) !== null) return resolved;
    }
  }
  for (const sys of BLOCKED_SYSTEM_ROOTS) if (isSameOrUnderBlockedPrefix(resolved, sys)) throw new Error("workdir_system_forbidden");
  return resolved;
}

export function sameCanonicalDir(a: string, b: string): boolean {
  if (!a || !b) return false;
  try {
    if (existsSync(a) && existsSync(b)) {
      const sa = statSync(a), sb = statSync(b);
      return sa.dev === sb.dev && sa.ino === sb.ino;
    }
    const ca = resolveCanonicalOrAbs(a);
    const cb = resolveCanonicalOrAbs(b);
    return ca === cb;
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
}

export function dirsShareHierarchy(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ca = resolveCanonicalOrAbs(a), cb = resolveCanonicalOrAbs(b);
  return relativeIfSameOrUnder(ca, cb) !== null || relativeIfSameOrUnder(cb, ca) !== null;
}

export function workspaceLockRoot(dir: string): string {
  if (!dir) return "";
  const canonical = resolveCanonicalOrAbs(dir);
  let cur = canonical;
  let outermostGitRoot: string | null = null;
  while (true) {
    try {
      if (existsSync(path.join(cur, ".git"))) {
        outermostGitRoot = cur;
      }
    } catch { /* ignore unreadable ancestor */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return outermostGitRoot ?? canonical;
}

function buildSafeGitEnv(extraEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NO_COLOR: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: "1",
    ...extraEnv,
  };
  for (const key of GIT_SAFE_ENV_KEYS) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  return env;
}

function findEnclosingGitDir(cwd: string): string | null {
  let cur = resolveCanonicalOrAbs(cwd);
  while (true) {
    const dotGit = path.join(cur, ".git");
    try {
      if (existsSync(dotGit)) {
        const lst = lstatSync(dotGit);
        if (lst.isDirectory()) return dotGit;
        if (lst.isFile()) {
          const ptr = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
          return ptr ? path.resolve(cur, ptr) : dotGit;
        }
      }
    } catch { /* ignore unreadable ancestor */ }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function parseGitConfigDriverEnv(rawKeyList: string): Record<string, string> | null {
  const filters = new Set<string>();
  const diffs = new Set<string>();
  let topLevelFilter = false;
  for (const rawKey of rawKeyList.split("\0")) {
    if (!rawKey) continue;
    if (/[\r\n]/.test(rawKey)) return null;
    const firstDot = rawKey.indexOf(".");
    const lastDot = rawKey.lastIndexOf(".");
    if (firstDot <= 0) continue;
    const section = rawKey.slice(0, firstDot).toLowerCase();
    if (section !== "filter" && section !== "diff") continue;
    if (firstDot === lastDot) {
      if (section === "filter") topLevelFilter = true;
      continue;
    }
    const subsection = rawKey.slice(firstDot + 1, lastDot);
    if (!subsection) return null;
    if (section === "filter") filters.add(subsection);
    else diffs.add(subsection);
  }
  const pairs: Array<[string, string]> = [];
  if (topLevelFilter) {
    pairs.push(["filter.clean", ""], ["filter.smudge", ""], ["filter.process", ""], ["filter.required", "false"]);
  }
  for (const f of filters) {
    pairs.push(
      [`filter.${f}.clean`, ""],
      [`filter.${f}.smudge`, ""],
      [`filter.${f}.process`, ""],
      [`filter.${f}.required`, "false"],
    );
  }
  for (const d of diffs) {
    pairs.push([`diff.${d}.command`, ""], [`diff.${d}.textconv`, ""]);
  }
  if (pairs.length === 0) return {};
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(pairs.length) };
  for (let i = 0; i < pairs.length; i++) {
    env[`GIT_CONFIG_KEY_${i}`] = pairs[i]![0];
    env[`GIT_CONFIG_VALUE_${i}`] = pairs[i]![1];
  }
  return env;
}

function isGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

type WindowsTaskkillStatus = "killed" | "not_found" | "failed";
const windowsGitKills = new WeakMap<ChildProcess, Promise<WindowsTaskkillStatus>>();

function awaitWindowsTaskkill(pid: number): Promise<WindowsTaskkillStatus> {
  return new Promise<WindowsTaskkillStatus>((resolve) => {
    let doneFlag = false;
    const finish = (status: WindowsTaskkillStatus) => {
      if (!doneFlag) {
        doneFlag = true;
        clearTimeout(timer);
        resolve(status);
      }
    };
    const timer = setTimeout(() => finish("failed"), 1500);
    timer.unref?.();
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      killer.once("close", (code) => {
        if (code === 0) finish("killed");
        else if (code === 128) finish("not_found");
        else finish("failed");
      });
      killer.once("error", () => finish("failed"));
    } catch {
      finish("failed");
    }
  });
}

function signalGitTree(child: ChildProcess, sig: NodeJS.Signals, detached: boolean): void {
  if (detached && typeof child.pid === "number" && child.pid > 0) {
    try { process.kill(-child.pid, sig); return; } catch { /* fall back */ }
  }
  if (process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    if (!windowsGitKills.has(child)) {
      windowsGitKills.set(child, awaitWindowsTaskkill(child.pid));
    }
    return;
  }
  try { child.kill(sig); } catch { /* exited */ }
}

async function reapGitProcessGroup(child: ChildProcess, detached: boolean, needsWinReap = false): Promise<void> {
  const pgid = child.pid;
  if (typeof pgid !== "number" || pgid <= 0) return;
  if (detached) {
    if (!isGroupAlive(pgid)) return;
    signalGitTree(child, "SIGTERM", detached);
    for (let i = 0; i < 10 && isGroupAlive(pgid); i++) {
      await new Promise<void>(r => { const t = setTimeout(r, 15); t.unref?.(); });
    }
    for (let round = 0; round < 5 && isGroupAlive(pgid); round++) {
      signalGitTree(child, "SIGKILL", detached);
      for (let i = 0; i < 15 && isGroupAlive(pgid); i++) {
        await new Promise<void>(r => { const t = setTimeout(r, 20); t.unref?.(); });
      }
    }
    if (isGroupAlive(pgid)) throw new Error("process_group_linger");
    return;
  }
  if (process.platform === "win32" && needsWinReap) {
    const prior = windowsGitKills.get(child);
    let confirmedKilled = prior ? (await prior) === "killed" : false;
    for (let round = 0; round < 3; round++) {
      if (confirmedKilled && !isPidAlive(pgid)) return;
      const res = await awaitWindowsTaskkill(pgid);
      if (res === "killed") confirmedKilled = true;
      if (confirmedKilled && !isPidAlive(pgid)) return;
      await new Promise<void>(r => { const t = setTimeout(r, 40); t.unref?.(); });
    }
    throw new Error("process_group_linger");
  }
}

const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const SEP_BUF = Buffer.from(path.sep, "utf8");
const DOT_GIT_BUF = Buffer.from(".git", "utf8");
const DOT_DOT_BUF = Buffer.from("..", "utf8");
const GITLINK_PREFIX_BUF = Buffer.from("160000 ", "utf8");
const IGNORED_DIR_BUFS = [...IGNORED_DIRS].map(d => Buffer.from(d, "utf8"));

function splitByte(buf: Buffer, delim: number): Buffer[] {
  const parts: Buffer[] = [];
  let start = 0;
  let idx = buf.indexOf(delim, start);
  while (idx >= 0) {
    parts.push(buf.subarray(start, idx));
    start = idx + 1;
    idx = buf.indexOf(delim, start);
  }
  parts.push(buf.subarray(start));
  return parts;
}

function stripTrailingNewlineBytes(buf: Buffer): Buffer {
  let end = buf.length;
  if (end > 0 && buf[end - 1] === 0x0a) end--;
  if (end > 0 && buf[end - 1] === 0x0d) end--;
  return buf.subarray(0, end);
}

function stripTrailingSlashBytes(buf: Buffer): Buffer {
  let end = buf.length;
  while (end > 1 && (buf[end - 1] === 0x2f || (process.platform === "win32" && buf[end - 1] === 0x5c))) end--;
  return buf.subarray(0, end);
}

function decodeSegmentBytes(seg: Buffer): string {
  if (seg.length === 0) return "";
  try {
    return utf8Fatal.decode(seg);
  } catch {
    return `\0rawhex:${seg.toString("hex")}`;
  }
}

export function decodePathBytesKey(relBuf: Buffer): string {
  if (relBuf.length === 0) return "";
  return splitByte(relBuf, 0x2f).map(decodeSegmentBytes).join("/");
}

function joinPathBytes(baseBuf: Buffer, relPosixBuf: Buffer): Buffer {
  const cleanBase = stripTrailingSlashBytes(baseBuf);
  const segs = splitByte(relPosixBuf, 0x2f).filter(s => s.length > 0);
  if (segs.length === 0) return cleanBase;
  const parts: Buffer[] = [cleanBase];
  const baseEndsWithSep = cleanBase.length === 1 && (cleanBase[0] === 0x2f || cleanBase[0] === 0x5c);
  for (let i = 0; i < segs.length; i++) {
    if (i > 0 || !baseEndsWithSep) parts.push(SEP_BUF);
    parts.push(segs[i]!);
  }
  return Buffer.concat(parts);
}

function runGitBytes(cwd: string, args: string[], driverEnv: Record<string, string>, ctx?: GitVerifyContext): Promise<Buffer | null> {
  if (ctx?.signal?.aborted) return Promise.resolve(null);
  const detached = process.platform !== "win32";
  const fullArgs = [
    "--no-optional-locks",
    "-c", "core.quotePath=false",
    "-c", "core.fsmonitor=false",
    "-c", "core.trustctime=true",
    "-c", "core.checkStat=default",
    "-c", `core.hooksPath=${os.devNull}`,
    "-c", `core.attributesFile=${os.devNull}`,
    "-c", "submodule.recurse=false",
    "-c", "status.submodulesummary=0",
    "-c", "diff.submodule=short",
    "-c", "diff.external=",
    "-c", "diff.renames=false",
    "-c", "protocol.allow=never",
    "-C", cwd,
    ...args,
  ];
  let child: ChildProcess;
  try {
    child = spawn("git", fullArgs, {
      cwd,
      env: buildSafeGitEnv(driverEnv),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      ...(detached ? { detached: true } : {}),
    });
  } catch {
    return Promise.resolve(null);
  }

  let aborted = false;
  let overflowed = false;
  let pipesOutlivedExit = false;
  let byteLen = 0;
  const chunks: Buffer[] = [];
  let forceKillTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;

  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  child.stderr?.resume();

  const stopTree = () => {
    if (aborted) return;
    aborted = true;
    signalGitTree(child, "SIGTERM", detached);
    forceKillTimer = setTimeout(() => {
      forceKillTimer = undefined;
      signalGitTree(child, "SIGKILL", detached);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 300);
    forceKillTimer.unref?.();
  };

  const timeoutMs = ctx?.timeoutMs ?? 10_000;
  const timer = setTimeout(stopTree, timeoutMs);
  timer.unref?.();

  const onAbort = () => stopTree();
  ctx?.signal?.addEventListener("abort", onAbort, { once: true });

  child.stdout?.on("data", (chunk: Buffer) => {
    if (overflowed || aborted) return;
    byteLen += chunk.length;
    if (byteLen > MAX_GIT_STDOUT_BYTES) {
      overflowed = true;
      stopTree();
      return;
    }
    chunks.push(chunk);
  });

  let resolveReaped!: () => void;
  let rejectReaped!: (err: Error) => void;
  const reaped = new Promise<void>((res, rej) => { resolveReaped = res; rejectReaped = rej; });
  ctx?.trackTask?.(reaped, stopTree);

  return new Promise<Buffer | null>((resolve) => {
    let settled = false;
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      ctx?.signal?.removeEventListener("abort", onAbort);
      const needsWinReap = aborted || overflowed || pipesOutlivedExit;
      void reapGitProcessGroup(child, detached, needsWinReap).then(
        () => {
          if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = undefined; }
          child.stdout?.destroy();
          child.stderr?.destroy();
          resolveReaped();
          resolve(!aborted && !overflowed && code === 0 ? Buffer.concat(chunks) : null);
        },
        (err) => {
          if (forceKillTimer) { clearTimeout(forceKillTimer); forceKillTimer = undefined; }
          child.stdout?.destroy();
          child.stderr?.destroy();
          rejectReaped(err instanceof Error ? err : new Error("process_group_linger"));
          resolve(null);
        },
      );
    };
    child.once("close", finalize);
    child.once("exit", (code) => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        pipesOutlivedExit = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finalize(code);
      }, 30);
      graceTimer.unref?.();
    });
    child.once("error", () => finalize(1));
  });
}

async function runGitRaw(cwd: string, args: string[], driverEnv: Record<string, string>, ctx?: GitVerifyContext): Promise<string | null> {
  const buf = await runGitBytes(cwd, args, driverEnv, ctx);
  return buf === null ? null : buf.toString("utf8");
}

export type VerifyStampResult = { status: "ok"; stamp: string } | { status: "enoent" } | { status: "fail" };
export type RawVerifyFsOps = {
  lstat: (p: Buffer) => Stats;
  inspectStamp: (p: Buffer, lst: Stats, hashContents: boolean, maxFileBytes: number) => VerifyStampResult;
};

function inspectEntryStamp(
  absPath: string | Buffer,
  lst: Stats,
  hashContents: boolean,
  maxFileBytes: number,
): VerifyStampResult {
  if (lst.isSymbolicLink()) {
    if (!hashContents) return { status: "ok", stamp: `symlink:${lst.mtimeMs}` };
    try {
      const linkTarget = readlinkSync(absPath, { encoding: "buffer" });
      const linkHash = createHash("sha256").update(linkTarget).digest("hex");
      return { status: "ok", stamp: `symlink:${lst.mtimeMs}:${linkHash}` };
    } catch (err) {
      return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "enoent" } : { status: "fail" };
    }
  }
  if (!lst.isFile()) {
    return { status: "ok", stamp: `special:${lst.mode}:${lst.mtimeMs}` };
  }
  if (!hashContents) {
    return { status: "ok", stamp: `file:${lst.size}:${lst.mtimeMs}` };
  }
  if (lst.size > maxFileBytes) return { status: "fail" };
  let fd: number;
  try {
    fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? { status: "enoent" } : { status: "fail" };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > maxFileBytes) return { status: "fail" };
    const h = createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(65536, Math.max(1, fst.size)));
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxFileBytes) return { status: "fail" };
      h.update(n === buf.length ? buf : buf.subarray(0, n));
    }
    return { status: "ok", stamp: `file:${fst.mode}:${total}:${fst.mtimeMs}:${h.digest("hex")}` };
  } catch {
    return { status: "fail" };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

function scanNonSymlinkTree(
  rootDir: string | Buffer,
  maxEntries: number,
  visit: (relPosix: string, stamp: string) => boolean | void,
  opts: { skipDotGitDir?: boolean; ignoreBuildDirs?: boolean; hashContents?: boolean; maxFileBytes?: number } = {},
): boolean {
  const hashContents = opts.hashContents ?? true;
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_VERIFY_FILE_BYTES;
  let visited = 0;
  const rootBuf = Buffer.isBuffer(rootDir) ? rootDir : Buffer.from(rootDir, "utf8");
  const stack: Array<{ absBuf: Buffer; rel: string }> = [{ absBuf: rootBuf, rel: "" }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    let entries: Buffer[];
    try {
      entries = readdirSync(frame.absBuf, { encoding: "buffer" }).sort(Buffer.compare).reverse();
    } catch {
      return false;
    }
    for (const entryBuf of entries) {
      const absBuf = joinPathBytes(frame.absBuf, entryBuf);
      let lst: Stats;
      try {
        lst = lstatSync(absBuf);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        return false;
      }
      if (lst.isDirectory()) {
        if (opts.skipDotGitDir && entryBuf.equals(DOT_GIT_BUF)) continue;
        if (opts.ignoreBuildDirs && IGNORED_DIR_BUFS.some(b => b.equals(entryBuf))) continue;
      }
      if (++visited > maxEntries) return false;
      const entryKey = decodeSegmentBytes(entryBuf);
      const relPosix = frame.rel ? `${frame.rel}/${entryKey}` : entryKey;
      if (lst.isDirectory()) {
        stack.push({ absBuf, rel: relPosix });
      } else {
        const stamped = inspectEntryStamp(absBuf, lst, hashContents, maxFileBytes);
        if (stamped.status === "enoent") continue;
        if (stamped.status === "fail") return false;
        if (visit(relPosix, stamped.stamp) === false) return true;
      }
    }
  }
  return true;
}

export function parsePorcelainZBytes(
  statusBuf: Buffer,
  repoTopBuf: Buffer,
  files: Record<string, string>,
  digest: ReturnType<typeof createHash>,
  maxEntries: number,
  maxFileBytes: number,
  fsOps?: RawVerifyFsOps,
): boolean {
  const doLstat = fsOps?.lstat ?? ((p: Buffer) => lstatSync(p));
  const doStamp = fsOps?.inspectStamp ?? inspectEntryStamp;
  const tokens = splitByte(statusBuf, 0x00);
  let idx = 0;
  let complete = true;
  const recordEntry = (xy: string, relBuf: Buffer) => {
    if (relBuf.length === 0) return;
    if (xy === "??" && relBuf[relBuf.length - 1] === 0x2f) {
      const dirRelBuf = relBuf.subarray(0, relBuf.length - 1);
      const dirKey = decodePathBytesKey(dirRelBuf);
      const dirAbsBuf = joinPathBytes(repoTopBuf, dirRelBuf);
      files[dirKey] = `${xy}|dir`;
      digest.update(`${dirKey}|dir\n`);
      const ok = scanNonSymlinkTree(
        dirAbsBuf,
        maxEntries,
        (subRel, stamp) => {
          const fullRel = `${dirKey}/${subRel}`;
          files[fullRel] = `${xy}|${stamp}`;
          digest.update(`${fullRel}|${stamp}\n`);
        },
        { hashContents: true, maxFileBytes },
      );
      if (!ok) complete = false;
      return;
    }
    const relKey = decodePathBytesKey(relBuf);
    let meta = "missing";
    const entryAbsBuf = joinPathBytes(repoTopBuf, relBuf);
    try {
      const lst = doLstat(entryAbsBuf);
      if (lst.isDirectory()) {
        meta = `dir:${lst.mtimeMs}`;
      } else {
        const stamped = doStamp(entryAbsBuf, lst, true, maxFileBytes);
        if (stamped.status === "fail") {
          complete = false;
          return;
        }
        if (stamped.status === "ok") meta = stamped.stamp;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        complete = false;
        return;
      }
    }
    files[relKey] = `${xy}|${meta}`;
    digest.update(`${relKey}|${xy}|${meta}\n`);
  };
  while (idx < tokens.length) {
    const entry = tokens[idx++]!;
    if (entry.length < 4) continue;
    const xy = entry.subarray(0, 2).toString("ascii");
    const firstPath = entry.subarray(3);
    recordEntry(xy, firstPath);
    if (xy.includes("R") || xy.includes("C")) {
      const origPath = tokens[idx++] ?? Buffer.alloc(0);
      if (origPath.length > 0) recordEntry(xy, origPath);
    }
  }
  return complete;
}

function parseGitlinkEntries(lsStageBuf: Buffer): Array<{ path: string; relBuf: Buffer; sha: string }> {
  const byPath = new Map<string, { relBuf: Buffer; sha: string }>();
  for (const entry of splitByte(lsStageBuf, 0x00)) {
    if (entry.length <= 7 || !entry.subarray(0, 7).equals(GITLINK_PREFIX_BUF)) continue;
    const tabIdx = entry.indexOf(0x09);
    if (tabIdx > 7) {
      const sha = entry.subarray(7, tabIdx).toString("ascii").split(" ")[0] ?? "";
      const subRelBuf = entry.subarray(tabIdx + 1);
      if (subRelBuf.length > 0 && subRelBuf[0] !== 0x2f && !splitByte(subRelBuf, 0x2f).some(s => s.equals(DOT_DOT_BUF))) {
        byPath.set(decodePathBytesKey(subRelBuf), { relBuf: subRelBuf, sha });
      }
    }
  }
  return [...byPath.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([p, v]) => ({ path: p, relBuf: v.relBuf, sha: v.sha }));
}

export function parseNonStandardIndexEntriesBytes(lsVerboseBuf: Buffer): Array<{ tag: string; path: string; relBuf: Buffer }> {
  const out: Array<{ tag: string; path: string; relBuf: Buffer }> = [];
  for (const entry of splitByte(lsVerboseBuf, 0x00)) {
    if (entry.length < 3 || entry[1] !== 0x20) continue;
    const tag = String.fromCharCode(entry[0]!);
    if (tag === "H") continue;
    const relBuf = entry.subarray(2);
    if (relBuf.length > 0 && relBuf[0] !== 0x2f && !splitByte(relBuf, 0x2f).some(s => s.equals(DOT_DOT_BUF))) {
      out.push({ tag, path: decodePathBytesKey(relBuf), relBuf });
    }
  }
  return out;
}

export async function markDir(dir: string, useGit: boolean, ctx?: GitVerifyContext, subDepth = 0): Promise<DirMark | null> {
  if (!existsSync(dir) || ctx?.signal?.aborted) return null;
  const maxEntries = ctx?.maxScanEntries ?? 20_000;
  const maxFileBytes = ctx?.maxFileBytes ?? DEFAULT_MAX_VERIFY_FILE_BYTES;
  const digest = createHash("sha256");
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  if (useGit) {
    const enclosingGit = findEnclosingGitDir(dir);
    const repoTopRawBuf = await runGitBytes(dir, ["rev-parse", "--show-toplevel"], {}, ctx);
    const repoTopBuf = repoTopRawBuf ? stripTrailingNewlineBytes(repoTopRawBuf) : null;
    if (ctx?.signal?.aborted) return null;
    if (repoTopBuf && repoTopBuf.length > 0) {
      let repoTop = "";
      try {
        repoTop = utf8Fatal.decode(repoTopBuf);
      } catch {
        return null;
      }
      const rawCfgKeys = await runGitRaw(dir, ["config", "--includes", "-z", "--name-only", "--list"], {}, ctx);
      if (rawCfgKeys === null || ctx?.signal?.aborted) return null;
      const driverEnv = parseGitConfigDriverEnv(rawCfgKeys);
      if (driverEnv === null) return null;
      const [head, statusBuf, diffBuf, prefixRawBuf, lsStageBuf, lsVerboseBuf] = await Promise.all([
        runGitRaw(dir, ["rev-parse", "HEAD"], driverEnv, ctx),
        runGitBytes(dir, ["status", "--porcelain=v1", "-z", "-uall", "--ignore-submodules=all"], driverEnv, ctx),
        runGitBytes(dir, ["diff", "--no-renames", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--submodule=short", "HEAD"], driverEnv, ctx),
        runGitBytes(dir, ["rev-parse", "--show-prefix"], driverEnv, ctx),
        runGitBytes(repoTop, ["ls-files", "-z", "--stage"], driverEnv, ctx),
        runGitBytes(repoTop, ["ls-files", "-v", "-z"], driverEnv, ctx),
      ]);
      if (ctx?.signal?.aborted) return null;
      if (statusBuf === null || prefixRawBuf === null || lsStageBuf === null || lsVerboseBuf === null || (head !== null && diffBuf === null)) {
        return null;
      }
      digest.update(head ?? "").update("\0").update(statusBuf).update("\0");
      if (diffBuf) digest.update(diffBuf);
      if (!parsePorcelainZBytes(statusBuf, repoTopBuf, files, digest, maxEntries, maxFileBytes)) return null;

      // Content-hash any assume-unchanged (lowercase tag) or skip-worktree ('S'/'s') index entries hidden from git status/diff
      for (const { tag, path: idxRel, relBuf } of parseNonStandardIndexEntriesBytes(lsVerboseBuf)) {
        const idxAbsBuf = joinPathBytes(repoTopBuf, relBuf);
        let idxMeta = "missing";
        try {
          const lst = lstatSync(idxAbsBuf);
          if (lst.isDirectory()) {
            idxMeta = `dir:${lst.mtimeMs}`;
          } else {
            const stamped = inspectEntryStamp(idxAbsBuf, lst, true, maxFileBytes);
            if (stamped.status === "fail") return null;
            if (stamped.status === "ok") idxMeta = stamped.stamp;
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
        }
        files[idxRel] = `idx:${tag}|${idxMeta}`;
        digest.update(`\0idx:${idxRel}:${tag}:${idxMeta}`);
      }

      const gitlinks = parseGitlinkEntries(lsStageBuf);
      const subHeads: Record<string, string> = Object.create(null) as Record<string, string>;
      if (gitlinks.length > 0 && subDepth >= 8) return null;
      for (const { path: subRel, relBuf: subRelBuf, sha: indexSha } of gitlinks) {
        digest.update(`\0gitlink:${subRel}:${indexSha}`);
        const subAbsBuf = joinPathBytes(repoTopBuf, subRelBuf);
        let subStat: Stats | null = null;
        try {
          subStat = lstatSync(subAbsBuf);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
          subStat = null;
        }
        if (subStat?.isDirectory() && existsSync(joinPathBytes(subAbsBuf, DOT_GIT_BUF))) {
          if (subRel.includes("\0")) return null;
          const subAbs = path.join(repoTop, subRel);
          delete files[subRel];
          const subMark = await markDir(subAbs, true, ctx, subDepth + 1);
          if (
            ctx?.signal?.aborted ||
            subMark === null ||
            !subMark.repoTop ||
            resolveCanonicalOrAbs(subMark.repoTop) !== resolveCanonicalOrAbs(subAbs)
          ) {
            return null;
          }
          digest.update(`\0sub:${subRel}:${subMark.sig}`);
          files[subRel] = `gitlink:${indexSha}`;
          subHeads[subRel] = subMark.head ?? "";
          for (const [k, v] of Object.entries(subMark.files ?? {})) {
            files[`${subRel}/${k}`] = v;
          }
          for (const [nestedSub, nestedHead] of Object.entries(subMark.subHeads ?? {})) {
            subHeads[`${subRel}/${nestedSub}`] = nestedHead;
          }
        } else if (subStat?.isDirectory()) {
          files[subRel] = `gitlink:${indexSha}:dir`;
          const subOk = scanNonSymlinkTree(
            subAbsBuf,
            maxEntries,
            (rel, stamp) => {
              files[`${subRel}/${rel}`] = stamp;
              digest.update(`${subRel}/${rel}|${stamp}\n`);
            },
            { hashContents: true, maxFileBytes },
          );
          if (!subOk) return null;
        } else if (subStat) {
          const stamped = inspectEntryStamp(subAbsBuf, subStat, true, maxFileBytes);
          if (stamped.status === "fail") return null;
          const meta = stamped.status === "ok" ? stamped.stamp : "missing";
          files[subRel] = `gitlink:${indexSha}:entry:${meta}`;
          digest.update(`\0subentry:${subRel}:${meta}`);
        } else {
          files[subRel] = `gitlink:${indexSha}:missing`;
        }
      }
      const trimmedPrefixBuf = stripTrailingNewlineBytes(prefixRawBuf);
      const prefixStr =
        trimmedPrefixBuf.length > 0
          ? `${decodePathBytesKey(stripTrailingSlashBytes(trimmedPrefixBuf))}/`
          : "";
      return {
        sig: digest.digest("hex"),
        files,
        head: head?.trim() ?? "",
        prefix: prefixStr,
        repoTop,
        ...(Object.keys(subHeads).length > 0 ? { subHeads } : {}),
      };
    }
    if (enclosingGit) return null;
  }
  const complete = scanNonSymlinkTree(
    dir,
    maxEntries,
    (rel, stamp) => {
      files[rel] = stamp;
      digest.update(`${rel}|${stamp}\n`);
    },
    { hashContents: true, maxFileBytes },
  );
  if (!complete) return null;
  return { sig: digest.digest("hex"), files };
}

export async function changedFiles(dir: string, useGit: boolean, before: DirMark | null, ctx?: GitVerifyContext): Promise<string[]> {
  if (ctx?.signal?.aborted) return [];
  if (!before?.files) throw new Error("git_verify_unavailable");
  const after = await markDir(dir, useGit, ctx);
  if (ctx?.signal?.aborted) return [];
  if (!after?.files) throw new Error("git_verify_unavailable");
  if ((before.head !== undefined) !== (after.head !== undefined)) {
    throw new Error("git_verify_unavailable");
  }
  if (after.sig === before.sig) return [];
  const modified = new Set<string>();
  for (const [k, v] of Object.entries(after.files)) {
    if (!Object.hasOwn(before.files, k) || before.files[k] !== v) modified.add(k);
  }
  for (const k of Object.keys(before.files)) {
    if (!Object.hasOwn(after.files, k)) modified.add(k);
  }
  const trackedSubSet = new Set([
    ...Object.keys(before.subHeads ?? {}),
    ...Object.keys(after.subHeads ?? {}),
  ]);
  if (before.head && after.head && before.head !== after.head) {
    const committedBuf = await runGitBytes(dir, ["diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", "--name-only", before.head, after.head], {}, ctx);
    if (committedBuf === null) throw new Error("git_verify_unavailable");
    for (const tokenBuf of splitByte(committedBuf, 0x00)) {
      if (tokenBuf.length > 0) modified.add(decodePathBytesKey(tokenBuf));
    }
  }
  const repoRoot = after.repoTop ?? before.repoTop;
  if (repoRoot && trackedSubSet.size > 0) {
    for (const subRel of trackedSubSet) {
      const bHead = before.subHeads && Object.hasOwn(before.subHeads, subRel) ? before.subHeads[subRel] : "";
      const aHead = after.subHeads && Object.hasOwn(after.subHeads, subRel) ? after.subHeads[subRel] : "";
      if (bHead && aHead && bHead !== aHead) {
        if (subRel.includes("\0")) throw new Error("git_verify_unavailable");
        const subAbs = path.join(repoRoot, subRel);
        const subCommittedBuf = await runGitBytes(subAbs, ["diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", "--name-only", bHead, aHead], {}, ctx);
        if (subCommittedBuf === null) throw new Error("git_verify_unavailable");
        let addedAny = false;
        for (const tokenBuf of splitByte(subCommittedBuf, 0x00)) {
          if (tokenBuf.length > 0) {
            modified.add(`${subRel}/${decodePathBytesKey(tokenBuf)}`);
            addedAny = true;
          }
        }
        if (!addedAny) modified.add(subRel);
      }
    }
  }
  const subPrefix = before.prefix ?? "";
  return [...modified]
    .map(item => (!subPrefix ? item : item.startsWith(subPrefix) ? item.slice(subPrefix.length) : `../${item}`))
    .sort();
}

export function escapeScopeLiteral(filePath: string): string {
  return filePath.replace(/([\\*?[\]])/g, "\\$1");
}

function compileScopePattern(pattern: string): RegExp {
  const parts: string[] = ["^"];
  let idx = 0;
  while (idx < pattern.length) {
    const ch = pattern[idx]!;
    if (ch === "\\" && idx + 1 < pattern.length) {
      const next = pattern[idx + 1]!;
      parts.push(".+^${}()|[]\\*?".includes(next) ? `\\${next}` : next);
      idx += 2;
      continue;
    }
    if (ch === "*" && pattern[idx + 1] === "*") {
      if (pattern[idx + 2] === "/") {
        parts.push("(?:.+/)?");
        idx += 3;
      } else {
        parts.push(".*");
        idx += 2;
      }
      continue;
    }
    if (ch === "*") parts.push("[^/\\0]*");
    else if (ch === "?") parts.push("[^/\\0]");
    else if (".+^${}()|[]\\".includes(ch)) parts.push(`\\${ch}`);
    else parts.push(ch);
    idx += 1;
  }
  parts.push("(?:/.*)?$");
  return new RegExp(parts.join(""), "s");
}

export function inScope(file: string, scope: string[]): boolean {
  if (file.startsWith("../") || path.isAbsolute(file)) return false;
  return scope.some(pattern => compileScopePattern(pattern).test(file));
}

function unescapeStaticPrefix(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

function staticPrefix(pattern: string): { prefix: string; wildcard: boolean } {
  let wildIdx = -1;
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") { i += 1; continue; }
    if (pattern[i] === "*" || pattern[i] === "?") { wildIdx = i; break; }
  }
  if (wildIdx < 0) return { prefix: unescapeStaticPrefix(pattern), wildcard: false };
  const head = pattern.slice(0, wildIdx);
  const slash = head.lastIndexOf("/");
  return { prefix: slash >= 0 ? unescapeStaticPrefix(head.slice(0, slash)) : "", wildcard: true };
}

export function scopesOverlap(left: string[], right: string[]): boolean {
  let foundOverlap = false;
  const sharesLineage = (a: string, b: string) => !a || !b || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  for (const lp of left) {
    const l = staticPrefix(lp);
    for (const rp of right) {
      const r = staticPrefix(rp);
      if (sharesLineage(l.prefix, r.prefix) || (!l.wildcard && r.wildcard && compileScopePattern(rp).test(l.prefix)) || (l.wildcard && !r.wildcard && compileScopePattern(lp).test(r.prefix))) {
        foundOverlap = true;
        break;
      }
    }
    if (foundOverlap) break;
  }
  return foundOverlap;
}

function rebaseScopes(subRelPosix: string, scopes: string[]): string[] {
  const escapedPrefix = escapeScopeLiteral(subRelPosix);
  return scopes.map(p => (p === "**" ? `${escapedPrefix}/**` : `${escapedPrefix}/${p}`));
}

export function workTargetsOverlap(
  dirA: string,
  scopeA: string[] | undefined,
  dirB: string,
  scopeB: string[] | undefined,
): boolean {
  if (!dirA || !dirB) return false;
  const effA = scopeA === undefined ? ["**"] : scopeA;
  const effB = scopeB === undefined ? ["**"] : scopeB;
  if (effA.length === 0 || effB.length === 0) return false;
  const ca = resolveCanonicalOrAbs(dirA);
  const cb = resolveCanonicalOrAbs(dirB);
  const relBFromA = relativeIfSameOrUnder(cb, ca);
  if (relBFromA !== null) {
    const relPosix = relBFromA.split(path.sep).filter(Boolean).join("/");
    return scopesOverlap(effA, relPosix ? rebaseScopes(relPosix, effB) : effB);
  }
  const relAFromB = relativeIfSameOrUnder(ca, cb);
  if (relAFromB !== null) {
    const relPosix = relAFromB.split(path.sep).filter(Boolean).join("/");
    return scopesOverlap(relPosix ? rebaseScopes(relPosix, effA) : effA, effB);
  }
  return false;
}

const CANDIDATE_FILE_RE = /(?<![\w./\\-])((?:[\w.-]+\/)*[\w-][\w.-]*\.(?:md|markdown|txt|ts|tsx|js|jsx|mjs|cjs|json|py|html|css|scss|yml|yaml|toml|sh|go|rs|swift|kt|java|c|h|cpp|csv|sql|xml|svg))(?![\w/\\-]|\.\w)/gi;
const FRAMEWORK_NAMES_RE = /^(?:node|next|vue|react|nuxt|express|three|d3|chart|moment|socket\.io|ember|backbone|angular)\.js$/i;
const DESTRUCTIVE_VERB_RE = /删|移除|去掉|改名|重命名|remove|delete|rename/i;

export function namedFiles(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(CANDIDATE_FILE_RE)) {
    const candidate = match[1]!.replace(/^\.\//, "");
    if (!FRAMEWORK_NAMES_RE.test(candidate) && !found.includes(candidate)) found.push(candidate);
  }
  return found;
}

function locateRegularFile(workdir: string, relOrBase: string): string | null {
  const candidate = path.resolve(workdir, relOrBase);
  const rel = path.relative(workdir, candidate);
  if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
    try {
      const lst = lstatSync(candidate);
      if (!lst.isSymbolicLink() && lst.isFile()) return candidate;
    } catch { /* fall through */ }
  }
  if (relOrBase.includes("/")) return null;
  let located: string | null = null;
  scanNonSymlinkTree(
    workdir,
    20_000,
    (relPosix, stamp) => {
      if (stamp.startsWith("symlink:") || stamp.startsWith("special:")) return;
      const matched = path.posix.basename(relPosix) === relOrBase;
      if (matched) located = path.join(workdir, relPosix);
      return !matched;
    },
    { skipDotGitDir: true, ignoreBuildDirs: true, hashContents: false },
  );
  return located;
}

export type StepVerifyRequest = {
  workdir: string;
  kind: string;
  before: DirMark | null;
  useGit: boolean;
  acceptance: string;
  brief: string;
  out: string;
  scope?: string[];
  redo?: boolean;
  /** What the later steps of the same work are told to do; files they name are theirs to create. */
  later?: string[];
  ctx?: GitVerifyContext;
};

function preexistingInScopeFiles(
  before: DirMark,
  useGit: boolean,
  scope: string[] | undefined,
  allowDeletions: boolean,
): string[] {
  if (!useGit || !before.repoTop || !before.files) return [];
  const subPrefix = before.prefix ?? "";
  const effectiveScope = scope && scope.length > 0 ? scope : ["**"];
  const matched: string[] = [];
  for (const [key, value] of Object.entries(before.files)) {
    // Only git status porcelain entries (`XY|<meta>`) represent uncommitted edits or untracked files.
    if (value.length < 3 || value[2] !== "|" || value === "??|dir") continue;
    const x = value[0]!;
    const y = value[1]!;
    if (!allowDeletions && (x === "D" || y === "D")) continue;
    const rel = !subPrefix ? key : key.startsWith(subPrefix) ? key.slice(subPrefix.length) : `../${key}`;
    if (inScope(rel, effectiveScope)) matched.push(rel);
  }
  return matched;
}

export async function verifyStep(req: StepVerifyRequest): Promise<Verify & { problems: string[] }> {
  const facts: string[] = [], problems: string[] = [];
  let hasFailure = false, hasPass = false;
  const recordFact = (label: string, passed: boolean) => {
    facts.push(label);
    if (passed) hasPass = true;
    else { hasFailure = true; problems.push(label); }
  };

  const laterFiles = new Set((req.later ?? []).flatMap((text) => namedFiles(text)));
  const briefFiles = namedFiles(req.brief);
  const readOnlyScope = Array.isArray(req.scope) && req.scope.length === 0;
  // A test step often only runs the tests and rightly changes nothing; a test file it had to write is checked below by name.
  if (!readOnlyScope && (req.kind === "code" || req.kind === "write") && req.before && !req.redo) {
    if (req.kind === "code" || namedFiles(`${req.brief}\n${req.acceptance}`).length > 0) {
      const after = await markDir(req.workdir, req.useGit, req.ctx);
      if (after) {
        if (after.sig !== req.before.sig) {
          recordFact("目录里有改动", true);
        } else {
          const allowDeletions = DESTRUCTIVE_VERB_RE.test(`${req.brief}\n${req.acceptance}`);
          const requiredFiles: string[] = [];
          for (const source of [req.brief, req.acceptance]) {
            if (source && !DESTRUCTIVE_VERB_RE.test(source)) {
              for (const name of namedFiles(source)) {
                if (req.scope?.length && !inScope(name, req.scope)) continue;
                if (!briefFiles.includes(name) && laterFiles.has(name)) continue;
                if (!requiredFiles.includes(name)) requiredFiles.push(name);
              }
            }
          }
          const dirtyInScope = preexistingInScopeFiles(req.before, req.useGit, req.scope, allowDeletions);
          const dirtySet = new Set(dirtyInScope);
          let continuationMatch = false;
          if (requiredFiles.length > 0) {
            const locatedRels: string[] = [];
            let allPresent = true;
            for (const file of requiredFiles) {
              const located = locateRegularFile(req.workdir, file);
              if (!located) { allPresent = false; break; }
              locatedRels.push(path.relative(req.workdir, located).split(path.sep).join("/"));
            }
            if (allPresent) {
              continuationMatch = requiredFiles.some((file, idx) => {
                const locatedRel = locatedRels[idx]!;
                if (dirtySet.has(locatedRel) || dirtySet.has(file)) return true;
                return !file.includes("/") && dirtyInScope.some((dirty) => path.posix.basename(dirty) === file);
              });
            }
          } else {
            const hasNarrowScope = Boolean(req.scope?.length) && !req.scope!.includes("**");
            continuationMatch = hasNarrowScope && dirtyInScope.length > 0;
          }
          if (continuationMatch) {
            recordFact("范围内已有未提交改动", true);
          } else {
            recordFact("改动为空", false);
          }
        }
      } else if (!req.ctx?.signal?.aborted) {
        recordFact("无法核验目录改动", false);
      }
    }
  }

  const expectedFiles: string[] = [];
  // A step that only looks (research, a check, an empty scope) is not expected to leave files behind.
  const writes = !readOnlyScope && req.kind !== "research" && req.kind !== "review";
  for (const source of [req.acceptance, req.out]) {
    if (source && !DESTRUCTIVE_VERB_RE.test(source)) {
      for (const name of namedFiles(source)) if (!expectedFiles.includes(name)) expectedFiles.push(name);
    }
  }
  for (const file of expectedFiles) {
    const present = Boolean(locateRegularFile(req.workdir, file));
    if (req.scope?.length && !inScope(file, req.scope) && !present) continue;
    if (!writes && !present) continue;
    if (!present && !briefFiles.includes(file) && laterFiles.has(file)) continue;
    recordFact(present ? `${file} 存在` : `${file} 不存在`, present);
  }
  return { ok: hasFailure ? false : hasPass ? true : null, facts, problems };
}
