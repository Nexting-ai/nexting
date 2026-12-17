import { ProxyAgent } from "undici";

export const GROK_USAGE_WARN_REMAINING = 10;
export const GROK_CREDITS_URL =
  "https://cli-chat-proxy.grok.com/v1/billing?format=credits";

export type GrokUsageWindowId = "weekly" | "monthly" | "credits";

export type GrokUsageWindow = {
  id: GrokUsageWindowId;
  usedPercent: number;
  remainingPercent: number;
  resetsAt: number | null;
};

export type GrokUsageResult = {
  window: GrokUsageWindow | null;
  error?: string;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, Math.round(value)));
}

function periodId(type: unknown): GrokUsageWindowId {
  const raw = typeof type === "string" ? type.toUpperCase() : "";
  if (raw.includes("MONTH")) return "monthly";
  if (raw.includes("CREDIT")) return "credits";
  return "weekly";
}

function grokBuildUsedPercent(config: Record<string, unknown>): number | null {
  const products = config.productUsage;
  if (Array.isArray(products)) {
    for (const item of products) {
      const row = asRecord(item);
      if (!row) continue;
      if (String(row.product ?? "") !== "GrokBuild") continue;
      const used = asNumber(row.usagePercent);
      if (used != null) return used;
    }
  }
  return asNumber(config.creditUsagePercent);
}

export function parseGrokCreditsConfig(payload: unknown): GrokUsageWindow | null {
  const root = asRecord(payload);
  const config = asRecord(root?.config) ?? root;
  if (!config) return null;
  const used = grokBuildUsedPercent(config);
  if (used == null) return null;
  const usedPercent = clampPercent(used);
  const period = asRecord(config.currentPeriod);
  const end =
    typeof period?.end === "string"
      ? period.end
      : typeof config.billingPeriodEnd === "string"
        ? config.billingPeriodEnd
        : null;
  const resetsAt = end ? Date.parse(end) : Number.NaN;
  return {
    id: periodId(period?.type),
    usedPercent,
    remainingPercent: clampPercent(100 - usedPercent),
    resetsAt: Number.isFinite(resetsAt) ? resetsAt / 1000 : null,
  };
}

export function grokUsageShouldWarn(remainingPercent: number): boolean {
  return remainingPercent <= GROK_USAGE_WARN_REMAINING;
}

export function grokAuthAccessToken(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    for (const value of Object.values(parsed)) {
      const entry = asRecord(value);
      const key = typeof entry?.key === "string" ? entry.key.trim() : "";
      if (key) return key;
    }
  } catch {
    return null;
  }
  return null;
}

export const GROK_USAGE_ATTEMPT_MS = 4_000;
export const GROK_USAGE_ATTEMPTS = 3;

function grokUsageProxyUrl(): string | undefined {
  return (
    process.env.https_proxy ||
    process.env.HTTPS_PROXY ||
    process.env.http_proxy ||
    process.env.HTTP_PROXY ||
    process.env.all_proxy ||
    process.env.ALL_PROXY ||
    undefined
  )?.trim() || undefined;
}

async function defaultGrokCreditsGetJson(
  url: string,
  token: string,
): Promise<unknown> {
  const proxy = grokUsageProxyUrl();
  const dispatcher = proxy
    ? new ProxyAgent({
      proxyTunnel: true,
        uri: proxy,
        connections: 1,
        pipelining: 0,
        allowH2: false,
        keepAliveTimeout: 1,
        keepAliveMaxTimeout: 1,
      })
    : undefined;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "grok-cli",
        Connection: "close",
      },
      ...(dispatcher ? { dispatcher } : {}),
      signal: AbortSignal.timeout(GROK_USAGE_ATTEMPT_MS),
    });
    if (!res.ok) throw new Error(`http_${res.status}`);
    return res.json();
  } finally {
    await dispatcher?.close();
  }
}

export async function fetchGrokCreditsWindow(input: {
  token: string | null;
  getJson?: (url: string, token: string) => Promise<unknown>;
  attempts?: number;
}): Promise<GrokUsageResult> {
  if (!input.token) return { window: null, error: "no_credentials" };
  const getJson = input.getJson ?? defaultGrokCreditsGetJson;
  const attempts = input.attempts ?? GROK_USAGE_ATTEMPTS;
  let lastError = "fetch_failed";
  for (let i = 0; i < attempts; i++) {
    try {
      const payload = await getJson(GROK_CREDITS_URL, input.token);
      const window = parseGrokCreditsConfig(payload);
      if (!window) return { window: null, error: "parse_failed" };
      return { window };
    } catch (error) {
      lastError = error instanceof Error ? error.message : "fetch_failed";
    }
  }
  return { window: null, error: lastError };
}
