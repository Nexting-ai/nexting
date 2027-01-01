import { remainingPercent, usageExpired, type UsageSnapshot, type UsageWindow } from "./snapshot";
import { AGENT_USAGE_CATALOGS } from "../i18n/agent-usage/catalogs.generated";
import { DEFAULT_LOCALE, isSupportedLocale, normalizeLocale, type SupportedLocale } from "../i18n/locale";
import { createI18n } from "../i18n/runtime";

export type AgentId = "claude" | "codex" | "cursor" | "grok" | "opencode";
type Language = string;
const AGENT_ORDER: readonly AgentId[] = ["claude", "codex", "cursor", "grok", "opencode"];
const NAMES: Record<AgentId, string> = { claude: "Claude Code", codex: "Codex", cursor: "Cursor", grok: "Grok", opencode: "OpenCode" };
const agentDisplayName = (id: AgentId) => NAMES[id];
type UsageI18n = ReturnType<typeof createI18n<typeof AGENT_USAGE_CATALOGS.en>>;
const localizations = new Map<SupportedLocale, UsageI18n>();

function usageI18n(language: Language): UsageI18n {
  const locale = isSupportedLocale(language) ? language : normalizeLocale(language) ?? DEFAULT_LOCALE;
  const existing = localizations.get(locale);
  if (existing) return existing;
  const i18n = createI18n(locale, AGENT_USAGE_CATALOGS);
  localizations.set(locale, i18n);
  return i18n;
}

/** One official window. Height is the latest remaining percent, never a burn forecast. */
export type TideKind = "five_hour" | "seven_day" | "model_week" | "billing" | "unknown";
export type TideStatus = "level" | "stale" | "unavailable" | "waiting";

export type TideColumn = {
  key: string;
  engine: AgentId;
  kind: TideKind;
  windowLabel: string;
  status: TideStatus;
  /** Null when this window was never read, or its reset has passed and the next balance is still unknown. */
  remainingPercent: number | null;
  /** Dollars from an official cent count. Null when the provider did not send one. */
  remainingDollars: number | null;
  resetsAt: number | null;
  asOf: number | null;
  muted: boolean;
};

const KIND_RANK: Record<TideKind, number> = {
  five_hour: 0,
  seven_day: 1,
  model_week: 2,
  billing: 3,
  unknown: 4,
};

const SHORT: Record<AgentId, string> = { claude: "Claude", codex: "Codex", cursor: "Cursor", grok: "Grok", opencode: "OpenCode" };
export const tideEngineShort = (id: AgentId) => SHORT[id];

export function tideTone(remaining: number): "low" | "mid" | "high" {
  if (remaining <= 10) return "low";
  if (remaining <= 30) return "mid";
  return "high";
}

function modelLabel(suffix: string): string {
  return suffix
    .split("_")
    .filter(Boolean)
    .map((word) => (/^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/** Keep the windows this board is allowed to draw. Spark is never a column. */
function classify(engine: AgentId, id: string | undefined, { t }: UsageI18n): { kind: TideKind; label: string } | null {
  const raw = (id ?? "").trim();
  if (raw.toLowerCase().includes("spark")) return null;
  if (engine === "codex") {
    if (raw === "five_hour" || raw === "seven_day") return { kind: raw, label: t(`usage.${raw}`) };
    if (!raw) return { kind: "unknown", label: t("usage.usage") };
    return null;
  }
  if (engine === "grok") {
    if (raw === "weekly" || raw === "seven_day") return { kind: "seven_day", label: t("usage.seven_day") };
    if (!raw) return { kind: "unknown", label: t("usage.usage") };
    return null;
  }
  if (engine === "cursor") return { kind: "billing", label: t("usage.billing") };
  if (raw === "five_hour" || raw === "seven_day") return { kind: raw, label: t(`usage.${raw}`) };
  if (raw.startsWith("seven_day_")) {
    const label = modelLabel(raw.slice("seven_day_".length));
    return label ? { kind: "model_week", label } : null;
  }
  if (!raw) return { kind: "unknown", label: t("usage.usage") };
  return null;
}

function clock(ms: number, now: number, i18n: UsageI18n): string {
  const far = Math.abs(ms - now) > 24 * 60 * 60 * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return date.toLocaleString();
  return far
    ? i18n.formatDate(date, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : i18n.formatTime(date, { hour: "2-digit", minute: "2-digit" });
}

export function formatDollars(cents: number): string {
  const negative = cents < 0;
  const dollars = Math.abs(cents) / 100;
  const text = Number.isInteger(dollars) ? String(dollars) : dollars.toFixed(2);
  return `${negative ? "-" : ""}$${text}`;
}

function placeholder(engine: AgentId, muted: boolean, { t }: UsageI18n, status: "unavailable" | "waiting"): TideColumn {
  return {
    key: `${engine}:${status}`,
    engine,
    kind: "unknown",
    windowLabel: t("usage.usage"),
    status,
    remainingPercent: null,
    remainingDollars: null,
    resetsAt: null,
    asOf: null,
    muted,
  };
}

function fromWindow(
  engine: AgentId,
  muted: boolean,
  window: UsageWindow,
  index: number,
  spec: { kind: TideKind; label: string },
  snapshot: UsageSnapshot,
  now: number,
): TideColumn {
  const expired = window.resetsAt !== null && window.resetsAt <= now;
  const used = window.usedPercent;
  const status: TideStatus = expired ? "waiting" : used === null ? "unavailable" : snapshot.stale ? "stale" : "level";
  const remaining = used === null || expired ? null : remainingPercent(Math.round(Math.min(100, Math.max(0, used))));
  const cents = window.remainingCents;
  return {
    key: `${engine}:${(window.id ?? "").trim() || spec.kind}:${index}`,
    engine,
    kind: spec.kind,
    windowLabel: spec.label,
    status,
    remainingPercent: remaining,
    remainingDollars: remaining === null || cents === undefined ? null : cents / 100,
    resetsAt: window.resetsAt,
    asOf: window.sourceUpdatedAt,
    muted,
  };
}

export function tideColumns(input: {
  /** Ids outside this board's engines are ignored. */
  tiles: ReadonlyArray<{ id: string; serving: boolean }>;
  usage: Partial<Record<AgentId, UsageSnapshot | undefined>>;
  now: number;
  language: Language;
}): TideColumn[] {
  const serving = new Map(input.tiles.map((tile) => [tile.id, tile.serving]));
  const i18n = usageI18n(input.language);
  const columns: TideColumn[] = [];
  for (const engine of AGENT_ORDER) {
    if (!serving.has(engine)) continue;
    const muted = serving.get(engine) === false;
    const snapshot = input.usage[engine];
    if (snapshot && usageExpired(snapshot, input.now)) {
      columns.push(placeholder(engine, muted, i18n, "unavailable"));
      continue;
    }
    const kept = (snapshot?.windows ?? []).flatMap((window, index) => {
      const spec = classify(engine, window.id, i18n);
      return spec ? [{ window, index, spec }] : [];
    });
    const seen = new Set<string>();
    const unique = kept.filter((row) => {
      const id = (row.window.id ?? "").trim();
      if (!id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    unique.sort((a, b) => KIND_RANK[a.spec.kind] - KIND_RANK[b.spec.kind] || a.spec.label.localeCompare(b.spec.label));
    if (!snapshot || unique.length === 0) {
      columns.push(placeholder(engine, muted, i18n, "unavailable"));
      continue;
    }
    for (const row of unique) columns.push(fromWindow(engine, muted, row.window, row.index, row.spec, snapshot, input.now));
  }
  return columns;
}

export function tightestRemaining(columns: readonly TideColumn[]): number | null {
  const known = columns.flatMap((column) => (column.remainingPercent === null ? [] : [column.remainingPercent]));
  return known.length ? Math.min(...known) : null;
}

/** The provider-neutral name of a five-hour window, for quotas that are not an engine's. */
export const tideFiveHourLabel = (language: Language) => usageI18n(language).t("usage.five_hour");

/** Official window boundary. Null once the reset has passed. Not a burn estimate. */
export function tideResetLabel(resetsAt: number | null, now: number, language: Language): string | null {
  if (resetsAt == null || resetsAt <= now) return null;
  const minutes = Math.max(1, Math.round((resetsAt - now) / 60_000));
  const { t } = usageI18n(language);
  if (minutes < 60) return t("usage.resetMinutes", { minutes });
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  if (hours < 24) {
    if (mins === 0) return t("usage.resetHours", { hours });
    return t("usage.resetHoursMinutes", { hours, minutes: mins });
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  if (remHours === 0) return t("usage.resetDays", { days });
  return t("usage.resetDaysHours", { days, hours: remHours });
}

export function tideResetPhrase(resetsAt: number | null, now: number, language: Language): string | null {
  const label = tideResetLabel(resetsAt, now, language);
  return label ? usageI18n(language).t("usage.resetPhrase", { duration: label }) : null;
}

/** Card header. A stale reading says so; otherwise the newest official timestamp. */
export function tideFreshness(columns: readonly TideColumn[], now: number, language: Language): string | null {
  const i18n = usageI18n(language);
  if (columns.some((column) => column.status === "stale")) return i18n.t("usage.stale");
  let latest: number | null = null;
  for (const column of columns) {
    if (column.asOf !== null && (latest === null || column.asOf > latest)) latest = column.asOf;
  }
  if (columns.some(column => column.remainingPercent !== null && column.asOf === null)) {
    return i18n.t("usage.lastKnown");
  }
  if (latest === null) return null;
  if (now - latest <= 5 * 60 * 1000) return i18n.t("usage.justUpdated");
  return i18n.t("usage.asOf", { time: clock(latest, now, i18n) });
}

/** Sentence for the column. A passed reset does not invent the next balance. */
export function tideFact(column: TideColumn, now: number, language: Language): string {
  const i18n = usageI18n(language);
  const subject = { name: agentDisplayName(column.engine), window: column.windowLabel };
  if (column.status === "waiting" || (column.remainingPercent === null && column.status !== "unavailable")) {
    return i18n.t("usage.waitingFact", subject);
  }
  if (column.remainingPercent === null) {
    return i18n.t("usage.unavailableFact", subject);
  }
  const parts = [i18n.t("usage.remainingFact", { ...subject, percent: column.remainingPercent })];
  if (column.remainingDollars !== null) {
    const cents = Math.round(column.remainingDollars * 100);
    parts.push(formatDollars(cents));
  }
  if (column.status === "stale") parts.push(i18n.t("usage.stale"));
  if (column.asOf !== null) parts.push(i18n.t("usage.dataAsOf", { time: clock(column.asOf, now, i18n) }));
  const reset = tideResetPhrase(column.resetsAt, now, language);
  if (reset) parts.push(reset);
  return parts.join(i18n.t("usage.detailsSeparator"));
}

export function tideAmount(column: TideColumn, language: Language): string {
  if (column.status === "waiting") return usageI18n(language).t("usage.waiting");
  if (column.remainingPercent === null) return usageI18n(language).t("usage.unavailable");
  if (column.remainingDollars !== null) return formatDollars(Math.round(column.remainingDollars * 100));
  return `${column.remainingPercent}%`;
}
