/** Port of AgentUsageSnapshot + NextingComputerAgentUsagePolicy (NextingComputerAgentRailPolicy.swift). */
export type UsageWindow = {
  /** Official window id, when the provider sent one. Never invented from a percent. */
  id?: string;
  usedPercent: number | null;
  resetsAt: number | null;
  sourceUpdatedAt: number | null;
  /** Cursor's official remaining cents. Absent unless the payload included a finite count. */
  remainingCents?: number;
};
export type UsageSnapshot = {
  windows: UsageWindow[];
  observedAt: number | null;
  sourceDeviceId: string | null;
  stale: boolean;
  sourceScope: string | null;
};

/** AgentCloudRequestFactory.usage: `{prefix}/usage?deviceId=` with a 12 s timeout. */
export const USAGE_PATH = {
  claude: "/api/v1/cc/usage",
  codex: "/api/v1/codex/usage",
  cursor: "/api/v1/cursor/usage",
  grok: "/api/v1/grok/usage",
} as const;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
/** Seconds or milliseconds → milliseconds (Swift `value > 1e12 ? value / 1000 : value`). */
const time = (value: unknown): number | null => {
  const n = finite(value);
  if (n === null) return null;
  return n > 1e12 ? n : n * 1000;
};

export function decodeUsage(raw: unknown): UsageSnapshot {
  const row = record(raw);
  if (!row || row.ok !== true || (row.error !== undefined && typeof row.sourceScope !== "string")) throw new Error("usage_invalid");
  const list = Array.isArray(row.windows) ? row.windows : record(row.window) ? [row.window] : [];
  const windows = list.map((item) => {
    const w = record(item) ?? {};
    const used = finite(w.usedPercent);
    const remaining = finite(w.remainingPercent);
    const id = typeof w.id === "string" && w.id.trim() ? w.id.trim() : undefined;
    const remainingCents = finite(w.remainingCents);
    return {
      ...(id ? { id } : {}),
      usedPercent: used ?? (remaining === null ? null : 100 - remaining),
      resetsAt: time(w.resetsAt),
      sourceUpdatedAt: time(w.sourceUpdatedAt),
      ...(remainingCents === null ? {} : { remainingCents }),
    };
  });
  return {
    windows,
    observedAt: time(row.observedAt),
    sourceDeviceId: typeof row.sourceDeviceId === "string" ? row.sourceDeviceId : null,
    stale: (typeof row.stale === "boolean" ? row.stale : true) || row.error !== undefined,
    sourceScope: typeof row.sourceScope === "string" ? row.sourceScope : null,
  };
}

const live = (w: UsageWindow, now: number) => w.resetsAt === null || w.resetsAt > now;
const clamp = (n: number) => Math.min(Math.max(n, 0), 100);

export function usageExpired(snapshot: UsageSnapshot, now: number): boolean {
  return snapshot.observedAt !== null && now - snapshot.observedAt >= 24 * 60 * 60 * 1000;
}

/** Highest live window; a missing percentage is unknown, never an empty or full quota. */
export function usedPercent(snapshot: UsageSnapshot, now: number): number | null {
  if (usageExpired(snapshot, now)) return null;
  const known = snapshot.windows.filter((w) => live(w, now) && w.usedPercent !== null).map((w) => clamp(w.usedPercent!));
  return known.length ? Math.round(Math.max(...known)) : null;
}

export function sourceUpdatedAt(snapshot: UsageSnapshot, now: number): number | null {
  const known = snapshot.windows.filter((w) => w.usedPercent !== null && live(w, now));
  if (!known.length || !known.every((w) => w.sourceUpdatedAt !== null)) return null;
  return Math.min(...known.map((w) => w.sourceUpdatedAt!));
}

/** AgentControlCenterModel.refreshUsage: an older answer from the same source never wins. */
export function mergeUsage(previous: UsageSnapshot | undefined, incoming: UsageSnapshot, now: number): UsageSnapshot | undefined {
  const changedSource = incoming.sourceScope !== null && incoming.sourceScope !== previous?.sourceScope;
  if (!changedSource && previous?.observedAt != null && incoming.observedAt !== null && incoming.observedAt < previous.observedAt) return previous;
  if (changedSource || usedPercent(incoming, now) !== null) return incoming;
  return markStale(previous);
}

export function markStale(previous: UsageSnapshot | undefined): UsageSnapshot | undefined {
  return previous ? { ...previous, stale: true } : undefined;
}

export function ringTone(used: number): "normal" | "warning" | "critical" {
  if (used >= 90) return "critical";
  if (used >= 70) return "warning";
  return "normal";
}

export function remainingPercent(used: number): number {
  return clamp(100 - used);
}
