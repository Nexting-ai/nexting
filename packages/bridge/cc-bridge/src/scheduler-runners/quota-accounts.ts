import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parseDocument } from "yaml";
import { windowsFromKimiUsages } from "../usage-fetch.js";
import { toEpochMs } from "./cli-runner.js";
import type { DispatchQuotaContext, DispatchQuotaEngine, QuotaModel, QuotaSnapshot, QuotaWindow } from "./types.js";

type Config = Record<string, any>;
type AccountEngine = "opencode" | "pi" | "dsh";
type Endpoint = { route: "go" | "kimi" | "deepseek" | "moonshot"; provider: string; url: string; currency?: string };
type Binding = { provider: string; endpoint?: Endpoint; credential?: string; error?: string };
type Reading = Pick<QuotaSnapshot, "windows" | "balances">;

const defaults: Record<string, [base: string, variable: string]> = {
  "opencode-go": ["https://opencode.ai/inference/go", "OPENCODE_API_KEY"],
  "kimi-coding": ["https://api.kimi.com/coding/v1", "KIMI_API_KEY"],
  "kimi-for-coding": ["https://api.kimi.com/coding/v1", "KIMI_API_KEY"],
  deepseek: ["https://api.deepseek.com", "DEEPSEEK_API_KEY"],
  "deepseek-official": ["https://api.deepseek.com", "DEEPSEEK_API_KEY"],
};
const engineLabels: Record<AccountEngine, string> = { opencode: "OpenCode", pi: "Pi", dsh: "DSH" };
const isConfig = (value: unknown): value is Config => !!value && typeof value === "object" && !Array.isArray(value);
const config = (value: unknown): Config => isConfig(value) ? value : {};
const missing = (provider: string, error: string): Binding => ({ provider, error });
const defaultFor = (id: string) => Object.hasOwn(defaults, id) ? defaults[id] : undefined;
const hasAuthHeader = (headers: unknown) => Object.keys(config(headers)).some(key => key.toLowerCase() === "authorization");

export function quotaAccountScope(provider: string, identity?: string | null): string | null {
  return identity ? createHash("sha256").update(provider).update("\0").update(identity).digest("hex") : null;
}

export function endpointFor(base: unknown): Endpoint | undefined {
  if (typeof base !== "string") return;
  let url: URL;
  try { url = new URL(base); } catch { return; }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) return;
  const route = url.pathname.replace(/\/+$/, "");
  if (url.hostname === "api.deepseek.com" && ["", "/v1", "/anthropic"].includes(route)) {
    return { route: "deepseek", provider: "DeepSeek API", url: url.origin + "/user/balance" };
  }
  if (url.hostname === "opencode.ai" && /^\/(?:zen|inference)\/go(?:\/(?:openai\/)?v1)?$/.test(route)) {
    return { route: "go", provider: "OpenCode Go", url: url.origin + "/inference/go/v1/usage" };
  }
  if (["api.kimi.com", "api.kimi.ai"].includes(url.hostname) && ["/coding", "/coding/v1"].includes(route)) {
    return { route: "kimi", provider: "Kimi Code", url: url.origin + "/coding/v1/usages" };
  }
  if (["api.moonshot.cn", "api.moonshot.ai", "api.kimi.com", "api.kimi.ai"].includes(url.hostname) && route === "/v1") {
    return { route: "moonshot", provider: "Kimi 开放平台", url: url.origin + "/v1/users/me/balance",
      currency: ["api.moonshot.cn", "api.kimi.com"].includes(url.hostname) ? "CNY" : "USD" };
  }
}

function binding(engine: AccountEngine, providerId: string, base: unknown, credential?: string): Binding {
  const endpoint = endpointFor(base);
  if (endpoint) return { provider: endpoint.provider, endpoint, ...(credential ? { credential } : { error: "no_credentials" }) };
  if (["ollama", "lmstudio"].includes(providerId)) return missing(engineLabels[engine], "vendor_reports_no_quota");
  return missing(engineLabels[engine], "provider_quota_unknown");
}

export function bindingScope(value: Binding): string | null {
  return value.endpoint && value.credential ? quotaAccountScope(value.endpoint.url, value.credential) : null;
}

// Read settings directly. Shell commands, file expansions and overriding Authorization headers
// are owned by the CLI and cannot establish an account for a quota request.
function credential(value: unknown, env: NodeJS.ProcessEnv): string | undefined {
  if (typeof value !== "string" || value.length > 8192) return;
  const key = value.trim();
  const ref = /^(?:\$([A-Za-z_]\w*)|\$\{([A-Za-z_]\w*)\}|\{env:([A-Za-z_]\w*)\})$/.exec(key);
  const resolved = ref ? env[ref[1] ?? ref[2] ?? ref[3]!] : key;
  return resolved && !/[\s\x00-\x1f\x7f{}]/.test(resolved) && !resolved.startsWith("!") ? resolved : undefined;
}

async function contents(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 512 * 1024) throw new Error("invalid_quota_config");
    return await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

async function json(file: string): Promise<Config> {
  const raw = await contents(file);
  if (raw === undefined) return {};
  const data: unknown = JSON.parse(raw);
  if (!isConfig(data)) throw new Error("invalid_quota_config");
  return data;
}

function jsonc(raw: string): Config {
  const errors: ParseError[] = [];
  const data: unknown = parseJsonc(raw, errors, { allowTrailingComma: true });
  if (errors.length || !isConfig(data)) throw new Error("invalid_quota_config");
  return data;
}

async function yaml(file: string): Promise<unknown> {
  const raw = await contents(file);
  if (raw === undefined) return;
  const doc = parseDocument(raw, { logLevel: "silent" });
  if (doc.errors.length) throw new Error("invalid_quota_config");
  return doc.toJS({ maxAliasCount: 32 });
}

function merge(base: Config, override: Config): Config {
  const out = { ...base };
  for (const [name, value] of Object.entries(override)) {
    if (name === "__proto__" || name === "constructor" || name === "prototype") continue;
    out[name] = isConfig(value) && isConfig(base[name]) ? merge(base[name], value) : value;
  }
  return out;
}

function configuredToken(entry: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const auth = config(entry);
  return credential(auth.type === "oauth" ? auth.access : auth.key, env);
}

async function piAccount(home: string, cwd: string, env: NodeJS.ProcessEnv, observed?: QuotaModel): Promise<Binding> {
  const configuredRoot = env.PI_CODING_AGENT_DIR || path.join(home, ".pi", "agent");
  const root = path.resolve(cwd, configuredRoot.startsWith("~/") ? path.join(home, configuredRoot.slice(2)) : configuredRoot);
  let settings = await json(path.join(root, "settings.json"));
  const trust = await json(path.join(root, "trust.json"));
  const workspace = await realpath(cwd);
  let trusted = settings.defaultProjectTrust === "always";
  for (let dir = workspace; ; dir = path.dirname(dir)) {
    if (typeof trust[dir] === "boolean") { trusted = trust[dir]; break; }
    if (dir === path.dirname(dir)) break;
  }
  if (trusted) settings = merge(settings, await json(path.join(workspace, ".pi", "settings.json")));
  const id = observed?.provider ?? settings.defaultProvider;
  const modelId = observed?.model ?? settings.defaultModel;
  if (typeof id !== "string" || !id) return missing("Pi", "no_active_provider");
  const provider = config((await json(path.join(root, "models.json"))).providers?.[id]);
  const model = Array.isArray(provider.models) ? provider.models.find(row => row?.id === modelId) : undefined;
  const base = model?.baseUrl ?? provider.baseUrl ?? defaultFor(id)?.[0];
  if (!endpointFor(base)) return binding("pi", id, base);
  if ([provider.headers, model?.headers, provider.modelOverrides?.[modelId]?.headers].some(hasAuthHeader)) {
    return missing("Pi", "unresolved_credential");
  }
  const saved = (await json(path.join(root, "auth.json")))[id];
  const variable = defaultFor(id)?.[1];
  return binding("pi", id, base, saved ? configuredToken(saved, env) :
    credential(provider.apiKey ?? (variable && env[variable]), env));
}

async function openCodeToken(root: string, id: string, env: NodeJS.ProcessEnv, database = "opencode.db"): Promise<Config | undefined> {
  const file = path.join(root, database);
  const optionalStat = async (name: string) => lstat(name).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const info = await optionalStat(file);
  if (info) {
    const { DatabaseSync } = await import("node:sqlite");
    const wal = await optionalStat(file + "-wal"), shm = await optionalStat(file + "-shm");
    // SQLite may create sidecars even in read-only mode. Immutable reads are
    // suitable only for a checkpointed database, never for pending WAL updates.
    if (!info.isFile() || (wal && !wal.isFile()) || (shm && !shm.isFile()) ||
        (wal?.size && !shm) || (await optionalStat(file + "-journal"))?.size) {
      return { error: "quota_config_unreadable" };
    }
    const target = wal?.size ? file : pathToFileURL(file).href + "?immutable=1";
    const db = new DatabaseSync(target, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN");
      const entries = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'").get()
        ? db.prepare("SELECT value FROM credential WHERE integration_id=? AND active=1 LIMIT 2").all(id) : undefined;
      // Immutable skips SQLite locking. Discard a result raced by a writer.
      if (!wal?.size) {
        const after = await lstat(file);
        if (after.ino !== info.ino || after.ctimeMs !== info.ctimeMs || (await optionalStat(file + "-wal"))?.size ||
            (await optionalStat(file + "-journal"))?.size) return { error: "quota_config_unreadable" };
      }
      if (entries) {
        if (entries.length > 1) return { error: "account_ambiguous" };
        if (entries.length === 0) return;
        const row = entries[0]!;
        return typeof row.value === "string" ? { credential: configuredToken(JSON.parse(row.value), env) } : {};
      }
    } finally { db.close(); }
  }
  const entry = (await json(path.join(root, "auth.json")))[id];
  if (entry) return { credential: configuredToken(entry, env) };
}

async function openCodeAccount(home: string, cwd: string, env: NodeJS.ProcessEnv, observed?: QuotaModel): Promise<Binding> {
  const global = path.resolve(cwd, env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode");
  const names = ["opencode.json", "opencode.jsonc"];
  const files = names.map(name => path.join(global, name));
  if (env.OPENCODE_CONFIG) files.push(path.resolve(cwd, env.OPENCODE_CONFIG));
  if (env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1" && env.OPENCODE_DISABLE_PROJECT_CONFIG !== "true") {
    const parents: string[] = [];
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      parents.unshift(dir);
      if (path.dirname(dir) === dir || await stat(path.join(dir, ".git")).catch(() => null)) break;
    }
    for (const dir of parents) {
      for (const name of names) files.push(path.join(dir, name), path.join(dir, ".opencode", name));
    }
  }
  if (env.OPENCODE_CONFIG_DIR) files.push(...names.map(name => path.resolve(cwd, env.OPENCODE_CONFIG_DIR!, name)));
  let settings: Config = {};
  for (const file of files) {
    const raw = await contents(file);
    if (raw !== undefined) settings = merge(settings, jsonc(raw));
  }
  if (env.OPENCODE_CONFIG_CONTENT) settings = merge(settings, jsonc(env.OPENCODE_CONFIG_CONTENT));
  const selected = typeof settings.model === "string" ? /^([^/]+)\/(.+)$/.exec(settings.model.split("#", 1)[0]!) : null;
  const id = observed?.provider ?? selected?.[1], model = observed?.model ?? selected?.[2];
  if (!id || !model) return missing("OpenCode", "no_active_provider");
  if ((Array.isArray(settings.disabled_providers) && settings.disabled_providers.includes(id)) ||
      (Array.isArray(settings.enabled_providers) && !settings.enabled_providers.includes(id))) return missing("OpenCode", "no_active_provider");
  const provider = config(settings.providers?.[id] ?? settings.provider?.[id]);
  const modelConfig = config(provider.models?.[model]);
  if (provider.enabled === false || modelConfig.enabled === false) return missing("OpenCode", "no_active_provider");
  const options = merge(config(provider.settings ?? provider.options), config(modelConfig.settings ?? modelConfig.options));
  const base = options.baseURL ?? options.baseUrl ?? defaultFor(id)?.[0];
  if (!endpointFor(base)) return binding("opencode", id, base);
  if (hasAuthHeader(options.headers)) return missing("OpenCode", "unresolved_credential");
  if (options.apiKey) return binding("opencode", id, base, credential(options.apiKey, env));
  const saved = await openCodeToken(path.resolve(cwd, env.XDG_DATA_HOME || path.join(home, ".local", "share"), "opencode"), id, env, observed?.openCodeDatabase);
  if (saved) return saved.error ? missing("OpenCode", saved.error) : binding("opencode", id, base, saved.credential);
  const refs = Array.isArray(provider.env) ? provider.env : [defaultFor(id)?.[1]];
  const keys = new Set(refs.filter(ref => typeof ref === "string").map(ref => credential(env[ref], env)).filter(Boolean));
  return keys.size > 1 ? missing("OpenCode", "account_ambiguous") : binding("opencode", id, base, [...keys][0]);
}

async function dshAccount(home: string, cwd: string, env: NodeJS.ProcessEnv): Promise<Binding> {
  const root = env.DSH_HOME || path.join(home, ".dsh");
  const profile = env.DSH_PROFILE || "headless";
  if (!/^[\w-]+$/.test(profile)) return missing("DSH", "no_active_provider");
  let settings = config(await yaml(path.join(root, "settings.yaml")));
  for (const file of [path.join(root, "cordis.patch.yml"), path.join(root, "profiles", profile, "cordis.patch.yml")]) {
    const patches = await yaml(file);
    if (!Array.isArray(patches)) continue;
    for (const row of patches) {
      if (typeof row?.id === "string" && isConfig(row.config)) settings = merge(settings, { [row.id]: row.config });
    }
  }
  // The scheduler launches DSH through ACP. Its startup provider takes
  // precedence over the general default, matching the managed BYOK runner.
  const id = settings.acp?.provider ?? settings["agent-default-model"]?.provider;
  if (typeof id !== "string" || !id) return missing("DSH", "no_active_provider");
  if (id !== "deepseek-official" && id !== "deepseek") return binding("dsh", id, undefined);
  const spec = config(settings["llm-deepseek-api-key"] ?? settings["llm-deepseek"]);
  const base = spec.baseURL ?? spec.baseUrl ?? defaultFor(id)?.[0];
  if (endpointFor(base)?.route !== "deepseek") return missing("DSH", "provider_quota_unknown");
  const file = path.join(root, ".credentials.yaml");
  const info = await stat(file).catch(() => null);
  if (info && process.platform !== "win32" && (info.mode & 0o077)) return missing("DSH", "unresolved_credential");
  const stored = config(await yaml(file));
  const ref = typeof spec.apiKeyEnv === "string" && /^[A-Za-z_]\w*$/.test(spec.apiKeyEnv) ? spec.apiKeyEnv : "DEEPSEEK_API_KEY";
  const saved = stored.refs?.[ref] ?? env[ref] ?? parseEnv(await contents(path.join(cwd, ".env")) ?? "")[ref] ??
    parseEnv(await contents(path.join(root, ".env")) ?? "")[ref];
  return binding("dsh", id, base, credential(saved, env));
}

const resolvers = { pi: piAccount, opencode: openCodeAccount, dsh: dshAccount };

export async function resolveQuotaBinding(engine: AccountEngine, home: string, cwd: string, env: NodeJS.ProcessEnv, observed?: QuotaModel): Promise<Binding> {
  try {
    return engine === "dsh" ? await dshAccount(home, cwd, env) : await resolvers[engine](home, cwd, env, observed);
  }
  catch { return missing(engineLabels[engine], "quota_config_unreadable"); }
}

export async function resolveDispatchQuotaBinding(engine: DispatchQuotaEngine, home: string, env: NodeJS.ProcessEnv, contexts: readonly DispatchQuotaContext[]): Promise<Binding> {
  const candidates = new Map<string, { cwd: string; model?: QuotaModel }>();
  for (const context of contexts) {
    const models = context.models?.length ? context.models : [undefined];
    for (const model of models) candidates.set(JSON.stringify([context.cwd, model]), { cwd: context.cwd, model });
  }
  const bindings = await Promise.all([...candidates.values()].map(async ({ cwd, model }) => {
    const workspace = await realpath(cwd).catch(() => null);
    return workspace ? resolveQuotaBinding(engine, home, workspace, env, model) : missing(engineLabels[engine], "workspace_unavailable");
  }));
  const first = bindings[0];
  if (!first) return missing(engineLabels[engine], "no_active_provider");
  const scope = bindingScope(first);
  if (bindings.length === 1 || (scope && bindings.every(item => bindingScope(item) === scope))) return first;
  return missing(engineLabels[engine], "account_ambiguous");
}

function numberFrom(value: unknown): number | null {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function balance(currency: unknown, value: unknown) {
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency) || numberFrom(value) === null) return [];
  const amount = String(value);
  return /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(amount) ? [{ currency, amount }] : [];
}

export function parseQuotaReading(endpoint: Pick<Endpoint, "route" | "currency">, payload: unknown): Reading {
  const data = config(payload);
  if (endpoint.route === "deepseek") {
    return { windows: [], balances: Array.isArray(data.balance_infos)
      ? data.balance_infos.flatMap(row => balance(row?.currency, row?.total_balance)) : [] };
  }
  if (endpoint.route === "moonshot") {
    return { windows: [], balances: balance(data.data?.currency ?? endpoint.currency, data.data?.available_balance) };
  }
  const go = endpoint.route === "go";
  const table = go ? config(data.usage) : config(data.usages);
  const rows = go ? [
    ["rolling", "five_hour", "5 小时", 300],
    ["weekly", "seven_day", "本周", 10080],
    ["monthly", "monthly", "本期", 43200],
  ] as const : [
    ["limit_5h", "five_hour", "5 小时", 300],
    ["limit_7d", "seven_day", "本周", 10080],
  ] as const;
  const windows: QuotaWindow[] = [];
  for (const [key, id, label, lengthMinutes] of rows) {
    const row = config(table[key]);
    const value = numberFrom(go ? row.percent : row.used_ratio);
    if (value === null || value < 0 || value > (go ? 100 : 1)) continue;
    windows.push({ id, label, lengthMinutes, usedPercent: go ? value : value * 100,
      resetsAt: toEpochMs(go ? row.resetsAt : row.reset_time) });
  }
  // Kimi clients have both ratio-based and usage/limit responses.
  if (!go) {
    for (const row of windowsFromKimiUsages(payload)) {
      if (windows.some(existing => existing.id === row.id)) continue;
      if (row.usedPercent === null || row.usedPercent < 0 || row.usedPercent > 100) continue;
      const short = row.id === "five_hour";
      windows.push({ id: row.id, label: short ? "5 小时" : "本周", usedPercent: row.usedPercent,
        resetsAt: toEpochMs(row.resetsAt), lengthMinutes: short ? 300 : 10080 });
    }
  }
  return { windows };
}
