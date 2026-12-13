import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";
import { CURSOR_PERIOD_USAGE_URL, cursorAuthAccessToken, parseCursorPeriodUsage, readCursorAccessToken } from "../cursor/cursor-official-usage.js";
import { probeEngineEgress, type EgressEngine, type EgressProbeDeps, type EngineEgressPolicy } from "../engine-egress.js";
import { GROK_CREDITS_URL, grokAuthAccessToken, parseGrokCreditsConfig } from "../engine/grok/usage.js";
import { claudeAccessToken, mergeCodexUsageWindows, recordRateLimit, snapshotsFromRolloutText, type CodexRateLimits, type UsageWindow } from "../usage-fetch.js";
import { BYOK_ENGINES, ByokError, FRESH_MS, byokProviderLabel, byokScope, type ByokStore } from "../scheduler/index.js";
import { EGRESS_FOR_ENGINE, engineEnvironment, toEpochMs } from "./cli-runner.js";
import { kimiDataDir } from "./kimi-usage.js";
import { bindingScope, endpointFor, parseQuotaReading, quotaAccountScope, resolveDispatchQuotaBinding, resolveQuotaBinding } from "./quota-accounts.js";
import { SCHEDULER_ENGINES, type DispatchQuotaContext, type DispatchQuotaEngine, type QuotaSnapshot, type QuotaSource, type QuotaSourceMode, type QuotaWindow, type SchedulerEngineId } from "./types.js";

export type QuotaReadersDeps = {
  byok?: ByokStore;
  home?: string; cwd?: string; env?: NodeJS.ProcessEnv; now?: () => number;
  fetchImpl?: typeof undiciFetch; createProxyDispatcher?: (proxyUri: string) => Dispatcher;
  probeEgressImpl?: typeof probeEngineEgress; egressPolicy?: Partial<Record<EgressEngine, EngineEgressPolicy>>; egressDeps?: EgressProbeDeps;
  claudeToken?: () => Promise<string | null>; cursorToken?: () => Promise<string | null>;
  dispatchContexts?: (engine: DispatchQuotaEngine) => readonly DispatchQuotaContext[];
};

const GENERIC_BYOK = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "XAI_API_KEY"] as const;
const BYOK_ENV_KEYS: Record<SchedulerEngineId, readonly string[]> = {
  cc: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"], codex: ["OPENAI_API_KEY", "CODEX_API_KEY"], cursor: ["CURSOR_API_KEY"],
  grok: ["XAI_API_KEY", "GROK_API_KEY"], kimi: ["KIMI_API_KEY", "MOONSHOT_API_KEY", "KIMI_CODE_API_KEY"], dsh: ["DEEPSEEK_API_KEY"],
  opencode: [...GENERIC_BYOK, "GOOGLE_GENERATIVE_AI_API_KEY"], pi: GENERIC_BYOK,
  hermes: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY"],
  openclaw: ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"],
  antigravity: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

function readJsonSync(file: string): Record<string, unknown> | null {
  try {
    const info = fs.statSync(file);
    if (!info.isFile() || info.size > 512 * 1024) return null;
    const v: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}
const resolveDir = (envVal: string | undefined, fallback: string) => (envVal && path.isAbsolute(envVal) ? envVal : fallback);

export function detectByokSignal(engine: SchedulerEngineId, opts: { home?: string; env?: NodeJS.ProcessEnv } = {}): boolean {
  const home = opts.home ?? os.homedir(), env = opts.env ?? process.env;
  if (BYOK_ENV_KEYS[engine].some(key => typeof env[key] === "string" && env[key]!.trim().length > 0)) return true;
  if (engine === "cc") {
    const dir = resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"));
    return ["settings.json", "settings.local.json"].some(name => {
      const doc = readJsonSync(path.join(dir, name)), e = doc?.env && typeof doc.env === "object" && !Array.isArray(doc.env) ? (doc.env as Record<string, unknown>) : null;
      return Boolean(doc && ("apiKeyHelper" in doc || typeof e?.ANTHROPIC_API_KEY === "string" || typeof e?.ANTHROPIC_AUTH_TOKEN === "string"));
    });
  }
  if (engine === "codex") {
    const auth = readJsonSync(path.join(resolveDir(env.CODEX_HOME, path.join(home, ".codex")), "auth.json"));
    return typeof auth?.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.trim().length > 0;
  }
  if (engine === "hermes") { try { return fs.statSync(path.join(resolveDir(env.HERMES_HOME, path.join(home, ".hermes")), ".env")).size > 0; } catch { return false; } }
  return false;
}

function parseClaudeWindows(payload: Record<string, any>): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  const push = (id: string, label: string, used: unknown, resets: unknown, lengthMinutes: number) => {
    if (out.some(w => w.id === id) || typeof used !== "number" || !Number.isFinite(used)) return;
    const resetsAt = toEpochMs(resets);
    out.push({ id, label, usedPercent: Math.min(100, Math.max(0, used)), resetsAt, lengthMinutes });
    recordRateLimit("claude", { id, usedPercent: used, resetsAt: resetsAt ? Math.floor(resetsAt / 1000) : null, sourceUpdatedAt: Date.now() });
  };
  for (const item of Array.isArray(payload.limits) ? payload.limits : []) {
    const model = item?.scope?.model?.display_name;
    if (item?.kind === "session") push("five_hour", "5 小时", item.percent, item.resets_at, 300);
    else if (item?.kind === "weekly_all") push("seven_day", "本周", item.percent, item.resets_at, 10080);
    else if (typeof model === "string" && model) push(`seven_day_${model.toLowerCase().replace(/\s+/g, "_")}`, `本周 · ${model}`, item.percent, item.resets_at, 10080);
  }
  if (payload.five_hour) push("five_hour", "5 小时", payload.five_hour.utilization, payload.five_hour.resets_at, 300);
  if (payload.seven_day) push("seven_day", "本周", payload.seven_day.utilization, payload.seven_day.resets_at, 10080);
  for (const [k, v] of Object.entries(payload)) if (k.startsWith("seven_day_") && v && typeof v === "object" && typeof (v as any).utilization === "number") {
    const s = k.slice("seven_day_".length); push(k, `本周 · ${s[0].toUpperCase() + s.slice(1)}`, (v as any).utilization, (v as any).resets_at, 10080);
  }
  return out;
}

async function readLocalCodexRollouts(codexHome: string, accountSince: number, observedAt: number): Promise<{ windows: QuotaWindow[]; sourceAt: number | null }> {
  const files: { file: string; mtime: number }[] = [];
  const walk = async (dir: string, depth: number) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    if (depth < 3) {
      const children = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse();
      for (const sub of children.slice(0, depth === 0 ? 2 : 3)) await walk(path.join(dir, sub), depth + 1);
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith("rollout-") || !entry.name.endsWith(".jsonl")) continue;
      const file = path.join(dir, entry.name);
      const info = await fsp.lstat(file).catch(() => null);
      if (info?.isFile() && info.mtimeMs >= accountSince) files.push({ file, mtime: info.mtimeMs });
    }
  };
  await walk(path.join(codexHome, "sessions"), 0);
  const snaps: CodexRateLimits[] = [];
  for (const { file } of files.sort((a, b) => b.mtime - a.mtime).slice(0, 10)) {
    const fh = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)).catch(() => null);
    if (!fh) continue;
    try {
      const info = await fh.stat();
      if (!info.isFile()) continue;
      const { size } = info;
      // session_meta includes instructions and can be much larger than 8 KiB.
      // Only a complete first record can bind the session to the current login.
      // A pre-switch session may still append recent token events afterwards.
      const prefix = Buffer.alloc(Math.min(size, 512 * 1024));
      const { bytesRead } = await fh.read(prefix, 0, prefix.length, 0);
      const newline = prefix.indexOf(10);
      if (newline < 0 && bytesRead < size) continue;
      const first = JSON.parse(prefix.toString("utf8", 0, newline < 0 ? bytesRead : newline));
      if (first?.type !== "session_meta") continue;
      const startedAt = typeof first.timestamp === "string" ? Date.parse(first.timestamp) : NaN;
      if (!Number.isFinite(startedAt) || startedAt < accountSince) continue;
      const tail = bytesRead === size ? bytesRead : (await fh.read(prefix, 0, prefix.length, size - prefix.length)).bytesRead;
      snaps.push(...snapshotsFromRolloutText(prefix.toString("utf8", 0, tail), startedAt));
    } catch {
      // A partially written or concurrently removed file does not invalidate its siblings.
    } finally { await fh.close(); }
  }
  let sourceAt: number | null = null;
  // Do not let a recent event in one pool make a stale or reset window look
  // current. Fall through to HTTP if any general window needs a fresh reading.
  const current = (w: UsageWindow) => {
    const reset = toEpochMs(w.resetsAt);
    return w.usedPercent !== null && w.usedPercent >= 0 && w.usedPercent <= 100 &&
      w.sourceUpdatedAt !== undefined && w.sourceUpdatedAt <= observedAt && observedAt - w.sourceUpdatedAt <= FRESH_MS &&
      (reset === null || reset > observedAt);
  };
  const merged = mergeCodexUsageWindows(snaps);
  if (merged.some(w => !w.id.includes("spark") && !current(w))) return { windows: [], sourceAt: null };
  const windows = merged.filter(current).map(w => {
    if (w.sourceUpdatedAt && (!sourceAt || w.sourceUpdatedAt < sourceAt)) sourceAt = w.sourceUpdatedAt;
    const five = w.id.startsWith("five_hour"), spark = w.id.includes("spark");
    return { id: w.id, label: five ? (spark ? "5 小时 · Spark" : "5 小时") : (spark ? "本周 · Spark" : "本周"), usedPercent: w.usedPercent, resetsAt: toEpochMs(w.resetsAt), lengthMinutes: five ? 300 : 10080 };
  });
  return { windows, sourceAt };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function decimal(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// The usage endpoint can return only the JSON rate_limit object, only the
// x-codex-* headers, or both. A weekly-only plan can use the primary slot.
function codexHttpWindows(body: unknown, headers: Pick<Headers, "get">, observedAt: number): QuotaWindow[] {
  const rate = record(record(body).rate_limit);
  const windows: QuotaWindow[] = [];
  for (const slot of ["primary", "secondary"] as const) {
    const row = record(rate[slot + "_window"]);
    const header = (key: string) => headers.get("x-codex-" + slot + "-" + key);
    const used = decimal(row.used_percent) ?? decimal(header("used-percent"));
    if (used === undefined || used > 100) continue;
    const seconds = decimal(row.limit_window_seconds);
    const minutes = seconds === undefined ? decimal(header("window-minutes")) : seconds / 60;
    const lengthMinutes = minutes ?? (slot === "primary" ? 300 : 10080);
    if (!Number.isSafeInteger(lengthMinutes) || lengthMinutes < 1) continue;
    const id = lengthMinutes === 300 ? "five_hour" : lengthMinutes === 10080 ? "seven_day" : "codex_" + lengthMinutes;
    if (windows.some(w => w.id === id)) continue;
    const relative = decimal(row.reset_after_seconds) ?? decimal(header("reset-after-seconds")) ?? decimal(header("resets-in-seconds"));
    const resetsAt = toEpochMs(decimal(row.reset_at)) ?? (relative && Number.isSafeInteger(relative * 1000) ? observedAt + relative * 1000 : null);
    const label = id === "five_hour" ? "5 小时" : id === "seven_day" ? "本周" : lengthMinutes + " min";
    windows.push({ id, label, lengthMinutes, usedPercent: used, resetsAt });
  }
  return windows;
}

export function createLocalQuotaSources(deps: QuotaReadersDeps = {}): Record<SchedulerEngineId, QuotaSource> {
  const home = deps.home ?? os.homedir(), cwd = path.resolve(deps.cwd ?? process.cwd()), env = deps.env ?? process.env, now = deps.now ?? Date.now;
  const fetchFn = deps.fetchImpl ?? undiciFetch, makeDispatcher = deps.createProxyDispatcher ?? ((uri: string) => new ProxyAgent(uri));
  const probeEgress = deps.probeEgressImpl ?? probeEngineEgress;

  const finalize = (
    engine: SchedulerEngineId, windows: QuotaWindow[], observedAt: number,
    extra: Partial<Pick<QuotaSnapshot, "plan" | "sourceAt" | "provider" | "balances" | "error" | "retryAfterMs">> = {},
  ): QuotaSnapshot => {
    const balances = extra.balances ?? [];
    const byok = balances.length > 0 || detectByokSignal(engine, { home, env });
    const sourceMode: QuotaSourceMode = windows.length > 0 ? "subscription" : byok ? "byok" : "unknown";
    const error = extra.error === "no_credentials" && byok && !extra.provider ? undefined : extra.error;
    return { engine, windows, nativeAccount: true, sourceMode, sourceAt: windows.length || balances.length ? extra.sourceAt ?? observedAt : null, observedAt,
      ...(extra.plan ? { plan: extra.plan } : {}), ...(extra.provider ? { provider: extra.provider } : {}),
      ...(balances.length ? { balances } : {}), ...(error ? { error } : {}),
      ...(extra.retryAfterMs != null ? { retryAfterMs: extra.retryAfterMs } : {}) };
  };

  const requestVendor = async (egressEngine: EgressEngine | undefined, url: string, init: { method?: string; headers: Record<string, string>; body?: string }) => {
    const egress = egressEngine ? probeEgress(egressEngine, deps.egressPolicy?.[egressEngine] ?? {}, deps.egressDeps ?? { home }) : undefined;
    if (egress && !egress.ok) return { ok: false as const, error: "egress_unresolved" };
    const routed = egress?.env ?? {};
    const proxyUri = (routed.HTTPS_PROXY || routed.https_proxy || routed.HTTP_PROXY || routed.http_proxy || routed.ALL_PROXY || routed.all_proxy)?.trim() || undefined;
    let dispatcher: Dispatcher | undefined;
    try {
      dispatcher = proxyUri ? makeDispatcher(proxyUri) : undefined;
      const res = await fetchFn(url, { method: init.method ?? "GET", headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}), dispatcher, redirect: "error", signal: AbortSignal.timeout(12_000) });
      if (!res.ok) {
        // An unread error stream can keep the local proxy pool open indefinitely.
        await res.body?.cancel().catch(() => {});
        const retry = Number(res.headers.get("retry-after") ?? "");
        return { ok: false as const, error: `http_${res.status}`, ...(Number.isFinite(retry) && retry > 0 ? { retryAfterMs: retry * 1000 } : {}) };
      }
      const text = await res.text();
      return { ok: true as const, body: text ? JSON.parse(text) : {}, headers: res.headers };
    } catch {
      return { ok: false as const, error: "fetch_failed" };
    } finally {
      if (dispatcher && typeof (dispatcher as { close?: () => Promise<void> }).close === "function") await dispatcher.close().catch(() => {});
    }
  };

  const sources = {} as Record<SchedulerEngineId, QuotaSource>;
  // A provider key does not imply the engine publishes account-level quota.
  for (const engine of SCHEDULER_ENGINES) {
    sources[engine] = async () => ({ ...finalize(engine, [], now(), { error: "quota_unsupported" }), accountScope: null });
  }

  type AccountRead = { scope: string | null; read: () => Promise<QuotaSnapshot> };
  const scopedSource = (
    engine: SchedulerEngineId, prepare: () => Promise<AccountRead>, recheck = false, displayOnly = false,
  ): QuotaSource => {
    const identifyAccount = async () => (await prepare()).scope;
    return Object.assign(async () => {
      let account: AccountRead;
      try { account = await prepare(); }
      catch { return { ...finalize(engine, [], now(), { error: "quota_config_unreadable" }), accountScope: null }; }
      const snap = await account.read().catch(() => finalize(engine, [], now(), { error: "quota_refresh_failed" }));
      if (recheck && account.scope) {
        const current = await identifyAccount().catch(() => null);
        if (current !== account.scope) {
          return { ...finalize(engine, [], now(), { error: "account_changed" }), accountScope: current };
        }
      }
      return { ...snap, accountScope: account.scope };
    }, { identifyAccount, ...(displayOnly ? { displayOnly: true as const } : {}) });
  };

  sources.cc = scopedSource("cc", async () => {
    const observedAt = now();
    const endpoint = endpointFor(env.ANTHROPIC_BASE_URL);
    if (endpoint?.route === "kimi") {
      const token = env.ANTHROPIC_API_KEY || env.KIMI_CODE_API_KEY || "";
      return { scope: quotaAccountScope(endpoint.url, token), read: async () => {
        if (!token) return finalize("cc", [], observedAt, { error: "no_credentials" });
        const res = await requestVendor("claude", endpoint.url, { headers: { Authorization: "Bearer " + token } });
        if (!res.ok) return finalize("cc", [], observedAt, res);
        const { windows } = parseQuotaReading({ route: "kimi" }, res.body);
        return finalize("cc", windows, observedAt, { provider: "Kimi Code", ...(windows.length ? {} : { error: "empty_payload" }) });
      } };
    }
    const cred = readJsonSync(path.join(resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude")), ".credentials.json"));
    const oauth = cred?.claudeAiOauth && typeof cred.claudeAiOauth === "object" ? (cred.claudeAiOauth as Record<string, unknown>) : null;
    const sub = typeof oauth?.subscriptionType === "string" ? oauth.subscriptionType.toLowerCase() : "";
    const tier = typeof oauth?.rateLimitTier === "string" ? oauth.rateLimitTier.toLowerCase() : "";
    const plan = sub === "max" ? (tier.includes("20x") ? "Max 20x" : tier.includes("5x") ? "Max 5x" : "Max") : sub ? sub[0].toUpperCase() + sub.slice(1) : undefined;
    const token = deps.claudeToken ? await deps.claudeToken() : (typeof oauth?.accessToken === "string" && oauth.accessToken) || (!deps.home ? await claudeAccessToken() : null);
    return { scope: quotaAccountScope("Claude Code", token), read: async () => {
      if (!token) return finalize("cc", [], observedAt, { plan, error: "no_credentials" });
      const res = await requestVendor("claude", "https://api.anthropic.com/api/oauth/usage", { headers: { Authorization: "Bearer " + token, "anthropic-beta": "oauth-2025-04-20" } });
      if (!res.ok) return finalize("cc", [], observedAt, { plan, ...res });
      const windows = parseClaudeWindows((res.body ?? {}) as Record<string, any>);
      return finalize("cc", windows, observedAt, { plan, ...(windows.length ? {} : { error: "empty_payload" }) });
    } };
  });

  sources.codex = scopedSource("codex", async () => {
    const observedAt = now(), codexHome = resolveDir(env.CODEX_HOME, path.join(home, ".codex"));
    const authFile = path.join(codexHome, "auth.json");
    const meta = await fsp.stat(authFile).catch(() => null);
    const auth = readJsonSync(authFile);
    const after = await fsp.stat(authFile).catch(() => null);
    if (meta?.ino !== after?.ino || meta?.dev !== after?.dev || meta?.ctimeMs !== after?.ctimeMs || meta?.mtimeMs !== after?.mtimeMs) {
      return { scope: null, read: async () => finalize("codex", [], observedAt, { error: "account_changed" }) };
    }
    const tokens = auth?.tokens && typeof auth.tokens === "object" ? (auth.tokens as Record<string, unknown>) : null;
    const access = auth?.auth_mode !== "apikey" && typeof tokens?.access_token === "string" ? tokens.access_token : null;
    const account = typeof tokens?.account_id === "string" ? tokens.account_id : null;
    return { scope: quotaAccountScope("Codex", access && (account || access)), read: async () => {
      if (!access || !meta) return finalize("codex", [], observedAt, { error: "no_credentials" });
      const rollout = await readLocalCodexRollouts(codexHome, meta.mtimeMs, observedAt);
      if (rollout.windows.length) return finalize("codex", rollout.windows, observedAt, { sourceAt: rollout.sourceAt });
      const headers: Record<string, string> = {
        Authorization: "Bearer " + access, originator: "codex_cli_rs", "User-Agent": "codex_cli_rs/0.0.0",
        ...(account ? { "chatgpt-account-id": account } : {}),
      };
      const res = await requestVendor("codex", "https://chatgpt.com/backend-api/codex/usage", { headers });
      if (!res.ok) return finalize("codex", [], observedAt, res);
      const returnedAccount = record(res.body).account_id;
      if (account && typeof returnedAccount === "string" && returnedAccount && returnedAccount !== account) {
        return finalize("codex", [], observedAt, { error: "account_changed" });
      }
      const windows = codexHttpWindows(res.body, res.headers, observedAt);
      return finalize("codex", windows, observedAt, windows.length ? {} : { error: "empty_payload" });
    } };
  }, true);

  sources.cursor = scopedSource("cursor", async () => {
    const observedAt = now();
    const fileToken = [path.join(home, ".cursor", "auth.json"), path.join(home, ".cursor-agent", "auth.json")].map(f => {
      try { return cursorAuthAccessToken(fs.readFileSync(f, "utf8")); } catch { return null; }
    }).find(Boolean) ?? null;
    const token = deps.cursorToken ? await deps.cursorToken() : fileToken ?? (!deps.home ? await readCursorAccessToken() : null);
    return { scope: quotaAccountScope("Cursor", token), read: async () => {
      if (!token) return finalize("cursor", [], observedAt, { error: "no_credentials" });
      const res = await requestVendor("cursor", CURSOR_PERIOD_USAGE_URL, { method: "POST", headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json", "Connect-Protocol-Version": "1" }, body: "{}" });
      if (!res.ok) return finalize("cursor", [], observedAt, res);
      const parsed = parseCursorPeriodUsage(res.body);
      if (!parsed) return finalize("cursor", [], observedAt, { error: "parse_failed" });
      const root = res.body && typeof res.body === "object" ? (res.body as Record<string, unknown>) : {};
      const startMs = toEpochMs(root.billingCycleStart ?? root.billing_cycle_start), endMs = toEpochMs(parsed.resetsAt), mins = startMs && endMs && endMs > startMs ? Math.round((endMs - startMs) / 60_000) : 43200;
      return finalize("cursor", [{ id: "billing", label: mins <= 10080 ? "本周期（7 天）" : "本期", usedPercent: parsed.usedPercent, resetsAt: endMs, lengthMinutes: mins }], observedAt);
    } };
  }, true);

  sources.grok = scopedSource("grok", async () => {
    const observedAt = now();
    let token: string | null = null;
    try { token = grokAuthAccessToken(await fsp.readFile(path.join(resolveDir(env.GROK_HOME, path.join(home, ".grok")), "auth.json"), "utf8")); } catch { /* absent */ }
    return { scope: quotaAccountScope("Grok", token), read: async () => {
      if (!token) return finalize("grok", [], observedAt, { error: "no_credentials" });
      const res = await requestVendor("grok", GROK_CREDITS_URL, { headers: { Authorization: "Bearer " + token, Accept: "application/json", "User-Agent": "grok-cli" } });
      if (!res.ok) return finalize("grok", [], observedAt, res);
      const parsed = parseGrokCreditsConfig(res.body);
      if (!parsed) return finalize("grok", [], observedAt, { error: "parse_failed" });
      const weekly = parsed.id === "weekly";
      return finalize("grok", [{ id: parsed.id, label: weekly ? "本周" : "本月", usedPercent: parsed.usedPercent, resetsAt: toEpochMs(parsed.resetsAt), lengthMinutes: weekly ? 10080 : 43200 }], observedAt);
    } };
  }, true);

  sources.kimi = scopedSource("kimi", async () => {
    const observedAt = now();
    let token = env.KIMI_CODE_API_KEY?.trim() || "";
    // Never fall back to the default account when a separate profile is active.
    const roots = env.KIMI_CODE_HOME
      ? [kimiDataDir({ ...env, HOME: home, USERPROFILE: home }, cwd)]
      : [path.join(home, ".kimi-code"), path.join(home, ".kimi")];
    for (const dir of token ? [] : roots) {
      const doc = readJsonSync(path.join(dir, "credentials", "kimi-code.json")), cand = doc?.access_token ?? doc?.accessToken ?? doc?.api_key ?? doc?.token;
      if (typeof cand === "string" && cand.trim()) { token = cand.trim(); break; }
    }
    return { scope: quotaAccountScope("Kimi Code", token), read: async () => {
      if (!token) return finalize("kimi", [], observedAt, { error: "no_credentials" });
      const res = await requestVendor("kimi", "https://api.kimi.com/coding/v1/usages", { headers: { Authorization: "Bearer " + token } });
      if (!res.ok) return finalize("kimi", [], observedAt, res);
      const { windows } = parseQuotaReading({ route: "kimi" }, res.body);
      return finalize("kimi", windows, observedAt, windows.length ? {} : { error: "empty_payload" });
    } };
  }, true);

  for (const engine of ["opencode", "pi", "dsh"] as const) {
    sources[engine] = scopedSource(engine, async () => {
      const observedAt = now();
      const contexts = engine === "dsh" ? [] : deps.dispatchContexts?.(engine) ?? [];
      const active = engine !== "dsh" && contexts.length
        ? await resolveDispatchQuotaBinding(engine, home, engineEnvironment(engine, env), contexts)
        : await resolveQuotaBinding(engine, home, cwd, env);
      return { scope: bindingScope(active), read: async () => {
        const { endpoint, credential, provider } = active;
        if (!endpoint || !credential) return finalize(engine, [], observedAt, { provider, error: active.error ?? "no_credentials" });
        const res = await requestVendor(engine === "pi" ? "pi" : undefined, endpoint.url,
          { headers: { Authorization: "Bearer " + credential, Accept: "application/json" } });
        if (!res.ok) return finalize(engine, [], observedAt, { provider, ...res });
        const { windows, balances } = parseQuotaReading(endpoint, res.body);
        return finalize(engine, windows, observedAt, { provider, balances,
          ...(windows.length || balances?.length ? {} : { error: "empty_payload" }) });
      } };
    }, true, true);
  }

  const byok = deps.byok;
  if (byok) {
    for (const engine of BYOK_ENGINES) {
      const native = sources[engine];
      const state = (error: string, accountScope: string | null, provider?: string): QuotaSnapshot =>
        ({ engine, windows: [], error, accountScope, provider, sourceAt: null, observedAt: now(), sourceMode: "byok" });
      const read = async (): Promise<QuotaSnapshot> => {
        let selected;
        try { selected = byok.selection(engine); }
        catch { return state("byok_state_unavailable", null); }
        if (!selected) {
          const result = await native();
          try {
            const current = byok.selection(engine);
            return current ? state("account_changed", byokScope(current)) : result;
          } catch { return state("byok_state_unavailable", null); }
        }
        const scope = byokScope(selected);
        const provider = byokProviderLabel(selected.provider) + " · " + selected.name;
        if (!selected.account) return state("byok_key_missing", scope, provider);
        if (!byok.available) return state("byok_keychain_unsupported", scope, provider);
        const endpoint = endpointFor(selected.account.baseUrl);
        if (!endpoint) return state("byok_quota_unavailable", scope, provider);
        let key: string;
        try { key = byok.key(selected.account); }
        catch (err) {
          return state(err instanceof ByokError ? err.message : "byok_keychain_unavailable", scope, provider);
        }
        const res = await requestVendor(EGRESS_FOR_ENGINE[engine], endpoint.url, {
          headers: { Authorization: "Bearer " + key, Accept: "application/json" },
        });
        try {
          const current = byok.selection(engine);
          if (!current || byokScope(current) !== scope) return state("account_changed", current ? byokScope(current) : null);
        } catch { return state("byok_state_unavailable", null); }
        if (!res.ok) return { ...state(res.error, scope, provider), retryAfterMs: res.retryAfterMs };
        const { windows, balances } = parseQuotaReading(endpoint, res.body);
        const at = now();
        return {
          engine, windows, provider, balances, accountScope: scope,
          sourceMode: "byok", observedAt: at, sourceAt: at,
          ...(!windows.length && !balances?.length ? { error: "empty_payload" } : {}),
        };
      };
      sources[engine] = Object.assign(read, {
        identifyAccount: async () => {
          const selected = byok.selection(engine);
          return selected ? byokScope(selected) : (await native.identifyAccount?.()) ?? null;
        },
        // Preserve the original native provider's admission semantics.
        ...(native.displayOnly ? { displayOnly: true as const } : {}),
      });
    }
  }

  return sources;
}
