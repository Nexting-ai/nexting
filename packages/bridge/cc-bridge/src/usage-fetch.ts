// Live token-usage fetch — mirrors the official Claude Code /usage panel.
//
// CC: Anthropic exposes the same OAuth endpoint the CLI's /usage screen reads
// (GET https://api.anthropic.com/api/oauth/usage). The token comes from the
// Claude Code credentials (macOS Keychain item "Claude Code-credentials",
// falling back to ~/.claude/.credentials.json) — no message needs to be sent
// to see usage.
//
// Codex: official settings now expose weekly pools (general + Spark). The
// local rollout JSONL writes `rate_limits.{limit_id,primary.window_minutes}`;
// 10080 minutes is weekly, ~300 is a 5-hour window if it comes back. HTTP
// /usage headers stay a fallback for exits ChatGPT accepts.

import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { open, readFile, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProxyAgent } from "undici";
import { keychainSubprocessDisabledForTests } from "./keychain-test-seam.js";

export type UsageWindow = {
  id: string; // "five_hour" | "seven_day" | "seven_day_<model>"
  usedPercent: number | null;
  resetsAt: number | null; // epoch seconds
  sourceUpdatedAt?: number; // source observation milliseconds; never cache-read time
};

export type UsageResult = { windows: UsageWindow[]; error?: string; sourceScope?: string };

// --- last-seen stream cache (CC fallback; unscoped Codex events are not account evidence) ---
const cache = new Map<string, Map<string, UsageWindow>>();

export function recordRateLimit(engine: string, w: UsageWindow): void {
  if (!w.id) return;
  let m = cache.get(engine);
  if (!m) cache.set(engine, (m = new Map()));
  m.set(w.id, w);
}

export function cachedUsage(engine: string): UsageResult {
  const m = cache.get(engine);
  return { windows: m ? [...m.values()] : [] };
}

function keychainToken(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { timeout: 5000 },
      (err, stdout) => resolve(err ? null : stdout.trim()),
    );
  });
}

export async function claudeAccessToken(): Promise<string | null> {
  let raw =
    process.platform === "darwin" && !keychainSubprocessDisabledForTests()
      ? await keychainToken()
      : null;
  if (!raw) {
    try {
      raw = await readFile(
        path.join(os.homedir(), ".claude", ".credentials.json"),
        "utf8",
      );
    } catch {
      return null;
    }
  }
  try {
    const j = JSON.parse(raw) as { claudeAiOauth?: { accessToken?: string } };
    return j.claudeAiOauth?.accessToken ?? null;
  } catch {
    return null;
  }
}

const toEpoch = (iso: unknown): number | null => {
  if (typeof iso !== "string") return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
};

/** Live CC usage via the OAuth endpoint the official /usage panel reads.
 *
 * `proxyUrl` MUST route through the SAME egress the `claude` engine uses (the
 * bridge's `engineEnv.https_proxy` — IPRoyal US). Anthropic's oauth/usage
 * endpoint 403s any IP that is not the token's issuing region: the launchd
 * daemon has no ambient https_proxy (it only injects one into engine children),
 * so a bare fetch dials out on the Mac's real China IP and gets 403. Passing the
 * engine proxy makes this fetch share the US exit that minted the token.
 *
 * Any failure degrades to the last stream-derived snapshot (never throws). */

const kimiUsedPercent = (
  used: unknown,
  limit: unknown,
  remaining: unknown,
): number | null => {
  const toNum = (v: unknown): number | null => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim()) {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const usedN = toNum(used);
  const limitN = toNum(limit);
  const remainingN = toNum(remaining);
  if (remainingN === 0 && (limitN == null || limitN > 0)) return 100;
  if (usedN != null && limitN != null && limitN > 0) {
    return Math.min(100, Math.max(0, (usedN / limitN) * 100));
  }
  return usedN;
};

/** Kimi Code `GET /coding/v1/usages` → five_hour / seven_day for UsageBarsView. */
export function windowsFromKimiUsages(payload: unknown): UsageWindow[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const windows: UsageWindow[] = [];
  const push = (id: string, detail: Record<string, unknown> | undefined) => {
    if (!detail) return;
    const usedPercent = kimiUsedPercent(
      detail.used,
      detail.limit,
      detail.remaining,
    );
    if (usedPercent == null) return;
    windows.push({
      id,
      usedPercent,
      resetsAt: toEpoch(detail.resetTime ?? detail.resets_at),
    });
  };
  const limits = Array.isArray(root.limits) ? root.limits : [];
  for (const row of limits) {
    if (!row || typeof row !== "object") continue;
    const item = row as Record<string, unknown>;
    const window = item.window as Record<string, unknown> | undefined;
    const duration =
      typeof window?.duration === "number" && Number.isFinite(window.duration)
        ? window.duration
        : typeof window?.duration === "string"
          ? Number(window.duration)
          : NaN;
    const unit = String(window?.timeUnit ?? window?.time_unit ?? "").toUpperCase();
    let id: string | null = null;
    if (
      Number.isFinite(duration) &&
      unit.includes("MINUTE") &&
      duration > 0 &&
      duration <= 360
    ) {
      id = "five_hour";
    } else if (
      Number.isFinite(duration) &&
      ((unit.includes("MINUTE") && duration >= 10080) ||
        unit.includes("DAY") ||
        unit.includes("WEEK"))
    ) {
      id = "seven_day";
    }
    if (id) push(id, (item.detail as Record<string, unknown>) ?? item);
  }
  if (
    root.usage &&
    typeof root.usage === "object" &&
    !windows.some((w) => w.id === "seven_day")
  ) {
    push("seven_day", root.usage as Record<string, unknown>);
  }
  return windows;
}

export function isKimiCodingBase(url: string | undefined | null): boolean {
  return typeof url === "string" && url.includes("kimi.com");
}

export function claudeUsageFetchPlan(input: {
  engineEnv?: Record<string, string | undefined> | null;
  providerEnv?: Record<string, string | undefined> | null;
}): {
  kind: "kimi" | "anthropic";
  apiKey?: string;
  baseUrl?: string;
  proxyUrl?: string;
} {
  const merged: Record<string, string | undefined> = {
    ...(input.providerEnv ?? {}),
    ...(input.engineEnv ?? {}),
  };
  const proxy =
    merged.https_proxy ||
    merged.HTTPS_PROXY ||
    merged.http_proxy ||
    merged.HTTP_PROXY ||
    merged.all_proxy ||
    merged.ALL_PROXY;
  const base = merged.ANTHROPIC_BASE_URL;
  if (isKimiCodingBase(base)) {
    return {
      kind: "kimi",
      apiKey: merged.ANTHROPIC_API_KEY,
      baseUrl: base,
      ...(proxy ? { proxyUrl: proxy } : {}),
    };
  }
  return { kind: "anthropic", ...(proxy ? { proxyUrl: proxy } : {}) };
}

export async function fetchKimiCodeUsage(opts?: {
  apiKey?: string;
  baseUrl?: string;
  proxyUrl?: string;
}): Promise<UsageResult> {
  const key =
    opts?.apiKey ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.KIMI_CODE_API_KEY ||
    "";
  if (!key) return { ...cachedUsage("claude"), error: "no_credentials" };
  const root = (opts?.baseUrl || "https://api.kimi.com/coding").replace(
    /\/+$/,
    "",
  );
  const url = root.endsWith("/v1") ? `${root}/usages` : `${root}/v1/usages`;
  const proxy =
    opts?.proxyUrl ||
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.all_proxy;
  const dispatcher = proxy ? new ProxyAgent({ uri: proxy, proxyTunnel: true }) : undefined;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ...cachedUsage("claude"), error: `http_${res.status}` };
    const payload = (await res.json()) as unknown;
    const windows = windowsFromKimiUsages(payload).map(w => ({ ...w, sourceUpdatedAt: Date.now() }));
    for (const w of windows) recordRateLimit("claude", w);
    return { windows, ...(windows.length ? {} : { error: "empty_payload" }) };
  } catch (e) {
    return { ...cachedUsage("claude"), error: (e as Error).message };
  } finally {
    // The visible quota panel polls: each request owns and releases its proxy pool.
    if (dispatcher) await dispatcher.destroy().catch(() => {});
  }
}

export async function fetchClaudeUsage(
  proxyUrl?: string,
): Promise<UsageResult> {
  const token = await claudeAccessToken();
  if (!token) return { ...cachedUsage("claude"), error: "no_credentials" };
  const proxy =
    proxyUrl ||
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.all_proxy;
  const dispatcher = proxy ? new ProxyAgent({ uri: proxy, proxyTunnel: true }) : undefined;
  try {
    const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok)
      return { ...cachedUsage("claude"), error: `http_${res.status}` };
    const j = (await res.json()) as Record<string, any>;
    const windows: UsageWindow[] = [];
    const push = (id: string, percent: unknown, resets: unknown) => {
      if (windows.some((w) => w.id === id)) return;
      windows.push({
        id,
        usedPercent: typeof percent === "number" ? percent : null,
        resetsAt: toEpoch(resets),
        sourceUpdatedAt: Date.now(),
      });
    };
    if (Array.isArray(j.limits)) {
      for (const l of j.limits) {
        if (!l || typeof l !== "object") continue;
        const scopedName = l.scope?.model?.display_name;
        const id =
          l.kind === "session"
            ? "five_hour"
            : l.kind === "weekly_all"
              ? "seven_day"
              : typeof scopedName === "string" && scopedName
                ? `seven_day_${scopedName.toLowerCase().replace(/\s+/g, "_")}`
                : null;
        if (id) push(id, l.percent, l.resets_at);
      }
    }
    // Older payload shape: top-level five_hour / seven_day objects.
    if (j.five_hour)
      push("five_hour", j.five_hour.utilization, j.five_hour.resets_at);
    if (j.seven_day)
      push("seven_day", j.seven_day.utilization, j.seven_day.resets_at);
    // Feed the cache so a later fetch failure degrades to this snapshot.
    for (const w of windows) recordRateLimit("claude", w);
    return { windows };
  } catch (e) {
    return { ...cachedUsage("claude"), error: (e as Error).message };
  } finally {
    // The visible quota panel polls: each request owns and releases its proxy pool.
    if (dispatcher) await dispatcher.destroy().catch(() => {});
  }
}

// --- Codex ------------------------------------------------------------------
// Codex writes rate limits into every `token_count` event of its rollout JSONL
// (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl): `rate_limits.{primary,secondary}`
// with `used_percent` / `window_minutes` / `resets_at` (absolute epoch). This is
// the SAME data the codex TUI shows, written locally by the user's OWN codex on
// every turn — no network, no geo-restricted /usage query (which 403s from a
// non-US exit). We read the newest rollout's last rate_limits. The HTTP /usage
// query is kept only as a secondary fallback for exits ChatGPT accepts.

export type CodexRateWindow = {
  used_percent?: number;
  usedPercent?: number;
  window_minutes?: number;
  windowMinutes?: number;
  resets_at?: number;
  resetsAt?: number;
};
export type CodexRateLimits = {
  sourceUpdatedAt?: number;
  limit_id?: string | null;
  limitId?: string | null;
  limit_name?: string | null;
  limitName?: string | null;
  primary?: CodexRateWindow | null;
  secondary?: CodexRateWindow | null;
};

const FIVE_HOUR_MAX_MINUTES = 360;

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

const windowUsed = (w: CodexRateWindow): number | null =>
  num(w.used_percent) ?? num(w.usedPercent);

const windowResets = (w: CodexRateWindow): number | null =>
  num(w.resets_at) ?? num(w.resetsAt);

const windowMinutes = (w: CodexRateWindow): number | null =>
  num(w.window_minutes) ?? num(w.windowMinutes);

const sparkish = (rl: CodexRateLimits): boolean => {
  const blob = `${rl.limit_id ?? rl.limitId ?? ""} ${rl.limit_name ?? rl.limitName ?? ""}`.toLowerCase();
  return blob.includes("spark") || blob.includes("bengalfox");
};

/** Keep reading rollouts until both Spark and the general pool are present.
 *  Newest files are often Spark-only; an 8-snapshot cap would drop weekly.
 *  Also keep going past the first general+Spark pair — a mtime-newest file
 *  can still hold a week-start 0% while a slightly older file has 100%. */
export function shouldKeepScanningCodexRollouts(
  snaps: Array<CodexRateLimits | null | undefined>,
): boolean {
  const present = snaps.filter((s): s is CodexRateLimits => !!s);
  if (present.length < 8) return true;
  return !(present.some(sparkish) && present.some((s) => !sparkish(s)));
}

const newSchema = (rl: CodexRateLimits): boolean =>
  (rl.limit_id ?? rl.limitId ?? rl.limit_name ?? rl.limitName) != null;

const classifyCodexWindow = (
  rl: CodexRateLimits,
  w: CodexRateWindow,
  slot: "primary" | "secondary",
): string => {
  const spark = sparkish(rl);
  const weekly = spark ? "seven_day_spark" : "seven_day";
  const five = spark ? "five_hour_spark" : "five_hour";
  const mins = windowMinutes(w);
  if (mins != null) return mins > 0 && mins <= FIVE_HOUR_MAX_MINUTES ? five : weekly;
  if (newSchema(rl)) return weekly;
  return slot === "primary" ? five : weekly;
};

/** Map one official Codex rate-limit snapshot onto UsageWindow ids.
 *  Labels follow window_minutes / limit_id, not the old primary=5h assumption. */
export function windowsFromCodexRateLimits(
  rl: CodexRateLimits | null | undefined | unknown,
): UsageWindow[] {
  if (!rl || typeof rl !== "object") return [];
  return windowsFromKnownCodexRateLimits(rl as CodexRateLimits);
}

function windowsFromKnownCodexRateLimits(rl: CodexRateLimits): UsageWindow[] {
  const out: UsageWindow[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const w = rl[slot];
    if (!w || typeof w !== "object") continue;
    const usedPercent = windowUsed(w);
    if (usedPercent == null) continue;
    out.push({
      id: classifyCodexWindow(rl, w, slot),
      usedPercent,
      resetsAt: windowResets(w),
      ...(rl.sourceUpdatedAt != null ? { sourceUpdatedAt: rl.sourceUpdatedAt } : {}),
    });
  }
  return out;
}

const poolOf = (rl: CodexRateLimits): "spark" | "general" =>
  sparkish(rl) ? "spark" : "general";

const RESET_CLUSTER_SECONDS = 5 * 60;

const inCurrentPeriod = (w: UsageWindow, reset: number | null): boolean => {
  if (reset == null) return w.resetsAt == null;
  if (w.resetsAt == null) return false;
  return Math.abs(w.resetsAt - reset) <= RESET_CLUSTER_SECONDS;
};

/** Newest-first snapshots still decide which windows exist per pool, so a
 * weekly-only update drops a stale 5-hour bar. Used% is monotonic inside the
 * newest file's reset period: a later-mtime 0% (week-start leftover on a
 * touched file) must not rewind an earlier 100% for the same resets_at, and a
 * farther-out reset from a pre-reset snapshot must not replace the live clock. */
export function mergeCodexUsageWindows(
  snapshots: Array<CodexRateLimits | null | undefined>,
): UsageWindow[] {
  const byPool: Record<"spark" | "general", CodexRateLimits[]> = {
    spark: [],
    general: [],
  };
  for (const snap of snapshots) {
    if (!snap) continue;
    byPool[poolOf(snap)].push(snap);
  }
  const out: UsageWindow[] = [];
  for (const pool of ["general", "spark"] as const) {
    const snaps = byPool[pool];
    // Event chronology supersedes mtime/max-percent heuristics when available.
    const timed = snaps.filter(s => Number.isFinite(s.sourceUpdatedAt))
      .sort((a, b) => b.sourceUpdatedAt! - a.sourceUpdatedAt!);
    if (timed.length) {
      const latest = timed.map(windowsFromKnownCodexRateLimits).find(w => w.length);
      if (latest) out.push(...latest);
      continue;
    }
    const inventory = snaps
      .map(windowsFromKnownCodexRateLimits)
      .find((windows) => windows.length);
    if (!inventory) continue;
    const allWindows = snaps.flatMap(windowsFromKnownCodexRateLimits);
    for (const window of inventory) {
      const reset = window.resetsAt;
      const cluster = allWindows.filter(
        (row) => row.id === window.id && inCurrentPeriod(row, reset),
      );
      const used = Math.max(
        ...cluster
          .map((row) => row.usedPercent)
          .filter((n): n is number => n != null),
      );
      out.push({
        id: window.id,
        usedPercent: Number.isFinite(used) ? used : window.usedPercent,
        resetsAt: reset,
      });
    }
  }
  return out;
}

/** Newest-mtime rollout-*.jsonl files under ~/.codex/sessions (latest month). */
async function recentCodexRollouts(limit = 30): Promise<string[]> {
  const base = path.join(os.homedir(), ".codex", "sessions");
  const newestChild = async (dir: string): Promise<string | null> => {
    try {
      const names = (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      return names.length ? path.join(dir, names[names.length - 1]) : null;
    } catch {
      return null;
    }
  };
  try {
    const year = await newestChild(base);
    if (!year) return [];
    const month = await newestChild(year);
    if (!month) return [];
    const days = (await readdir(month, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => path.join(month, e.name));
    const found: { file: string; mtime: number }[] = [];
    for (const day of days) {
      let files: string[] = [];
      try {
        files = (await readdir(day)).filter(
          (f) => f.startsWith("rollout-") && f.endsWith(".jsonl"),
        );
      } catch {
        continue;
      }
      for (const f of files) {
        const full = path.join(day, f);
        try {
          const s = await stat(full);
          found.push({ file: full, mtime: s.mtimeMs });
        } catch {
          /* skip unreadable */
        }
      }
    }
    return found
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
      .map((x) => x.file);
  } catch {
    return [];
  }
}

export function snapshotsFromRolloutText(text: string, notBefore = 0): CodexRateLimits[] {
  const lines = text.split("\n");
  const seen = new Set<string>();
  const out: CodexRateLimits[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes("rate_limits")) continue;
    let obj: { timestamp?: string; payload?: { rate_limits?: CodexRateLimits }; rate_limits?: CodexRateLimits };
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const rl = obj?.payload?.rate_limits ?? obj?.rate_limits;
    if (!rl || typeof rl !== "object") continue;
    const sourceUpdatedAt = typeof obj.timestamp === "string" ? Date.parse(obj.timestamp) : NaN;
    if (!Number.isFinite(sourceUpdatedAt) || sourceUpdatedAt < notBefore || sourceUpdatedAt > Date.now()) continue;
    const key = String(rl.limit_id ?? rl.limitId ?? rl.limit_name ?? rl.limitName ?? "default");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...rl, sourceUpdatedAt });
    if (seen.size >= 4) break;
  }
  return out;
}

/** Latest official windows across recent rollouts. A single file only carries
 * the limit_id of the model that turn used, so Spark and the general weekly
 * pool have to be merged from more than the newest line. */
const ROLLOUT_TAIL_BYTES = 512 * 1024;

async function readRolloutTail(file: string): Promise<string | null> {
  try {
    const fh = await open(file, "r");
    try {
      const { size } = await fh.stat();
      if (size <= 0) return "";
      const length = Math.min(size, ROLLOUT_TAIL_BYTES);
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, Math.max(0, size - length));
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

async function codexUsageFromRollout(notBefore: number): Promise<UsageWindow[]> {
  const files = await recentCodexRollouts();
  const snaps: CodexRateLimits[] = [];
  for (const file of files) {
    const text = await readRolloutTail(file);
    if (text == null) continue;
    snaps.push(...snapshotsFromRolloutText(text, notBefore));
  }
  return mergeCodexUsageWindows(snaps);
}

type CodexAuth = { accessToken: string; accountId: string | null; changedAt: number; sourceScope: string };

async function codexAuth(): Promise<CodexAuth | null> {
  try {
    const file = path.join(os.homedir(), ".codex", "auth.json");
    const before = await stat(file);
    const raw = await readFile(file, "utf8");
    const after = await stat(file);
    if (before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) return null;
    const j = JSON.parse(raw) as {
      tokens?: { access_token?: string; account_id?: string };
    };
    const accessToken = j.tokens?.access_token;
    if (!accessToken) return null;
    const accountId = j.tokens?.account_id ?? null;
    // This fences the local credential source; it does NOT claim Desktop account identity.
    const sourceScope = createHash("sha256").update(`${accountId ?? "unknown"}:${after.mtimeMs}`).digest("hex");
    return { accessToken, accountId, changedAt: after.mtimeMs, sourceScope };
  } catch {
    return null;
  }
}

async function codexVersion(): Promise<string> {
  try {
    const raw = await readFile(
      path.join(os.homedir(), ".codex", "version.json"),
      "utf8",
    );
    const v = (JSON.parse(raw) as { latest_version?: string }).latest_version;
    return typeof v === "string" && v ? v : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** One rate-limit window from the codex/usage response headers. `prefix` is
 * "primary" (5h) or "secondary" (weekly). Data lives in HEADERS, not the body.
 * The server sends `reset-after-seconds`; older builds used `resets-in-seconds`
 * — accept both. Returns null if the used-percent header is absent. */
function codexWindow(
  headers: Headers,
  prefix: string,
  id: string,
): UsageWindow | null {
  const pct = headers.get(`x-codex-${prefix}-used-percent`);
  if (pct == null) return null;
  const usedPercent = Number(pct);
  const resetSec = Number(
    headers.get(`x-codex-${prefix}-reset-after-seconds`) ??
      headers.get(`x-codex-${prefix}-resets-in-seconds`) ??
      "",
  );
  return {
    id,
    usedPercent: Number.isFinite(usedPercent) ? usedPercent : null,
    resetsAt: Number.isFinite(resetSec)
      ? Math.floor(Date.now() / 1000) + resetSec
      : null,
  };
}

/** Live Codex usage — mirrors the official CLI's `account/rateLimits/read`
 * (get_usage): GET {chatgpt}/codex/usage with the `originator: codex_cli_rs`
 * header, parsing rate limits from the RESPONSE HEADERS. No turn needed.
 *
 * PRIMARY source = the local rollout JSONL (rate_limits the user's own codex
 * wrote on its last turn) — always reachable, no geo-restricted query. Falls
 * back to the HTTP /usage endpoint (only succeeds from a ChatGPT-accepted exit)
 * and finally a snapshot from the same credential source. Never throws.
 *
 * `proxyUrl` (HTTP fallback only) MUST be the Codex engine's OWN proxy — NEVER
 * the IPRoyal US proxy the `claude` engine uses (mixing exits risks an OpenAI
 * account ban; see memory codex-bridge-proxy). */
let lastCodexUsage: UsageResult | undefined;

export async function fetchCodexUsage(proxyUrl?: string): Promise<UsageResult> {
  const auth = await codexAuth();
  const sourceScope = auth?.sourceScope ?? "signed-out";
  if (lastCodexUsage?.sourceScope !== sourceScope) lastCodexUsage = undefined;
  if (!auth) return { windows: [], sourceScope, error: "no_credentials" };
  const result = await readCodexUsage(auth, proxyUrl);
  const after = await codexAuth();
  if (after?.sourceScope !== sourceScope) {
    return { windows: [], sourceScope: after?.sourceScope ?? "signed-out", error: "account_changed" };
  }
  const scoped = { ...result, sourceScope };
  if (!result.error && result.windows.length) lastCodexUsage = scoped;
  return scoped;
}

async function readCodexUsage(auth: CodexAuth, proxyUrl?: string): Promise<UsageResult> {
  const fallback = () => lastCodexUsage?.sourceScope === auth.sourceScope
    ? lastCodexUsage : { windows: [] };
  // Primary: local rollout — reliable in the user's own network.
  const rollout = await codexUsageFromRollout(auth.changedAt);
  if (rollout.length) {
    for (const w of rollout) recordRateLimit("codex", w);
    return { windows: rollout };
  }
  // Secondary: HTTP /usage (only succeeds from a ChatGPT-accepted exit).

  const proxy =
    proxyUrl ||
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.all_proxy;
  const dispatcher = proxy ? new ProxyAgent({ uri: proxy, proxyTunnel: true }) : undefined;
  const version = await codexVersion();
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${auth.accessToken}`,
      originator: "codex_cli_rs",
      "User-Agent": `codex_cli_rs/${version} (macOS)`,
      version,
    };
    if (auth.accountId) headers["chatgpt-account-id"] = auth.accountId;
    const res = await fetch("https://chatgpt.com/backend-api/codex/usage", {
      headers,
      ...(dispatcher ? { dispatcher } : {}),
      // Leave room for the source recheck and reply within the Cloud 10s RPC.
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok)
      return { ...fallback(), error: `http_${res.status}` };
    const windows: UsageWindow[] = [];
    const primary = codexWindow(res.headers, "primary", "five_hour");
    const secondary = codexWindow(res.headers, "secondary", "seven_day");
    const sourceUpdatedAt = Date.now();
    if (primary) windows.push({ ...primary, sourceUpdatedAt });
    if (secondary) windows.push({ ...secondary, sourceUpdatedAt });
    for (const w of windows) recordRateLimit("codex", w);
    if (windows.length === 0) return { ...fallback(), error: "empty_payload" };
    return { windows };
  } catch (e) {
    return { ...fallback(), error: (e as Error).message };
  } finally {
    // The visible quota panel polls: each request owns and releases its proxy pool.
    if (dispatcher) await dispatcher.destroy().catch(() => {});
  }
}
