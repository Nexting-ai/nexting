import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { Client } from "undici";
import { resolveCliForLaunch } from "../cli-paths.js";
import { applyEngineEgress, probeEngineEgress } from "../engine-egress.js";
import { engineEnvironment, spawnPortableChild, toEpochMs, waitForProcessGroupExit } from "./cli-runner.js";
import { antigravityLogin, antigravityPlan, antigravityScope, antigravityStatusLine } from "./antigravity-account.js";
import { kimiDataDir } from "./kimi-usage.js";
import { parseQuotaReading, quotaAccountScope } from "./quota-accounts.js";
import { record } from "./quota-membership.js";
import type { QuotaSnapshot, QuotaSource, QuotaVendorRequest, QuotaWindow, StepRunnerDeps } from "./types.js";

type Dependencies = Pick<StepRunnerDeps, "probeEgressImpl" | "egressPolicy" | "egressDeps"> & {
  home: string; cwd: string; env: NodeJS.ProcessEnv; now: () => number;
  requestVendor: QuotaVendorRequest;
};
type Engine = "kimi" | "antigravity";
class UsageError extends Error {}

function failure(error: unknown): string {
  return error instanceof UsageError ? error.message : "quota_refresh_failed";
}

function empty(engine: Engine, deps: Dependencies, error?: string, accountScope: string | null = null): QuotaSnapshot {
  return { engine, nativeAccount: true, accountScope, sourceMode: "unknown", sourceAt: null, observedAt: deps.now(),
    windows: [], ...(error ? { error } : {}) };
}

// agy emits a single document before exiting. Kimi emits a single ready line
// and stays alive while we use its ephemeral, process-local API.
async function readCli<T>(
  bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  read: (text: string, signal: AbortSignal) => Promise<T>, server = false, timeout = 18_000,
): Promise<T> {
  const { child, detachedGroup } = spawnPortableChild(bin, args, cwd, env);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new UsageError("fetch_timeout")), timeout);
  try {
    const text = await new Promise<string>((resolve, reject) => {
      let data = "";
      const fail = () => controller.abort();
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      child.on("error", fail);
      child.on("close", code => !server && code === 0 ? resolve(data) : fail());
      child.stdin?.on("error", fail).end();
      child.stderr?.on("error", fail).resume();
      child.stdout?.on("error", fail).setEncoding("utf8").on("data", (chunk: string) => {
        if (controller.signal.aborted) return;
        data += chunk;
        if (data.length > 256 * 1024) return fail();
        if (server && data.includes("\n")) resolve(data.slice(0, data.indexOf("\n")));
      });
    });
    return await read(text, controller.signal);
  } catch (error) {
    if (controller.signal.reason instanceof UsageError) throw controller.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
    if (detachedGroup || (child.exitCode === null && child.signalCode === null)) {
      await waitForProcessGroupExit(child, detachedGroup, true);
    }
  }
}

function loopback(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(value);
  return !!match && Number(match[1]) <= 65535;
}

function kimiEnvironment(deps: Dependencies, dir: string): NodeJS.ProcessEnv | null {
  const { home, env } = deps;
  const base = { ...engineEnvironment("kimi", env, false), HOME: home, USERPROFILE: home, KIMI_CODE_HOME: dir };
  const egress = (deps.probeEgressImpl ?? probeEngineEgress)("kimi", deps.egressPolicy?.kimi ?? {}, deps.egressDeps ?? { home });
  const proxy = env.NEXTING_KIMI_USAGE_PROXY;
  if (proxy === undefined) {
    if (!egress.ok) return null;
    const routed: NodeJS.ProcessEnv = applyEngineEgress(base, egress);
    if (egress.category === "proxied") routed.NODE_USE_ENV_PROXY = "1";
    return routed;
  }
  // Only a host-preflighted loopback proxy may fill the specific evidence gap
  // of an unreadable Kimi process. Never resolve a conflict or enable dispatch.
  if (!loopback(proxy)) return null;
  if (egress.ok) {
    const urls = Object.entries(egress.env).filter(([key]) => /^(https?|all)_proxy$/i.test(key));
    if (egress.category !== "proxied" || !urls.length || urls.some(([, url]) => url !== proxy)) return null;
  } else if (egress.evidence !== "live-agent" || egress.reason !== "unreadable") return null;
  return { ...base, NEXTING_ENGINE_EGRESS: "proxied", NODE_USE_ENV_PROXY: "1",
    HTTPS_PROXY: proxy, HTTP_PROXY: proxy, ALL_PROXY: proxy, https_proxy: proxy, http_proxy: proxy, all_proxy: proxy };
}

type Login = { token: string; scope: string; dir?: string };

async function kimiLogin({ home, env, cwd }: Dependencies): Promise<Login | null> {
  const login = (token: string, dir?: string) => ({ token, dir, scope: quotaAccountScope("Kimi Code", token)! });
  const key = env.KIMI_CODE_API_KEY?.trim();
  if (key) return login(key);
  if (env.KIMI_API_KEY?.trim() || env.MOONSHOT_API_KEY?.trim()) return null;
  const current = kimiDataDir({ ...env, HOME: home, USERPROFILE: home }, cwd);
  // A legacy file is eligible only if there is no current profile credential.
  for (const dir of env.KIMI_CODE_HOME ? [current] : [current, path.join(home, ".kimi")]) {
    const file = path.join(dir, "credentials", "kimi-code.json");
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
      .catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 512 * 1024) return null;
      const doc = record(JSON.parse(await handle.readFile("utf8")));
      const token = doc.access_token ?? doc.accessToken ?? doc.api_key ?? doc.token;
      if (typeof token !== "string" || !/^[!-~]{1,32768}$/.test(token.trim())) return null;
      return login(token.trim(), dir === current && (doc.access_token || doc.accessToken) ? dir : undefined);
    } finally { await handle.close(); }
  }
  return null;
}

const kimiPlans = ["Free", "Go", "Plus", "Pro", "Max", "Ultra", "Andante", "Moderato", "Allegretto", "Allegro", "Vivace", "Team", "Business", "Enterprise"];

function kimiWindows(quota: unknown): QuotaWindow[] {
  const usages = record(record(quota).usages);
  const windows: QuotaWindow[] = [];
  // monthCode is the portion spent on code within the shared monthly pool.
  // It does not have a separate remaining allowance.
  for (const [field, id, label, lengthMinutes] of [
    ["limit5h", "five_hour", "5 小时", 300], ["limit7d", "seven_day", "本周", 10080],
    ["monthTotal", "month_total", "本月 · 总额度", 43200],
  ] as const) {
    const { usedRatio, resetAt } = record(usages[field]);
    if (typeof usedRatio === "number" && usedRatio >= 0 && usedRatio <= 1) {
      windows.push({ id, label, lengthMinutes, usedPercent: usedRatio * 100, resetsAt: toEpochMs(resetAt) });
    }
  }
  return windows;
}

async function kimiWeb(deps: Dependencies, bin: string, dir: string, env: NodeJS.ProcessEnv): Promise<QuotaSnapshot> {
  return readCli(bin, ["web", "--port", "0", "--json"], deps.home, env, async (text, signal) => {
    const { origin, token } = record(JSON.parse(text));
    if (!loopback(origin) || typeof token !== "string" || !/^[!-~]{1,2048}$/.test(token)) {
      return empty("kimi", deps, "cli_invalid_origin");
    }
    // A private Client bypasses ambient proxy dispatchers. Never follow a
    // redirect or send the local server token to a provider.
    const client = new Client(origin, { maxResponseSize: 256 * 1024 });
    const get = async (route: "usage" | "userinfo") => {
      const result = await client.request({ method: "GET", path: "/api/v1/oauth/" + route,
        headers: { authorization: "Bearer " + token }, signal });
      if (result.statusCode !== 200) {
        await result.body.dump();
        throw new UsageError("http_" + result.statusCode);
      }
      const body = record(await result.body.json()), data = record(body.data);
      if (data.kind === "error" && typeof data.status === "number" && Number.isInteger(data.status) &&
          data.status >= 400 && data.status <= 599) throw new UsageError("http_" + data.status);
      if (body.code !== 0 || data.kind !== "ok") throw new UsageError("parse_failed");
      return data;
    };
    let scope: string | null = null;
    try {
      // The first request may renew OAuth. Pin the resulting credential, then
      // bracket usage with profile reads since usage itself carries no ID.
      const first = record((await get("userinfo")).userInfo);
      const active = await kimiLogin(deps);
      if (!active || active.dir !== dir || typeof first.userId !== "string" || !first.userId.trim()) {
        return empty("kimi", deps, "account_ambiguous");
      }
      scope = active.scope;
      const usage = await get("usage");
      const last = record((await get("userinfo")).userInfo);
      const current = await kimiLogin(deps);
      if (current?.dir !== dir || current.scope !== active.scope ||
          ["userId", "globalId", "region", "workspaceName"].some(key => last[key] !== first[key]) ||
          [usage.userId, record(usage.quota).userId].some(id => id !== undefined && id !== first.userId)) {
        return empty("kimi", deps, "account_changed");
      }
      const windows = kimiWindows(usage.quota);
      // The ledger may be opened again without the query-only route. Keep
      // these readings display-only even across that restart.
      if (deps.env.NEXTING_KIMI_USAGE_PROXY !== undefined) {
        for (const window of windows) window.displayOnly = true;
      }
      const level = typeof last.userLevelName === "string" ? last.userLevelName.trim().replace(/^Kimi (?:Code )?/i, "") : "";
      const plan = kimiPlans.find(name => name.toLowerCase() === level.toLowerCase());
      const snap = empty("kimi", deps, windows.length ? undefined : "empty_payload", active.scope);
      return { ...snap, windows, identitySource: "provider" as const, usageSource: "cli" as const, sourceMode: "subscription" as const,
        sourceAt: windows.length ? snap.observedAt : null, ...(plan ? { plan, planSource: "account" as const } : {}) };
    } catch (e) {
      // Preserve backoff for the same account, including after an OAuth
      // renewal. The caller checks this scope again after server shutdown.
      if (e instanceof UsageError && /^http_(429|5\d\d)$/.test(e.message)) {
        return empty("kimi", deps, e.message, scope ?? (await kimiLogin(deps))?.scope);
      }
      throw e;
    } finally { await client.destroy(); }
  }, true);
}

export function createKimiQuotaSource(deps: Dependencies): QuotaSource {
  const identifyAccount = async () => (await kimiLogin(deps))?.scope ?? null;
  const read = async (): Promise<QuotaSnapshot> => {
    let scope: string | undefined;
    try {
      const login = await kimiLogin(deps);
      if (!login) {
        if (deps.env.KIMI_API_KEY?.trim() || deps.env.MOONSHOT_API_KEY?.trim()) {
          return { ...empty("kimi", deps), sourceMode: "byok" };
        }
        return empty("kimi", deps, "no_credentials");
      }
      scope = login.scope;
      if (login.dir) {
        let bin: string | undefined;
        try { bin = resolveCliForLaunch("kimi", deps); }
        catch (e) { if (!(e instanceof Error && e.message === "cli_not_found")) return empty("kimi", deps, "cli_unavailable"); }
        if (bin) {
          const env = kimiEnvironment(deps, login.dir);
          if (!env) return empty("kimi", deps, "egress_unresolved", login.scope);
          const snap = await kimiWeb(deps, bin, login.dir, env);
          if (snap.accountScope && snap.accountScope !== await identifyAccount()) return empty("kimi", deps, "account_changed");
          return snap;
        }
      }
      // Continue supporting raw API keys and legacy installs. This path can
      // never consume the host's CLI-only proxy, even after a CLI failure.
      if (deps.env.NEXTING_KIMI_USAGE_PROXY !== undefined) return empty("kimi", deps, "egress_unresolved", login.scope);
      const result = await deps.requestVendor("kimi", "https://api.kimi.com/coding/v1/usages",
        { headers: { Authorization: "Bearer " + login.token } });
      if (login.scope !== await identifyAccount()) return empty("kimi", deps, "account_changed");
      if (!result.ok) return { ...empty("kimi", deps, result.error, login.scope), retryAfterMs: result.retryAfterMs };
      const { windows } = parseQuotaReading({ route: "kimi" }, result.body);
      const snap = empty("kimi", deps, windows.length ? undefined : "empty_payload", login.scope);
      return windows.length ? { ...snap, windows, usageSource: "provider", sourceMode: "subscription", sourceAt: snap.observedAt } : snap;
    } catch (e) {
      const error = failure(e);
      if (scope && !/^http_40[13]$/.test(error)) {
        const current = await identifyAccount().catch(() => null);
        if (scope !== current) return empty("kimi", deps, "account_changed");
        return empty("kimi", deps, error, scope);
      }
      return empty("kimi", deps, error);
    }
  };
  return Object.assign(read, { identifyAccount,
    ...(deps.env.NEXTING_KIMI_USAGE_PROXY !== undefined ? { displayOnly: true as const } : {}) });
}

function antigravityWindows(doc: Record<string, unknown>): QuotaWindow[] {
  const command = record(doc.command);
  const { groups } = record(command.data);
  if (doc.status !== "SUCCESS" || command.name !== "usage" || !Array.isArray(groups) || doc.conversation_id ||
      (doc.num_turns !== undefined && doc.num_turns !== 0)) return [];
  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    const { name, buckets } = record(group);
    if (typeof name !== "string" || !/^[\p{L}\p{N} .&+()/-]{1,64}$/u.test(name) || !Array.isArray(buckets)) continue;
    for (const bucket of buckets) {
      const { id, window, remaining_fraction: remaining, reset_time: reset, disabled } = record(bucket);
      if (disabled === true) continue;
      if (typeof id !== "string" || !/^[a-zA-Z0-9._-]{1,96}$/.test(id) || windows.some(w => w.id === id)) continue;
      if (typeof remaining !== "number" || !(remaining >= 0 && remaining <= 1)) continue;
      const short = window === "5h" || window === "five_hour";
      if (!short && window !== "weekly") continue;
      const resetsAt = toEpochMs(reset);
      windows.push({ id, label: name + (short ? " · 5 小时" : " · 本周"), lengthMinutes: short ? 300 : 10080,
        usedPercent: 100 - remaining * 100, resetsAt: resetsAt && resetsAt > 0 ? resetsAt : null, displayOnly: true });
    }
  }
  return windows;
}

export function createAntigravityQuotaSource(deps: Dependencies): QuotaSource {
  const byok = () => deps.env.GEMINI_API_KEY?.trim() || deps.env.GOOGLE_API_KEY?.trim();
  const environment = () => ({ ...engineEnvironment("antigravity", deps.env, false), HOME: deps.home, USERPROFILE: deps.home });
  const login = (bin: string, env: NodeJS.ProcessEnv) => antigravityLogin(args =>
    readCli(bin, args, deps.home, env, async text => text, false, 3_500).catch(() => ""));
  const identifyAccount = async () => {
    if (byok()) return null;
    try { return await login(resolveCliForLaunch("antigravity", deps), environment()); }
    catch { return null; }
  };
  let previous: { scope: string; plan: string; expires: number } | undefined;
  const read = async (options?: { fresh?: boolean }): Promise<QuotaSnapshot> => {
    if (options?.fresh) previous = undefined;
    if (byok()) {
      previous = undefined;
      return { ...empty("antigravity", deps, "quota_unsupported"), sourceMode: "byok" };
    }
    let bin: string;
    try { bin = resolveCliForLaunch("antigravity", deps); }
    catch { return empty("antigravity", deps, "cli_unavailable"); }
    const env = environment();
    try {
      const scope = await login(bin, env);
      if (previous?.scope !== scope) previous = undefined;
      // A quota outage need not erase independently verified identity and tier.
      let error: string | undefined;
      const doc = await readCli(bin, ["usage", "--json"], deps.home, env, async text => record(JSON.parse(text)))
        .catch(e => { error = failure(e); return record(null); });
      const windows = antigravityWindows(doc);
      const data = record(record(doc.command).data);
      let plan = scope && windows.length && data.email !== undefined ? antigravityPlan(data.plan_tier) : undefined;
      let conflict = !!scope && data.email !== undefined && antigravityScope(data.email) !== scope;
      if (scope && !conflict && !plan && options?.fresh) {
        const status = await antigravityStatusLine(bin, env, scope).catch(() => undefined);
        conflict = status?.conflict === true;
        plan = status?.plan;
      }
      if (conflict || scope !== await login(bin, env)) {
        previous = undefined;
        return empty("antigravity", deps, "account_changed");
      }
      const snap = empty("antigravity", deps, windows.length ? undefined : error ?? "empty_payload", scope);
      if (scope) snap.identitySource = "cli";
      if (scope && options?.fresh && !plan) snap.subscriptionIssue = "unavailable";
      if (scope && plan) {
        previous = { scope, plan, expires: deps.now() + 300_000 };
        snap.plan = plan;
        snap.planSource = "cli";
      } else if (previous && previous.scope === scope && previous.expires > deps.now() && !options?.fresh) {
        snap.plan = previous.plan;
        snap.planSource = "cache";
      }
      return windows.length ? { ...snap, windows, usageSource: "cli", sourceMode: "subscription", sourceAt: snap.observedAt } : snap;
    } catch (e) { return empty("antigravity", deps, failure(e)); }
  };
  return Object.assign(read, { identifyAccount, displayOnly: true as const, sessionOnly: true as const });
}
