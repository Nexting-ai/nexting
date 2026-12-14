import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseEnv } from "node:util";
import type { fetch as undiciFetch, Dispatcher } from "undici";
import { resolveCli } from "../cli-paths.js";
import { CURSOR_PERIOD_USAGE_URL, parseCursorPeriodUsage } from "../cursor/cursor-official-usage.js";
import { probeEngineEgress, type EgressEngine, type EgressProbeDeps, type EngineEgressPolicy } from "../engine-egress.js";
import { GROK_CREDITS_URL, parseGrokCreditsConfig } from "../engine/grok/usage.js";
import { mergeCodexUsageWindows, snapshotsFromRolloutText, type CodexRateLimits, type UsageWindow } from "../usage-fetch.js";
import { BYOK_ENGINES, ByokError, FRESH_MS, byokProviderLabel, byokScope, type ByokStore } from "../scheduler/index.js";
import { EGRESS_FOR_ENGINE, engineEnvironment, toEpochMs } from "./cli-runner.js";
import { createKimiQuotaSource, createAntigravityQuotaSource } from "./native-cli-quota.js";
import { claudeLogin, codexLogin, cursorLogin, grokLogin, matchesCodexLogin } from "./quota-login.js";
import { grokMembership } from "./grok-account.js";
import { membership, record, type Membership } from "./quota-membership.js";
import { vendorReader } from "./quota-vendor.js";
import { bindingScope, endpointFor, parseQuotaReading, quotaAccountScope, resolveDispatchQuotaBinding, resolveQuotaBinding } from "./quota-accounts.js";
import { isDispatchQuotaEngine, type DispatchQuotaContext, type DispatchQuotaEngine, type QuotaSnapshot, type QuotaSource, type QuotaSourceMode, type QuotaWindow, type SchedulerEngineId } from "./types.js";

export type QuotaReadersDeps = {
  byok?: ByokStore;
  platform?: NodeJS.Platform;
  readKeychain?: (service: string) => Promise<string | null>;
  codexDesktopLogin?: boolean;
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
  if (engine === "hermes") {
    try {
      const file = path.join(resolveDir(env.HERMES_HOME, path.join(home, ".hermes")), ".env");
      const meta = fs.lstatSync(file);
      if (!meta.isFile() || meta.size > 512 * 1024) return false;
      const vars = parseEnv(fs.readFileSync(file, "utf8"));
      return BYOK_ENV_KEYS.hermes.some(key => vars[key]?.trim());
    } catch { return false; }
  }
  return false;
}

// Read the selected install's version without executing the CLI or choosing
// the newest entry in an unrelated versions directory.
function claudeVersion(home: string, env: NodeJS.ProcessEnv, deps: QuotaReadersDeps): string | undefined {
  try {
    const selected = resolveCli("claude", { home, env, platform: deps.platform, ...(deps.home ? { systemBinDirs: [] } : {}) });
    const file = fs.realpathSync(selected.path);
    if (path.dirname(file).endsWith(path.join("claude", "versions")) && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(path.basename(file))) {
      return path.basename(file);
    }
    const dir = path.basename(path.dirname(file)) === "bin" ? path.dirname(path.dirname(file)) : path.dirname(file);
    if (path.basename(dir) !== "claude-code") return;
    const pkg = readJsonSync(path.join(dir, "package.json"));
    if (pkg?.name === "@anthropic-ai/claude-code" && typeof pkg.version === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,6}$/.test(pkg.version)) return pkg.version;
  } catch { /* Optional metadata. Never substitute a made-up version. */ }
}

function parseClaudeWindows(payload: Record<string, any>): QuotaWindow[] {
  const out: QuotaWindow[] = [];
  const push = (id: string, label: string, used: unknown, resets: unknown, lengthMinutes: number) => {
    if (out.some(w => w.id === id) || typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return;
    const resetsAt = toEpochMs(resets);
    out.push({ id, label, usedPercent: used, resetsAt, lengthMinutes,
      ...(id.startsWith("seven_day_") ? { displayOnly: true } : {}) });
  };
  for (const item of Array.isArray(payload.limits) ? payload.limits : []) {
    const model = item?.scope?.model?.display_name;
    if (item?.kind === "session") push("five_hour", "5 小时", item.percent, item.resets_at, 300);
    else if (item?.kind === "weekly_all") push("seven_day", "本周", item.percent, item.resets_at, 10080);
    else if (typeof model === "string" && /^(opus|sonnet|haiku|fable)(?: [0-9.]+)?$/i.test(model)) push(`seven_day_${model.toLowerCase().replace(/\s+/g, "_")}`, `本周 · ${model}`, item.percent, item.resets_at, 10080);
  }
  if (payload.five_hour) push("five_hour", "5 小时", payload.five_hour.utilization, payload.five_hour.resets_at, 300);
  if (payload.seven_day) push("seven_day", "本周", payload.seven_day.utilization, payload.seven_day.resets_at, 10080);
  for (const [k, v] of Object.entries(payload)) if (/^seven_day_(?:opus|sonnet|haiku|fable|oauth_apps|cowork)$/.test(k) && v && typeof v === "object" && typeof (v as any).utilization === "number") {
    const s = k.slice("seven_day_".length); push(k, `本周 · ${s[0].toUpperCase() + s.slice(1)}`, (v as any).utilization, (v as any).resets_at, 10080);
  }
  return out;
}

async function readLocalCodexRollouts(codexHome: string, login: Awaited<ReturnType<typeof codexLogin>>, observedAt: number) {
  const accountSince = login.since!;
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
      if (first?.type !== "session_meta" || !matchesCodexLogin(login, first.payload)) continue;
      const startedAt = typeof first.timestamp === "string" ? Date.parse(first.timestamp) : NaN;
      if (!Number.isFinite(startedAt) || startedAt < accountSince) continue;
      const tail = bytesRead === size ? bytesRead : (await fh.read(prefix, 0, prefix.length, size - prefix.length)).bytesRead;
      snaps.push(...snapshotsFromRolloutText(prefix.toString("utf8", 0, tail), startedAt).filter(row => matchesCodexLogin(login, row)));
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
    return { id: w.id, label: five ? (spark ? "5 小时 · Spark" : "5 小时") : (spark ? "本周 · Spark" : "本周"), usedPercent: w.usedPercent, resetsAt: toEpochMs(w.resetsAt), lengthMinutes: five ? 300 : 10080, ...(spark ? { displayOnly: true } : {}) };
  });
  const latestAt = Math.max(...merged.filter(w => !w.id.includes("spark") && current(w)).map(w => w.sourceUpdatedAt!));
  const latest = snaps.find(row => row.sourceUpdatedAt === latestAt);
  return { windows, sourceAt, info: membership({ plan_type: record(latest).plan_type }, "session") };
}

function decimal(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// The usage endpoint can return only the JSON rate_limit object, only the
// x-codex-* headers, or both. A weekly-only plan can use the primary slot.
function codexHttpWindows(body: unknown, headers: Pick<Headers, "get">, observedAt: number): QuotaWindow[] {
  const data = record(body);
  const rate = record(data.rate_limit);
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
  // A model-specific allowance must never authorize or block other models.
  if (Array.isArray(data.additional_rate_limits)) {
    const spark = data.additional_rate_limits.find(row =>
      /(?:spark|bengalfox)/i.test(String(row?.limit_name ?? row?.metered_feature ?? "")));
    if (spark?.rate_limit) {
      const extra = codexHttpWindows({ rate_limit: spark.rate_limit }, { get: () => null }, observedAt);
      for (const item of extra) windows.push({ ...item, id: item.id + "_spark", label: item.label + " · Spark", displayOnly: true });
    }
  }
  return windows;
}

export function createLocalQuotaSources(deps: QuotaReadersDeps = {}): Record<SchedulerEngineId, QuotaSource> {
  const home = deps.home ?? os.homedir(), cwd = path.resolve(deps.cwd ?? process.cwd()), env = deps.env ?? process.env, now = deps.now ?? Date.now;
  const requestVendor = vendorReader(deps, home, now);

  const finalize = (
    engine: SchedulerEngineId, windows: QuotaWindow[], observedAt: number,
    extra: Membership & Pick<QuotaSnapshot, "usageSource" | "provider" | "balances" | "error" | "retryAfterMs"> & { sourceAt?: number | null } = {},
  ): QuotaSnapshot => {
    const balances = extra.balances ?? [];
    const byok = balances.length > 0 || detectByokSignal(engine, { home, env: engine === "codex" && deps.codexDesktopLogin ? {} : env });
    const sourceMode: QuotaSourceMode = windows.length > 0 || extra.plan ? "subscription" : byok ? "byok" : "unknown";
    const error = extra.error === "no_credentials" && byok && !extra.provider ? undefined : extra.error;
    const hasUsage = windows.length > 0 || balances.length > 0;
    return { engine, windows, nativeAccount: true, sourceMode, sourceAt: hasUsage ? extra.sourceAt ?? observedAt : null, observedAt,
      ...(hasUsage ? { usageSource: extra.usageSource ?? "provider" } : {}),
      ...(extra.plan ? { plan: extra.plan } : {}), ...(extra.provider ? { provider: extra.provider } : {}),
      ...(extra.subscriptionIssue ? { subscriptionIssue: extra.subscriptionIssue } : {}),
      ...(extra.identitySource ? { identitySource: extra.identitySource } : {}),
      ...(extra.planTier != null ? { planTier: extra.planTier } : {}),
      ...(extra.billingModel ? { billingModel: extra.billingModel } : {}),
      ...(extra.planSource ? { planSource: extra.planSource } : {}),
      ...(extra.subscriptionStatus ? { subscriptionStatus: extra.subscriptionStatus } : {}),
      ...(extra.purchaseChannel ? { purchaseChannel: extra.purchaseChannel } : {}),
      ...(extra.renewsAt ? { renewsAt: extra.renewsAt } : {}),
      ...(extra.autoRenew != null ? { autoRenew: extra.autoRenew } : {}),
      ...(balances.length ? { balances } : {}), ...(error ? { error } : {}),
      ...(extra.retryAfterMs != null ? { retryAfterMs: extra.retryAfterMs } : {}) };
  };

  const sources = {} as Record<SchedulerEngineId, QuotaSource>;
  type AccountRead = { scope: string | null; read: (fresh?: boolean) => Promise<QuotaSnapshot> };
  const scopedSource = (
    engine: SchedulerEngineId, prepare: () => Promise<AccountRead>, recheck = false, displayOnly = false,
  ): QuotaSource => {
    const identifyAccount = async () => (await prepare()).scope;
    return Object.assign(async (request?: { fresh?: boolean }) => {
      let account: AccountRead;
      try { account = await prepare(); }
      catch { return { ...finalize(engine, [], now(), { error: "quota_config_unreadable" }), accountScope: null }; }
      const snap = await account.read(request?.fresh).catch(() => finalize(engine, [], now(), { error: "quota_refresh_failed" }));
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
    const settingsRoot = resolveDir(env.CLAUDE_CONFIG_DIR, path.join(home, ".claude"));
    const bases = ["settings.json", "settings.local.json"].map(name =>
      record(readJsonSync(path.join(settingsRoot, name))?.env).ANTHROPIC_BASE_URL);
    if (bases.some(base => base && base !== env.ANTHROPIC_BASE_URL && base !== "https://api.anthropic.com")) {
      return { scope: null, read: async () => finalize("cc", [], observedAt, { error: "provider_quota_unknown" }) };
    }
    const endpoint = endpointFor(env.ANTHROPIC_BASE_URL);
    if (endpoint?.route === "kimi") {
      const token = env.ANTHROPIC_API_KEY || env.KIMI_CODE_API_KEY || "";
      return { scope: quotaAccountScope(endpoint.url, token), read: async () => {
        if (!token) return finalize("cc", [], observedAt, { error: "no_credentials" });
        const res = await requestVendor("claude", endpoint.url, { headers: { Authorization: "Bearer " + token } });
        if (!res.ok) return finalize("cc", [], observedAt, res);
        const { windows } = parseQuotaReading({ route: "kimi" }, res.body);
        return finalize("cc", windows, observedAt, { provider: "Kimi Code", ...membership(res.body), ...(windows.length ? {} : { error: "empty_payload" }) });
      } };
    }
    if (env.ANTHROPIC_BASE_URL && !/^https:\/\/api\.anthropic\.com\/?$/.test(env.ANTHROPIC_BASE_URL)) {
      return { scope: null, read: async () => finalize("cc", [], observedAt, { error: "provider_quota_unknown" }) };
    }
    const { token, info, error } = detectByokSignal("cc", { home, env }) ? {} : await claudeLogin(deps, home, env, observedAt);
    return { scope: quotaAccountScope("Claude Code", token), read: async () => {
      if (!token) return finalize("cc", [], observedAt, { error: error ?? "no_credentials" });
      const version = claudeVersion(home, env, deps);
      const res = await requestVendor("claude", "https://api.anthropic.com/api/oauth/usage", { headers: {
        Authorization: "Bearer " + token, "anthropic-beta": "oauth-2025-04-20",
        ...(version ? { "User-Agent": "claude-code/" + version + " (Nexting)" } : {}),
      } });
      if (!res.ok) return finalize("cc", [], observedAt, { ...info, ...res });
      const windows = parseClaudeWindows(record(res.body));
      return finalize("cc", windows, observedAt, { ...info, ...membership(res.body), ...(windows.length ? {} : { error: "empty_payload" }) });
    } };
  }, true);

  sources.codex = scopedSource("codex", async () => {
    const observedAt = now();
    if (!deps.codexDesktopLogin && env.CODEX_HOME && !path.isAbsolute(env.CODEX_HOME)) {
      return { scope: null, read: async () => finalize("codex", [], observedAt, { error: "quota_config_unreadable" }) };
    }
    const codexHome = resolveDir(deps.codexDesktopLogin ? undefined : env.CODEX_HOME, path.join(home, ".codex"));
    const login = await codexLogin(codexHome, !!deps.codexDesktopLogin, observedAt);
    const { token, account, info } = login;
    return { scope: login.scope ?? null, read: async fresh => {
      if (!token) return finalize("codex", [], observedAt, { error: login.error ?? "no_credentials" });
      if (!fresh) {
        const rollout = await readLocalCodexRollouts(codexHome, login, observedAt);
        if (rollout.windows.length) return finalize("codex", rollout.windows, observedAt,
          { ...info, ...rollout.info, sourceAt: rollout.sourceAt, usageSource: "session" });
      }
      const headers: Record<string, string> = {
        Authorization: "Bearer " + token, originator: "codex_cli_rs", "User-Agent": "codex_cli_rs/0.0.0",
        ...(account ? { "chatgpt-account-id": account } : {}),
      };
      const res = await requestVendor("codex", "https://chatgpt.com/backend-api/codex/usage", { headers });
      if (!res.ok) return finalize("codex", [], observedAt, { ...info, ...res });
      if (!matchesCodexLogin(login, res.body)) return finalize("codex", [], observedAt, { error: "account_changed" });
      const windows = codexHttpWindows(res.body, res.headers, observedAt);
      return finalize("codex", windows, observedAt, { ...info, ...membership(res.body), ...(windows.length ? {} : { error: "empty_payload" }) });
    } };
  }, true);

  sources.cursor = scopedSource("cursor", async () => {
    const observedAt = now();
    if (env.CURSOR_AUTH_TOKEN?.trim()) {
      return { scope: null, read: async () => finalize("cursor", [], observedAt, { error: "account_ambiguous" }) };
    }
    const { token, info, error } = detectByokSignal("cursor", { home, env }) ? {} : await cursorLogin(deps, home, env);
    return { scope: quotaAccountScope("Cursor", token), read: async () => {
      if (!token) return finalize("cursor", [], observedAt, { error: error ?? "no_credentials" });
      const res = await requestVendor("cursor", CURSOR_PERIOD_USAGE_URL, { method: "POST", headers: { Authorization: "Bearer " + token, Accept: "application/json", "Content-Type": "application/json", "Connect-Protocol-Version": "1" }, body: "{}" });
      if (!res.ok) return finalize("cursor", [], observedAt, { ...info, ...res });
      const root = record(res.body);
      const evidence = { ...info, ...membership(root) };
      const plan = record(root.planUsage ?? root.plan_usage ?? root);
      const used = plan.totalPercentUsed ?? plan.total_percent_used ?? plan.autoPercentUsed ?? plan.auto_percent_used;
      const parsed = parseCursorPeriodUsage(root);
      if (!parsed || (used != null && (decimal(used) ?? Infinity) > 100) ||
          (used == null && (decimal(plan.remaining) ?? Infinity) > (decimal(plan.limit) ?? 0))) {
        return finalize("cursor", [], observedAt, { ...evidence, error: "parse_failed" });
      }
      const startMs = toEpochMs(root.billingCycleStart ?? root.billing_cycle_start), endMs = toEpochMs(parsed.resetsAt);
      const mins = startMs && endMs && endMs > startMs ? Math.round((endMs - startMs) / 60_000) : 43200;
      return finalize("cursor", [{ id: "billing", label: mins === 10080 ? "本周期（7 天）" : "本期", usedPercent: parsed.usedPercent, resetsAt: endMs, lengthMinutes: mins }], observedAt, evidence);
    } };
  }, true);

  sources.grok = scopedSource("grok", async () => {
    const observedAt = now();
    const login = detectByokSignal("grok", { home, env }) ? {} : await grokLogin(env.GROK_HOME || path.join(home, ".grok"), observedAt, env);
    const { token, error } = login;
    return { scope: quotaAccountScope("Grok", token), read: async () => {
      if (!token) return finalize("grok", [], observedAt, { error: error ?? "no_credentials" });
      const res = await requestVendor("grok", GROK_CREDITS_URL, { headers: { Authorization: "Bearer " + token, Accept: "application/json", "User-Agent": "grok-cli" } });
      if (!res.ok) return finalize("grok", [], observedAt, res);
      const root = record(res.body), config = record(root.config ?? root);
      const evidence = await grokMembership(login, res.body, requestVendor);
      if (evidence.error) return finalize("grok", [], observedAt, evidence);
      const product = Array.isArray(config.productUsage) ? config.productUsage.find(row => row?.product === "GrokBuild") : null;
      const used = product?.usagePercent ?? config.creditUsagePercent;
      const parsed = parseGrokCreditsConfig(res.body);
      if (!parsed || (decimal(used) ?? Infinity) > 100) return finalize("grok", [], observedAt, { ...evidence, error: "parse_failed" });
      const weekly = parsed.id === "weekly";
      return finalize("grok", [{ id: parsed.id, label: weekly ? "本周" : parsed.id === "credits" ? "点数" : "本月",
        usedPercent: parsed.usedPercent, resetsAt: toEpochMs(parsed.resetsAt), lengthMinutes: weekly ? 10080 : 43200 }], observedAt, evidence);
    } };
  }, true);

  const cliDeps = { home, cwd, env, now, requestVendor, probeEgressImpl: deps.probeEgressImpl,
    egressPolicy: deps.egressPolicy, egressDeps: deps.egressDeps };
  sources.kimi = createKimiQuotaSource(cliDeps);
  sources.antigravity = createAntigravityQuotaSource(cliDeps);

  for (const engine of ["opencode", "pi", "dsh", "hermes", "openclaw"] as const) {
    sources[engine] = scopedSource(engine, async () => {
      const observedAt = now();
      const contexts = isDispatchQuotaEngine(engine) ? deps.dispatchContexts?.(engine) ?? [] : [];
      const active = isDispatchQuotaEngine(engine) && contexts.length
        ? await resolveDispatchQuotaBinding(engine, home, engineEnvironment(engine, env), contexts)
        : await resolveQuotaBinding(engine, home, cwd, env);
      return { scope: bindingScope(active), read: async () => {
        const { endpoint, credential, provider } = active;
        if (!endpoint || !credential) return finalize(engine, [], observedAt, { provider, error: active.error ?? "no_credentials" });
        const res = await requestVendor(engine === "pi" ? "pi" : undefined, endpoint.url,
          { headers: { Authorization: "Bearer " + credential, Accept: "application/json" } });
        if (!res.ok) return finalize(engine, [], observedAt, { provider, ...res });
        const { windows, balances } = parseQuotaReading(endpoint, res.body);
        return finalize(engine, windows, observedAt, { provider, balances, ...membership(res.body),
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
      const read = async (request?: { fresh?: boolean }): Promise<QuotaSnapshot> => {
        let selected;
        try { selected = byok.selection(engine); }
        catch { return state("byok_state_unavailable", null); }
        if (!selected) {
          const result = await native(request);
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
          engine, windows, provider, balances, accountScope: scope, ...membership(res.body),
          sourceMode: "byok", observedAt: at, sourceAt: at, usageSource: "provider",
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
