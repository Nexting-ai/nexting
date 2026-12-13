import { createHash } from "node:crypto";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parseDocument } from "yaml";
import { windowsFromKimiUsages } from "../usage-fetch.js";
import { toEpochMs } from "./cli-runner.js";
import { dshDataDir } from "./dsh-usage.js";
import type { DispatchQuotaContext, DispatchQuotaEngine, QuotaModel, QuotaSnapshot, QuotaWindow } from "./types.js";

type Config = Record<string, any>;
type AccountEngine = "opencode" | "pi" | "dsh" | "hermes" | "openclaw";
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
const engineLabels: Record<AccountEngine, string> = { opencode: "OpenCode", pi: "Pi", dsh: "DSH", hermes: "Hermes", openclaw: "OpenClaw" };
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

function localPiModel(provider: string, base: unknown): boolean {
  // A loopback URL alone could be a proxy for a remote provider.
  if (typeof base !== "string" ||
      !/(?:^|[._-])(?:local|localhost|ollama|mlx|lm[._-]?studio|llama[._-](?:cpp|server))(?:[._-]|$)/i.test(provider)) return false;
  let url: URL;
  try { url = new URL(base); } catch { return false; }
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password &&
    (url.hostname === "localhost" || url.hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(url.hostname));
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
  if (typeof modelId === "string" && modelId && localPiModel(id, base)) return missing("Pi", "local_model_no_quota");
  if (!endpointFor(base)) return binding("pi", id, base);
  if ([provider.headers, model?.headers, provider.modelOverrides?.[modelId]?.headers].some(hasAuthHeader)) {
    return missing("Pi", "unresolved_credential");
  }
  const saved = (await json(path.join(root, "auth.json")))[id];
  const variable = defaultFor(id)?.[1];
  return binding("pi", id, base, saved ? configuredToken(saved, env) :
    credential(provider.apiKey ?? (variable && env[variable]), env));
}

// SQLite can create sidecars even in read-only mode. Use immutable mode only
// when checkpointed, and discard results raced by a writer or file replacement.
export async function readQuotaDatabase<T>(file: string, query: (db: import("node:sqlite").DatabaseSync) => T): Promise<T | undefined> {
  const optionalStat = async (name: string) => lstat(name).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  const info = await optionalStat(file);
  if (!info) return;
  const { DatabaseSync } = await import("node:sqlite");
  const wal = await optionalStat(file + "-wal"), shm = await optionalStat(file + "-shm");
  if (!info.isFile() || (wal && !wal.isFile()) || (shm && !shm.isFile()) ||
      (wal?.size && !shm) || (await optionalStat(file + "-journal"))?.size) {
    throw new Error("quota_config_unreadable");
  }
  const target = wal?.size ? file : pathToFileURL(file).href + "?immutable=1";
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN");
    const result = query(db);
    const after = await lstat(file);
    if (after.ino !== info.ino || after.dev !== info.dev ||
        (!wal?.size && (after.ctimeMs !== info.ctimeMs || (await optionalStat(file + "-wal"))?.size ||
          (await optionalStat(file + "-journal"))?.size))) throw new Error("quota_config_unreadable");
    return result;
  } finally { db.close(); }
}

async function openCodeToken(root: string, id: string, env: NodeJS.ProcessEnv, database = "opencode.db"): Promise<Config | undefined> {
  const file = path.join(root, database);
  const entries = await readQuotaDatabase(file, db =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='credential'").get()
      ? db.prepare("SELECT value FROM credential WHERE integration_id=? AND active=1 LIMIT 2").all(id) : undefined);
  if (entries) {
    if (entries.length > 1) return { error: "account_ambiguous" };
    if (entries.length === 0) return;
    const row = entries[0]!;
    return typeof row.value === "string" ? { credential: configuredToken(JSON.parse(row.value), env) } : {};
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
  function apply(raw: string) {
    const layer = jsonc(raw);
    settings = merge(settings, layer);
    // Object-form model selections are atomic. A partial override must never
    // inherit the provider (and payer) of a previous layer.
    if (Object.hasOwn(layer, "model")) settings.model = layer.model;
  }
  for (const file of files) {
    const raw = await contents(file);
    if (raw !== undefined) apply(raw);
  }
  if (env.OPENCODE_CONFIG_CONTENT) apply(env.OPENCODE_CONFIG_CONTENT);
  // ACP uses a configured selection or an enabled model. The TUI's recent list
  // and the cached provider catalogue cannot identify the next selection.
  const selected = typeof settings.model === "string" ? /^([^/#]+)\/([^#]+)(?:#[^#]+)?$/.exec(settings.model) : null;
  const id = observed?.provider ?? selected?.[1] ?? settings.model?.providerID;
  const model = observed?.model ?? selected?.[2] ?? settings.model?.model;
  if (typeof id !== "string" || !/^[^/#]+$/.test(id) || typeof model !== "string" || !/^[^#]+$/.test(model)) {
    return missing("OpenCode", "no_active_provider");
  }
  if ((Array.isArray(settings.disabled_providers) && settings.disabled_providers.includes(id)) ||
      (Array.isArray(settings.enabled_providers) && !settings.enabled_providers.includes(id))) return missing("OpenCode", "no_active_provider");
  const provider = config(settings.providers?.[id] ?? settings.provider?.[id]);
  const modelConfig = config(provider.models?.[model]);
  if (provider.enabled === false || modelConfig.enabled === false) return missing("OpenCode", "no_active_provider");
  const options = merge(config(provider.settings ?? provider.options), config(modelConfig.settings ?? modelConfig.options));
  const base = options.baseURL ?? options.baseUrl ?? defaultFor(id)?.[0];
  if (id === "opencode" && !base && !modelConfig.id && (model === "big-pickle" || model.endsWith("-free"))) {
    return missing("OpenCode", "free_tier_no_quota");
  }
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
  const root = dshDataDir({ DSH_HOME: env.DSH_HOME, HOME: home, USERPROFILE: home }, cwd);
  const profile = env.DSH_PROFILE || "headless";
  if (!/^[\w-]+$/.test(profile)) return missing("DSH", "no_active_provider");
  const directory = path.join(root, "profiles", profile);
  let settings = config(await yaml(path.join(root, "settings.yaml")));
  let unmodified = true;
  for (const file of [path.join(root, "cordis.patch.yml"), path.join(directory, "cordis.yml"), path.join(directory, "cordis.patch.yml")]) {
    const patches = await yaml(file);
    if (patches !== undefined && (!Array.isArray(patches) || patches.length)) unmodified = false;
    if (!Array.isArray(patches)) continue;
    for (const row of patches) {
      if (typeof row?.id === "string" && isConfig(row.config)) settings = merge(settings, { [row.id]: row.config });
    }
  }
  // The scheduler launches DSH through ACP. Its startup provider takes
  // precedence over the general default, matching the managed BYOK runner.
  let id = settings.acp?.provider ?? settings["agent-default-model"]?.provider;
  if (id === undefined && profile === "headless" && unmodified && !settings.acp && !settings["agent-default-model"]) {
    // The shipped base supplies deepseek-official. Do not guess from a global
    // key, a custom bundle or a partially understood Cordis overlay.
    const bundles = (await json(path.join(directory, "package.json"))).dsh?.profile?.bundles;
    if (Array.isArray(bundles) && bundles.length === 2 &&
        bundles[0] === "@deepseek-ai/dsh-base" && bundles[1] === "@deepseek-ai/dsh-headless") id = "deepseek-official";
  }
  if (typeof id !== "string" || !id) return missing("DSH", "no_active_provider");
  if (id !== "deepseek-official" && id !== "deepseek") return binding("dsh", id, undefined);
  const spec = config(settings["llm-deepseek-api-key"] ?? settings["llm-deepseek"]);
  const base = spec.baseURL ?? spec.baseUrl ?? env.DEEPSEEK_BASE_URL ?? defaultFor(id)?.[0];
  if (endpointFor(base)?.route !== "deepseek") return missing("DSH", "provider_quota_unknown");
  const ref = spec.apiKeyEnv ?? "DEEPSEEK_API_KEY";
  if (typeof ref !== "string" || !/^[A-Za-z_]\w*$/.test(ref) || spec.apiKey || hasAuthHeader(spec.headers)) {
    return missing("DSH", "unresolved_credential");
  }
  const file = path.join(root, ".credentials.yaml");
  const info = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077)))) return missing("DSH", "unresolved_credential");
  const stored = config(await yaml(file));
  const saved = env[ref] ?? stored.refs?.[ref] ?? parseEnv(await contents(path.join(cwd, ".env")) ?? "")[ref] ??
    parseEnv(await contents(path.join(root, ".env")) ?? "")[ref];
  return binding("dsh", id, base, credential(saved, {}));
}

function hasFallbacks(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : !!value;
}

// A default model is display evidence only. Neither agent guarantees that a
// dispatched task will keep that default. Never probe every configured account.
function singleProvider(
  engine: "hermes" | "openclaw", id: string, base: unknown, candidates: unknown[],
): Binding {
  const label = engineLabels[engine];
  if (["ollama", "lmstudio", "local"].includes(id)) return missing(label, "local_model_no_quota");
  const endpoint = endpointFor(base ?? defaultFor(id)?.[0]);
  if (!endpoint || endpoint.route !== "deepseek" || !["deepseek", "deepseek-official", "custom"].includes(id)) {
    return missing(label, "provider_quota_unknown");
  }
  const keys = new Set<string>();
  for (const raw of candidates) {
    if (raw == null || raw === "") continue;
    const value = credential(raw, {});
    if (!value) return missing(label, "unresolved_credential");
    keys.add(value);
  }
  if (keys.size > 1) return missing(label, "account_ambiguous");
  return binding(engine, id, base ?? defaultFor(id)?.[0], [...keys][0]);
}

async function hermesAccount(home: string, _cwd: string, env: NodeJS.ProcessEnv): Promise<Binding> {
  const root = env.HERMES_HOME || path.join(home, ".hermes");
  if (!path.isAbsolute(root)) return missing("Hermes", "quota_config_unreadable");
  const data = config(await yaml(path.join(root, "config.yaml")));
  const model = config(data.model);
  if (hasFallbacks(data.fallback_providers) || hasFallbacks(model.fallbacks)) return missing("Hermes", "account_ambiguous");
  const id = model.provider;
  if (typeof id !== "string" || !id) return missing("Hermes", model.base_url ? "provider_quota_unknown" : "quota_unsupported");
  const profile = config(data.providers?.[id]);
  const base = model.base_url ?? model.baseUrl ?? profile.base_url ?? profile.baseUrl;
  if (base && !endpointFor(base)) return missing("Hermes", "provider_quota_unknown");
  if (hasAuthHeader(model.headers) || hasAuthHeader(profile.headers)) return missing("Hermes", "unresolved_credential");
  if (id === "custom") return singleProvider("hermes", id, base, [model.api_key]);
  const auth = await json(path.join(root, "auth.json"));
  if (auth.providers?.[id] || hasFallbacks(auth.credential_pool?.[id])) return missing("Hermes", "account_ambiguous");
  const vars = parseEnv(await contents(path.join(root, ".env")) ?? "");
  return singleProvider("hermes", id, base, [model.api_key, profile.api_key, vars.DEEPSEEK_API_KEY, env.DEEPSEEK_API_KEY]);
}

async function openClawAccount(home: string, _cwd: string, env: NodeJS.ProcessEnv): Promise<Binding> {
  const root = env.OPENCLAW_STATE_DIR || path.join(env.OPENCLAW_HOME || home, ".openclaw");
  const file = env.OPENCLAW_CONFIG_PATH || path.join(root, "openclaw.json");
  if (!path.isAbsolute(root) || !path.isAbsolute(file)) return missing("OpenClaw", "quota_config_unreadable");
  const raw = await contents(file);
  if (!raw) return missing("OpenClaw", "quota_unsupported");
  const settings = jsonc(raw), agents = config(settings.agents);
  const list = Array.isArray(agents.list) ? agents.list : [];
  const defaults = agents.defaults?.model;
  const model = list[0]?.model ?? defaults;
  if (list.length > 1 || list[0]?.agentDir || hasFallbacks(model?.fallbacks) || hasFallbacks(defaults?.fallbacks)) {
    return missing("OpenClaw", "account_ambiguous");
  }
  const primary = typeof model === "string" ? model : model?.primary;
  const id = typeof primary === "string" ? /^([a-zA-Z0-9_-]+)\/.+/.exec(primary)?.[1] : undefined;
  if (!id) return missing("OpenClaw", "quota_unsupported");
  const profile = config(settings.models?.providers?.[id]);
  if (hasAuthHeader(profile.headers)) return missing("OpenClaw", "unresolved_credential");
  const agent = list[0]?.id ?? "main";
  if (typeof agent !== "string" || !/^[a-zA-Z0-9_-]+$/.test(agent)) return missing("OpenClaw", "account_ambiguous");
  const auth = await json(path.join(root, "agents", agent, "agent", "auth-profiles.json"));
  const profiles = Object.values(config(auth.profiles)).map(config).filter(row => row.provider === id);
  if (profiles.length > 1 || hasFallbacks(settings.auth?.order?.[id])) return missing("OpenClaw", "account_ambiguous");
  if (profiles.length && profiles[0].type !== "api_key") return missing("OpenClaw", "unresolved_credential");
  if (profiles.length && !profiles[0].key) return missing("OpenClaw", "unresolved_credential");
  const key = profile.apiKey === "${DEEPSEEK_API_KEY}" ? env.DEEPSEEK_API_KEY : profile.apiKey;
  return singleProvider("openclaw", id, profile.baseUrl ?? profile.baseURL, [key, profiles[0]?.key, env.DEEPSEEK_API_KEY]);
}

const resolvers = { pi: piAccount, opencode: openCodeAccount, dsh: dshAccount, hermes: hermesAccount, openclaw: openClawAccount };

export async function resolveQuotaBinding(engine: AccountEngine, home: string, cwd: string, env: NodeJS.ProcessEnv, observed?: QuotaModel): Promise<Binding> {
  try {
    return await resolvers[engine](home, cwd, env, observed);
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
