import { compileScopePattern } from "../scheduler/index.js";
import { approveTool } from "./tool-approval.js";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withoutBridgeTokens } from "../bridge-secrets.js";
import { cliInvocation, resolveCli, type CliEngine } from "../cli-paths.js";
import { resolveBridgeCodexHome } from "../codex-daemon-transport.js";
import { applyEngineEgress, egressUnknownReason, probeEngineEgress, type EgressEngine } from "../engine-egress.js";
import { codexMcpAdmissionOverride } from "../selfhost/codex-mcp-isolation.js";
import { detectOsSandbox, isForbiddenWindowsAclTarget, wrapCommandWithOsSandbox, type OsSandboxCapability, type OsSandboxPolicy } from "./os-sandbox/index.js";
import { quotaModel, type NativeStreamEngineId, type SchedulerEngineId, type StepRunEvent, type StepRunHandle, type StepRunOptions, type StepRunResult, type StepRunnerDeps, type Usage } from "./types.js";

export const CLI_FOR_ENGINE: Record<SchedulerEngineId, CliEngine> = {
  cc: "claude", codex: "codex", cursor: "cursor", grok: "grok",
  opencode: "opencode", kimi: "kimi", hermes: "hermes", openclaw: "openclaw", dsh: "dsh", pi: "pi-acp", antigravity: "antigravity",
};
export const EGRESS_FOR_ENGINE: Partial<Record<SchedulerEngineId, EgressEngine>> = {
  cc: "claude", codex: "codex", cursor: "cursor", grok: "grok", kimi: "kimi", pi: "pi",
};

const SAFE_HOST_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TEMP", "TMP", "LANG", "TZ", "TERM",
  "COLORTERM", "NO_COLOR", "FORCE_COLOR", "CI", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "CURL_CA_BUNDLE",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA", "HOMEDRIVE", "HOMEPATH",
]);
const SAFE_HOST_ENV_PREFIX_RE = /^(?:LC_|XDG_)/;
const ALLOWED_KEYS_BY_ENGINE: Record<SchedulerEngineId, readonly string[]> = {
  cc: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "KIMI_CODE_API_KEY"],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY"],
  cursor: ["CURSOR_API_KEY"],
  grok: ["XAI_API_KEY", "GROK_API_KEY"],
  kimi: ["KIMI_API_KEY", "MOONSHOT_API_KEY", "KIMI_CODE_API_KEY", "KIMI_CODE_HOME"],
  dsh: ["DEEPSEEK_API_KEY", "DSH_HOME"],
  opencode: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY"],
  pi: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY",
    "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"],
  hermes: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"],
  openclaw: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"],
  antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};
const FORBIDDEN_HOME_SUBDIRS = [
  ".ssh", ".gnupg", ".aws", ".kube", ".claude", ".codex", ".cursor", ".cursor-agent",
  ".grok", ".kimi", ".kimi-code", ".hermes", ".openclaw", ".opencode", ".pi",
  "Library/Keychains", "Library/Application Support",
] as const;
const FORBIDDEN_SYS_PREFIXES = [
  "/etc", "/private/etc", "/var", "/private/var", "/tmp", "/private/tmp", "/private",
  "/usr", "/bin", "/sbin", "/dev", "/proc", "/sys", "/cores", "/boot", "/root",
  "/run", "/System", "/Library",
  "C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData",
] as const;

const LIMIT_RE = /usage limit|hit your limit|rate[ _-]?limit|limit reached|quota|\b429\b|\b402\b|insufficient[_ ]quota|balance exhausted|credit[s ]?(?:balance|exhausted)/i;
const AUTH_DOWN_RE = /MISSING_CREDENTIAL|no API key|invalid[_ ]api[_ ]key|not logged in|not signed in|login required|sign[ _-]?in required|please log ?in|please sign ?in|authentication|auth_required|unauthori[sz]ed|\b401\b/i;
const FLAKY_RE = /ECONNRESET|socket hang up|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|other side closed|proxy CONNECT failed|Bad Gateway|Service Unavailable|Gateway Timeout|\b50[234]\b|\[aborted\]|network error|fetch failed/i;
const DOWN_RE = /ECONNREFUSED|MISSING_CREDENTIAL|no API key|invalid[_ ]api[_ ]key|not logged in|not signed in|login required|sign[ _-]?in required|please log ?in|please sign ?in|authentication|auth_required|unauthori[sz]ed|\b401\b|command not found|ENOENT|EACCES|cli_not_found|preflight/i;

export const finiteInt = (v: unknown): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : 0;
  return Number.isFinite(n) && n >= 0 ? Math.min(1_000_000_000, Math.round(n)) : 0;
};
// Provider counters are observations. Missing fields cannot be rounded into a zero charge.
export function readUsage(engine: SchedulerEngineId, row: Record<string, unknown>): Usage | null {
  const input = row.input_tokens ?? row.inputTokens;
  const output = row.output_tokens ?? row.outputTokens;
  const cacheRead = engine === "codex" ? row.cached_input_tokens ?? row.cachedInputTokens
    : row.cache_read_input_tokens ?? row.cacheReadTokens ?? row.cachedReadTokens;
  const cacheWrite = engine === "codex" ? 0 : row.cache_creation_input_tokens ?? row.cacheWriteTokens ?? row.cachedWriteTokens;
  const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!count(input) || !count(output) || !count(cacheRead) || !count(cacheWrite) ||
      (engine === "codex" && cacheRead > input)) return null;
  return { input: engine === "codex" ? input - cacheRead : input, cacheRead, cacheWrite, output };
}

export const finiteCost = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(1_000_000, v) : null);

const realpathNative = (p: string): string => (fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p));
const normPathCmp = (p: string) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);

export type CheckTargetDeps = {
  win32?: boolean;
  confineDrive?: boolean;
  confineShare?: boolean;
  allowedWinDrives?: readonly string[];
  allowedWinShares?: readonly string[];
  statImpl?: (p: string) => fs.Stats;
  lstatImpl?: (p: string) => fs.Stats;
  readlinkImpl?: (p: string) => string;
  realpathImpl?: (p: string) => string;
};

function stripWinExtendedPrefix(rawPath: string): string {
  const extUnc = rawPath.match(/^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]UNC[\\/]([^\\/]+[\\/][^\\/]+(?:[\\/].*)?)$/i);
  if (extUnc) return `\\\\${extUnc[1]!}`;
  const extDrive = rawPath.match(/^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]([a-z]:(?:[\\/].*)?)$/i);
  if (extDrive) return extDrive[1]!;
  return rawPath;
}

function extractWinDrive(rawPath: string): string | null {
  const s = stripWinExtendedPrefix(rawPath);
  const m = s.match(/^([a-z]:)[\\/]/i);
  return m ? m[1]!.toLowerCase() : null;
}

function isBareWinDriveRelative(rawPath: string): boolean {
  return /^[a-z]:(?![\\/])/i.test(stripWinExtendedPrefix(rawPath));
}

export function extractWinShareOrDeviceRoot(rawPath: string): string | null {
  const norm = rawPath.replace(/\//g, "\\");
  const extUnc = norm.match(/^(?:\\\\[?.]|\\\?\?)\\UNC\\([^\\]+)\\([^\\]+)(?:\\|$)/i);
  if (extUnc) return `\\\\${extUnc[1]!.toLowerCase()}\\${extUnc[2]!.toLowerCase()}`;
  if (/^(?:\\\\[?.]|\\\?\?)\\UNC(?:\\|$)/i.test(norm)) return "\\\\__invalid_unc__";
  if (/^(?:\\\\[?.]|\\\?\?)\\[a-z]:(?:\\|$)/i.test(norm)) return null;
  const extDev = norm.match(/^(?:\\\\[?.]|\\\?\?)\\([^\\]+)(?:\\|$)/);
  if (extDev) return `\\\\?\\${extDev[1]!.toLowerCase()}`;
  if (/^(?:\\\\[?.]|\\\?\?)/.test(norm)) return "\\\\__invalid_unc__";
  const unc = norm.match(/^\\\\([^\\]+)\\([^\\]+)(?:\\|$)/);
  if (unc) return `\\\\${unc[1]!.toLowerCase()}\\${unc[2]!.toLowerCase()}`;
  if (norm.startsWith("\\\\")) return "\\\\__invalid_unc__";
  return null;
}

const isWinStyledPath = (p: string): boolean => /^[a-z]:[\\/]|^[\\/]{2}|^[\\/]\?\?[\\/]/i.test(p);

export function relativeIfSameOrUnder(candidate: string, base: string, opts?: CheckTargetDeps): string | null {
  const win32 = opts?.win32 ?? (process.platform === "win32");
  const candNorm = win32 ? stripWinExtendedPrefix(candidate) : candidate;
  const baseNorm = win32 ? stripWinExtendedPrefix(base) : base;
  const useWin = process.platform === "win32" || Boolean(win32 && (isWinStyledPath(baseNorm) || isWinStyledPath(candNorm)));
  const pMod = useWin ? path.win32 : path;
  const doLstat = opts?.lstatImpl ?? fs.lstatSync;
  const cleanBase = baseNorm.length > 1 ? baseNorm.replace(useWin ? /[\\/]+$/ : /\/+$/, "") : baseNorm;
  const candSlash = useWin ? candNorm.replace(/\//g, "\\") : candNorm;
  const baseSlash = useWin ? cleanBase.replace(/\//g, "\\") : cleanBase;
  if (candSlash === baseSlash || (useWin && candSlash.toLowerCase() === baseSlash.toLowerCase())) return "";
  const sepStripRe = useWin ? /^[\\/]+/ : /^\/+/;
  const hasPrefix =
    candSlash.startsWith(baseSlash === "/" ? "/" : `${baseSlash}/`) ||
    (useWin && candSlash.toLowerCase().startsWith(`${baseSlash.toLowerCase()}\\`));
  if (hasPrefix) {
    return candSlash.slice(baseSlash === "/" ? 1 : baseSlash.length).replace(sepStripRe, "");
  }
  if (win32) {
    const bShare = extractWinShareOrDeviceRoot(baseSlash);
    const cShare = extractWinShareOrDeviceRoot(candSlash);
    if (cShare === "\\\\__invalid_unc__" || (cShare !== null && cShare !== bShare)) return null;
    const bDrive = extractWinDrive(baseSlash);
    const cDrive = extractWinDrive(candSlash);
    if (cDrive !== null && cDrive !== bDrive) return null;
  }
  try {
    const sb = doLstat(cleanBase);
    if (!sb.isSymbolicLink()) {
      const segments: string[] = [];
      let cur = candNorm;
      while (true) {
        try {
          const sc = doLstat(cur);
          if (!sc.isSymbolicLink() && sc.dev === sb.dev && sc.ino === sb.ino) {
            return segments.join(pMod.sep);
          }
        } catch { /* non-existent child segment */ }
        const parent = pMod.dirname(cur);
        if (parent === cur) break;
        segments.unshift(pMod.basename(cur));
        cur = parent;
      }
    }
  } catch { /* virtual non-existent base */ }
  return null;
}

function isSameOrUnderBlockedPrefix(candidate: string, prefix: string, opts?: CheckTargetDeps): boolean {
  if (relativeIfSameOrUnder(candidate, prefix, opts) !== null) return true;
  const win32 = opts?.win32 ?? (process.platform === "win32");
  const norm = (s: string) => (win32 ? s.replace(/\//g, "\\").toLowerCase() : normPathCmp(s));
  const sep = win32 ? "\\" : path.sep;
  const c = norm(candidate), b = norm(prefix);
  return c === b || c.startsWith(b + sep) || c.startsWith(b + "/");
}

function splitRawSegments(raw: string, useWin = process.platform === "win32"): string[] {
  const sepRe = useWin ? /[\\/]+/ : /\/+/;
  return raw.split(sepRe).filter(Boolean);
}

function canonicalizeExistingPrefix(absInput: string, opts?: CheckTargetDeps, useWin = process.platform === "win32"): string {
  const pMod = useWin ? path.win32 : path;
  const doLstat = opts?.lstatImpl ?? fs.lstatSync;
  const doRealpath = opts?.realpathImpl ?? realpathNative;
  const abs = pMod.resolve(absInput);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const lst = doLstat(cur);
      if (!lst.isSymbolicLink()) return pMod.join(doRealpath(cur), ...tail);
    } catch { /* walk up */ }
    const next = pMod.dirname(cur);
    if (next === cur) break;
    tail.unshift(pMod.basename(cur));
    cur = next;
  }
  return abs;
}

export function walkPhysicalPath(baseDir: string, inputPath: string, followLeaf: boolean, opts?: CheckTargetDeps): string | null {
  if (typeof inputPath !== "string" || inputPath.includes("\0")) return null;
  const win32 = opts?.win32 ?? (process.platform === "win32");
  const confineDrive = opts?.confineDrive ?? true;
  const confineShare = opts?.confineShare ?? true;
  const baseClean = win32 ? stripWinExtendedPrefix(baseDir) : baseDir;
  const inClean = win32 ? stripWinExtendedPrefix(inputPath) : inputPath;
  const baseShare = win32 ? extractWinShareOrDeviceRoot(baseClean) : null;
  const baseDrive = win32 ? extractWinDrive(baseClean) : null;
  const allowedShares = new Set<string>(opts?.allowedWinShares?.map(s => s.toLowerCase()) ?? []);
  if (baseShare && baseShare !== "\\\\__invalid_unc__") allowedShares.add(baseShare);
  const allowedDrives = new Set<string>(opts?.allowedWinDrives?.map(d => d.toLowerCase()) ?? []);
  if (baseDrive) allowedDrives.add(baseDrive);
  if (win32) {
    if (isBareWinDriveRelative(inClean)) return null;
    const inShare = extractWinShareOrDeviceRoot(inClean);
    if (inShare === "\\\\__invalid_unc__") return null;
    if (confineShare && inShare !== null && !allowedShares.has(inShare)) return null;
    const inDrive = extractWinDrive(inClean);
    if (confineDrive && inDrive !== null && !allowedDrives.has(inDrive)) return null;
  }
  const useWin = Boolean(win32);
  const pMod = useWin ? path.win32 : path;
  const doLstat = opts?.lstatImpl ?? fs.lstatSync;
  const doReadlink = opts?.readlinkImpl ?? ((p: string) => fs.readlinkSync(p));
  const doRealpath = opts?.realpathImpl ?? realpathNative;
  let cur: string;
  let queue: string[];
  if (pMod.isAbsolute(inClean)) {
    const parsed = pMod.parse(inClean);
    cur = useWin && (parsed.root === "/" || parsed.root === "\\") ? (pMod.parse(baseClean).root || parsed.root) : parsed.root;
    queue = splitRawSegments(inClean.slice(parsed.root.length), useWin);
  } else {
    cur = baseClean;
    queue = splitRawSegments(inClean, useWin);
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
        cur = pMod.dirname(doRealpath(cur));
      } catch {
        cur = pMod.dirname(cur);
      }
      continue;
    }
    if (missingAnchor !== null) {
      missingTail.push(seg);
      continue;
    }
    const nextPath = pMod.join(cur, seg);
    let lst: fs.Stats;
    try {
      lst = doLstat(nextPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        missingAnchor = canonicalizeExistingPrefix(cur, opts, useWin);
        missingTail.push(seg);
        continue;
      }
      return null;
    }
    const isLeaf = queue.length === 0;
    if (lst.isSymbolicLink()) {
      if (isLeaf && !followLeaf) {
        return pMod.join(canonicalizeExistingPrefix(cur, opts, useWin), seg);
      }
      if (++symlinkHops > 40) return null;
      let linkTarget: string;
      try {
        linkTarget = doReadlink(nextPath);
      } catch {
        return null;
      }
      if (!linkTarget || linkTarget.includes("\0")) return null;
      const linkClean = win32 ? stripWinExtendedPrefix(linkTarget) : linkTarget;
      if (win32 && isBareWinDriveRelative(linkClean)) return null;
      if (pMod.isAbsolute(linkClean)) {
        if (win32) {
          const linkShare = extractWinShareOrDeviceRoot(linkClean);
          if (linkShare === "\\\\__invalid_unc__") return null;
          if (confineShare && linkShare !== null && !allowedShares.has(linkShare)) return null;
          const linkDrive = extractWinDrive(linkClean);
          if (confineDrive && linkDrive !== null && !allowedDrives.has(linkDrive)) return null;
        }
        const parsedLink = pMod.parse(linkClean);
        cur = useWin && (parsedLink.root === "/" || parsedLink.root === "\\") ? (pMod.parse(cur).root || parsedLink.root) : parsedLink.root;
        queue = [...splitRawSegments(linkClean.slice(parsedLink.root.length), useWin), ...queue];
      } else {
        queue = [...splitRawSegments(linkClean, useWin), ...queue];
      }
      continue;
    }
    if (!isLeaf && !lst.isDirectory()) {
      return null;
    }
    cur = nextPath;
  }

  if (missingAnchor !== null) {
    return pMod.join(missingAnchor, ...missingTail);
  }
  return canonicalizeExistingPrefix(cur, opts, useWin);
}

export function canonicalizePath(input: string, requireExists: boolean, opts?: CheckTargetDeps): string {
  const win32 = opts?.win32 ?? (process.platform === "win32");
  const cleanIn = win32 ? stripWinExtendedPrefix(input) : input;
  const useWin = process.platform === "win32" || Boolean(win32 && isWinStyledPath(cleanIn));
  const parsedRoot = useWin && path.win32.isAbsolute(cleanIn) ? path.win32.parse(cleanIn).root : "";
  const baseForWalk = useWin
    ? (parsedRoot && parsedRoot !== "/" && parsedRoot !== "\\" ? parsedRoot : (isWinStyledPath(process.cwd()) ? process.cwd() : "C:\\"))
    : process.cwd();
  const phys = walkPhysicalPath(baseForWalk, cleanIn, true, { ...opts, win32: useWin, confineDrive: false, confineShare: false });
  if (requireExists) {
    if (!phys) throw new Error("workdir_invalid");
    const doStat = opts?.statImpl ?? fs.statSync;
    const doRealpath = opts?.realpathImpl ?? realpathNative;
    const st = doStat(phys);
    if (!st.isDirectory()) throw new Error("workdir_not_directory");
    const stRaw = doStat(input);
    if (!stRaw.isDirectory() || stRaw.dev !== st.dev || stRaw.ino !== st.ino) {
      throw new Error("workdir_invalid");
    }
    return doRealpath(phys);
  }
  if (!phys) throw new Error("workdir_invalid");
  return phys;
}

/**
 * Whether a write lands in the agent program's own session folder rather than in the project.
 * Grok Build keeps the plan of a session there (`~/.grok/sessions/<folder>/<session>/plan.md`)
 * and writes it with its ordinary file tool, even in a step that may not touch the project.
 */
export function isEngineSessionState(engine: SchedulerEngineId, targetPath: string, home: string = os.homedir()): boolean {
  if (engine !== "grok" || !path.isAbsolute(targetPath) || targetPath.includes("\0")) return false;
  const real = (candidate: string): string => {
    let cursor = path.resolve(candidate);
    const tail: string[] = [];
    for (;;) {
      try { return path.join(fs.realpathSync(cursor), ...tail); }
      catch {
        const parent = path.dirname(cursor);
        if (parent === cursor) return path.resolve(candidate);
        tail.unshift(path.basename(cursor));
        cursor = parent;
      }
    }
  };
  const sessions = real(path.join(home, ".grok", "sessions"));
  const target = real(targetPath);
  return target.startsWith(sessions + path.sep) && path.basename(target) === "plan.md";
}

export function checkTargetInScope(
  cwd: string,
  targetPath: string,
  scope?: string[],
  opts?: CheckTargetDeps,
): { inWorkspace: boolean; inScope: boolean; rel: string } {
  const win32 = opts?.win32 ?? (process.platform === "win32");
  const normalizedTarget = normalizeFileUriOrPath(targetPath, win32);
  if (normalizedTarget.includes("\0")) {
    return { inWorkspace: false, inScope: false, rel: "unknown_target" };
  }
  const targetClean = win32 ? stripWinExtendedPrefix(normalizedTarget) : normalizedTarget;
  if (win32) {
    if (isBareWinDriveRelative(targetClean)) {
      return { inWorkspace: false, inScope: false, rel: targetPath };
    }
    if (extractWinShareOrDeviceRoot(targetClean) === "\\\\__invalid_unc__") {
      return { inWorkspace: false, inScope: false, rel: targetPath };
    }
  }
  let base: string;
  try {
    base = canonicalizePath(cwd, false, opts);
  } catch {
    return { inWorkspace: false, inScope: false, rel: "unknown_target" };
  }
  let allowedWinDrives: string[] | undefined;
  let allowedWinShares: string[] | undefined;
  if (win32) {
    const cwdShare = extractWinShareOrDeviceRoot(cwd);
    const baseShare = extractWinShareOrDeviceRoot(base);
    const targetShare = extractWinShareOrDeviceRoot(targetClean);
    if (targetShare !== null && targetShare !== baseShare && targetShare !== cwdShare) {
      return { inWorkspace: false, inScope: false, rel: targetPath };
    }
    const cwdDrive = extractWinDrive(cwd);
    const baseDrive = extractWinDrive(base);
    const targetDrive = extractWinDrive(targetClean);
    if (targetDrive !== null && targetDrive !== baseDrive && targetDrive !== cwdDrive) {
      return { inWorkspace: false, inScope: false, rel: targetPath };
    }
    allowedWinDrives = [baseDrive, ...(targetDrive === cwdDrive ? [cwdDrive] : [])].filter((d): d is string => d !== null);
    allowedWinShares = [baseShare, ...(targetShare === cwdShare ? [cwdShare] : [])].filter((s): s is string => s !== null && s !== "\\\\__invalid_unc__");
  }
  const useWin = process.platform === "win32" || Boolean(win32 && (isWinStyledPath(base) || isWinStyledPath(targetClean)));
  const pMod = useWin ? path.win32 : path;
  const walkOpts: CheckTargetDeps = {
    ...opts,
    win32,
    confineDrive: true,
    confineShare: true,
    allowedWinDrives,
    allowedWinShares,
  };
  const physFollow = walkPhysicalPath(base, targetClean, true, walkOpts);
  const physNoFollow = walkPhysicalPath(base, targetClean, false, walkOpts);
  const lexFollow = walkPhysicalPath(base, pMod.resolve(base, targetClean), true, walkOpts);
  if (!physFollow || !physNoFollow || !lexFollow) {
    return { inWorkspace: false, inScope: false, rel: "unknown_target" };
  }
  const evalCand = (candidate: string): { inWorkspace: boolean; inScope: boolean; rel: string } => {
    const relRaw = relativeIfSameOrUnder(candidate, base, opts);
    if (relRaw === null) {
      const failRel = pMod.isAbsolute(targetPath) || targetPath.startsWith("../") || (useWin && targetPath.startsWith("..\\")) ? targetPath : candidate;
      return { inWorkspace: false, inScope: false, rel: failRel };
    }
    const rel = relRaw.split(pMod.sep).join("/");
    if (scope === undefined) return { inWorkspace: true, inScope: true, rel: rel || "." };
    if (scope.length === 0) return { inWorkspace: true, inScope: false, rel: rel || "." };
    if (!rel) return { inWorkspace: true, inScope: scope.includes("**"), rel: "." };
    return { inWorkspace: true, inScope: scope.some(p => compileScopePattern(p).test(rel)), rel };
  };
  const results = [evalCand(physFollow), evalCand(physNoFollow), evalCand(lexFollow)];
  const outWs = results.find(r => !r.inWorkspace);
  if (outWs) return outWs;
  const outScope = results.find(r => !r.inScope);
  if (outScope) return outScope;
  return results[0]!;
}

export function validateStepWorkdir(
  cwd: string,
  opts: { home?: string; requireExists?: boolean; allowedScratchRoot?: string; scratchDir?: string; allowedRoots?: readonly string[]; deps?: CheckTargetDeps } = {},
): string {
  const deps = opts.deps;
  const win32 = deps?.win32 ?? (process.platform === "win32");
  const pMod = win32 ? path.win32 : path;
  if (typeof cwd !== "string" || !cwd.trim() || !pMod.isAbsolute(cwd)) throw new Error("workdir_must_be_absolute");
  const canonical = canonicalizePath(cwd, opts.requireExists ?? true, deps);
  if (canonical === pMod.parse(canonical).root) throw new Error("workdir_root_forbidden");
  const scratchRoot = opts.allowedScratchRoot ? canonicalizePath(opts.allowedScratchRoot, false, deps) : null;
  if (scratchRoot && relativeIfSameOrUnder(canonical, scratchRoot, deps) !== null) {
    const exactScratch = opts.scratchDir ? canonicalizePath(opts.scratchDir, false, deps) : null;
    const relScratch = exactScratch ? relativeIfSameOrUnder(exactScratch, scratchRoot, deps) : null;
    if (exactScratch && relScratch !== null && relScratch !== "" && relativeIfSameOrUnder(canonical, exactScratch, deps) === "") {
      return canonical;
    }
    throw new Error("workdir_scratch_forbidden");
  }
  const realHome = canonicalizePath(opts.home ?? os.homedir(), false, deps);
  const relHome = relativeIfSameOrUnder(canonical, realHome, deps);
  if (relHome === "") throw new Error("workdir_home_root_forbidden");
  for (const sub of FORBIDDEN_HOME_SUBDIRS) {
    if (isSameOrUnderBlockedPrefix(canonical, pMod.join(realHome, sub), deps)) throw new Error("workdir_sensitive_forbidden");
    if (relHome !== null) {
      const nr = (win32 ? relHome.toLowerCase() : normPathCmp(relHome)).split(/[\\/]/).join("/");
      const ns = (win32 ? sub.toLowerCase() : normPathCmp(sub)).split(/[\\/]/).join("/");
      if (nr === ns || nr.startsWith(`${ns}/`)) throw new Error("workdir_sensitive_forbidden");
    }
  }
  if (relHome !== null) {
    const first = (win32 ? relHome.toLowerCase() : normPathCmp(relHome)).split(/[\\/]/)[0] ?? "";
    if (first.startsWith(".nexting") || first.startsWith(".cursor") || first.startsWith(".claude") || first.startsWith(".codex") || first.startsWith(".kimi")) {
      throw new Error("workdir_sensitive_forbidden");
    }
  }
  if (opts.allowedRoots?.length) {
    for (const allowed of opts.allowedRoots) {
      if (typeof allowed !== "string" || !allowed.trim() || !pMod.isAbsolute(allowed)) continue;
      const ca = canonicalizePath(allowed, false, deps);
      if (ca === pMod.parse(ca).root) continue;
      if (FORBIDDEN_SYS_PREFIXES.some(sys => relativeIfSameOrUnder(ca, sys, deps) === "" || (win32 ? ca.toLowerCase() === sys.toLowerCase() : normPathCmp(ca) === normPathCmp(sys)))) continue;
      if (relativeIfSameOrUnder(canonical, ca, deps) !== null) return canonical;
    }
  }
  for (const sys of FORBIDDEN_SYS_PREFIXES) if (isSameOrUnderBlockedPrefix(canonical, sys, deps)) throw new Error("workdir_system_forbidden");
  return canonical;
}

export function toEpochMs(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? Math.round(value) : value > 1e9 ? Math.round(value * 1000) : null;
  if (typeof value === "string" && value.trim()) {
    const num = Number(value), parsed = Number.isFinite(num) ? null : Date.parse(value);
    return Number.isFinite(num) ? toEpochMs(num) : Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function shortText(value: string, max = 140): string {
  const clean = value.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function classifyStepFailure(raw: unknown): Exclude<StepRunResult, { kind: "done" }> {
  const text = shortText(String(raw || "error"), 300) || "error", match = text.match(/\|(\d{10,13})/);
  if (LIMIT_RE.test(text)) return { kind: "limit", text, until: match ? toEpochMs(Number(match[1])) : null };
  if (AUTH_DOWN_RE.test(text)) return { kind: "down", text };
  if (FLAKY_RE.test(text)) return { kind: "flaky", text };
  return DOWN_RE.test(text) ? { kind: "down", text } : { kind: "error", text };
}

const TARGET_PATH_KEYS = [
  "file_path", "filePath", "filepath", "file", "notebook_path", "notebookPath", "path",
  "target_file", "targetFile", "target_path", "targetPath", "targetfile", "targetpath",
  "new_path", "old_path", "newPath", "oldPath", "newpath", "oldpath", "move_path", "movePath",
  "destination", "dest", "to", "from", "source", "uri",
] as const;
const PATCH_TEXT_KEYS = ["patch", "diff", "rawPatch", "unified_diff", "unifiedDiff"] as const;
const TARGET_LIST_KEYS = ["files", "paths", "edits", "changes", "locations", "operations"] as const;

export function convertExplicitFileUri(rawUri: string, win32 = process.platform === "win32"): string {
  try {
    return (fileURLToPath as (u: string, opts?: { windows?: boolean }) => string)(rawUri, { windows: win32 });
  } catch {
    return "\0invalid_file_url";
  }
}

export function normalizeFileUriOrPath(raw: string, win32 = process.platform === "win32"): string {
  if (raw.length === 0) return "";
  if (win32 ? /^file:/i.test(raw) : /^file:\/\//i.test(raw)) {
    return convertExplicitFileUri(raw, win32);
  }
  return raw;
}

function cleanCandidatePath(raw: string, win32 = process.platform === "win32"): string {
  return normalizeFileUriOrPath(raw, win32);
}

function extractPathsFromPatchText(patchText: string, out: Set<string>, win32 = process.platform === "win32"): void {
  for (const rawLine of patchText.split(/\r?\n/)) {
    const codexHdr = rawLine.match(/^\*\*\*\s+(?:Update File|Add File|Delete File|Move to): (.+)$/);
    if (codexHdr?.[1]) {
      const p = cleanCandidatePath(codexHdr[1], win32);
      if (p) out.add(p);
      continue;
    }
    const diffHdr = rawLine.match(/^(?:\+\+\+ b\/|--- a\/)(.+)$/);
    if (diffHdr?.[1] && diffHdr[1] !== "/dev/null" && diffHdr[1] !== "dev/null") {
      const p = cleanCandidatePath(diffHdr[1].split("\t")[0] ?? "", win32);
      if (p) out.add(p);
    }
  }
}

export function extractToolTargetPaths(detail: unknown, win32 = process.platform === "win32"): string[] {
  const found = new Set<string>();
  const visit = (val: unknown, depth: number) => {
    if (depth > 12 || val === null || val === undefined) return;
    if (typeof val === "string") {
      if (val.length === 0) return;
      const trimmed = val.trim();
      if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try { visit(JSON.parse(trimmed), depth + 1); return; } catch { /* plain text */ }
      }
      if (val.includes("*** ") || val.includes("+++ b/") || val.includes("--- a/")) {
        const before = found.size;
        extractPathsFromPatchText(val, found, win32);
        if (found.size > before) return;
      }
      if (!val.includes("\n") && !val.includes("\r")) {
        const cleaned = cleanCandidatePath(val, win32);
        if (cleaned) found.add(cleaned);
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item, depth + 1);
      return;
    }
    if (typeof val === "object") {
      const obj = val as Record<string, unknown>;
      for (const key of TARGET_PATH_KEYS) {
        if (typeof obj[key] === "string") {
          const cleaned = cleanCandidatePath(obj[key] as string, win32);
          if (cleaned) found.add(cleaned);
        }
      }
      for (const key of PATCH_TEXT_KEYS) {
        if (typeof obj[key] === "string") extractPathsFromPatchText(obj[key] as string, found, win32);
      }
      for (const key of TARGET_LIST_KEYS) {
        if (Array.isArray(obj[key])) {
          for (const item of obj[key] as unknown[]) visit(item, depth + 1);
        }
      }
    }
  };
  visit(detail, 0);
  return [...found];
}

export function humanTool(name: unknown, detail?: unknown): string | null {
  let input: unknown = detail;
  if (typeof input === "string" && input.trim().startsWith("{")) { try { input = JSON.parse(input); } catch { /* plain */ } }
  const obj = input && typeof input === "object" ? (input as Record<string, unknown>) : null;
  const targets = extractToolTargetPaths(input);
  const rawPath = targets[0] ?? (typeof input === "string" ? input : String(obj?.file_path ?? obj?.filePath ?? obj?.notebook_path ?? obj?.notebookPath ?? obj?.path ?? obj?.target_file ?? ""));
  const cmd = typeof input === "string" ? input : String(obj?.command ?? obj?.cmd ?? "");
  const base = rawPath.split(/[\\/]/).filter(Boolean).pop() ?? "", lower = String(name ?? "").toLowerCase();
  if (/skill|todo|think|plan/.test(lower)) return null;
  if (/bash|shell|terminal|exec|command|run/.test(lower) || (!lower && cmd)) return /test|pytest|unittest|jest|vitest|node --test/.test(cmd) ? "在跑测试" : "在运行命令";
  if (/write|edit|notebookedit|replace|patch|create|delete|remove|move|rename/.test(lower)) return base ? `在改 ${base}` : "在改文件";
  if (/read|view|open|cat/.test(lower)) return base ? `在看 ${base}` : "在看文件";
  if (/grep|glob|find|list|ls|search/.test(lower)) return /web/.test(lower) ? "在查网页" : "在找文件";
  if (/web|fetch|browse/.test(lower)) return "在查网页";
  return lower ? `在用 ${String(name).slice(0, 20)}` : null;
}

export function engineEnvironment(engine: SchedulerEngineId, env: NodeJS.ProcessEnv, native = true): NodeJS.ProcessEnv {
  const allowedKeys = new Set(native ? ALLOWED_KEYS_BY_ENGINE[engine] : []);
  // Marks every process the scheduler starts, so a tool running inside one can tell and refuse to dispatch again.
  const baseEnv: NodeJS.ProcessEnv = { NO_COLOR: "1", NEXTING_SCHEDULER_STEP: "1" };
  for (const [key, val] of Object.entries(withoutBridgeTokens(env))) {
    if (val !== undefined && (SAFE_HOST_ENV_KEYS.has(key) || SAFE_HOST_ENV_PREFIX_RE.test(key) || allowedKeys.has(key))) {
      baseEnv[key] = val;
    }
  }
  return baseEnv;
}

export function prepareEngineLaunch(engine: SchedulerEngineId, deps: StepRunnerDeps = {}, cliOverride?: CliEngine): { ok: true; path: string; env: NodeJS.ProcessEnv } | { ok: false; event: StepRunEvent } {
  let resolvedPath: string;
  try {
    resolvedPath = (deps.resolveCliImpl ?? resolveCli)(cliOverride ?? CLI_FOR_ENGINE[engine], deps.cliContext ?? (deps.env ? { env: deps.env } : undefined)).path;
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    return { ok: false, event: { kind: "down", text: !msg || msg === "cli_not_found" || msg === "cli_path_missing" ? "cli_not_found" : msg } };
  }
  const rawEnv = deps.env ?? process.env;
  const baseEnv = engineEnvironment(engine, rawEnv, !deps.managedByok);
  const managed = deps.managedByok?.env;
  if (engine === "codex" && !managed) {
    const stateDir = rawEnv.NEXTING_SELF_HOSTED_STATE_DIR || (deps.allowedScratchRoot ? path.dirname(deps.allowedScratchRoot) : "");
    if (stateDir) {
      try {
        const codexHome = rawEnv.NEXTING_CODEX_HOME || path.join(stateDir, "codex-home");
        baseEnv.CODEX_HOME = resolveBridgeCodexHome({
          ...(baseEnv.HOME ? { home: baseEnv.HOME } : {}),
          env: {
            ...baseEnv,
            NEXTING_SELF_HOSTED_STATE_DIR: stateDir,
            NEXTING_CODEX_HOME: codexHome,
          },
        });
      } catch (err) {
        const msg = err instanceof Error && err.message === "selfhost_codex_config_unavailable"
          ? err.message
          : "selfhost_codex_config_unavailable";
        return { ok: false, event: { kind: "down", text: msg } };
      }
    }
  }
  const egressEngine = EGRESS_FOR_ENGINE[engine];
  if (!egressEngine) {
    return { ok: true, path: resolvedPath, env: { ...baseEnv, ...managed } };
  }
  const egress = (deps.probeEgressImpl ?? probeEngineEgress)(egressEngine, deps.egressPolicy?.[egressEngine] ?? {}, deps.egressDeps);
  if (!egress.ok) return { ok: false, event: { kind: "down", text: egressUnknownReason(egress.engine, egress.evidence, egress.reason) } };
  return { ok: true, path: resolvedPath, env: { ...applyEngineEgress(baseEnv as Record<string, string | undefined>, egress), ...managed } };
}

export function spawnPortableChild(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, deps: StepRunnerDeps = {}): { child: ChildProcess; detachedGroup: boolean } {
  const spawnFn = deps.spawnImpl ?? spawn;
  const detachedGroup = !deps.spawnImpl && process.platform !== "win32";
  if (!deps.spawnImpl && process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const inv = cliInvocation(bin, args, { env });
    return { child: spawnFn(inv.command, inv.args, { cwd, env: inv.env ?? env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true }), detachedGroup: false };
  }
  return { child: spawnFn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], shell: false, windowsHide: true, ...(detachedGroup ? { detached: true } : {}) }), detachedGroup };
}

const windowsTreeKills = new WeakMap<ChildProcess, Promise<WindowsTaskkillOutcome>>();

export function terminateChildTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  detachedGroup: boolean,
  realWindowsTree = false,
  spawnTaskkill: typeof spawn = spawn,
): void {
  if (detachedGroup && typeof child.pid === "number" && child.pid > 0) {
    try { process.kill(-child.pid, signal); return; } catch { /* fall back to direct child */ }
  }
  if (realWindowsTree && process.platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    if (!windowsTreeKills.has(child)) {
      windowsTreeKills.set(child, awaitWindowsTaskkill(child.pid, spawnTaskkill));
    }
    return;
  }
  try { child.kill(signal); } catch { /* exited */ }
}

export function isProcessGroupAlive(pgid: number): boolean {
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

export type WindowsTaskkillOutcome = "killed" | "not_found" | "failed";

export function awaitWindowsTaskkill(pid: number, spawnTaskkill: typeof spawn = spawn): Promise<WindowsTaskkillOutcome> {
  return new Promise<WindowsTaskkillOutcome>(resolve => {
    let settled = false;
    const done = (outcome: WindowsTaskkillOutcome) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(outcome);
      }
    };
    const timer = setTimeout(() => done("failed"), 1500);
    timer.unref?.();
    try {
      const killer = spawnTaskkill("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      killer.once("close", (code) => {
        if (code === 0) done("killed");
        else if (code === 128) done("not_found");
        else done("failed");
      });
      killer.once("error", () => done("failed"));
    } catch {
      done("failed");
    }
  });
}

export async function waitForProcessGroupExit(
  child: ChildProcess,
  detachedGroup: boolean,
  realWindowsTree = false,
  winOpts?: { spawnTaskkill?: typeof spawn; isAlive?: (pid: number) => boolean; forceWin32?: boolean },
): Promise<void> {
  const pgid = child.pid;
  if (typeof pgid !== "number" || pgid <= 0) return;
  if (detachedGroup) {
    if (!isProcessGroupAlive(pgid)) return;
    terminateChildTree(child, "SIGTERM", detachedGroup, realWindowsTree);
    for (let i = 0; i < 15 && isProcessGroupAlive(pgid); i++) {
      await new Promise<void>(r => { const t = setTimeout(r, 20); t.unref?.(); });
    }
    for (let round = 0; round < 5 && isProcessGroupAlive(pgid); round++) {
      terminateChildTree(child, "SIGKILL", detachedGroup, realWindowsTree);
      for (let i = 0; i < 20 && isProcessGroupAlive(pgid); i++) {
        await new Promise<void>(r => { const t = setTimeout(r, 25); t.unref?.(); });
      }
    }
    if (isProcessGroupAlive(pgid)) throw new Error("process_group_linger");
    return;
  }
  if ((realWindowsTree && process.platform === "win32") || winOpts?.forceWin32) {
    const checkAlive = winOpts?.isAlive ?? isPidAlive;
    const prior = windowsTreeKills.get(child);
    let confirmedKilled = prior ? (await prior) === "killed" : false;
    for (let round = 0; round < 3; round++) {
      if (confirmedKilled && !checkAlive(pgid)) return;
      const res = await awaitWindowsTaskkill(pgid, winOpts?.spawnTaskkill ?? spawn);
      if (res === "killed") confirmedKilled = true;
      if (confirmedKilled && !checkAlive(pgid)) return;
      await new Promise<void>(r => { const t = setTimeout(r, 40); t.unref?.(); });
    }
    throw new Error("process_group_linger");
  }
}

export function serializeTomlInline(val: unknown): string {
  if (typeof val === "string") return JSON.stringify(val);
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "bigint") return val.toString();
  if (typeof val === "number") {
    if (!Number.isFinite(val)) throw new Error("selfhost_codex_config_unavailable");
    return String(val);
  }
  if (Array.isArray(val)) return `[${val.map(item => serializeTomlInline(item)).join(", ")}]`;
  if (val && typeof val === "object") {
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${serializeTomlInline(v)}`);
    return `{ ${entries.join(", ")} }`;
  }
  throw new Error("selfhost_codex_config_unavailable");
}

// The first start in a new Codex home indexes the whole session history before it
// answers; with years of sessions that takes most of a minute. Stopping it earlier
// also leaves the index half-built, and later starts then wait on it and fail.
export const CODEX_CONFIG_READ_TIMEOUT_MS = 180_000;

async function readNativeCodexConfigViaAppServer(
  codexBin: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
): Promise<unknown> {
  if (signal.aborted) throw new Error("cancelled");
  const { child, detachedGroup } = spawnPortableChild(codexBin, ["app-server"], cwd, env);
  const realWin = process.platform === "win32";
  let buf = "";
  let settled = false;

  return new Promise<unknown>((resolve, reject) => {
    const cleanupAndFinish = (result?: unknown, err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      terminateChildTree(child, "SIGTERM", detachedGroup, realWin);
      if (!realWin) {
        try { child.stdin?.end(); } catch { /* ignore */ }
      }
      void waitForProcessGroupExit(child, detachedGroup, realWin).then(
        () => {
          try { child.stdin?.end(); } catch { /* ignore */ }
          child.stdout?.destroy();
          child.stderr?.destroy();
          if (err) reject(err);
          else resolve(result);
        },
        (lingerErr) => {
          try { child.stdin?.end(); } catch { /* ignore */ }
          child.stdout?.destroy();
          child.stderr?.destroy();
          reject(lingerErr instanceof Error ? lingerErr : new Error("process_group_linger"));
        },
      );
    };

    const writeStdinLine = (obj: unknown) => {
      if (settled) return;
      try {
        child.stdin?.write(`${JSON.stringify(obj)}\n`);
      } catch {
        cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable"));
      }
    };

    const onAbort = () => cleanupAndFinish(undefined, new Error("cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable")), CODEX_CONFIG_READ_TIMEOUT_MS);
    timer.unref?.();

    child.stdin?.on("error", () => cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable")));
    child.stdout?.on("error", () => cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable")));
    child.stderr?.on("error", () => {});
    child.stderr?.resume();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      buf += chunk.toString("utf8");
      for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line.startsWith("{")) continue;
        let msg: Record<string, any>;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) { cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable")); return; }
          writeStdinLine({ method: "initialized" });
          writeStdinLine({ id: 2, method: "config/read", params: { cwd, includeLayers: true } });
        } else if (msg.id === 2) {
          if (msg.error || !msg.result) cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable"));
          else cleanupAndFinish(msg.result);
          return;
        }
      }
    });
    child.once("error", () => cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable")));
    child.once("close", () => cleanupAndFinish(undefined, new Error("selfhost_codex_config_unavailable")));

    writeStdinLine({
      id: 1,
      method: "initialize",
      params: {
        clientInfo: { name: "nexting-scheduler", title: "Nexting Scheduler", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      },
    });
  });
}

const DANGEROUS_SHELL_RE = /\b(?:git\s+push|rm\s+-[a-z]*r[a-z]*f|sudo\s+|mkfs|dd\s+if=|shutdown|reboot)\b/i;
const MUTATING_STREAM_TOOL_RE = /(?:write|edit|multiedit|notebookedit|replace|patch|apply_patch|create|delete|remove|move|rename|file_change)/i;
const EXEC_STREAM_TOOL_RE = /^(?:bash|sh|zsh|powershell|pwsh|cmd|shell|terminal|exec|command|command_execution|run|run_terminal_cmd)$/i;
const NON_FILE_MUTATING_RE = /^(?:todo_?write|plan_?write|memory_?write)$/i;
const SAFE_CC_READ_TOOL_RE = /^(?:read|glob|grep|ls|view|search|websearch|webfetch|todo_?read|todo_?write|plan_?write|memory_?write)$/i;
const SAFE_CC_EDIT_TOOL_RE = /^(?:edit|multiedit|write|notebookedit)$/i;

function runCodexAppServerStep(
  normalized: StepRunOptions & { engine: "codex" },
  launch: { path: string; env: NodeJS.ProcessEnv },
  onEvent: (event: StepRunEvent) => void,
  deps: StepRunnerDeps,
): StepRunHandle {
  const cwd = normalized.cwd;
  const emptyScope = normalized.scope !== undefined && normalized.scope.length === 0;
  const effectiveReadOnly = Boolean(normalized.readOnly || emptyScope);
  const restrictedScope = normalized.scope !== undefined && !normalized.scope.includes("**");
  const confined = effectiveReadOnly || restrictedScope || Boolean(deps.managedByok);
  // A step that may change named files runs inside Codex's own workspace sandbox: the project folder is
  // writable, everything else is read-only and the network is off. Current Codex edits files through its
  // command tool, so a step with no commands at all cannot write. Which files changed is checked against
  // the agreed scope after the step. A step with a managed key keeps the stricter rule: no commands, so a
  // command can never read that key.
  const sandboxedWrites = !effectiveReadOnly && restrictedScope && !deps.managedByok;
  const noCommands = confined && !sandboxedWrites;
  const realWin = !deps.spawnImpl && process.platform === "win32";
  const preflightAbort = new AbortController();
  const { child, detachedGroup } = spawnPortableChild(launch.path, ["app-server", ...(deps.managedByok?.codexCliConfig ?? [])], cwd, launch.env, deps);

  let buf = "", stderr = "", lastText = "", streamedText = "", stopped = false, shuttingDown = false, scopeViolated = false;
  let acceptedTurnId: string | undefined;
  let turnStarted = false;
  const countedRequests = new Set<string>();
  let hasCumulativeUsage = false;
  let incomplete = false;
  function cumulativeUsage(reading: Usage | null | undefined) {
    const previous = usage;
    if (!reading || (previous && (["input","output","cacheRead","cacheWrite"] as const)
        .some(key => reading[key] < previous[key]))) {
      incomplete = true;
      return;
    }
    hasCumulativeUsage = true;
    usage = reading;
  }
  let final: StepRunEvent | null = null, usage: Usage | null = null, nativeSessionId: string | null = null;
  let forceTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  const fileChangeByItemId = new Map<string, unknown>();

  const clearTimers = () => {
    if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
  };

  const writeRpc = (obj: unknown) => {
    if (shuttingDown) return;
    try { child.stdin?.write(`${JSON.stringify(obj)}\n`); } catch { /* handled via close/error */ }
  };

  const shutdownServer = () => {
    preflightAbort.abort();
    if (shuttingDown) return;
    shuttingDown = true;
    terminateChildTree(child, "SIGTERM", detachedGroup, realWin);
    if (!realWin) {
      try { child.stdin?.end(); } catch { /* ignore */ }
    }
    forceTimer = setTimeout(() => {
      forceTimer = undefined;
      try { child.stdin?.end(); } catch { /* ignore */ }
      terminateChildTree(child, "SIGKILL", detachedGroup, realWin);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 1500);
    forceTimer.unref?.();
    if (Boolean(deps.spawnImpl)) child.once("close", clearTimers);
  };

  const win32Target = (deps.platform ?? process.platform) === "win32";
  const verifyPatchTargets = (detail: unknown): boolean => {
    if (scopeViolated) return false;
    if (effectiveReadOnly) {
      scopeViolated = true;
      final = { kind: "error", text: "scope_violation:**" };
      return false;
    }
    const targets = extractToolTargetPaths(detail, win32Target);
    if (targets.length === 0) {
      scopeViolated = true;
      final = { kind: "error", text: "mutating_tool_missing_path" };
      return false;
    }
    for (const rawPath of targets) {
      const res = checkTargetInScope(cwd, rawPath, normalized.scope, { win32: win32Target });
      if (!res.inWorkspace || !res.inScope) {
        scopeViolated = true;
        const escapedRel = res.rel.replace(/([\\*?[\]])/g, "\\$1");
        final = { kind: "error", text: `scope_violation:${escapedRel}` };
        return false;
      }
    }
    return true;
  };

  const startThreadWithConfig = (rawCfg: unknown) => {
    let override: Record<string, unknown> = {};
    try {
      override = codexMcpAdmissionOverride(rawCfg, { cwd, env: launch.env }, true);
    } catch {
      final = { kind: "down", text: "selfhost_codex_config_unavailable" };
      shutdownServer();
      return;
    }
    writeRpc({
      id: 3,
      method: "thread/start",
      params: {
        cwd,
        ...(normalized.model ? { model: normalized.model } : {}),
        ephemeral: true,
        approvalsReviewer: "user",
        approvalPolicy: confined ? "on-request" : "untrusted",
        sandbox: sandboxedWrites ? "workspace-write" : "read-only",
        config: {
          ...override,
          ...(noCommands ? { features: { shell_tool: false, unified_exec: false } } : {}),
        },
      },
    });
  };

  const handleRpc = (msg: Record<string, any>) => {
    if (scopeViolated || final) return;
    function rejectIdentity() {
      incomplete = true;
      final = { kind: "error" as const, text: "native_turn_mismatch" };
      shutdownServer();
    }
    if (msg.id === 1 && !msg.method) {
      if (msg.error) {
        final = { kind: "down", text: "selfhost_codex_config_unavailable" };
        shutdownServer();
        return;
      }
      writeRpc({ method: "initialized" });
      if (deps.readCodexConfigImpl) {
        void deps.readCodexConfigImpl(cwd, launch.env, preflightAbort.signal).then(
          res => { if (!stopped && !shuttingDown) startThreadWithConfig(res); },
          err => {
            const m = err instanceof Error ? err.message : "";
            final = m.includes("process_group_linger")
              ? { kind: "error", text: "process_group_linger" }
              : { kind: "down", text: "selfhost_codex_config_unavailable" };
            shutdownServer();
          },
        );
      } else {
        writeRpc({ id: 2, method: "config/read", params: { cwd, includeLayers: true } });
      }
      return;
    }
    if (msg.id === 2 && !msg.method) {
      if (msg.error || !msg.result) {
        final = { kind: "down", text: "selfhost_codex_config_unavailable" };
        shutdownServer();
        return;
      }
      startThreadWithConfig(msg.result);
      return;
    }
    if (msg.id === 3 && !msg.method) {
      const threadId = msg.result?.thread?.id;
      if (msg.error || typeof threadId !== "string" || !threadId) {
        final = classifyStepFailure(msg.error?.message ?? "codex_thread_start_failed");
        shutdownServer();
        return;
      }
      if (nativeSessionId) return rejectIdentity();
      nativeSessionId = threadId;
      try { normalized.beforeSend?.(); }
      catch (error) {
        final = { kind: "error", text: String(error) };
        shutdownServer();
        return;
      }
      writeRpc({
        id: 4,
        method: "turn/start",
        params: {
          threadId,
          input: [{ type: "text", text: normalized.prompt }],
          approvalsReviewer: "user",
          approvalPolicy: confined ? "on-request" : "untrusted",
          sandboxPolicy: sandboxedWrites
            ? { type: "workspaceWrite", networkAccess: false, writableRoots: [] }
            : { type: "readOnly", networkAccess: false },
        },
      });
      return;
    }
    if (msg.id === 4 && !msg.method) {
      if (!nativeSessionId || turnStarted) return rejectIdentity();
      turnStarted = true;
      if (typeof msg.result?.turn?.id === "string") acceptedTurnId = msg.result.turn.id;
      if (msg.error) {
        final = !acceptedTurnId && !usage && !lastText && !streamedText && (msg.error.code === 401 || msg.error.data?.code === "oauth_expired")
          ? { kind: "error", text: "oauth_expired", rejectedBeforeTurn: "oauth_expired" }
          : classifyStepFailure(msg.error?.message ?? "codex_turn_start_failed");
        shutdownServer();
      }
      return;
    }

    // Bind all notification payloads before touching output, quota, tools or file state.
    const identity = msg.params ?? {};
    const turns = [identity.turnId, identity.turn?.id, identity.item?.turnId].filter(id => id != null);
    const needsTurn = /^(?:item\/|(?:thread\/)?tokenUsage\/|turn\/completed|applyPatchApproval|execCommandApproval)/.test(msg.method);
    const controlled = !!(normalized.beforeSend || normalized.admissionPrecondition);
    if ((needsTurn && (!turnStarted || (controlled && (!acceptedTurnId || identity.threadId !== nativeSessionId ||
          !turns.length || (msg.method === "turn/completed" && !["completed", "interrupted", "failed"].includes(identity.turn?.status)))))) ||
        [identity.threadId, identity.item?.threadId, identity.turn?.threadId].some(id => id != null && id !== nativeSessionId) ||
        turns.some(id => !turnStarted || typeof id !== "string" || !id.trim() ||
          (acceptedTurnId ? id !== acceptedTurnId : !!normalized.beforeSend) || id !== turns[0])) return rejectIdentity();
    if (!acceptedTurnId && turns.length) acceptedTurnId = turns[0];

    // Server-initiated pre-execution approval requests
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "item/fileChange/requestApproval" || msg.method === "applyPatchApproval") {
        const p = msg.params ?? {};
        const detail = msg.method === "applyPatchApproval"
          ? { changes: Object.entries(p.fileChanges ?? {}).map(([filePath, chg]: [string, any]) => ({ ...(chg && typeof chg === "object" ? chg : {}), path: filePath })) }
          : (fileChangeByItemId.get(String(p.itemId ?? "")) ?? p);
        const changes = (detail as { changes?: unknown[] }).changes;
        const eligible = verifyPatchTargets(detail) && Array.isArray(changes) && changes.length > 0 &&
          changes.every(value => {
            if (!value || typeof value !== "object") return false;
            const change = value as Record<string, unknown>;
            if (typeof change.path !== "string") return false;
            const kind = typeof change.kind === "object" && change.kind !== null
              ? (change.kind as { type?: string }).type : change.type ?? change.kind;
            return kind === "delete" || [change.diff, change.unified_diff, change.content].some(value => typeof value === "string");
          });
        void (async () => {
          const ok = eligible && await approveTool(deps, preflightAbort.signal, "codex", cwd, "apply_patch", detail);
          if (shuttingDown || stopped) return;
          writeRpc({ id: msg.id, result: { decision: msg.method === "applyPatchApproval"
            ? (ok ? "approved" : "denied") : (ok ? "accept" : "decline") } });
          if (!eligible) shutdownServer();
        })();
        return;
      }
      if (msg.method === "item/commandExecution/requestApproval" || msg.method === "execCommandApproval") {
        const rawCmd = Array.isArray(msg.params?.command) ? msg.params.command.join(" ") : String(msg.params?.command ?? "");
        if (sandboxedWrites && rawCmd.trim() && !DANGEROUS_SHELL_RE.test(rawCmd)) {
          // The command wants out of the workspace sandbox (the network, a path outside the project): refused, the step goes on.
          writeRpc({ id: msg.id, result: { decision: msg.method === "execCommandApproval" ? "denied" : "decline" } });
        } else if (confined || !rawCmd.trim() || DANGEROUS_SHELL_RE.test(rawCmd)) {
          scopeViolated = true;
          final = { kind: "error", text: confined ? "scope_violation:**" : "dangerous_command_rejected" };
          writeRpc({ id: msg.id, result: { decision: msg.method === "execCommandApproval" ? "denied" : "decline" } });
          shutdownServer();
        } else {
          void approveTool(deps, preflightAbort.signal, "codex", cwd, "command", msg.params).then(ok => {
            if (!stopped && !shuttingDown) writeRpc({ id: msg.id, result: { decision: msg.method === "execCommandApproval"
              ? (ok ? "approved" : "denied") : (ok ? "accept" : "decline") } });
          });
        }
        return;
      }
      if (msg.method === "item/permissions/requestApproval") {
        writeRpc({ id: msg.id, result: { permissions: {}, scope: "turn" } });
        return;
      }
      if (msg.method === "mcpServer/elicitation/request") {
        writeRpc({ id: msg.id, result: { action: "decline", content: null, _meta: null } });
        return;
      }
      if (msg.method === "item/tool/requestUserInput") {
        writeRpc({ id: msg.id, result: { answers: {} } });
        return;
      }
      writeRpc({ id: msg.id, error: { code: -32601, message: "unsupported_request" } });
      return;
    }

    // Notifications
    const method = msg.method;
    const params = msg.params ?? {};
    if (method === "item/started" || method === "item/completed") {
      const item = params.item ?? {};
      if ((item.type === "fileChange" || item.type === "file_change") && typeof item.id === "string") {
        fileChangeByItemId.set(item.id, { changes: item.changes ?? [] });
        if (!noCommands && method === "item/started") {
          for (const chg of item.changes ?? []) {
            const label = humanTool("edit", chg?.path ?? chg);
            if (label) onEvent({ kind: "tool", text: label });
          }
        }
      } else if ((item.type === "agentMessage" || item.type === "agent_message") && typeof item.text === "string" && item.text.length) {
        lastText = item.text;
        onEvent({ kind: "text", text: shortText(deps.managedByok?.redact(item.text) ?? item.text) });
      } else if ((item.type === "commandExecution" || item.type === "command_execution") && method === "item/started") {
        if (noCommands) {
          scopeViolated = true;
          final = { kind: "error", text: "scope_violation:**" };
          shutdownServer();
          return;
        }
        const label = humanTool("bash", item.command);
        if (label) onEvent({ kind: "tool", text: label });
      }
    } else if (method === "item/fileChange/patchUpdated" && typeof params.itemId === "string") {
      fileChangeByItemId.set(params.itemId, { changes: params.changes ?? [] });
    } else if (method === "item/agentMessage/delta" && typeof params.delta === "string") {
      streamedText += params.delta;
      lastText = streamedText;
      if (params.delta.trim()) onEvent({ kind: "text", text: shortText(deps.managedByok?.redact(streamedText) ?? streamedText) });
    } else if ((method === "thread/tokenUsage/updated" || method === "tokenUsage/updated" || method === "turn/completed") &&
        (!nativeSessionId || (params.threadId != null && params.threadId !== nativeSessionId) ||
         (params.turnId != null && params.turn?.id != null && params.turnId !== params.turn.id) ||
         [params.turnId, params.turn?.id].some(id => id != null && id !== acceptedTurnId && (acceptedTurnId || method !== "turn/completed")))) {
      incomplete = true;
      return;
    } else if (method === "thread/tokenUsage/updated" || method === "tokenUsage/updated") {
      // `total` is the thread's cumulative usage (one fresh thread per step); `last` is only the latest model request.
      const counters = params.tokenUsage ?? params.usage ?? params;
      const total = counters.total ?? counters.total_token_usage;
      const last = counters.last ?? counters.last_token_usage;
      const cumulative = total && readUsage("codex", total);
      if (last && !cumulative) {
        incomplete = true;
        const reading = readUsage("codex", last);
        const id = params.requestId ?? params.request_id ?? last.request_id ?? last.requestId ?? params.turnId ?? acceptedTurnId;
        if (!hasCumulativeUsage && reading && id && !countedRequests.has(id)) {
          countedRequests.add(id);
          const prior: Usage = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
          usage = { input: prior.input + reading.input, output: prior.output + reading.output,
            cacheRead: prior.cacheRead + reading.cacheRead, cacheWrite: prior.cacheWrite + reading.cacheWrite };
        }
      } else {
        const reading = cumulative ?? readUsage("codex", counters);
        cumulativeUsage(reading);
      }
    } else if (method === "turn/completed") {
      const turn = params.turn ?? {};
      const u = turn.usage ?? params.usage;
      const total = u?.total ?? u?.total_token_usage ?? u;
      const terminal = total && readUsage("codex", total);
      if (terminal && turn.status === "completed" && nativeSessionId && params.threadId === nativeSessionId &&
          acceptedTurnId && turn.id === acceptedTurnId)
        normalized.onNativeUsage?.(nativeSessionId, acceptedTurnId, terminal);
      if (u && typeof u === "object") {
        const reading = readUsage("codex", u);
        cumulativeUsage(reading);
      }
      if (!final) {
        if (normalized.beforeSend && ((params.threadId && params.threadId !== nativeSessionId) ||
            (acceptedTurnId && turn.id && turn.id !== acceptedTurnId))) {
          final = { kind: "error", text: "native_turn_mismatch" };
        } else if (turn.status === "failed" || params.error) {
          final = classifyStepFailure(turn.error?.message ?? params.error?.message ?? "error");
        } else if (turn.status === "interrupted" || stopped) {
          final = { kind: "error", text: "cancelled" };
        } else {
          final = { kind: "done", text: lastText, usage, costUsd: null, ...(normalized.beforeSend && (turn.id || acceptedTurnId) ? { nativeTurnId: turn.id ?? acceptedTurnId } : {}), ...(nativeSessionId ? { nativeSessionId } : {}) };
        }
      }
      shutdownServer();
    } else if (method === "error" && params.willRetry !== true) {
      if (!final) final = classifyStepFailure(params.error?.message ?? params.message ?? "error");
      shutdownServer();
    }
  };

  const drainLines = (flush = false) => {
    for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (line.startsWith("{")) { try { handleRpc(JSON.parse(line)); } catch { /* ignore */ } }
    }
    if (flush && buf.trim().startsWith("{")) {
      try { handleRpc(JSON.parse(buf.trim())); } catch { /* ignore */ }
      buf = "";
    }
  };

  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  child.stdout?.on("data", chunk => { buf += String(chunk); drainLines(); });
  child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4000); });

  const done = new Promise<StepRunEvent>(resolve => {
    let settled = false;
    const finish = (event: StepRunEvent) => {
      if (settled) return;
      settled = true;
      if (event.kind !== "text" && event.kind !== "tool" && event.kind !== "usage_started" && event.kind !== "quota") {
        if (usage) event = { ...event, usage };
        if (incomplete || (normalized.beforeSend && !usage && !event.rejectedBeforeTurn)) event = { ...event, usageIncomplete: true };
        if (normalized.beforeSend && nativeSessionId) event = { ...event, nativeSessionId };
      }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      if (detachedGroup || realWin) {
        void waitForProcessGroupExit(child, detachedGroup, realWin).then(
          () => { clearTimers(); try { child.stdin?.end(); } catch {} child.stdout?.destroy(); child.stderr?.destroy(); resolve(event); },
          err => { clearTimers(); try { child.stdin?.end(); } catch {} child.stdout?.destroy(); child.stderr?.destroy(); resolve({ kind: "error", text: err instanceof Error ? err.message : "process_group_linger" }); },
        );
      } else {
        clearTimers();
        resolve(event);
      }
    };
    const onTerminated = (code: number | null) => {
      preflightAbort.abort();
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      drainLines(true);
      if (stopped && !final) return finish({ kind: "error", text: "cancelled" });
      if (final) return finish(final);
      const lastLines = stderr.split("\n").filter(Boolean).slice(-3).join(" ");
      const tail = shortText(deps.managedByok?.redact(lastLines) ?? lastLines, 240);
      finish(classifyStepFailure(tail || `exit_${code ?? "unknown"}`));
    };
    child.once("close", onTerminated);
    child.once("exit", code => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        onTerminated(code);
      }, 30);
      graceTimer.unref?.();
    });
    child.on("error", error => finish(classifyStepFailure(error.message)));
  });

  writeRpc({
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "nexting-scheduler", title: "Nexting Scheduler", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    },
  });

  return {
    done,
    stop() {
      if (stopped) return;
      stopped = true;
      preflightAbort.abort();
      shutdownServer();
    },
  };
}

/** Claude Code's own sandbox (Seatbelt) keeps a command's writes inside the project on macOS. */
export function ccSandboxSupported(platform: NodeJS.Platform): boolean {
  return platform === "darwin";
}

/** Engines that lack a built-in OS sandbox and can be confined by our outer OS-native command sandbox. */
export const OS_SANDBOX_WRAPPED_ENGINES: readonly SchedulerEngineId[] = [
  "pi", "cursor", "grok", "opencode", "kimi", "hermes", "openclaw", "dsh", "antigravity",
];

export function engineHasBuiltinSandbox(engine: SchedulerEngineId, platform: NodeJS.Platform = process.platform): boolean {
  if (engine === "codex") return true;
  if (engine === "cc") return ccSandboxSupported(platform);
  return false;
}

export function resolveStepOsSandbox(deps: StepRunnerDeps = {}): OsSandboxCapability | null {
  if (deps.osSandbox === false) return null;
  if (typeof deps.osSandbox === "function") return deps.osSandbox();
  if (deps.osSandbox) return deps.osSandbox;
  // Do not auto-wrap mocked spawnImpl unit tests unless osSandbox is explicitly provided.
  if (deps.spawnImpl) return null;
  return detectOsSandbox({ platform: deps.platform, env: deps.env });
}

export function resolveSandboxedCommandEngines(
  capability: OsSandboxCapability | null | undefined,
  platform: NodeJS.Platform = process.platform,
): readonly SchedulerEngineId[] {
  const builtin: SchedulerEngineId[] = platform === "darwin" ? ["codex", "cc"] : ["codex"];
  if (!capability?.available || !capability.enforcesFilesystemWrite) {
    return builtin;
  }
  const combined = new Set<SchedulerEngineId>([...builtin, "cc", ...OS_SANDBOX_WRAPPED_ENGINES]);
  return [...combined];
}

/**
 * Defense-in-depth command filter for OS sandbox backends where kernel read-deny is unavailable
 * (Linux Landlock, Windows Tier 2 Restricted Token) while outer CLI networkAccess is true.
 */
export const SENSITIVE_CRED_CMD_RE =
  /(?:~[\\/]|[$%]HOME[\\/]|%USERPROFILE%[\\/]|[$]USERPROFILE[\\/]|\/(?:Users|home)\/[^/\s]+\/|\\Users\\[^\\\s]+\\)?(?:\.(?:ssh|aws|gnupg|kube|netrc|npmrc|pypirc|docker[\\/]config\.json)\b)|\b(?:id_rsa|id_ed25519|id_ecdsa|known_hosts|authorized_keys|aws_secret_access_key|credentials\.json)\b|(?:^|[\s/\\'"=])(?:\.aws[\\/])?credentials\b/i;

/** Tool allowlist for Pi CLI runs: grants bash under restricted scope when kernel OS sandbox confines writes. */
export function piAllowedTools(opts: { readOnly: boolean; restrictedScope: boolean; osSandboxed: boolean }): string {
  if (opts.readOnly) return "read,grep,find,ls";
  if (opts.restrictedScope && !opts.osSandboxed) return "read,grep,find,ls,edit,write";
  return "read,grep,find,ls,edit,write,bash";
}

export type EngineStateWritablePlan = {
  dirs: string[];
  explicitOverrideDirs: string[];
};

const POSIX_FORBIDDEN_STATE_ROOTS = new Set(["/", "/home", "/users", "/tmp", "/var", "/etc", "/usr", "/bin", "/sbin", "/opt"]);

/**
 * Resolves narrow per-engine state/session/cache directories that an outer-sandboxed CLI needs writable access to,
 * honoring engine env overrides while NEVER allowing user home root or OS system roots.
 */
export function resolveEngineStateWritableDirs(
  engine: SchedulerEngineId,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): EngineStateWritablePlan {
  const win32 = platform === "win32";
  const pathApi = win32 ? path.win32 : path.posix;
  const homeRaw = (win32 ? env.USERPROFILE ?? env.HOME : env.HOME) || (() => { try { return os.homedir(); } catch { return ""; } })();
  const home = homeRaw ? pathApi.resolve(homeRaw) : "";
  const expand = (val: string): string => {
    const trimmed = val.trim();
    if (!home) return trimmed;
    if (trimmed === "~") return home;
    if (/^~[/\\]/.test(trimmed)) return pathApi.join(home, trimmed.slice(2));
    return trimmed;
  };
  const resolveDir = (val: string): string => pathApi.resolve(cwd, expand(val));
  const normalizeCmp = (p: string) => (win32 ? p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase() : (p.length > 1 ? p.replace(/\/+$/, "") : p));

  const homeCmp = home ? normalizeCmp(home) : "";
  const dirs: string[] = [];
  const explicitOverrideDirs: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | null | undefined, explicitOverride = false) => {
    if (!candidate || !candidate.trim()) return;
    const resolved = pathApi.resolve(candidate);
    const cmp = normalizeCmp(resolved);
    if (!cmp || (homeCmp && cmp === homeCmp)) return;
    if (win32) {
      if (isForbiddenWindowsAclTarget(resolved, env)) return;
    } else if (POSIX_FORBIDDEN_STATE_ROOTS.has(cmp.toLowerCase())) {
      return;
    }
    if (!seen.has(cmp)) {
      seen.add(cmp);
      dirs.push(resolved);
    }
    if (explicitOverride && !explicitOverrideDirs.includes(resolved)) {
      explicitOverrideDirs.push(resolved);
    }
  };

  switch (engine) {
    case "cc": {
      if (env.CLAUDE_CONFIG_DIR?.trim()) add(resolveDir(env.CLAUDE_CONFIG_DIR), true);
      else if (home) add(pathApi.join(home, ".claude"));
      break;
    }
    case "pi": {
      const piAgentExplicit = Boolean(env.PI_CODING_AGENT_DIR?.trim());
      const piAgentDir = piAgentExplicit ? resolveDir(env.PI_CODING_AGENT_DIR!) : (home ? pathApi.join(home, ".pi", "agent") : "");
      if (piAgentDir) add(piAgentDir, piAgentExplicit);
      if (env.PI_CODING_AGENT_SESSION_DIR?.trim()) {
        add(resolveDir(env.PI_CODING_AGENT_SESSION_DIR), true);
      } else if (piAgentDir) {
        add(pathApi.join(piAgentDir, "sessions"), piAgentExplicit);
      }
      break;
    }
    case "opencode": {
      const xdgDataExplicit = Boolean(env.XDG_DATA_HOME?.trim());
      const xdgStateExplicit = Boolean(env.XDG_STATE_HOME?.trim());
      const xdgCacheExplicit = Boolean(env.XDG_CACHE_HOME?.trim());
      if (xdgDataExplicit || home) {
        const base = xdgDataExplicit ? resolveDir(env.XDG_DATA_HOME!) : pathApi.join(home, ".local", "share");
        add(pathApi.join(base, "opencode"), xdgDataExplicit);
      }
      if (xdgStateExplicit || home) {
        const base = xdgStateExplicit ? resolveDir(env.XDG_STATE_HOME!) : pathApi.join(home, ".local", "state");
        add(pathApi.join(base, "opencode"), xdgStateExplicit);
      }
      if (xdgCacheExplicit || home) {
        const base = xdgCacheExplicit ? resolveDir(env.XDG_CACHE_HOME!) : pathApi.join(home, ".cache");
        add(pathApi.join(base, "opencode"), xdgCacheExplicit);
      }
      break;
    }
    case "kimi": {
      if (env.KIMI_CODE_HOME?.trim()) add(resolveDir(env.KIMI_CODE_HOME), true);
      else if (home) add(pathApi.join(home, ".kimi-code"));
      break;
    }
    case "dsh": {
      if (env.DSH_HOME?.trim()) add(resolveDir(env.DSH_HOME), true);
      else if (home) add(pathApi.join(home, ".dsh"));
      break;
    }
    case "cursor": {
      if (home) {
        add(pathApi.join(home, ".cursor"));
        add(pathApi.join(home, ".config", "cursor"));
      }
      break;
    }
    case "grok": {
      if (env.GROK_HOME?.trim()) add(resolveDir(env.GROK_HOME), true);
      else if (home) add(pathApi.join(home, ".grok"));
      break;
    }
    case "hermes": {
      if (home) add(pathApi.join(home, ".hermes"));
      break;
    }
    case "openclaw": {
      if (home) add(pathApi.join(home, ".openclaw"));
      break;
    }
    case "antigravity": {
      if (home) {
        add(pathApi.join(home, ".gemini", "antigravity"));
        add(pathApi.join(home, ".antigravity"));
      }
      break;
    }
    case "codex":
      break;
  }
  return { dirs, explicitOverrideDirs };
}

export type OsSandboxedSpawnPlan = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  osSandboxed: boolean;
  capability: OsSandboxCapability | null;
  cleanup?: () => Promise<void> | void;
};

export function prepareOsSandboxedSpawn(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: {
    engine: SchedulerEngineId;
    effectiveReadOnly: boolean;
    restrictedScope: boolean;
    extraWritableDirs?: readonly string[];
  },
  deps: StepRunnerDeps = {},
): OsSandboxedSpawnPlan {
  const platform = deps.platform ?? process.platform;
  const shouldWrap =
    !opts.effectiveReadOnly &&
    opts.restrictedScope &&
    !deps.managedByok &&
    !engineHasBuiltinSandbox(opts.engine, platform);
  if (!shouldWrap) {
    return { command: bin, args: [...args], env, osSandboxed: false, capability: null };
  }
  const capability = resolveStepOsSandbox(deps);
  if (!capability?.available || !capability.enforcesFilesystemWrite) {
    return { command: bin, args: [...args], env, osSandboxed: false, capability };
  }

  const engineState = resolveEngineStateWritableDirs(opts.engine, cwd, env, platform);
  const explicitSet = new Set(engineState.explicitOverrideDirs);
  const win32 = platform === "win32";
  const pathApi = win32 ? path.win32 : path.posix;
  const homeCmp = ((win32 ? env.USERPROFILE ?? env.HOME : env.HOME) || "").replace(/[\\/]+$/, "").toLowerCase();

  // In real (non-mocked) runs, create a missing leaf state dir ONLY when its immediate parent already exists
  // AND either it came from an explicit isolated env override or the parent is an existing engine subdir (not ~).
  if (!deps.spawnImpl && platform === process.platform) {
    for (const dir of engineState.dirs) {
      if (fs.existsSync(dir)) continue;
      const parent = pathApi.dirname(dir);
      const parentCmp = parent.replace(/[\\/]+$/, "").toLowerCase();
      if (!fs.existsSync(parent)) continue;
      if (explicitSet.has(dir) || (homeCmp && parentCmp !== homeCmp)) {
        try { fs.mkdirSync(dir, { recursive: false }); } catch { /* ignore */ }
      }
    }
  }

  const mergedExtraWritable: string[] = [];
  const seenExtra = new Set<string>();
  for (const dir of [...engineState.dirs, ...(opts.extraWritableDirs ?? [])]) {
    if (!dir) continue;
    const key = win32 ? dir.toLowerCase() : dir;
    if (seenExtra.has(key)) continue;
    seenExtra.add(key);
    mergedExtraWritable.push(dir);
  }

  const policy: OsSandboxPolicy = {
    workspaceDir: cwd,
    ...(mergedExtraWritable.length ? { extraWritableDirs: mergedExtraWritable } : {}),
    protectGitMeta: true,
    networkAccess: true,
  };
  const wrapped = deps.wrapOsSandboxImpl
    ? deps.wrapOsSandboxImpl(bin, args, policy)
    : wrapCommandWithOsSandbox(bin, args, policy, { capability, platform, env });
  if (!wrapped.capability.available || !wrapped.capability.enforcesFilesystemWrite) {
    try { void wrapped.cleanup?.(); } catch { /* ignore */ }
    return { command: bin, args: [...args], env, osSandboxed: false, capability: wrapped.capability };
  }
  return {
    command: wrapped.command,
    args: wrapped.args,
    env: wrapped.env ? { ...env, ...wrapped.env } : env,
    osSandboxed: true,
    capability: wrapped.capability,
    ...(wrapped.cleanup ? { cleanup: wrapped.cleanup } : {}),
  };
}

function buildCliArgs(
  o: StepRunOptions & { engine: NativeStreamEngineId },
  codexExtraArgs: string[] = [],
  ccStreamControl = false,
  managedByok = false,
  outerOsSandbox = false,
): { args: string[]; stdinPrompt: boolean; streamJsonInput?: boolean } {
  const m = (flag: string) => (o.model ? [flag, o.model] : []);
  const emptyScope = o.scope !== undefined && o.scope.length === 0;
  const effectiveReadOnly = Boolean(o.readOnly || emptyScope);
  const restrictedScope = managedByok || (o.scope !== undefined && !o.scope.includes("**"));
  if (o.engine === "cc") {
    if (ccStreamControl) {
      const scopedBash = restrictedScope && outerOsSandbox;
      const tools = effectiveReadOnly ? "Read,Glob,Grep" : restrictedScope && !scopedBash ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep,Edit,Write,Bash";
      const perm = ["--permission-mode", effectiveReadOnly ? "plan" : "default", "--permission-prompt-tool", "stdio",
        "--tools", tools, "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
        "--settings", '{"disableAllHooks":true,"permissions":{"ask":["Bash","Edit","Write"],"deny":["Bash(git push:*)","Bash(rm -rf:*)"]}}', ...(restrictedScope && !scopedBash ? ["--disallowedTools", "Bash"] : [])];
      return {
        args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", ...m("--model"), ...perm],
        stdinPrompt: false,
        streamJsonInput: true,
      };
    }
    const perm = ["--permission-mode", "plan", "--tools", "Read,Glob,Grep", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands", "--settings", '{"disableAllHooks":true,"permissions":{"ask":["Bash","Edit","Write"],"deny":["Bash(git push:*)","Bash(rm -rf:*)"]}}'];
    return { args: ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", ...m("--model"), ...perm], stdinPrompt: true };
  }
  if (o.engine === "codex") {
    const disableShell = effectiveReadOnly || restrictedScope ? ["--disable", "shell_tool", "--disable", "unified_exec"] : [];
    return {
      args: [
        "exec",
        "--json",
        "--ephemeral",
        "--skip-git-repo-check",
        ...codexExtraArgs,
        ...disableShell,
        "-C",
        o.cwd,
        "-s",
        effectiveReadOnly ? "read-only" : "workspace-write",
        ...m("-m"),
        "-",
      ],
      stdinPrompt: true,
    };
  }
  if (o.engine === "cursor") return { args: ["-p", "--output-format", "stream-json", "--trust", "--workspace", o.cwd, ...m("--model"), "--mode", "ask", o.prompt], stdinPrompt: false };
  if (o.engine === "pi") {
    const tools = piAllowedTools({ readOnly: effectiveReadOnly, restrictedScope, osSandboxed: outerOsSandbox });
    const piModelArgs = managedByok ? [] : m("--model");
    return {
      args: [
        "--mode", "json",
        "--no-session",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-context-files",
        "--tools", tools,
        ...piModelArgs,
        "-p", o.prompt,
      ],
      stdinPrompt: false,
    };
  }
  return {
    args: [
      "-p",
      o.prompt,
      "--output-format",
      "streaming-json",
      "--no-leader",
      "--no-memory",
      "--cwd",
      o.cwd,
      ...m("-m"),
      "--permission-mode", "plan", "--disallowed-tools", "Bash,Write,Edit,MultiEdit,NotebookEdit",
    ],
    stdinPrompt: false,
  };
}

export function runNativeCliStep(options: StepRunOptions & { engine: NativeStreamEngineId }, onEvent: (event: StepRunEvent) => void, deps: StepRunnerDeps = {}): StepRunHandle {
  let cwd: string;
  try {
    cwd = validateStepWorkdir(options.cwd, {
      requireExists: !deps.spawnImpl,
      allowedScratchRoot: deps.allowedScratchRoot,
      scratchDir: options.scratchDir,
      allowedRoots: deps.allowedRoots,
    });
  }
  catch (err) { return { done: Promise.resolve({ kind: "error", text: err instanceof Error ? err.message : "workdir_invalid" }), stop: () => {} }; }

  const emptyScope = options.scope !== undefined && options.scope.length === 0;
  const effectiveReadOnly = Boolean(options.readOnly || emptyScope);
  const restrictedScope = options.scope !== undefined && !options.scope.includes("**");
  const realWin = !deps.spawnImpl && process.platform === "win32";

  if (options.beforeSend && (options.engine === "cursor" || options.engine === "grok"))
    return { done: Promise.resolve({ kind: "down", text: "native_turn_evidence_unsupported" }), stop() {} };
  if ((options.engine === "cursor" || options.engine === "grok") && (!effectiveReadOnly || realWin)) {
    return { done: Promise.resolve({ kind: "down", text: `${options.engine}_scope_requires_acp` }), stop: () => {} };
  }

  const launch = prepareEngineLaunch(options.engine, deps, options.engine === "pi" ? "pi" : undefined);
  if (!launch.ok) return { done: Promise.resolve(launch.event), stop: () => {} };
  const normalized = { ...options, cwd };

  if (options.engine === "codex" && (options.beforeSend || options.admissionPrecondition || !effectiveReadOnly || realWin)) {
    return runCodexAppServerStep({ ...normalized, engine: "codex" }, launch, onEvent, deps);
  }

  const shouldProbeCodexMcp = options.engine === "codex" && (Boolean(deps.readCodexConfigImpl) || !deps.spawnImpl);
  if (shouldProbeCodexMcp) {
    const preflightAbort = new AbortController();
    let activeHandle: StepRunHandle | null = null;
    let stopRequested = false;
    const done = (async (): Promise<StepRunEvent> => {
      let codexExtraArgs: string[] = [];
      try {
        const readFn = deps.readCodexConfigImpl ?? ((dir: string, env: NodeJS.ProcessEnv, sig: AbortSignal) =>
          readNativeCodexConfigViaAppServer(launch.path, dir, env, sig));
        const rawConfigResult = await readFn(cwd, launch.env, preflightAbort.signal);
        if (stopRequested) return { kind: "error", text: "cancelled" };
        // Validate all config layers (including higher managed layers) first; fail closed on re-enabled private MCPs.
        const override = codexMcpAdmissionOverride(rawConfigResult, { cwd, env: launch.env }, true);
        if (override.mcp_servers) {
          codexExtraArgs = ["-c", `mcp_servers=${serializeTomlInline(override.mcp_servers as Record<string, {enabled: false}>)}`];
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("process_group_linger")) return { kind: "error", text: "process_group_linger" };
        if (stopRequested) return { kind: "error", text: "cancelled" };
        return { kind: "down", text: "selfhost_codex_config_unavailable" };
      }
      if (stopRequested) return { kind: "error", text: "cancelled" };
      activeHandle = launchValidatedNativeCli(normalized, launch, codexExtraArgs, onEvent, deps);
      return activeHandle.done;
    })();
    return {
      done,
      stop() {
        stopRequested = true;
        preflightAbort.abort();
        activeHandle?.stop();
      },
    };
  }

  return launchValidatedNativeCli(normalized, launch, [], onEvent, deps);
}

function launchValidatedNativeCli(
  normalized: StepRunOptions & { engine: NativeStreamEngineId },
  launch: { path: string; env: NodeJS.ProcessEnv },
  codexExtraArgs: string[],
  onEvent: (event: StepRunEvent) => void,
  deps: StepRunnerDeps,
): StepRunHandle {
  const options = normalized;
  const cwd = normalized.cwd;
  const emptyScope = options.scope !== undefined && options.scope.length === 0;
  const effectiveReadOnly = Boolean(options.readOnly || emptyScope);
  const restrictedScope = options.scope !== undefined && !options.scope.includes("**");
  const realWin = !deps.spawnImpl && process.platform === "win32";
  const winStreamKeepAlive = (deps.platform ?? process.platform) === "win32" && (!deps.spawnImpl || deps.platform === "win32");
  const ccStreamControl = options.engine === "cc" && (!effectiveReadOnly || winStreamKeepAlive);
  const effectivePlatform = deps.platform ?? process.platform;
  const ccScopedOwner = options.engine === "cc" && ccStreamControl && !effectiveReadOnly && restrictedScope && !deps.managedByok;
  // Unlike ACP, native Pi has no pre-execution command approval hook.
  // A write-only sandbox cannot protect credentials from commands it launches.
  const piScopedOwner = options.engine === "pi" && !effectiveReadOnly && restrictedScope && !deps.managedByok;
  const outerOsPrecheck = (ccScopedOwner || piScopedOwner) && !engineHasBuiltinSandbox(options.engine, effectivePlatform) ? resolveStepOsSandbox(deps) : null;
  const outerOsIntended = Boolean(outerOsPrecheck?.available && outerOsPrecheck.enforcesFilesystemWrite &&
    (!piScopedOwner || (outerOsPrecheck.enforcesReadDeny && outerOsPrecheck.enforcesGitMetaProtection)));
  let { args, stdinPrompt, streamJsonInput } = buildCliArgs(
    normalized,
    [...codexExtraArgs, ...(deps.managedByok?.codexCliConfig ?? [])],
    ccStreamControl,
    Boolean(deps.managedByok),
    outerOsIntended,
  );
  const sandboxedSpawn = prepareOsSandboxedSpawn(
    launch.path,
    args,
    cwd,
    launch.env,
    { engine: options.engine, effectiveReadOnly, restrictedScope },
    outerOsPrecheck ? { ...deps, osSandbox: outerOsPrecheck } : deps,
  );
  if (piScopedOwner && outerOsIntended && sandboxedSpawn.osSandboxed &&
      (!sandboxedSpawn.capability?.enforcesReadDeny || !sandboxedSpawn.capability.enforcesGitMetaProtection)) {
    // The final wrapper supplied less protection than the probe. Never start this command.
    return { stop: () => {}, done: Promise.resolve().then(async (): Promise<StepRunEvent> => {
      try { await sandboxedSpawn.cleanup?.(); } catch { return { kind: "error", text: "sandbox_cleanup_failed" }; }
      return { kind: "down", text: "pi_sandbox_capability_changed" };
    }) };
  }
  if (outerOsIntended && !sandboxedSpawn.osSandboxed) {
    // Never leave Bash enabled if wrapping did not establish kernel write enforcement.
    ({ args, stdinPrompt, streamJsonInput } = buildCliArgs(
      normalized,
      [...codexExtraArgs, ...(deps.managedByok?.codexCliConfig ?? [])],
      ccStreamControl,
      Boolean(deps.managedByok),
      false,
    ));
    sandboxedSpawn.args = args;
  }
  let sandboxCleaned = false;
  const runSandboxCleanup = (): void => {
    if (sandboxCleaned) return;
    sandboxCleaned = true;
    try { void sandboxedSpawn.cleanup?.(); } catch { /* ignore */ }
  };
  let spawned: { child: ChildProcess; detachedGroup: boolean };
  try {
    normalized.beforeSend?.();
    spawned = spawnPortableChild(sandboxedSpawn.command, sandboxedSpawn.args, cwd, sandboxedSpawn.env, deps);
  } catch (err) {
    runSandboxCleanup();
    normalized.onLaunchFailure?.();
    throw err;
  }
  const { child, detachedGroup } = spawned;
  child.once("error", () => { if (child.pid === undefined) normalized.onLaunchFailure?.(); });

  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});

  if (streamJsonInput) {
    try {
      child.stdin?.write(`${JSON.stringify({ type: "control_request", request_id: "cc-init-1", request: { subtype: "initialize", hooks: {} } })}\n`);
      child.stdin?.write(`${JSON.stringify({ type: "user", message: { role: "user", content: normalized.prompt }, parent_tool_use_id: null })}\n`);
    } catch { /* handled by close/error */ }
  } else {
    try { child.stdin?.end(stdinPrompt ? normalized.prompt : undefined); } catch { /* ignore */ }
  }

  let buf = "", stderr = "", lastText = "", streamed = "", stopped = false, scopeViolated = false;
  let incomplete = false;
  let final: StepRunEvent | null = null, usage: Usage | null = null;
  let piUsage: Usage | null = null, piCostUsd: number | null = null, piError: string | null = null;
  const seenPiModels = new Set<string>();
  // Native session the run used (Claude Code session_id, Codex thread_id); booked with the usage so the ledger can be reconciled.
  let nativeSessionId: string | null = null;
  let nativeTurnId: string | undefined;
  let observedAssistant = false;
  const sessionRef = () => (nativeSessionId ? { nativeSessionId } : {});
  let forceTimer: NodeJS.Timeout | undefined;
  let graceTimer: NodeJS.Timeout | undefined;
  const clearTimers = () => {
    if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
  };
  const approvalLifetime = new AbortController();
  const ccRequestIds = new Set<string>();
  child.once("close", () => approvalLifetime.abort());
  const stopProcessTree = () => {
    approvalLifetime.abort();
    if (stopped) return;
    stopped = true;
    terminateChildTree(child, "SIGTERM", detachedGroup, realWin);
    if (!realWin) {
      try { child.stdin?.end(); } catch { /* ignore */ }
    }
    forceTimer = setTimeout(() => {
      forceTimer = undefined;
      try { child.stdin?.end(); } catch { /* ignore */ }
      terminateChildTree(child, "SIGKILL", detachedGroup, realWin);
      child.stdout?.destroy(); child.stderr?.destroy();
    }, 2500);
    forceTimer.unref?.();
    if (Boolean(deps.spawnImpl)) child.once("close", clearTimers);
  };
  const guardToolScope = (name: unknown, detail?: unknown, deferStop = false): boolean => {
    if (scopeViolated) return false;
    const toolName = String(name ?? "").trim();
    if (EXEC_STREAM_TOOL_RE.test(toolName)) {
      const sandboxed = sandboxedSpawn.osSandboxed && /^bash$/i.test(toolName);
      if (options.scope !== undefined && !options.scope.includes("**") && !sandboxed) {
        scopeViolated = true;
        final = { kind: "error", text: "scope_violation:**" };
        if (!deferStop) stopProcessTree();
        return false;
      }
      return true;
    }
    if (!MUTATING_STREAM_TOOL_RE.test(toolName) || NON_FILE_MUTATING_RE.test(toolName)) return true;
    const win32Guard = (deps.platform ?? process.platform) === "win32";
    const targets = extractToolTargetPaths(detail, win32Guard);
    if (targets.length === 0) {
      if (options.scope !== undefined) {
        scopeViolated = true;
        final = { kind: "error", text: "mutating_tool_missing_path" };
        if (!deferStop) stopProcessTree();
        return false;
      }
      return true;
    }
    for (const rawPath of targets) {
      if (isEngineSessionState(options.engine, rawPath)) continue;
      const res = checkTargetInScope(cwd, rawPath, options.scope, { win32: win32Guard });
      if (!res.inWorkspace || !res.inScope) {
        scopeViolated = true;
        const escapedRel = res.rel.replace(/([\\*?[\]])/g, "\\$1");
        final = { kind: "error", text: `scope_violation:${escapedRel}` };
        if (!deferStop) stopProcessTree();
        return false;
      }
    }
    return true;
  };
  const guardCcControlRequest = (toolNameRaw: unknown, input: unknown): boolean => {
    const toolName = String(toolNameRaw ?? "").trim();
    const win32Cc = (deps.platform ?? process.platform) === "win32";
    if (SAFE_CC_READ_TOOL_RE.test(toolName)) {
      for (const rawPath of extractToolTargetPaths(input, win32Cc)) {
        if (!checkTargetInScope(cwd, rawPath, undefined, { win32: win32Cc }).inWorkspace) {
          scopeViolated = true;
          const res = checkTargetInScope(cwd, rawPath, options.scope, { win32: win32Cc });
          const escapedRel = res.rel.replace(/([\\*?[\]])/g, "\\$1");
          final = { kind: "error", text: `scope_violation:${escapedRel}` };
          return false;
        }
      }
      return true;
    }
    if (effectiveReadOnly || (restrictedScope && !SAFE_CC_EDIT_TOOL_RE.test(toolName) && !(sandboxedSpawn.osSandboxed && toolName === "Bash"))) {
      scopeViolated = true;
      final = { kind: "error", text: "scope_violation:**" };
      return false;
    }
    if (toolName === "Bash") {
      const command = (input as { command?: unknown } | null)?.command;
      if (typeof command !== "string" || !command.trim() || DANGEROUS_SHELL_RE.test(command)) return false;
      if (sandboxedSpawn.osSandboxed && sandboxedSpawn.capability?.enforcesReadDeny !== true && SENSITIVE_CRED_CMD_RE.test(command)) {
        return false;
      }
    } else if (!extractToolTargetPaths(input, win32Cc).length) {
      return false;
    }
    return guardToolScope(toolName, input, true);
  };
  const emitText = (t: unknown) => { if (!scopeViolated && typeof t === "string" && t.length) { lastText = t; onEvent({ kind: "text", text: shortText(deps.managedByok?.redact(t) ?? t) }); } };
  const emitTool = (name: unknown, detail?: unknown) => {
    if (!guardToolScope(name, detail)) return;
    const s = humanTool(name, detail);
    if (s) onEvent({ kind: "tool", text: s });
  };

  let initializedClaude = false;
  const handleRecord = (rec: Record<string, any>) => {
    const controlled = !!(normalized.beforeSend || normalized.admissionPrecondition);
    const zeroTurn = rec.type === "result" && rec.is_error && rec.num_turns === 0 && !nativeSessionId &&
      !observedAssistant && !usage && !lastText && !rec.usage && (rec.error === "authentication_failed" || rec.error === "oauth_expired");
    if (options.engine === "cc" && (rec.session_id != null || (controlled && !zeroTurn &&
        (rec.usage || ["assistant", "user", "result", "usage", "rate_limit_event"].includes(rec.type) ||
          (rec.type === "system" && rec.subtype === "init") ||
          (!initializedClaude && ["control_request", "control_cancel_request"].includes(rec.type)))))) {
      if (typeof rec.session_id !== "string" || !rec.session_id.trim() || (nativeSessionId && rec.session_id !== nativeSessionId)) {
        incomplete = true;
        final = { kind: "error", text: "native_session_mismatch" };
        stopProcessTree();
        return;
      }
      nativeSessionId ??= rec.session_id;
      if (rec.type === "system" && rec.subtype === "init") initializedClaude = true;
    }
    if (final?.kind === "error" && final.text === "native_session_mismatch") return;
    if (rec.usage && typeof rec.usage === "object") {
      const reading = readUsage(options.engine, rec.usage);
      incomplete = !reading;
      if (reading && options.engine === "cc" && nativeSessionId && rec.type === "result" && !rec.is_error && typeof rec.uuid === "string")
        normalized.onNativeUsage?.(nativeSessionId, rec.uuid, reading);
      usage = reading ?? usage;
    }
    if (scopeViolated) return;
    if (options.engine === "cc") {
      if (rec.type === "result" && rec.is_error && rec.num_turns === 0 && !observedAssistant && !usage && !lastText && !rec.usage &&
          (rec.error === "authentication_failed" || rec.error === "oauth_expired")) {
        final = { kind: "error", text: "oauth_expired", rejectedBeforeTurn: "oauth_expired" };
        return;
      }
      if (rec.type === "control_cancel_request") { stopProcessTree(); return; }
      if (rec.type === "control_request") {
        const reqId = typeof rec.request_id === "string" ? rec.request_id : "";
        const req = rec.request && typeof rec.request === "object" ? rec.request : {};
        if (req.subtype === "can_use_tool" && reqId) {
          if (ccRequestIds.has(reqId) || ccRequestIds.size >= 4096) { stopProcessTree(); return; }
          ccRequestIds.add(reqId);
          const eligible = typeof req.tool_name === "string" && /^(Read|Glob|Grep|Edit|Write|NotebookEdit|Bash)$/.test(req.tool_name) && guardCcControlRequest(req.tool_name, req.input);
          const respond = (allowed: boolean) => {
            if (stopped || approvalLifetime.signal.aborted) return;
            try {
              child.stdin?.write(JSON.stringify({ type: "control_response", response: {
                subtype: "success", request_id: reqId, response: allowed
                  ? { behavior: "allow", updatedInput: req.input ?? {} }
                  : { behavior: "deny", message: "not_approved" },
              } }) + "\n");
            } catch { stopProcessTree(); }
            if (!eligible) stopProcessTree();
          };
          const settled = !eligible || /^(Read|Glob|Grep)$/.test(req.tool_name)
            || (ccScopedOwner && sandboxedSpawn.osSandboxed && req.tool_name === "Bash");
          if (settled) respond(eligible);
          else void approveTool(deps, approvalLifetime.signal, "cc", cwd, req.tool_name, req.input).then(respond);
        }
        return;
      }
      if (rec.type === "rate_limit_event") {
        const info = rec.rate_limit_info ?? {}, uw = info.unifiedWindows && typeof info.unifiedWindows === "object" ? info.unifiedWindows : null;
        const pct = (u: unknown) => (typeof u === "number" && Number.isFinite(u) ? (u <= 1 ? u * 100 : u) : null);
        const windows = uw
          ? Object.entries(uw).map(([id, w]: [string, any]) => ({ id, usedPercent: pct(w?.utilization), resetsAt: toEpochMs(w?.resetsAt), rejected: w?.status === "rejected" }))
          : info.rateLimitType ? [{ id: String(info.rateLimitType), usedPercent: pct(info.utilization), resetsAt: toEpochMs(info.resetsAt), rejected: info.status === "rejected" }] : [];
        if (windows.length) onEvent({ kind: "quota", windows });
      } else if (rec.type === "assistant") {
        observedAssistant = true;
        for (const c of rec.message?.content ?? []) { if (scopeViolated) return; if (c.type === "text") emitText(c.text); else if (c.type === "tool_use") emitTool(c.name, c.input); }
      } else if (rec.type === "result") {
        const text = typeof rec.result === "string" ? rec.result : lastText;
        final = rec.is_error ? classifyStepFailure(text || rec.subtype || "error")
          : controlled && rec.subtype !== "success" ? { kind: "error", text: "native_result_not_successful" }
          : { kind: "done", text, usage, costUsd: finiteCost(rec.total_cost_usd), ...(normalized.beforeSend && rec.uuid ? { nativeTurnId: rec.uuid } : {}), ...sessionRef() };
        if (streamJsonInput) {
          if (realWin) terminateChildTree(child, "SIGTERM", detachedGroup, realWin);
          else { try { child.stdin?.end(); } catch { /* ignore */ } }
        }
      }
    } else if (options.engine === "codex") {
      const item = rec.item;
      if (rec.type === "turn.started" || rec.type === "turn.completed") {
        const id = rec.turn_id ?? rec.turn?.id;
        if (typeof id === "string" && id.trim()) nativeTurnId = id;
      }
      if (rec.type === "thread.started" && !nativeSessionId && typeof rec.thread_id === "string" && rec.thread_id) nativeSessionId = rec.thread_id;
      if ((rec.type === "item.completed" || rec.type === "item.updated") && item?.type === "agent_message") {
        emitText(item.text);
      }
      else if (rec.type === "item.started" && item?.type === "command_execution") emitTool("bash", item.command);
      else if ((rec.type === "item.started" || rec.type === "item.completed") && item?.type === "file_change") {
        for (const chg of item.changes ?? []) { if (scopeViolated) return; emitTool("edit", chg?.path ?? chg); }
      }
      else if (rec.type === "turn.completed") {
        final = { kind: "done", text: lastText, usage, costUsd: null, ...(normalized.beforeSend && nativeTurnId ? { nativeTurnId } : {}), ...sessionRef() };
      } else if (rec.type === "turn.failed" || rec.type === "error") final = classifyStepFailure(rec.error?.message ?? rec.message ?? "error");
    } else if (options.engine === "cursor") {
      if (rec.type === "assistant") for (const c of rec.message?.content ?? []) if (c.type === "text") emitText(c.text);
      if (rec.type === "tool_call" && (!rec.subtype || rec.subtype === "started")) {
        const call = rec.tool_call ?? {}, key = Object.keys(call)[0];
        emitTool(key ? key.replace(/ToolCall$/, "") : rec.name, key ? (call[key]?.args ?? call[key]) : rec.args);
      }
      if (rec.type === "result") {
        final = rec.is_error ? classifyStepFailure(rec.result ?? "error") : { kind: "done", text: typeof rec.result === "string" && rec.result ? rec.result : lastText, usage, costUsd: finiteCost(rec.total_cost_usd) };
      }
    } else if (options.engine === "pi") {
      if (rec.type === "session" && !nativeSessionId && typeof rec.id === "string" && rec.id) {
        nativeSessionId = rec.id;
      } else if (rec.type === "tool_execution_start") {
        emitTool(rec.toolName ?? rec.name, rec.args ?? rec.input);
      } else if (rec.type === "turn_end" && rec.message && typeof rec.message === "object" && rec.message.role === "assistant") {
        const msg = rec.message as Record<string, any>;
        const textParts = Array.isArray(msg.content)
          ? msg.content
              .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
              .map((c: any) => c.text as string)
          : [];
        if (textParts.length) emitText(textParts.join("\n"));
        const u = msg.usage;
        if (u && typeof u === "object") {
          piUsage = {
            input: finiteInt((piUsage?.input ?? 0) + finiteInt(u.input)),
            cacheRead: finiteInt((piUsage?.cacheRead ?? 0) + finiteInt(u.cacheRead)),
            cacheWrite: finiteInt((piUsage?.cacheWrite ?? 0) + finiteInt(u.cacheWrite)),
            output: finiteInt((piUsage?.output ?? 0) + finiteInt(u.output)),
          };
          usage = piUsage;
          const turnCost = finiteCost(u.cost?.total);
          if (turnCost !== null && (turnCost > 0 || u.cost?.totalFromProvider === true)) {
            piCostUsd = finiteCost((piCostUsd ?? 0) + turnCost);
          }
        }
        const qm = quotaModel(msg.provider, msg.model);
        if (qm) {
          const key = `${qm.provider}\0${qm.model}`;
          if (!seenPiModels.has(key)) {
            seenPiModels.add(key);
            deps.observeQuotaModels?.([qm]);
          }
        }
        if (msg.stopReason === "error" || msg.stopReason === "aborted") {
          piError = typeof msg.errorMessage === "string" && msg.errorMessage.trim()
            ? msg.errorMessage
            : String(msg.stopReason);
        }
      } else if (rec.type === "agent_end") {
        if (!lastText && Array.isArray(rec.messages)) {
          const lastAssistant = [...rec.messages].reverse().find((m: any) => m && m.role === "assistant");
          if (lastAssistant && Array.isArray(lastAssistant.content)) {
            const parts = lastAssistant.content
              .filter((c: any) => c && c.type === "text" && typeof c.text === "string")
              .map((c: any) => c.text as string);
            if (parts.length) emitText(parts.join("\n"));
          }
          if (!piError && lastAssistant && (lastAssistant.stopReason === "error" || lastAssistant.stopReason === "aborted")) {
            piError = typeof lastAssistant.errorMessage === "string" && lastAssistant.errorMessage.trim()
              ? lastAssistant.errorMessage
              : String(lastAssistant.stopReason);
          }
        }
        final = piError
          ? classifyStepFailure(piError)
          : { kind: "done", text: lastText, usage, costUsd: piCostUsd, ...sessionRef() };
      } else if (rec.type === "error") {
        final = classifyStepFailure(rec.message ?? rec.error ?? rec.data ?? "error");
      }
    } else if (rec.type === "text" && typeof rec.data === "string") {
      streamed += rec.data; lastText = streamed;
      if (rec.data.trim()) onEvent({ kind: "text", text: shortText(deps.managedByok?.redact(streamed) ?? streamed) });
    } else if (rec.type === "tool_call") {
      streamed = ""; emitTool(rec.toolName ?? rec.title ?? rec.name, rec.rawInput ?? rec.args ?? rec.input);
    } else if (rec.type === "end") {
      final = rec.stopReason === "error" || rec.stopReason === "cancelled" ? classifyStepFailure(rec.error ?? rec.message ?? rec.stopReason) : { kind: "done", text: streamed || lastText, usage, costUsd: null };
    } else if (rec.type === "error") final = classifyStepFailure(rec.message ?? rec.data ?? "error");
  };

  const drainLines = (flush = false) => {
    for (let idx = buf.indexOf("\n"); idx >= 0; idx = buf.indexOf("\n")) {
      const line = buf.slice(0, idx).trim(); buf = buf.slice(idx + 1);
      if (line.startsWith("{")) { try { handleRecord(JSON.parse(line)); } catch { /* ignore */ } }
    }
    if (flush && buf.trim().startsWith("{")) { try { handleRecord(JSON.parse(buf.trim())); } catch { /* ignore */ } buf = ""; }
  };

  child.stdout?.on("data", chunk => { buf += String(chunk); drainLines(); });
  child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-4000); });

  const done = new Promise<StepRunEvent>(resolve => {
    let settled = false;
    const finish = (event: StepRunEvent) => {
      if (settled) return;
      settled = true;
      if (event.kind !== "text" && event.kind !== "tool" && event.kind !== "usage_started" && event.kind !== "quota") {
        if (usage) event = { ...event, usage };
        if (incomplete || (normalized.beforeSend && !usage && !event.rejectedBeforeTurn)) event = { ...event, usageIncomplete: true };
        if (normalized.beforeSend && nativeSessionId) event = { ...event, nativeSessionId };
      }
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      if (detachedGroup || realWin) {
        void waitForProcessGroupExit(child, detachedGroup, realWin).then(
          () => { clearTimers(); try { child.stdin?.end(); } catch {} child.stdout?.destroy(); child.stderr?.destroy(); runSandboxCleanup(); resolve(event); },
          err => { clearTimers(); try { child.stdin?.end(); } catch {} child.stdout?.destroy(); child.stderr?.destroy(); runSandboxCleanup(); resolve({ kind: "error", text: err instanceof Error ? err.message : "process_group_linger" }); },
        );
      } else {
        clearTimers();
        runSandboxCleanup();
        resolve(event);
      }
    };
    const onChildTerminated = (code: number | null) => {
      if (graceTimer) { clearTimeout(graceTimer); graceTimer = undefined; }
      drainLines(true);
      if (stopped && !final) return finish({ kind: "error", text: "cancelled" });
      if (final) return finish(final);
      const lastLines = stderr.split("\n").filter(Boolean).slice(-3).join(" ");
      const tail = shortText(deps.managedByok?.redact(lastLines) ?? lastLines, 240);
      finish(code === 0 && lastText ? { kind: "done", text: lastText, usage, costUsd: piCostUsd, ...sessionRef() } : classifyStepFailure(tail || `exit_${code ?? "unknown"}`));
    };
    child.once("close", onChildTerminated);
    child.once("exit", code => {
      if (settled) return;
      graceTimer = setTimeout(() => {
        graceTimer = undefined;
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        onChildTerminated(code);
      }, 30);
      graceTimer.unref?.();
    });
    child.on("error", error => finish(classifyStepFailure(error.message)));
  });

  return {
    done,
    stop() {
      stopProcessTree();
    },
  };
}
