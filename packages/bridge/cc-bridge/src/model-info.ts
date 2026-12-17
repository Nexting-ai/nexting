// Model info — the current model+effort and the selectable model list per engine,
// answered without sending a message (powers the composer's model picker).
//
// Codex: read the REAL catalog codex itself caches at ~/.codex/models_cache.json
// (the same source the official `/model` picker uses — auto-refreshed by codex,
// so it always reflects the current lineup, never a stale hard-coded guess). The
// *current* model+effort comes from ~/.codex/config.toml.
// Claude: no reasoning effort; a small maintained alias list (Default/Opus/…).

import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProxyAgent } from "undici";
import { claudeAccessToken } from "./usage-fetch.js";

export type ServiceTierOption = {
  id: string; // "default" | "priority"
  name: string;
  desc: string | null;
};

export type ModelOption = {
  model: string; // slug used for set-model (e.g. "gpt-5.6-sol")
  effort: string | null; // codex reasoning effort; null for engines without it
  label: string; // human model name for the group header (e.g. "GPT-5.6-Sol")
  desc: string | null; // per-effort (codex) or per-model (claude) description
  serviceTiers?: ServiceTierOption[];
};

export type ModelInfo = {
  current: {
    model: string | null;
    effort: string | null;
    serviceTier?: string | null;
  };
  available: ModelOption[];
};

/** Official Fast is service_tier=priority. Missing key means Standard. */
export function parseCodexConfigTop(toml: string): {
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
} {
  const top = toml.split(/^\[/m)[0];
  const model = top.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  const effort =
    top.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  const raw =
    top.match(/^\s*service_tier\s*=\s*"([^"]+)"/m)?.[1]?.trim() || "default";
  return { model, effort, serviceTier: raw };
}

export function speedTiersForCatalogModel(m: {
  service_tiers?: { id?: string; name?: string; description?: string }[];
}): ServiceTierOption[] {
  const extra = (m.service_tiers ?? []).filter(
    (t): t is { id: string; name?: string; description?: string } =>
      typeof t.id === "string" && t.id.length > 0,
  );
  if (!extra.length) return [];
  return [
    { id: "default", name: "Standard", desc: null },
    ...extra.map((t) => ({
      id: t.id,
      name: t.name || t.id,
      desc: t.description ?? null,
    })),
  ];
}

// --- shared file/catalog helpers ---------------------------------------------

/** Read + parse a JSON file, null on any failure. */
async function readJsonFile<T>(p: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(p, "utf8")) as T;
  } catch {
    return null;
  }
}

type AnthropicModel = { id?: string; display_name?: string };

/** Shared transport for the model-catalog fetches: proxy resolution (explicit
 * override first, then the shell's proxy env), GET with timeout, non-ok →
 * null, parse the `{data:[...]}` envelope. Callers own auth headers and the
 * row mapping. */
async function fetchModelCatalog(
  url: string,
  headers: Record<string, string>,
  opts: { proxyUrl?: string; timeoutMs: number },
): Promise<AnthropicModel[] | null> {
  const proxy =
    opts.proxyUrl ||
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.all_proxy;
  const dispatcher = proxy ? new ProxyAgent({ uri: proxy, proxyTunnel: true }) : undefined;
  try {
    const res = await fetch(url, {
      headers,
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(opts.timeoutMs),
    } as RequestInit);
    if (!res.ok) return null;
    const j = (await res.json()) as { data?: AnthropicModel[] };
    return Array.isArray(j.data) ? j.data : [];
  } catch {
    return null;
  }
}

// --- Codex ------------------------------------------------------------------

type CodexCatalogModel = {
  slug?: string;
  display_name?: string;
  description?: string;
  visibility?: string; // "list" | "hide"
  supported_in_api?: boolean;
  priority?: number;
  supported_reasoning_levels?: { effort?: string; description?: string }[];
  service_tiers?: { id?: string; name?: string; description?: string }[];
};

/** Read the top-level (pre-`[section]`) model / effort / Fast from
 * ~/.codex/config.toml — what official Codex actually uses by default. */
async function codexConfigModel(): Promise<{
  model: string | null;
  effort: string | null;
  serviceTier: string | null;
}> {
  try {
    const raw = await readFile(
      path.join(os.homedir(), ".codex", "config.toml"),
      "utf8",
    );
    return parseCodexConfigTop(raw);
  } catch {
    return { model: null, effort: null, serviceTier: "default" };
  }
}

/** The selectable models from codex's own cached catalog: every listed,
 * API-usable model × its supported reasoning efforts, sorted by codex's own
 * priority. Falls back to just the configured model when the cache is absent. */
async function codexCatalog(current: {
  model: string | null;
  effort: string | null;
}): Promise<ModelOption[]> {
  const j = await readJsonFile<{ models?: CodexCatalogModel[] }>(
    path.join(os.homedir(), ".codex", "models_cache.json"),
  );
  const models = Array.isArray(j?.models) ? j.models : [];

  const usable = models
    .filter(
      (m) =>
        typeof m.slug === "string" &&
        m.visibility === "list" &&
        m.supported_in_api !== false,
    )
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));

  const out: ModelOption[] = [];
  for (const m of usable) {
    const slug = m.slug!;
    const label = m.display_name || slug;
    const levels = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
      : [];
    const serviceTiers = speedTiersForCatalogModel(m);
    for (const lvl of levels) {
      if (!lvl.effort) continue;
      out.push({
        model: slug,
        effort: lvl.effort,
        label,
        desc: lvl.description ?? null,
        ...(serviceTiers.length ? { serviceTiers } : {}),
      });
    }
  }

  // Cache miss / empty → at least offer the configured model across efforts.
  if (out.length === 0 && current.model) {
    for (const e of ["low", "medium", "high", "xhigh"])
      out.push({
        model: current.model,
        effort: e,
        label: current.model,
        desc: null,
      });
  }
  return out;
}

export async function fetchCodexModelInfo(): Promise<ModelInfo> {
  const current = await codexConfigModel();
  const available = await codexCatalog(current);
  return { current, available };
}

// --- Claude -----------------------------------------------------------------

// Claude has no reasoning-effort dimension. The list is fetched LIVE from
// Anthropic's models API (`GET /v1/models`, the same account-scoped catalog the
// service exposes — a new model shows up automatically, no code change). We
// keep the newest model per family and prepend Default. The maintained list
// below is only a fallback for when the API can't be reached.
const CLAUDE_FALLBACK: ModelOption[] = [
  { model: "default", effort: null, label: "Default", desc: "Recommended" },
  { model: "fable", effort: null, label: "Fable 5", desc: "Most capable" },
  { model: "opus", effort: null, label: "Opus 4.8", desc: "For complex work" },
  {
    model: "sonnet",
    effort: null,
    label: "Sonnet 4.6",
    desc: "For most tasks",
  },
  { model: "haiku", effort: null, label: "Haiku 4.5", desc: "Fastest" },
];

const CLAUDE_FAMILY_DESC: Record<string, string> = {
  fable: "Most capable — hardest problems",
  opus: "For complex work",
  sonnet: "For most tasks",
  haiku: "Fastest — quick questions",
};

/** Best-effort current claude model. Resolves the EFFECTIVE model, not just
 * the settings alias: Claude Code honors `ANTHROPIC_MODEL` over the
 * settings.json `model` field, and remaps family aliases through
 * `ANTHROPIC_DEFAULT_<ALIAS>_MODEL` — relay users (Kimi/GLM/DeepSeek via
 * ANTHROPIC_BASE_URL) pin everything to a custom model that way, so reading
 * only the `model` field reports "sonnet" while the session really runs "k3".
 * Returns null when unknown (the iOS side then falls back to Default / the
 * live `model_info` event). */
export function resolveClaudeEffectiveModel(input: {
  settingsModel?: string | null;
  dotfileModel?: string | null;
  env?: Record<string, string | undefined>;
}): string | null {
  const env = input.env ?? {};
  const direct = env.ANTHROPIC_MODEL?.trim();
  if (direct) return direct;
  const configured =
    input.settingsModel?.trim() || input.dotfileModel?.trim() || null;
  if (!configured) return null;
  const remap =
    env[`ANTHROPIC_DEFAULT_${configured.toUpperCase()}_MODEL`]?.trim();
  if (remap) return remap;
  return configured;
}

type ClaudeSettingsFile = {
  model?: unknown;
  env?: Record<string, string | undefined>;
};

/** ~/.claude/settings.json + ~/.claude.json + the env claude actually runs
 * with. We rebuild the env here (process.env + settings.json `env` overlay)
 * rather than threading `opts.engineEnv` through, because settings.json `env`
 * is exactly what the CLI applies on top of the shell env at spawn — the
 * launchd daemon's own process.env is the other half. */
async function claudeConfigSnapshot(): Promise<{
  settingsModel: string | null;
  dotfileModel: string | null;
  env: Record<string, string | undefined>;
}> {
  const home = os.homedir();
  const [settings, dotfile] = await Promise.all([
    readJsonFile<ClaudeSettingsFile>(
      path.join(home, ".claude", "settings.json"),
    ),
    readJsonFile<ClaudeSettingsFile>(path.join(home, ".claude.json")),
  ]);
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  return {
    settingsModel: str(settings?.model),
    dotfileModel: str(dotfile?.model),
    env: { ...process.env, ...(settings?.env ?? {}) },
  };
}

/** Raw model id → display label for synthetic options: "k3" → "K3",
 * "claude-opus-4-8" → "Opus 4 8"-style. Mirrors iOS `prettify`. */
function prettifyModelId(raw: string): string {
  let s = raw.split("[")[0];
  for (const p of ["cloud-", "claude-"]) {
    if (s.toLowerCase().startsWith(p)) s = s.slice(p.length);
  }
  const words = s
    .split("-")
    .filter(Boolean)
    .map((w) => (/^[a-zA-Z]/.test(w) ? w[0].toUpperCase() + w.slice(1) : w));
  return words.length ? words.join(" ") : raw;
}

/** The effective current model must always be selectable/checkable: when it
 * isn't in the catalog (custom relay model vs Anthropic lineup, or a stale
 * relay cache), prepend a synthetic option so the picker has a truthful row
 * to mark Current. */
function ensureCurrentOption(
  available: ModelOption[],
  current: string | null,
): ModelOption[] {
  if (!current) return available;
  const norm = current.toLowerCase();
  const hit = available.some(
    (o) =>
      o.model.toLowerCase() === norm ||
      (o.model.length >= 4 && norm.includes(o.model.toLowerCase())),
  );
  if (hit) return available;
  return [
    {
      model: current,
      effort: null,
      label: prettifyModelId(current),
      desc: "Custom (API)",
    },
    ...available,
  ];
}

/** A relay's own model catalog (`<ANTHROPIC_BASE_URL>/v1/models`) — the list
 * a custom-endpoint user can actually run. Anthropic-shaped (`{data:[{id,
 * display_name}]}`) response; OpenAI-shaped ids also parse. Returns null on
 * any failure → caller shows just the effective current model (never the
 * Anthropic lineup, which a relay silently remaps anyway).
 *
 * Cached per base URL (success 60s, failure 10s): the picker open path goes
 * phone → cloud → bridge with a 10s RPC budget, and an 8s fetch to a slow or
 * down relay on EVERY sheet open would eat nearly all of it. Relay lineups
 * change rarely, so a short TTL is invisible to users. */
let relayCatalogCache: {
  base: string;
  at: number;
  options: ModelOption[] | null;
} | null = null;
const RELAY_OK_TTL_MS = 60_000;
const RELAY_FAIL_TTL_MS = 10_000;

/** Test hook: drop the relay catalog cache so cases don't leak into each other. */
export function clearModelInfoCachesForTests(): void {
  relayCatalogCache = null;
}

async function claudeRelayCatalog(
  env: Record<string, string | undefined>,
): Promise<ModelOption[] | null> {
  const base = env.ANTHROPIC_BASE_URL?.trim();
  if (!base) return null;
  if (relayCatalogCache && relayCatalogCache.base === base) {
    const ttl = relayCatalogCache.options ? RELAY_OK_TTL_MS : RELAY_FAIL_TTL_MS;
    if (Date.now() - relayCatalogCache.at < ttl)
      return relayCatalogCache.options;
  }
  const options = await fetchRelayCatalog(base, env);
  relayCatalogCache = { base, at: Date.now(), options };
  return options;
}

async function fetchRelayCatalog(
  base: string,
  env: Record<string, string | undefined>,
): Promise<ModelOption[] | null> {
  const authToken = env.ANTHROPIC_AUTH_TOKEN?.trim();
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!authToken && !apiKey) return null;
  const headers: Record<string, string> = {
    "anthropic-version": "2023-06-01",
  };
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  else if (apiKey) headers["x-api-key"] = apiKey;
  // No explicit proxy override: the relay is reached the same way claude
  // itself reaches it (the user's own env proxy, typically direct for
  // domestic relays) — never the claude engine's US proxy.
  const data = await fetchModelCatalog(
    `${base.replace(/\/+$/, "")}/v1/models`,
    headers,
    { timeoutMs: 8_000 },
  );
  if (!data) return null;
  const out: ModelOption[] = [];
  for (const m of data) {
    if (!m.id) continue;
    out.push({
      model: m.id,
      effort: null,
      label: m.display_name || prettifyModelId(m.id),
      desc: null,
    });
  }
  return out.length ? out : null;
}

/** Live model list from Anthropic's `/v1/models`, newest per family + Default.
 * `proxyUrl` MUST be the `claude` engine's US proxy (Anthropic geo-restricts,
 * same as usage). Returns null on any failure → caller uses the fallback. */
async function claudeApiModels(
  proxyUrl?: string,
): Promise<ModelOption[] | null> {
  const token = await claudeAccessToken();
  if (!token) return null;
  const data = await fetchModelCatalog(
    "https://api.anthropic.com/v1/models?limit=100",
    {
      Authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
    },
    { proxyUrl, timeoutMs: 10_000 },
  );
  if (!data) return null;
  // Newest-first from the API → keep the first model seen per family.
  const seen = new Set<string>();
  const out: ModelOption[] = [
    { model: "default", effort: null, label: "Default", desc: "Recommended" },
  ];
  for (const m of data) {
    if (!m.id) continue;
    const fam = m.id.match(/^claude-([a-z]+)/)?.[1] ?? m.id;
    if (seen.has(fam)) continue;
    seen.add(fam);
    const label = (m.display_name || m.id).replace(/^Claude\s+/, "");
    out.push({
      model: m.id,
      effort: null,
      label,
      desc: CLAUDE_FAMILY_DESC[fam] ?? null,
    });
  }
  return out.length > 1 ? out : null;
}

export async function fetchClaudeModelInfo(
  proxyUrl?: string,
): Promise<ModelInfo> {
  const snapshot = await claudeConfigSnapshot();
  const model = resolveClaudeEffectiveModel(snapshot);
  // Custom endpoint (relay) users can only run what the relay serves — never
  // show them the Anthropic lineup (env remaps would silently rewrite any
  // pick back to the relay's model). Official-endpoint users get the live
  // Anthropic catalog with the maintained fallback.
  const available = snapshot.env.ANTHROPIC_BASE_URL?.trim()
    ? ((await claudeRelayCatalog(snapshot.env)) ?? [])
    : ((await claudeApiModels(proxyUrl)) ?? CLAUDE_FALLBACK);
  return {
    current: { model, effort: null },
    available: ensureCurrentOption(available, model),
  };
}
