import { compileScopePattern, normalizeScope } from "../portable/contracts-v2.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";

export type Verify = { ok: boolean | null; facts: string[] };
export type DirMark = {
  sig: string;
  existence?: Map<string, boolean>;
  tracked?: ReadonlySet<string>;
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

function parseGitlinkEntries(lsStageBuf: Buffer, tracked: Set<string>): Array<{ path: string; relBuf: Buffer; sha: string }> {
  const byPath = new Map<string, { relBuf: Buffer; sha: string }>();
  for (const entry of splitByte(lsStageBuf, 0x00)) {
    const tabIdx = entry.indexOf(0x09);
    if (tabIdx <= 7) continue;
    if (/^100(?:644|755) /.test(entry.subarray(0, 7).toString("ascii")) && entry[tabIdx - 1] === 48) {
      tracked.add(decodePathBytesKey(entry.subarray(tabIdx + 1)));
      continue;
    }
    if (!entry.subarray(0, 7).equals(GITLINK_PREFIX_BUF)) continue;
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

      const tracked = new Set<string>();
      const gitlinks = parseGitlinkEntries(lsStageBuf, tracked);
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
        tracked,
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

export async function changedFiles(dir: string, useGit: boolean, before: DirMark | null, ctx?: GitVerifyContext, snapshot?: DirMark | null): Promise<string[]> {
  if (ctx?.signal?.aborted) return [];
  if (!before?.files) throw new Error("git_verify_unavailable");
  const after = snapshot === undefined ? await markDir(dir, useGit, ctx) : snapshot;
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

export function inScope(file: string, scope: string[]): boolean {
  if (/[\\/]\.{1,2}$/.test(file) || scope.some(p => /[\\/]\.{1,2}$/.test(p))) return false;
  if (file.split("/").includes("..") || path.isAbsolute(file)) return false;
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

const CANDIDATE_FILE_RE = /(?<![\p{L}\p{N}_./\\-])((?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.[a-z][a-z0-9]{0,9})(?![\w/\\-]|\.\w)/giu;
const FRAMEWORK_NAMES_RE = /^(?:node|next|vue|react|nuxt|express|three|d3|chart|moment|socket\.io|ember|backbone|angular)\.js$/i;
const DESTRUCTIVE_VERB_RE = /删|移除|去掉|改名|重命名|remove|delete|rename/i;

export function namedFiles(text: string): string[] {
  const words = splitActionSegments(text.replace(/https?:\/\/[^\s，。；]+/gi, " ")).map(segment => {
    const verb = segment.kind === "external" ? externalActionVerb : fileAction;
    const match = verb.exec(maskActionPaths(segment.text));
    if (match && segment.kind === "file" && locationEnd.test(segment.text.slice(0, match.index)))
      return fileObjects(segment.text.slice(match.index + match[0].length).split(bodyMarker, 1)[0], segment.text.slice(0, match.index)).paths.join(" ");
    return match && !objectPosition(segment.text.slice(0, match.index))
      ? segment.text.slice(match.index + match[0].length) : segment.text;
  }).join(" ").replace(/(\.[a-z][a-z0-9]{0,9})(?:以及|及|与|和)(?=[\p{L}\p{N}_./-]+\.[a-z])/giu, "$1 ");
  return pathNames(words);
}

function pathNames(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(CANDIDATE_FILE_RE)) {
    const candidate = match[1]!.replace(/^\.\//, "");
    if (!/\.(?:com|org|net|edu|gov|io|ai|cn|uk|de|jp)$/i.test(candidate) && !FRAMEWORK_NAMES_RE.test(candidate) && !found.includes(candidate)) found.push(candidate);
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

// Bind the content of each delivered path independently of timestamps and unrelated later steps.
export function artifactHashes(dir: string, paths: readonly string[]): [string, string][] {
  const root = realpathSync(dir);
  return [...new Set(paths)].sort().map(rel => {
    const parts = rel.split("/");
    if (parts.some(p => !p || p === "." || p === ".." || p.includes("\\") || p.includes(":"))) throw Error("invalid_artifact_path");
    let file = root;
    for (const part of parts) {
      file = path.join(file, part);
      let entry: Stats;
      try { entry = lstatSync(file); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [rel, "deleted"];
        throw error;
      }
      if (entry.isSymbolicLink()) throw Error("invalid_artifact_link");
      if (file !== path.join(root, ...parts)) {
        if (!entry.isDirectory()) throw Error("invalid_artifact_parent");
        continue;
      }
      if (!entry.isFile()) throw Error("invalid_artifact_type");
      if (!(entry.mode & 0o444)) throw Error("unreadable_artifact");
      const result = inspectEntryStamp(file, entry, true, DEFAULT_MAX_VERIFY_FILE_BYTES);
      if (result.status === "ok") return [rel, result.stamp.split(":").at(-1)!];
    }
    throw Error("unreadable_artifact");
  });
}

export type StepVerifyRequest = {
  workdir: string;
  kind: string;
  before: DirMark | null;
  after?: DirMark | null;
  useGit: boolean;
  acceptance: string;
  acceptanceCriteria?: readonly string[];
  brief: string;
  out: string;
  scope?: string[];
  redo?: boolean;
  later?: string[];
  createdByMatter?: ReadonlySet<string>;
  initialExistence?: ReadonlyMap<string, boolean>;
  requireChange?: boolean;
  ctx?: GitVerifyContext;
};

export const fileAction = /(?:精确写入|写入|写文件|写(?=\s*[\p{L}\p{N}_.-]+\.\w+)|保存到?|创建|新建|修改|改动|改(?=\s*[\p{L}\p{N}_.*-]+\.)|编辑|删除|移除|\b(?:write|create|edit|modify|change|remove|delete|save)\b)(?![./])/iu;
const bodyMarker = /内容(?:必须)?[为是]|精确写入|content must be/i;
export const clauseBoundary = /[，,。；;！!?？\r\n]/;
const quotedLiteral = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60|「[^」]*」|‘[^’]*’|“[^”]*”/g;
const clauseChar = "[^" + clauseBoundary.source.slice(1, -1) + "]";
const conjunction = /并且?|然后|再|以及|及|和|与|、|and\b/i;
// Match the channel together with its verb so a quantified message is
// one predicate for segmentation, approval and delivery verification.
export const recipientNoun = /^(?:组|团队|部(?!分)|中心|管理员|负责人|专员|人员|主管|经理|办公室|委员会|小组)/;
// Do not borrow the end of 邮件 as a classifier for a second channel.
const sendUnit = /(?:[封条份通个次]|(?<!邮)件)/;
export const sendChannel = /(?:电邮(?!件)|(?:电子)?(?:邮件|短信|信息|消息|私信|通知|信)|公告|新闻)/;
export const copyPredicate = /(?:密\s*(?:(?:件\s*)?抄\s*)?送|抄\s*送|\bb\s*c\s*c\b|\bc\s*c\b)(?![./])/i;
const copyBoundary = new RegExp("[，,]\\s*(?=" + copyPredicate.source + ")", "i");
const copyContinuation = new RegExp("^[，,]?\\s*(?:并且?|再)?" + copyPredicate.source, "i");
export const addressedVerb = /发(?:\s*送)?\s*给/;
const sendLead = /发(?:\s*送)?\s*/;
const delivery = "(?:(?:一\\s*)?" + sendUnit.source + "\\s*)?" + sendChannel.source;
const deliveryObject = new RegExp("^(?:[这那此该]\\s*)?" + delivery + "$");
const sendMessage = new RegExp(sendLead.source + delivery);
const addressedMessage = new RegExp("^(.+?)\\s*(" + delivery + ")$");
const sharedLink = /^(?:和|与|以及|及|或者?|[、，,]|并且?|还有|and\b)\s*/i;
const addressedFirst = new RegExp("^(.*?" + addressedVerb.source + "\\s*.+?)(" + delivery + ")(?=\\s*(?:" + sharedLink.source.slice(1) + "))", "i");
const channelStart = new RegExp("^" + delivery);

// Fronted objects share the final verb and addressee. Keep the source
// spelling for each step and leave unrelated payloads (把周报…) opaque.
const frontJoin = new RegExp("\\s*" + sharedLink.source.slice(1), "i");
export function frontedDeliveryObject(prefix: string) {
  const match = /[把将]\s*(.+?)\s*$/.exec(prefix);
  if (!match) return;
  // Keep manner adverbs in the delivered text, but out of the object
  // identity. Consume from the right to handle stacked modifiers.
  let value = match[1];
  const manner = /(?:直接|立即|马上|私下|单独|顺便|同时|一起|重新|再|先|都|全部|全)$/;
  while (manner.test(value)) value = value.replace(manner, "").trimEnd();
  const items = value.split(frontJoin);
  const channels = items.every(item => deliveryObject.test(item)) ? items : undefined;
  const ambiguous = !value || !channels && sendChannel.test(value);
  const start = prefix.lastIndexOf(match[1]);
  return { value, channels, ambiguous, start, end: start + value.length };
}

// Read the recipient before the optional classifier. A bare address is
// meaningful for a prohibition, but cannot authorize a delivery.
export function addressedSend(text: string) {
  const match = addressedVerb.exec(text);
  if (!match) return;
  const front = frontedDeliveryObject(text.slice(0, match.index));
  const tail = text.slice(match.index + match[0].length).trim();
  const suffix = addressedMessage.exec(tail);
  const recipient = (suffix?.[1] ?? tail).trim();
  const frontChannel = front?.channels?.[0];
  const object = frontChannel ? undefined : front?.value;
  const channel = frontChannel ?? suffix?.[2];
  const ambiguous = !!front?.ambiguous || (front?.channels?.length ?? 0) > 1 || !recipient || leftoverChannel.test(maskRecipientChannels(recipient)) || !!(suffix && front) || addressedVerb.test(recipient) || /(?:一|[两二三四五六七八九十几多\d])$/.test(recipient) && !!channel ||
    /(?:和|与|及|、|[封条份通个件次])$/.test(recipient);
  return { recipient, channel, object, ambiguous };
}

export const externalSendVerb = new RegExp("(?:" + sendMessage.source +
  "|" + addressedVerb.source + "|发\\s*送|外部通知|同步外部|通知|\\bsend\\s+(?:(?:an?|one)\\s+)?(?:email|sms)\\b|\\b(?:send|notify|email)\\b)(?![./])", "i");
const possibleSend = new RegExp(sendLead.source + "(?:[\\d一二两三四五六七八九十几多]+\\s*)?(?:" +
  sendUnit.source + "|" + sendChannel.source + ")(?![./])", "g");

const modifiers = /(?:(?:并且?|然后|再|首先|先去|先|请您?|劳驾您?|烦请|拜托|帮忙|帮我?|替我?|给我?|试着|立即|马上|顺便|接下来|麻烦您?|继续|please\b)\s*)*/i;
const incompleteDelivery = new RegExp("(?:^|[，,。；;！!?？\\n])\\s*" + modifiers.source +
  "(?:[给向为致对][^，,。；;！!?？：:\\n发]*?)?发(?!\\s*(?:送|给|布|" + delivery + "))[^，,。；;！!?？：:\\n发]*?" + sendChannel.source);
// Compare every predicate and channel, not just the first one. Normalize
// a shadow view only: original offsets, payloads and file names stay intact.
const hanGap = /(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu;
export function hiddenDelivery(view: string) {
  if (!/\s/.test(view)) return false;
  const masked = view.replace(quotedLiteral, literal => "_".repeat(literal.length));
  // Clause splitting still uses the original line breaks. A predicate
  // spanning two lines cannot be authorized by either line alone.
  const cues = new RegExp(copyPredicate.source + "|" + externalActionVerb.source + "|" + sendChannel.source, "gi");
  if (/[\r\n]/.test(masked) && [...masked.matchAll(cues)].some(m => /[\r\n]/.test(m[0]))) return true;
  const normalized = masked.replace(hanGap, "");
  if (normalized === masked) return false;
  const sequence = (text: string) => [...text.matchAll(cues)].map(m => m[0].replace(hanGap, "")).join("\n");
  return sequence(masked) !== sequence(normalized);
}

// Even a second delivery in a recognized segment must have a complete
// predicate. Unsupported quantities cannot share the first receipt.
export function unresolvedSend(view: string) {
  // Catch a send cue even when an unsupported address or quantity
  // intervenes. Scan every occurrence so a valid first verb cannot hide it.
  for (const cue of view.matchAll(/发(?=\s*(?:给|至|往|[送寄]))|通\s+知|发\s+布/g)) {
    if (externalActionVerb.exec(view.slice(cue.index))?.index !== 0) return true;
  }
  if (incompleteDelivery.test(maskRecipientChannels(view))) return true;
  if (hiddenDelivery(view)) return true;
  const addressed = addressedSend(view.split(copyBoundary, 1)[0].split(/[：:。；;！!?？\n]/, 1)[0]);
  if (addressed && (addressed.ambiguous || !addressed.channel && !addressed.object && !/[：:]\s*\S/.test(view))) return true;
  return [...view.matchAll(possibleSend)].some(match => {
    const verb = externalSendVerb.exec(view.slice(match.index));
    return !verb || verb.index !== 0 || verb[0].length < match[0].length;
  });
}
export const externalActionVerb = new RegExp(externalSendVerb.source + "|(?:发布|支付|提交|\\b(?:publish|commit)\\b)(?![./])", "i");
// The same predicate prefix drives both segmentation and masking. Do not
// include object coordinators (和/与/及) in a repeated sequence of modifiers.
const actionPrefix = new RegExp("^\\s*(?:(?:以及|及|和|与|、|and\\b)\\s*)?" + modifiers.source, "i");
const containerName = /[\p{L}\p{N}_.-]+?(?:\/[\p{L}\p{N}_.-]+?)*/u;
const containerSuffix = new RegExp("(?:(?:目录|文件夹)[下中内里]?|[下中内里])(?=\\s|、|$|" + clauseBoundary.source + ")");
const locationPrep = /(?<![现存所正内实外]|(?<![各亲独])自)在|(?<![用关对属至基由])于|(?<![收得看达想提遇找等])到|从(?!头|速|不|来|而)|(?<![核针相])对(?!比|于)/u;
// Only action clauses can be temporal. A noun ending in 时 or 后 is
// still a possible directory, even if its container suffix is missing.
const temporalAction = /(?:在|等)\s*(?:用户确认|确认|计算|测试|核对|审核|审批|批准|完成|结束|检查|读取|阅读|查看|查询|分析|处理|执行|运行|复核|审查|写入|修改|创建|授权)([^，,、。；;！!?？\r\n/]*?)(?:之后|以后|之时|后|时)(?=[，,、\s]|$)(?!\s*(?:目录|文件夹|[下中内里/]))/gu;
function withoutTime(prefix: string) {
  return prefix.replace(temporalAction, (part, detail: string) =>
    /目录|文件夹|[下中内里或与和在于到从对]|[a-z_.-]/i.test(detail) ? part : " ".repeat(part.length));
}
const locationStart = "(?:" + locationPrep.source + ")";
// A directory designator is a separate word. A quoted directory retains
// its delimiters until the whole location has been matched.
const directoryLabel = /(?:目录|文件夹)(?:\s+|(?=["\uE000]))/u;
const exclusiveLead = /(?:[只仅](?:能|可以?|允许|准|限)?|唯一|\bonly\b)\s*/i;
const exclusiveEnd = new RegExp(exclusiveLead.source + "$", "i");
const optionalExclusive = "(?:" + exclusiveLead.source + ")?";
const locationPattern = (directory: string) => new RegExp(
  locationStart + "\\s*(?:" + directoryLabel.source + ")?(?:(" + directory + ")\\s*(?:目录|文件夹)?[下中内里]?|" +
  "(" + containerName.source + ")\\s*" + containerSuffix.source + ")\\s*", "u");
const quotedDirectory = /"[\p{L}\p{N}_. /-]+\/"/u;
const directorySource = quotedDirectory.source + "|" + /[\p{L}\p{N}_.*?/-]+\//u.source;
function locationParent(match: RegExpExecArray) {
  const path = match[1];
  return !path ? match[2] + "/" : path.startsWith('"') ? path.slice(1, -1) : path;
}
const location = locationPattern(directorySource);
// Keep pauses and predicate modifiers on the location side of the boundary.
const locationPause = new RegExp("[，,、\\s]*" + modifiers.source, "i");
const locationEnd = new RegExp(location.source + locationPause.source + "$", "u");
// During literal protection offsets still refer to the original slots. They
// may hold a location together, but cannot authorize a path until expanded.
const boundaryLocation = locationPattern(directorySource + "|\\uE000+\\d+\\uE001");
// A bare location is syntactically attached to the next verb, but never
// supplies an authorized directory. Only locationEnd can bind a real path.
const bareLocation = locationStart + clauseChar + "{1,32}?(?=[，,、\\s])";
const locationBoundary = "(?:" + optionalExclusive + "(?:" + boundaryLocation.source + "|" + bareLocation + ")" + locationPause.source + ")";
const boundaryLocationEnd = new RegExp(locationBoundary + "$", "iu");
const bareLocationEnd = new RegExp(locationStart + "\\s*[\\p{L}\\p{N}_.-]+(?:\\s+[\\p{L}\\p{N}_.-]+)*" +
  locationPause.source + "$", "iu");
export const locationHint = new RegExp(locationStart + clauseChar +
  "*(?:目录|文件夹|/|[下中内里](?=\\s|$|\\p{P}))|" + bareLocationEnd.source, "iu");
const actionStart = (verb: RegExp, qualifier = "") => new RegExp("(" + actionPrefix.source + ")" + qualifier + "(?:" + verb.source + ")", "iu");
const nextAction = actionStart(fileAction, locationBoundary + "?");
export const recipientSeparator = /以及|[、，,和与及]|\band\b/i;
const recipientName = /(?:[\p{L}\p{N}_.-]+?|\uE000+\d+\uE001)/u;
// Han conjunctions already belong to the name token. Only consume
// separators that break that token here, avoiding overlapping repeats.
const recipient = new RegExp("(?:向|给|为|致|对)\\s*" + recipientName.source +
  "(?:(?:\\s*[、，,]\\s*|\\s+(?:" + recipientSeparator.source + ")\\s+)" + recipientName.source + ")*?\\s*", "iu");
// 对 and 到 can introduce an audience. Ignore just that preposition
// when it is attached to an external predicate, not a directory qualifier.
const audienceBefore = new RegExp("对(?=\\s*[\\p{L}\\p{N}_-]+?\\s*(?:" + externalActionVerb.source + "))", "u");
export function externalLocationHint(text: string) {
  if (/目录|文件夹|\//.test(text)) return locationHint.test(text);
  return locationHint.test(text.replace(audienceBefore, "")
    .replace(/((?:发送?|通知|提交|发布|支付)(?:邮件|短信|通知|款项|公告)?)\s*到(?=\s*[\p{L}\p{N}_-]+\s*$)/u, "$1"));
}
const startsLocation = new RegExp(actionPrefix.source + optionalExclusive + locationStart, "iu");
const nextExternal = actionStart(externalActionVerb, "(?:" + recipient.source + "|(?:把|将)[^，,。；;！!?？\\n]+?(?=" + addressedVerb.source + "))?");
const actionSeparator = new RegExp("(?:" + clauseBoundary.source + "+|、|[ \\t]+|" + conjunction.source + ")", "gi");

// Only consume a list marker at a line boundary before a real action.
// The scanner keeps original offsets, including indentation and CRLF.
const listPrefix = /^[ \t]*(?:[-*•+]|\d+[.)、])[ \t]+/;
function actionListPrefix(line: string) {
  const marker = listPrefix.exec(line)?.[0] ?? "";
  const body = line.slice(marker.length);
  return marker && (nextExternal.test(body) || nextAction.test(body)) ? marker : "";
}

// The same boundaries delimit payloads, write permissions and per-file checks.
function actionBreaks(text: string, inPayload = false) {
  const breaks: { start: number; end: number; ambiguous?: boolean }[] = [];
  let start = 0;
  // Raw callers and slot-protected callers must see the same delimiters.
  // Mask quotes without changing offsets used to slice the original text.
  text = text.replace(quotedLiteral, literal => "_".repeat(literal.length));
  start = actionListPrefix(text).length;
  for (const sep of text.matchAll(actionSeparator)) {
    if (sep.index < start) continue;
    const newline = /[\r\n]/.test(sep[0]);
    const line = text.slice(sep.index + sep[0].length);
    const marker = newline ? actionListPrefix(line) : "";
    const rest = line.slice(marker.length);
    const horizontal = !newline && !sep[0].trim();
    if (horizontal && exclusiveEnd.test(text.slice(start, sep.index)) && startsLocation.test(rest)) continue;
    // A bare coordinated notification inherits its sender and address.
    // Leave it with the first channel until the group is expanded below.
    if (/^通知/.test(rest) && !/[\r\n]/.test(sep[0]) && /[把将]/.test(text.slice(start, sep.index))) {
      const verb = addressedVerb.exec(rest);
      if (verb && frontedDeliveryObject(text.slice(start, sep.index + sep[0].length + verb.index))?.channels) continue;
    }
    if (!/[\r\n]/.test(sep[0]) && sharedLink.test(sep[0]) && /^通知/.test(rest) &&
        (sendMessage.test(text.slice(start, sep.index)) || addressedSend(text.slice(start, sep.index))?.channel)) continue;
    const external = nextExternal.exec(rest);
    const action = external ?? nextAction.exec(rest);
    if (external && !newline && sep[0] === "再" && addressedVerb.exec(rest)?.index === 0) {
      const prefix = text.slice(start, sep.index);
      if (!addressedVerb.test(prefix) && frontedDeliveryObject(prefix)) continue;
    }
    if (!action && newline && /[：:]/.test(text.slice(start, sep.index))) {
      const nextLine = maskActionPaths(rest.split(/[\r\n]/, 1)[0]);
      if (externalActionVerb.test(nextLine) || fileAction.test(nextLine)) {
        start = sep.index + sep[0].length;
        breaks.push({ start: sep.index, end: start, ambiguous: true });
        continue;
      }
    }
    // Even an unknown intervening adverb must not strand a location in a
    // previous action. Keep the entire qualifier for fail-closed binding.
    if (!action && startsLocation.test(rest) && fileAction.test(rest.split(/[。；;！!?？\r\n]/, 1)[0])) {
      start = sep.index + sep[0].length + actionPrefix.exec(rest)![0].length;
      breaks.push({ start: sep.index, end: start });
      continue;
    }
    // Quoted text is already opaque. If we recognize a side effect but cannot
    // bind its predicate, stop the payload and require clarification.
    if (!action && clauseBoundary.test(sep[0]) && (inPayload || bodyMarker.test(text.slice(start, sep.index)))) {
      const tail = rest.split(clauseBoundary, 1)[0];
      if (externalActionVerb.test(tail) || fileAction.test(tail) || /(?:给|向)客户/.test(tail)) {
        start = sep.index + sep[0].length;
        breaks.push({ start: sep.index, end: start, ambiguous: true });
        continue;
      }
    }
    if (action && pathToken.test(rest.slice(action[1].length))) {
      const link = (sep[0] + action[1]).trim();
      const prefix = text.slice(start, sep.index);
      if (/^(?:以及|和|与|及|、)$/i.test(link) ||
          (!link && (objectPosition(prefix) || fileAction.test(prefix)))) continue;
    }
    // Never split between a location and the predicate it qualifies.
    if (action && !external) {
      const prefix = text.slice(start, sep.index + sep[0].length);
      const pending = boundaryLocationEnd.exec(prefix);
      if (pending && !fileAction.test(maskActionPaths(pending[0]))) continue;
      if (!inPayload && locationPrep.test(prefix) && !fileAction.test(maskActionPaths(prefix)) &&
          !externalActionVerb.test(prefix) && !/[。；;！!?？\r\n]/.test(prefix)) continue;
    }
    if (action) {
      // Leading whitespace after a content marker belongs to its payload.
      if (horizontal && !action[1].trim() &&
          (external || sep.index === 0 || /(?:内容(?:必须)?[为是]|精确写入|content must be)[:：]?$/i.test(text.slice(0, sep.index)))) continue;
      start = sep.index + sep[0].length + marker.length + action[1].length;
      breaks.push({ start: sep.index, end: start });
    }
  }
  return breaks;
}

const objectPrefix = new RegExp("(?:" + fileAction.source + "|读取|查看|查询|阅读|检查|读|查|看|以及|和|与|及|、|给|向|把|将|对|\\b(?:to|for|and|read|inspect))$", "iu");
function objectPosition(prefix: string) {
  return objectPrefix.test(prefix.trimEnd());
}

export function stripPathExamples(value: string) {
  const marker = "作为示例";
  if (!value.includes(marker)) return value;
  let result = "", offset = 0;
  for (;;) {
    const index = value.indexOf(marker, offset);
    if (index < 0) return result + value.slice(offset);
    let left = index;
    while (left > offset && /\s/.test(value[left - 1])) left--;
    while (left > offset && /[\w.*?/-]/.test(value[left - 1])) left--;
    while (left > offset && /\s/.test(value[left - 1])) left--;
    const link = /(?:以及|和|及|与|、)$/.exec(value.slice(Math.max(offset, left - 2), left));
    if (link) left -= link[0].length;
    result += value.slice(offset, left) + " ";
    offset = index + marker.length;
  }
}

const compactCopy = new RegExp("^" + copyPredicate.source, "i");
// Match predicates only outside file objects. Keep the leading verb in compact forms like 写入报告.txt.
function actionPaths(value: string) {
  let ambiguous = false;
  // Keep original offsets for the object parser. Neither the action inside
  // a time clause nor a directory name is a separate write predicate.
  value = withoutTime(value.replace(location, part => " ".repeat(part.length)));
  // Every path token below requires an extension or a slash. Avoid
  // rescanning long plain message bodies on every approval check.
  if (!value.includes(".") && !value.includes("/")) return { masked: value, ambiguous };
  // A leading question mark separates predicates. Keep glob syntax inside
  // a directory, but never consume the next predicate as a path prefix.
  const masked = value.replace(/(?<![\p{L}\p{N}_.*\/-])(?:[\p{L}\p{N}_.*-]+\/)*(?:(?:[\p{L}\p{N}_.*-]|(?<=\/)\?)+\.[a-z][a-z0-9]{0,9}|[\p{L}\p{N}_.*-]+\/)/giu,
    (token, index) => {
      if (objectPosition(value.slice(0, index))) return token.replace(/[^.]/g, "_");
      const predicate = actionPrefix.exec(token)![0];
      const head = token.slice(predicate.length);
      // Match the whole prefix with the predicate: 给 may introduce a
      // recipient rather than ending a courtesy phrase.
      const directSend = nextExternal.exec(token);
      const verb = fileAction.exec(head);
      let keep = directSend?.[0] ?? (verb?.index === 0 ? predicate + verb[0] : "");
      // Dotted recipient names can share a token with the routing syntax.
      // Keep the marker visible while masking the name at its original offset.
      if (!keep && !token.includes("/")) keep = compactCopy.exec(token)?.[0] ?? "";
      if (keep && (directSend || compactCopy.test(keep)) && /^[给至到向对]/.test(token.slice(keep.length)))
        keep += token[keep.length];
      const send = externalActionVerb.exec(head);
      if (!keep && send && !head.slice(0, send.index).includes("/")) {
        const lead = head.slice(0, send.index);
        if (!fileAction.test(lead) && !/(?:读|查|看|检查|阅读|inspect|read)/i.test(lead)) {
          if (/(?:向|给|为)[\p{L}\p{N}_.-]+$/u.test(lead)) keep = predicate + lead + send[0];
          else ambiguous = true;
        }
      }
      // Preserve offsets and the extension lookahead used by the short 写/改 verbs.
      return keep + token.slice(keep.length).replace(/[^.]/g, "_");
    });
  return { masked, ambiguous };
}

export function maskActionPaths(value: string) {
  return actionPaths(value).masked;
}

// Adjacency controls inheritance. Exclusivity is a request-wide constraint
// and survives sentence breaks and intervening external actions.
type DirectoryScope = {
  local?: { parent: string; shared: boolean };
  exclusive?: string;
};
function bindDirectory(scope: DirectoryScope, segment: string, verb: RegExpExecArray,
  expandPaths: (text: string) => string): { invalid?: boolean; inherited?: string } {
  const prefix = segment.slice(0, verb.index);
  const directory = locationEnd.exec(prefix);
  if (!directory && !scope.local && !scope.exclusive)
    return { invalid: locationPrep.test(withoutTime(prefix)) || prefix.includes("/") };
  const subject = expandPaths(fileSubject(segment.slice(verb.index + verb[0].length).split(bodyMarker, 1)[0]));
  const objects = fileObjects(subject, prefix);
  if (objects.unresolved || !objects.paths.length) return { invalid: true };
  if (directory) {
    const parent = locationParent(directory);
    if (scope.exclusive && scope.exclusive !== parent) return { invalid: true };
    const exclusive = exclusiveEnd.test(prefix.slice(0, directory.index));
    if (exclusive) scope.exclusive = parent;
    scope.local = { parent, shared: exclusive || /[，,、]/.test(directory[0]) };
    return {};
  }
  if (objects.paths.some(name => !name.includes("/"))) {
    if (!scope.local?.shared || objects.paths.length !== 1) return { invalid: true };
    const parent = scope.local.parent;
    return { inherited: parent.includes(" ") ? JSON.stringify(parent) : parent };
  }
  const limit = scope.exclusive;
  return { invalid: !!limit && objects.paths.some(name => !name.startsWith(limit)) };
}

// Expand only complete channel lists. A new recipient, payload or
// unconsumed tail cannot be assigned to either step by inference.
const linkedChannel = new RegExp("(?:" + sharedLink.source.slice(1) + ")(?=" + delivery + ")", "gi");
const leftoverChannel = /邮件|短信|信息|消息|私信|通知|[封件]信|(?:以及|和|与|及|或|[、，,])\s*(?:给|向|到|至)/;
const recipientChannel = new RegExp(sendChannel.source + "(?=\\s*" + recipientNoun.source.slice(1) + ")", "g");
function maskRecipientChannels(text: string) {
  return text.replace(recipientChannel, word => "_".repeat(word.length));
}
const extraDelivery = new RegExp("(?:" + sharedLink.source.slice(1) + ")(?:" + delivery + "|给|向)", "i");

// Keep original offsets for quoted addresses. Each continuation needs an
// explicit address or a single unambiguous address shared by the group.
function sharedDeliveries(text: string, view: string, restriction?: { allowOrUnion: boolean }) {
  view = maskRecipientChannels(view.replace(quotedLiteral, literal => "_".repeat(literal.length)));
  const head = view.split(/[：:]/, 1)[0];
  if (extraDelivery.test(view.slice(head.length))) return [];
  const verbAt = addressedVerb.exec(head)?.index;
  if (verbAt !== undefined) {
    const front = frontedDeliveryObject(head.slice(0, verbAt));
    if (front?.ambiguous) return [];
    if (front?.channels && front.channels.length > 1) {
      if (!restriction?.allowOrUnion && front.value.includes("或") || head.length !== view.length ||
          new Set(front.channels).size !== front.channels.length) return [];
      const suffix = text.slice(front.end);
      const recipient = addressedSend(head.slice(verbAt));
      if (!recipient || recipient.ambiguous || recipient.channel || copyPredicate.test(head.slice(verbAt))) return [];
      return front.channels.map(channel => text.slice(0, front.start) + channel + suffix);
    }
  }
  const addressed = addressedFirst.exec(head);
  const first = addressed ?? sendMessage.exec(head);
  if (!first) return extraDelivery.test(head) && /通知/.test(head) ? [] : undefined;
  const end = first.index + first[0].length;
  const tail = head.slice(end);
  const links = [...tail.matchAll(linkedChannel)];
  if (!links.length) {
    // Only a recognized copy clause may follow a completed delivery
    // without its own predicate. A dangling list is not a subject.
    const rest = tail.trim();
    const copy = copyContinuation.test(rest);
    return leftoverChannel.test(rest) || sharedLink.test(rest) && !copy ? [] : undefined;
  }
  if (head.length !== view.length) return [];
  const prefix = text.slice(0, addressed ? addressed[1].length : first.index);
  const verb = addressed ? "" : sendLead.exec(first[0])![0];
  const leading = /[给向为致对]\s*\S+/.test(prefix);
  const firstTail = tail.slice(0, links[0].index).trim();
  const post = /^(?:给|向|到|至)\s*\S+/;
  if (firstTail && (leading || !post.test(firstTail) || leftoverChannel.test(firstTail))) return [];
  const actions = [text.slice(0, end + links[0].index).trim()];
  for (const [i, link] of links.entries()) {
    if (!restriction?.allowOrUnion && link[0].includes("或")) return [];
    const start = end + link.index + link[0].length;
    const stop = end + (links[i + 1]?.index ?? tail.length);
    const part = head.slice(start, stop).trimEnd();
    const channel = channelStart.exec(part);
    if (!channel) return [];
    const suffix = part.slice(channel[0].length).trim();
    if (suffix && (leading || !post.test(suffix) || leftoverChannel.test(suffix))) return [];
    if (!restriction && !leading && (!firstTail || !suffix)) return [];
    actions.push(prefix + verb + text.slice(start, stop).trimEnd());
  }
  return new Set(actions).size === actions.length ? actions : [];
}

export function splitActionSegments(text: string, expandPaths?: (text: string) => string, restriction?: { allowOrUnion: boolean }) {
  const segments: { text: string; kind: "file" | "external"; ambiguous?: boolean }[] = [];
  let start = 0, uncertain = false;
  const scope: DirectoryScope = {};
  const emit = (end: number) => {
    const raw = text.slice(start, end);
    const segment = raw.slice(start === 0 ? actionListPrefix(raw).length : 0).trimStart();
    if (!segment) return;
    const { masked: predicates, ambiguous } = actionPaths(segment.split(bodyMarker, 1)[0]);
    // A dangling opening quote leaves the status of the next action unknown.
    const unclosed = end < text.length && /(?:内容(?:必须)?[为是]|精确写入|content must be)[:：]?\s*["'“「\x60]/i
      .test(segment.replace(quotedLiteral, "_"));
    const file = fileAction.exec(predicates);
    const external = externalActionVerb.exec(predicates);
    const send = external && (!file || external.index < file.index);
    let act = segment;
    if (send) scope.local = undefined;
    else if (file && expandPaths) {
      const binding = bindDirectory(scope, segment, file, expandPaths);
      uncertain ||= !!binding.invalid;
      // Materialize the inherited scope in the actual step criterion too.
      if (binding.inherited) act = "在 " + binding.inherited + " " + segment;
    }
    const alternative = send && !restriction?.allowOrUnion && predicates.replace(quotedLiteral, "_").includes("或");
    const hidden = alternative || hiddenDelivery(predicates);
    const shared = send && !hidden && sharedDeliveries(segment, predicates, restriction);
    if (shared && shared.length && !uncertain && !ambiguous && !unclosed) {
      for (const action of shared) segments.push({ text: action, kind: "external" });
      return;
    }
    segments.push({ text: act, ...((uncertain || ambiguous || unclosed || hidden || shared) && { ambiguous: true }), kind: send ? "external" : "file" });
  };
  for (const boundary of actionBreaks(text)) {
    const count = segments.length;
    emit(boundary.start);
    if (/[。；;！!?？\r\n]/.test(text.slice(boundary.start, boundary.end))) scope.local = undefined;
    start = boundary.end;
    uncertain = !!boundary.ambiguous || (uncertain && segments.length === count);
  }
  emit(text.length);
  return segments;
}

export function fileClauses(text: string) {
  return splitActionSegments(text).filter(segment => segment.kind === "file").map(segment => segment.text);
}

export const reviewRole = /复核|审查|评审|\breview(?:er)?\b/i;

function controlClause(rest: string) {
  const clause = rest.split(clauseBoundary, 1)[0];
  return reviewRole.test(clause) || /^\s*(?:补充要求：|(?:并且?)?(?:请|特别要求)?(?:先确认|确认后|指定|交给|不要|禁止|不得|用途限制))/.test(clause);
}

// Only delimiters outside quotes can introduce an action or a collaboration instruction.
export function planningLiterals(...sources: string[]) {
  let prefix = "\uE000";
  while (sources.some(s => s.includes(prefix))) prefix += "\uE000";
  const slots: string[] = [];
  const quotedPaths = new Set<string>();
  const directories = new Map<string, string>();
  const slot = (value: string) => prefix + (slots.push(value) - 1) + "\uE001";
  const token = new RegExp(prefix + "(\\d+)\uE001", "g");
  const restore = (value: string) => value.replace(token, (_, index) => slots[index] ?? _);
  const quote = (value: string) => value.replace(quotedLiteral, literal => {
    const key = slot(literal);
    const name = literal.slice(1, -1);
    if (pathToken.exec(name)?.[0] === name) quotedPaths.add(key);
    const quoted = JSON.stringify(name);
    if (quotedDirectory.exec(quoted)?.[0] === quoted) directories.set(key, quoted);
    return key;
  });
  // Expand only quoted path objects. A body placeholder is never a path.
  function expandPaths(value: string) {
    return value.replace(token, (key, index) => quotedPaths.has(key) ? slots[index].slice(1, -1) : key);
  }
  // Keep quoted payloads opaque, even if they look like a path. Only expose
  // directory objects attached to a following file predicate before splitting.
  function expandLocations(value: string) {
    return value.replace(token, (key, _index, offset) => {
      const quoted = directories.get(key);
      if (!quoted || !/(?:在|于|到|从|对)\s*(?:(?:目录|文件夹)\s*)?$/u.test(value.slice(0, offset))) return key;
      return nextAction.test("在 " + quoted + value.slice(offset + key.length)) ? quoted : key;
    });
  }
  function protect(value: string) {
    const text = quote(value);
    const marker = /(?:请)?(?:精确输出|只输出(?!\s*(?:一个\s*)?数字)|\bexactly\b)|内容(?:必须)?[为是]|精确写入|content must be/gi;
    let offset = 0, result = "";
    for (const match of text.matchAll(marker)) {
      if (match.index < offset) continue;
      const start = match.index + match[0].length;
      const body = text.slice(start);
      const quoted = new RegExp("^[ \\t]*[:：]?[ \\t]*" + token.source).exec(body);
      const tail = quoted && body.slice(quoted[0].length);
      const adjacentControl = !!tail && !clauseBoundary.test(tail.trimStart()[0] ?? "") && controlClause(tail);
      let end = quoted && tail && (clauseBoundary.test(tail.trimStart()[0] ?? "") || adjacentControl) ? quoted[0].length : body.length;
      if (bodyMarker.test(match[0])) end = Math.min(end, actionBreaks(body, true)[0]?.start ?? end);
      for (const sep of body.matchAll(new RegExp(clauseBoundary.source, "g"))) {
        const rest = body.slice(sep.index + sep[0].length);
        if (sep.index >= end) break;
        if (controlClause(rest) ||
            (bodyMarker.test(match[0]) && (nextAction.test(rest) || /^\s*[\w./-]+\.\w+\s*(?:内容|精确写入|content must be)/i.test(rest)))) {
          end = sep.index;
          break;
        }
      }
      result += text.slice(offset, start) + slot(restore(body.slice(0, end)));
      if (adjacentControl) result += "，";
      offset = start + end;
    }
    return result + text.slice(offset);
  }
  return { protect, restore, quote, expandPaths, expandLocations };
}

const pathToken = /^(?:\.\/)?(?:[\p{L}\p{N}_.-]+\/)*(?:[\p{L}\p{N}_.-]+\.[a-z][a-z0-9]{0,9}|[\p{L}\p{N}_.*?-]*[*?][\p{L}\p{N}_.*?-]*\/?|[\p{L}\p{N}_.-]+\/)(?=$|[^\w./*?-])/iu;

// A purpose or an example is not another object. Do not discard path-like tails.
export function fileSubject(value: string) {
  const subject = value.split(/(?:并且?|然后)?(?:展示|输出示例|例如|引用|参考)/, 1)[0];
  const purpose = /\s+(?:使|说明|以便|写出)/.exec(subject);
  if (purpose && !pathNames(subject.slice(purpose.index)).length) return subject.slice(0, purpose.index);
  return subject;
}

// An unquoted action-prefixed basename can be mistaken for a command on an existing sibling.
// Never grant the sibling write access or read its contents.
export function conflictingCreation(dir: string, name: string) {
  const verb = fileAction.exec(name);
  if (verb?.index !== 0 || name.includes("/")) return false;
  const sibling = name.slice(verb[0].length);
  if (pathToken.exec(sibling)?.[0] !== sibling) return false;
  try { lstatSync(path.join(dir, sibling)); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

export function patternTarget(name: string) {
  return /[*?]|\/$/.test(name);
}

export function matchesTarget(name: string, file: string) {
  return patternTarget(name) ? inScope(file, [name]) : name === file;
}

// Parse direct objects in both the planner and verifier. Never infer a missing object from a sibling.
export function fileObjects(subject: string, prefix = ""): { paths: string[]; unresolved: boolean } {
  const directory = locationEnd.exec(prefix);
  if (directory) {
    const objects = fileObjects(subject);
    const parent = locationParent(directory);
    const before = withoutTime(prefix.slice(0, directory.index));
    if (objects.unresolved || objects.paths.length !== 1 || objects.paths[0].includes("/") ||
        before.includes("/") || locationPrep.test(before) || (!directory[1] && /^(?:目录|文件夹)\/$/.test(parent)) ||
        /[*?]|(?:以及|和|与|及|或)/.test(parent) ||
        parent.split("/").slice(0, -1).some(part => !part || part === "." || part === ".."))
      return { paths: [], unresolved: true };
    return { paths: [parent + objects.paths[0]], unresolved: false };
  }
  if (prefix.includes("/") || locationPrep.test(withoutTime(prefix)))
    return { paths: [], unresolved: true };
  let rest = subject.replace(/^\s*(?:文件(?=\s|[：:])|到|file(?=\s)|to(?=\s)|[:：])?\s*/i, "")
    .replace(/(\.[a-z][a-z0-9]{0,9})(?=以及|及|和|与)/giu, "$1 ");
  const paths: string[] = [];
  for (;;) {
    const path = pathToken.exec(rest)?.[0];
    if (!path || /^[*?]+$/.test(path)) {
      const unresolved = !!rest.trim() || paths.length > 0;
      return { paths, unresolved };
    }
    if (!/[*?]|\/$/.test(path) && pathNames(path)[0] !== path.replace(/^\.\//, "")) return { paths, unresolved: true };
    try { paths.push(normalizeScope(path)); } catch { return { paths, unresolved: true }; }
    rest = rest.slice(path.length);
    const link = /^\s*(?:以及|及|和|与|、|and\b|[，,](?=\s*[\p{L}\p{N}_./-]+\.[a-z]))\s*/iu.exec(rest);
    if (!link) return { paths, unresolved: !/^(?:的(?:内容|正文|文件)?)?$/.test(rest.trim()) };
    rest = rest.slice(link[0].length).trimStart();
  }
}

export function fileRequirements(criterion: string) {
  const literals = planningLiterals(criterion);
  const text = literals.expandLocations(literals.quote(criterion)).replace(/[，,；;](?:并且)?(?:请)?(?:独立复核|异构复核|先确认)[。！!]?$/, "");
  const segments = splitActionSegments(text, literals.expandPaths);
  // A detached qualifier cannot silently authorize a later workdir-relative target.
  const unbound = segments.some(segment => {
    const subject = segment.text.split(bodyMarker, 1)[0];
    return segment.ambiguous || (segment.kind === "external" ? externalLocationHint(subject) :
      locationHint.test(subject) && !fileAction.test(maskActionPaths(segment.text)));
  });
  const clauses = segments.filter(s => s.kind === "file").map(s => s.text).flatMap(part => !bodyMarker.test(part.split(/[，,；;。]/, 1)[0]) ? [part] :
    part.split(/[，,；;。]\s*(?=(?:并且?|以及|及|和)?\s*[\p{L}\p{N}_./-]+\.\w+\s*(?:内容|精确写入|content must be))/iu));
  let priorUnresolved = false;
  return clauses.map(clause => {
    const marker = /(?:内容(?:必须)?[为是]|精确写入|content must be)[:：]?[ \t]?/i.exec(clause);
    const subject = marker ? clause.slice(0, marker.index) : clause;
    const expected = marker ? literals.restore(clause.slice(marker.index + marker[0].length)) : undefined;
    const target = fileSubject(stripPathExamples(literals.expandPaths(subject)).replace(/并把?\s*$/, ""));
    const verb = fileAction.exec(maskActionPaths(target));
    const object = verb ? target.slice(verb.index + verb[0].length) : target;
    const prefix = verb ? target.slice(0, verb.index) : "";
    const objects = fileObjects(object, prefix);
    const inheritedRisk = priorUnresolved && !locationEnd.test(prefix) && objects.paths.some(path => !path.includes("/"));
    const paths = (unbound || inheritedRisk) && verb ? [] : objects.paths.length || (objects.unresolved && verb) ? objects.paths : namedFiles(object);
    const qualified = locationEnd.test(prefix);
    const action = verb?.[0];
    const actionKind = !action ? undefined : DESTRUCTIVE_VERB_RE.test(action) ? "delete" :
      /创建|新建|create/i.test(action) ? "create" : /修改|编辑|改动|^改$|edit|modify|change/i.test(action) ? "modify" : "write";
    const deleted = actionKind === "delete";
    const unresolved = !!verb && (unbound || inheritedRisk || target.includes("\uE000") || objects.unresolved);
    priorUnresolved ||= unresolved;
    const control = prefix.replace(locationEnd, "").replace(actionPrefix, "");
    const remainder = qualified ? control.replace(exclusiveEnd, "").trim().replace(/^(?:现在|[亲各独]自|双人分工)$/, "") : control;
    const simple = !/\s+(?:使|说明|以便|写出)/.test(subject) && /^(?:(?:请|并且?|然后|再|以及|及|和|确认后|先确认|补充要求：|文件|到|and\b)\s*)*$/i.test(
      paths.reduce((rest, name) => rest.replace(qualified ? path.basename(name) : name, ""), remainder + object).replace(/[、，,。；;！!\s]/g, ""));
    return { subject: literals.restore(subject), paths, expected, deleted, simple, action, actionKind, unresolved };
  });
}

export function fileContentAssertions(criterion: string) {
  return fileRequirements(criterion).flatMap(({ subject, expected }) => expected === undefined ? [] : [{ subject, expected }]);
}

export function fileContentAssertion(criterion: string) {
  const assertions = fileContentAssertions(criterion);
  return assertions.length === 1 ? assertions[0] : undefined;
}

export function fileContentAssertionForPath(criterion: string, filePath: string) {
  const requirement = fileRequirements(criterion).find(r => r.paths.some(name => matchesTarget(name, filePath)) && r.expected !== undefined);
  return requirement && { subject: requirement.subject, expected: requirement.expected! };
}

export function criterionFiles(criterion: string) {
  return [...new Set(fileRequirements(criterion).flatMap(r => r.paths))];
}

export function hasBeforeFile(mark: DirMark, file: string) {
  if (mark.existence?.has(file)) return mark.existence.get(file)!;
  const key = (mark.prefix ?? "") + file;
  const stamp = mark.files?.[key];
  return stamp === undefined ? !!mark.tracked?.has(key) : !/(?:^|\|)missing$/.test(stamp);
}

export function actionProblem(kind: string | undefined, existed: boolean, createdByThisMatter: boolean) {
  if (kind === "create" && existed && !createdByThisMatter) return "目标文件已存在，不能认定为新建";
  if ((kind === "modify" || kind === "delete") && !existed) return "原目标文件不存在";
}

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
  if (req.requireChange && !req.before?.files) recordFact("缺少改动基线", false);
  const changedTargets = new Set<string>();
  const readOnlyScope = Array.isArray(req.scope) && req.scope.length === 0;
  if (!readOnlyScope && (req.kind === "code" || req.kind === "write" || (req.kind === "test" && req.requireChange)) && req.before && (!req.redo || req.requireChange)) {
    if (req.requireChange || req.kind === "code" || namedFiles(`${req.brief}\n${req.acceptance}`).length > 0) {
      const after = req.after === undefined ? await markDir(req.workdir, req.useGit, req.ctx) : req.after;
      if (after?.files && req.before.files) {
        const before = req.before.files;
        const content = (stamp?: string) => stamp?.replace(/(?:^|.*\|)file:\d+:\d+:[\d.]+:([a-f0-9]{64})$/, "$1");
        const files = after.files;
        for (const key of new Set([...Object.keys(before), ...Object.keys(files)])) {
          const rel = after.prefix && key.startsWith(after.prefix) ? key.slice(after.prefix.length) : key;
          if ((!req.scope || inScope(rel, req.scope)) && content(files[key]) !== content(before[key])) changedTargets.add(rel);
        }
        if (req.requireChange) recordFact(changedTargets.size ? "范围内有内容改动" : "改动为空", changedTargets.size > 0);
        else if (after.sig !== req.before.sig) recordFact("目录里有改动", true);
        else {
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
            for (const file of requiredFiles) if (dirtySet.has(file)) changedTargets.add(file);
            recordFact("范围内已有未提交改动", true);
          } else {
            recordFact("改动为空", false);
          }
        }
      } else if (after) recordFact(after.sig === req.before.sig ? "改动为空" : "目录里有改动", after.sig !== req.before.sig);
      else if (!req.ctx?.signal?.aborted) recordFact("无法核验目录改动", false);
    }
  }

  if (readOnlyScope && /^(?:请)?(?:精确输出|只输出|exactly)/i.test(req.acceptance.trimStart()))
    return { ok: verifyAnswer([req.acceptance], req.out), facts, problems };
  const requiresDisk = /读取|查看|检查|核对|审核|审查|分析文件内容|总结|摘要|交付文件|文件内容|\b(?:summarize|inspect|read|check|audit)\b/i.test(req.acceptance);
  if (readOnlyScope && !requiresDisk && (req.kind === "research" || /解释|说明|示例|后缀|格式/.test(req.acceptance)))
    return { ok: null, facts, problems };
  const requirements = (req.acceptanceCriteria ?? [req.acceptance]).flatMap(c => fileRequirements(c).map(r => ({ ...r, fromOut: false })));
  const strict = req.requireChange && !readOnlyScope;
  let pending = false;
  if (!strict && !readOnlyScope && !requirements.some(r => r.expected !== undefined)) {
    requirements.push(...fileRequirements(req.out).filter(r => !r.deleted)
      .map(r => ({ ...r, expected: undefined, action: undefined, actionKind: undefined, simple: false, unresolved: false, fromOut: true })));
  }
  for (const requirement of requirements) {
    const { expected, paths: targets, deleted, simple, action } = requirement;
    if (requirement.unresolved) recordFact("无法解析交付路径", false);
    if (!targets.length && expected !== undefined) recordFact("缺少文件内容目标", false);
    if (strict && !targets.length) {
      if (action && !req.scope?.some(name => /[*?]|\/$/.test(name))) recordFact("缺少明确文件目标", false);
      pending = true;
    }
    const resolved = new Set<string>();
    for (const target of targets) {
      if (!patternTarget(target)) { resolved.add(target); continue; }
      const matches = [...changedTargets].filter(file => matchesTarget(target, file));
      if (!matches.length) {
        if (strict) recordFact(target + " 没有匹配的改动文件", false);
        else pending = true;
      }
      for (const file of matches) resolved.add(file);
    }
    for (const file of resolved) {
      if (file.startsWith("(")) { pending = true; continue; }
      if (!strict && !briefFiles.includes(file) && laterFiles.has(file)) continue;
      const required = expected !== undefined || !!action || simple;
      if (req.scope?.length && !inScope(file, req.scope)) {
        if (strict && required) recordFact("指定交付文件超出范围", false);
        continue;
      }
      const checkAction = !requirement.fromOut && !!action && !!req.before?.files && !readOnlyScope;
      if (checkAction) {
        const existed = hasBeforeFile(req.before!, file) || (requirement.actionKind === "create" && req.initialExistence?.get(file) === true);
        const problem = actionProblem(requirement.actionKind, existed, req.createdByMatter?.has(file) === true);
        if (problem) recordFact(problem, false);
      }
      if ((strict || checkAction && !req.redo) && required && !changedTargets.has(file)) recordFact("指定交付文件没有内容改动", false);
      if (deleted) {
        let absent = false;
        try { absent = artifactHashes(req.workdir, [file])[0][1] === "deleted"; } catch { /* fail closed */ }
        recordFact(absent ? file + " 已删除" : file + " 未删除", absent);
        if (!simple) pending = true;
        continue;
      }
      const present = strict || expected !== undefined
        ? locateRegularFile(req.workdir, file) === path.resolve(req.workdir, file) : !!locateRegularFile(req.workdir, file);
      recordFact(present ? file + " 存在" : file + " 不存在", present);
      if (expected !== undefined) {
        const matches = present && readArtifactText(req.workdir, file) === expected;
        recordFact(matches ? "文件内容符合要求" : "文件内容不符", matches);
      } else if (strict && simple) {
        recordFact("交付文件可读且非空", !!readArtifactText(req.workdir, file)?.trim());
      } else if (strict) pending = true;
    }
  }
  if (pending && !hasFailure) return { ok: null, facts, problems };
  return { ok: hasFailure ? false : hasPass ? true : null, facts, problems };
}

export function readArtifactText(root: string, name: string): string | null {
  try {
    const [[, digest]] = artifactHashes(root, [name]);
    const file = path.join(root, name);
    if (digest === "deleted" || lstatSync(file).size > DEFAULT_MAX_VERIFY_FILE_BYTES) return null;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) return null;
      const data = readFileSync(fd);
      if (createHash("sha256").update(data).digest("hex") !== digest) return null;
      return new TextDecoder("utf-8", { fatal: true }).decode(data);
    } finally { closeSync(fd); }
  } catch { return null; }
}

// Compare decimal fractions exactly, including inputs beyond double precision.
function fraction(value: string) {
  const [integer, digits = ""] = value.split(".");
  return [BigInt(integer + digits), 10n ** BigInt(digits.length)];
}

export const arithmeticLead = /(?:(?:请|帮我|替我|给我|麻烦|烦请|劳驾您?|先)\s*)*(?:计算|calculate|算一下|算)[：:\s]*/i;
const calculationPrefix = new RegExp("^(?:双人分工|两人分工|独立复核|用\\s*(?:codex|claude|cc)|\\s)*(?:" + arithmeticLead.source + "|请\\s*)?", "i");
const numericOnly = /(?:只输出|只给|仅输出|仅给|仅)\s*(?:一个\s*)?数字|numbers?\s+only/i;
const numericPrefix = new RegExp("^(?:请\\s*)?(?:" + numericOnly.source + ")[,，:：\\s]*", "i");
const calculationSuffix = new RegExp(
  "(?:[\\s，,。；;]*(?:补充要求：)?(?:结果\\s*)?(?:(?:请\\s*)?(?:" + numericOnly.source + ")" +
  "|(?:请\\s*)?(?:[一二两三四五六七八九十\\d]+\\s*[位名人]\\s*)?独立\\s*复核))+[。.]?$", "i");

export function extractCalculationExpression(criterion: string) {
  return criterion.trim().replace(/^(?:改为|替换为)\s*/, "")
    .replace(/^(?:请\s*)?(?:[一二两三四五六七八九十\d]+\s*[位名人]\s*)?独立\s*复核[：:\s]*/, "")
    .replace(numericPrefix, "").replace(calculationPrefix, "").replace(calculationSuffix, "").trim();
}

export function arithmetic(source: string): bigint[] | null {
  if (source.length > 512 || /^\d{4}-\d{1,2}(?:-\d{1,2})?$/.test(source)) return null;
  let rest = source.replace(/加上?/g, "+").replace(/减去?/g, "-")
    .replace(/乘以?|×/g, "*").replace(/除以?|÷/g, "/").replace(/（/g, "(").replace(/）/g, ")");
  function take(token: string) {
    rest = rest.trimStart();
    if (!rest.startsWith(token)) return false;
    rest = rest.slice(token.length);
    return true;
  }
  function parse(min: number): bigint[] | null {
    const negative = take("-");
    let left: bigint[] | null;
    if (take("(")) {
      left = parse(1);
      if (!left || !take(")")) return null;
    } else {
      const number = rest.match(/^\d+(?:\.\d+)?/)?.[0];
      if (!number) return null;
      rest = rest.slice(number.length);
      left = fraction(number);
    }
    let [a,b] = left;
    if (negative) a = -a;
    while (true) {
      // Finish the current precedence stack before consuming 再. At the
      // outer level of each parenthesis the accumulated fraction becomes
      // the left operand of the next stage.
      const stage = min === 1 && take("再");
      const op = rest.trimStart()[0];
      const precedence = op === "*" || op === "/" ? 2 : op === "+" || op === "-" ? 1 : 0;
      if (precedence < min) return stage ? null : [a,b];
      take(op);
      const right = parse(precedence + 1);
      if (!right) return null;
      const [x,y] = right;
      if (op === "/") { if (!x || !y || !b) return null; a *= y; b *= x; }
      else if (op === "*") { a *= x; b *= y; }
      else { a = a*y + (op === "+" ? x : -x)*b; b *= y; }
    }
  }
  const value = parse(1);
  return rest.trim() ? null : value;
}

const jsonLead = /(?:^|\s|并且?|然后|再)(?:请)?(?:只(?:能)?|仅|直接|务必|一律)?(?:(?:把|将)\s*(?:结果|答案|内容|输出|回复)?\s*)?/;
const jsonFormat = /(?:按|以|用|使用|采用)\s*(?:合法的?|标准的?|有效的?)?\s*JSON\s*(?:格式|形式)?\s*(?:来|去|进行)?\s*(?<delivery>输出|返回|给出|生成|回答|解释|说明|总结|答复|呈现|交出|写出|列出|列举|描述|分析|归纳|写)/;
const jsonOutput = /(?:输出|返回|给出|生成|交出|写成|回答)\s*(?:一个)?\s*(?:合法的?|标准的?|有效的?|valid\s+)?\s*JSON\b(?!\s*(?:的|与|和|区别|差异|含义|判断))/;
const jsonDirective = new RegExp(jsonLead.source + "(?:" + jsonFormat.source + "|" + jsonOutput.source + ")", "i");

export function verifyAnswer(criteria: readonly string[], text: string): boolean | null {
  if (!criteria.length) return null;
  const answer = text.trim();
  let unknown = false;
  for (const raw of criteria) {
    const task = raw.trimStart()
      .replace(/^(?:(?:请)?(?:确认后|先确认再|双人分工|两人分工|两人并行|并行|协作|(?:[一二两三四五六七八九十\d]+[名位人])?独立复核)[，,：:\s]*)+/, "")
      .replace(/(?:[，,；;]+\s*(?:请)?(?:双人分工|两人分工|两人并行|并行|协作|(?:[一二两三四五六七八九十\d]+[名位人])?独立复核)[。！!]?\s*)+$/, "");
    if (/^(?:请)?精确输出(?:三|3)个空格$/.test(task)) {
      if (text !== "   ") return false;
      continue;
    }
    const literal = task.match(/^(?:请)?(?:精确输出|exactly)(?:[：:][ \t]?|[ \t])?([\s\S]+)$/i)
      ?? task.match(/^请?只输出[:：][ \t]?([\s\S]+)$/)
      ?? task.match(/^请?只输出[ \t]*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|「[^」]*」|“[^”]*”|\x60[^\x60]*\x60)$/);
    if (literal) {
      if (text !== literal[1]) return false;
      continue;
    }
    if (!answer) return false;
    const numeric = numericOnly.test(task);
    if (numeric && !/^-?\d+(?:\.\d+)?$/.test(answer)) return false;
    const criterion = task.trimEnd();
    const expression = extractCalculationExpression(criterion);
    if (numeric && !expression) continue;
    const json = criterion.split(clauseBoundary).some(part => {
      // Exclude the discussed predicate only. A later question can be the payload of a JSON request.
      const clause = part.trim().replace(/(?:如何|怎样|怎么)\s*(?:输出|返回|生成|用|以)|\bhow\s+to\s+(?:output|return|generate|answer)\b/gi, " ");
      // A question about the format is different from a question delivered in JSON.
      const formatQuestion = /有什么|有啥|有哪些|有何|好不好|什么用|为什么|为何|(?:吗|么|如何|怎样|怎么)[呢呀]?$/u;
      const directive = jsonDirective.exec(clause);
      if (directive) {
        const topic = clause.slice(directive.index + directive[0].length).trim();
        const delivery = directive.groups?.delivery;
        // An answer can itself explain a question. Keep format discussions
        // such as 用 JSON 格式输出数据有什么好处 distinct from the topic.
        if (!formatQuestion.test(topic)) return true;
        if (!delivery) return /^(?:表示|说明|解释|回答)/.test(topic);
        const asksAboutFormat = /^(?:数据|内容|结果|回复|答案|文件|JSON(?:格式)?)?(?:有什么|有啥|有哪些|有何|好不好|什么用|吗)/i.test(topic);
        return !asksAboutFormat && (/请|务必|直接|仅|只/.test(directive[0]) ||
          /^(?:回答|解释|说明|总结|答复|写出|列出|列举|描述|分析|归纳)$/.test(delivery));
      }
      return /(?:^|\s|并且?|然后|再)请?(?:把|将)\s*(?:结果|答案|内容|输出|回复)\s*(?:按|以|用|使用|采用)\s*JSON\s*(?:格式|形式)?$/i.test(clause) ||
        /(?:^|\s)(?:please\s+)?(?:(?:output|return|generate|answer)\s+(?:(?:in|as)\s+)?|format(?:ted)?\s+as\s+)(?:valid\s+)?JSON\b/i.test(clause);
    });
    if (json) {
      try { JSON.parse(answer); } catch { return false; }
    }
    if (/^请?只输出\s*中文/.test(task) && !/\p{Script=Han}/u.test(answer)) return false;
    const exact = criterion.match(/^(?:请)?(?:等于|结果为|equals?)\s*[:：]?\s*(.+)$/is);
    if (exact || /^-?\d+(?:\.\d+)?$/.test(criterion)) {
      if (answer !== (exact?.[1] ?? criterion).trim()) return false;
      continue;
    }
    const lines = criterion.match(/(?:只交|只给|仅交|只输出|恰好|必须为)\s*(\d+|[一两二三四五六七八九十])\s*行/);
    if (lines) {
      const expected = /^\d+$/.test(lines[1]) ? Number(lines[1]) : "零一二三四五六七八九十".indexOf(lines[1].replace("两", "二"));
      if (answer.split(/\r?\n/).filter(s => s.trim()).length !== expected) return false;
      if (/^请?(?:只输出|只交)\s*[一两二三四五六七八九十\d]+\s*行$/.test(criterion)) continue;
      if (answer.split(/\r?\n/).every(line => !/[\p{L}\p{N}]/u.test(line) || /^\s*(?:没有|未提供|无法提供|无此)/.test(line))) return false;
      unknown = true;
      continue;
    }
    if (json || !numeric && /^请?只输出/.test(criterion)) { unknown = true; continue; }
    const value = arithmetic(expression);
    if (!value) { unknown = true; continue; }
    const result = numeric ? answer : answer.replace(/^(?:答案|结果)(?:是|为|[:：])\s*/, "").replace(/。$/, "");
    if (result.length > 512 || !/^-?\d+(?:\.\d+)?$/.test(result)) return false;
    const [z,q] = fraction(result);
    if (!value[1] || value[0]*q !== z*value[1]) return false;
  }
  return unknown ? null : true;
}
