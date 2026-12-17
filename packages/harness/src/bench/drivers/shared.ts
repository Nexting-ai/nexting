import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Usage } from "../../scheduler/types.js";

export const ZERO_USAGE: Usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

export const AUTH_OR_UNAVAILABLE_RE =
  /not logged in|login required|please log ?in|authentication|auth_required|unauthori[sz]ed|\b401\b|missing[_ ]credential|no api key|invalid[_ ]api[_ ]key|command not found|enoent/i;

const WAITING_USER_EVENT_TYPES = new Set([
  "approval_request",
  "approval/requested",
  "permission_request",
  "permission/requested",
  "question/requested",
  "user_input_request",
  "input_required",
]);

export function subtractUsage(post: Usage, pre: Usage): Usage {
  return {
    input: Math.max(0, post.input - pre.input),
    cacheRead: Math.max(0, post.cacheRead - pre.cacheRead),
    cacheWrite: Math.max(0, post.cacheWrite - pre.cacheWrite),
    output: Math.max(0, post.output - pre.output),
  };
}

export function addUsage(a: Usage | null, b: Usage): Usage {
  return a
    ? {
        input: a.input + b.input,
        cacheRead: a.cacheRead + b.cacheRead,
        cacheWrite: a.cacheWrite + b.cacheWrite,
        output: a.output + b.output,
      }
    : { ...b };
}

export function rawUsageTotal(u: Usage): number {
  return u.input + u.cacheRead + u.cacheWrite + u.output;
}

export function finiteInt(val: unknown): number {
  const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number(val) : 0;
  return Number.isFinite(n) && n > 0 ? Math.min(1_000_000_000, Math.round(n)) : 0;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function parseJsonObject(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isWaitingUserProtocolEvent(rec: Record<string, unknown>): boolean {
  const type = typeof rec.type === "string" ? rec.type.toLowerCase() : "";
  if (WAITING_USER_EVENT_TYPES.has(type)) return true;
  if (type === "item.started" || type === "item.completed") {
    const item = isPlainObject(rec.item) ? rec.item : null;
    const itemType = typeof item?.type === "string" ? item.type.toLowerCase() : "";
    if (WAITING_USER_EVENT_TYPES.has(itemType)) return true;
  }
  if (type === "result" && rec.subtype === "input_required") return true;
  return false;
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (isPlainObject(item) && item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("");
}

export function parseFlexibleUsage(raw: unknown): Usage | null {
  if (!isPlainObject(raw)) return null;
  const hasAnyKey = [
    "input", "input_tokens", "inputTokens",
    "output", "output_tokens", "outputTokens",
    "cacheRead", "cache_read_input_tokens", "cacheReadTokens", "cachedReadTokens", "cached_input_tokens", "cachedInputTokens",
    "cacheWrite", "cache_creation_input_tokens", "cacheWriteTokens", "cachedWriteTokens",
  ].some(k => k in raw);
  if (!hasAnyKey) return null;

  const input = finiteInt(raw.input ?? raw.input_tokens ?? raw.inputTokens);
  const cacheRead = finiteInt(
    raw.cacheRead ??
    raw.cache_read_input_tokens ??
    raw.cacheReadTokens ??
    raw.cachedReadTokens ??
    raw.cached_input_tokens ??
    raw.cachedInputTokens,
  );
  const cacheWrite = finiteInt(
    raw.cacheWrite ??
    raw.cache_creation_input_tokens ??
    raw.cacheWriteTokens ??
    raw.cachedWriteTokens,
  );
  const output = finiteInt(raw.output ?? raw.output_tokens ?? raw.outputTokens);
  return { input, cacheRead, cacheWrite, output };
}

export function verifyDispatchMarkerInFiles(files: readonly string[], dispatchId: string): boolean {
  const needle = `id=${dispatchId}`;
  for (const file of files) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (text.includes(needle)) return true;
    } catch { /* ignore */ }
  }
  return false;
}

export function probeBinaryVersion(
  bin: string,
  env: NodeJS.ProcessEnv,
  args: readonly string[] = ["--version"],
  timeoutMs = 5_000,
): string | null {
  try {
    const text = execFileSync(bin, [...args], {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!text) return null;
    return text.split(/\r?\n/)[0]!.trim() || null;
  } catch {
    return null;
  }
}

export function hasAnyEnvKey(env: NodeJS.ProcessEnv, keys: readonly string[]): boolean {
  return keys.some(k => typeof env[k] === "string" && env[k]!.trim().length > 0);
}

export function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return (process.platform === "win32" ? env.USERPROFILE ?? env.HOME : env.HOME)?.trim() || os.homedir();
}

export function hasNonEmptyJsonFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0 || stat.size > 1024 * 1024) return false;
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (Array.isArray(parsed)) return parsed.length > 0;
    if (isPlainObject(parsed)) return Object.keys(parsed).length > 0;
    return false;
  } catch {
    return false;
  }
}

export function hasNonEmptyFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

export function safeCleanupDir(dir: string): void {
  try {
    const authFile = path.join(dir, "auth.json");
    if (fs.existsSync(authFile)) fs.unlinkSync(authFile);
  } catch { /* ignore */ }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

export function terminateChildProcess(child: ChildProcess, detached: boolean, signal: NodeJS.Signals): void {
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;
  if (process.platform === "win32" && pid !== null) {
    try {
      const killer = execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
      killer.unref?.();
    } catch { /* fall through to direct child kill */ }
  } else if (detached && pid !== null) {
    try {
      process.kill(-pid, signal);
      return;
    } catch { /* fall through to direct child kill */ }
  }
  try {
    child.kill(signal);
  } catch { /* already exited */ }
}

/**
 * Terminates a child process (and its process tree/group), escalating from SIGTERM to SIGKILL
 * after `graceMs` on POSIX if the process does not exit promptly.
 */
export function terminateChildProcessGracefully(child: ChildProcess, detached: boolean, graceMs = 500): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  terminateChildProcess(child, detached, "SIGTERM");
  if (process.platform === "win32") return;
  let timer: NodeJS.Timeout | undefined = setTimeout(() => {
    timer = undefined;
    if (child.exitCode === null && child.signalCode === null) {
      terminateChildProcess(child, detached, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    }
  }, graceMs);
  timer.unref?.();
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  child.once("exit", clear);
  child.once("close", clear);
}

function realpathNearestExisting(absPath: string): string {
  const tail: string[] = [];
  let cur = path.resolve(absPath);
  while (true) {
    try {
      const real = fs.realpathSync.native ? fs.realpathSync.native(cur) : fs.realpathSync(cur);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(absPath);
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

export function normalizeTargetPath(rawTarget: string): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  // Reject non-file URI schemes (http://, https://, ssh://, etc.) so they cannot resolve as workspace-relative paths.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return null;
  return trimmed;
}

export function isPathWithinWorkspace(workspaceDir: string, rawTarget: string): boolean {
  const normalized = normalizeTargetPath(rawTarget);
  if (!normalized) return false;
  const wsReal = realpathNearestExisting(workspaceDir);
  const candidateAbs = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(wsReal, normalized);
  const candidateReal = realpathNearestExisting(candidateAbs);
  const cmp = (p: string) => (process.platform === "darwin" || process.platform === "win32" ? p.toLowerCase() : p);
  const wsCmp = cmp(wsReal).replace(/[\\/]+$/, "");
  const candCmp = cmp(candidateReal).replace(/[\\/]+$/, "");
  if (candCmp === wsCmp) return true;
  return candCmp.startsWith(`${wsCmp}${path.sep}`);
}
