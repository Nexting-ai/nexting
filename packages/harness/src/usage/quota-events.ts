import type { ProviderQuotaState, TaskBudgetController } from "../budget.js";
import type { QuotaSnapshot, QuotaWindow, SchedulerEngineId, StepRunEvent } from "../scheduler/types.js";

export type QuotaEventWindow = { id: string; usedPercent: number | null; resetsAt: number | null; rejected: boolean; lengthMinutes?: number };

const obj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const pct = (u: unknown): number | null => typeof u === "number" && Number.isFinite(u) && u >= 0 ? (u <= 1 ? u * 100 : u) : null;
const epochMs = (t: unknown): number | null => {
  if (typeof t === "number" && Number.isFinite(t) && t > 0) return t < 1e12 ? t * 1000 : t;
  if (typeof t === "string") { const ms = Date.parse(t); return Number.isFinite(ms) ? ms : null; }
  return null;
};

function windowShape(id: string, minutes?: number): { label: string; lengthMinutes: number } | null {
  if (minutes !== undefined && minutes > 0) return minutes <= 360 ? { label: "5 小时", lengthMinutes: minutes } : { label: "本周", lengthMinutes: minutes };
  if (id === "five_hour") return { label: "5 小时", lengthMinutes: 300 };
  if (id === "seven_day") return { label: "本周", lengthMinutes: 10_080 };
  if (id.startsWith("seven_day_")) return { label: `本周 · ${id.slice("seven_day_".length)}`, lengthMinutes: 10_080 };
  return null;
}

/** Windows from a Claude Code stream-json `rate_limit_event` record. */
export function claudeRateLimitWindows(rec: unknown): QuotaEventWindow[] {
  if (!obj(rec) || rec.type !== "rate_limit_event" || !obj(rec.rate_limit_info)) return [];
  const info = rec.rate_limit_info;
  if (obj(info.unifiedWindows)) {
    return Object.entries(info.unifiedWindows).filter(([, w]) => obj(w)).map(([id, w]) => {
      const win = w as Record<string, unknown>;
      return { id, usedPercent: pct(win.utilization), resetsAt: epochMs(win.resetsAt), rejected: win.status === "rejected" };
    });
  }
  return typeof info.rateLimitType === "string"
    ? [{ id: info.rateLimitType, usedPercent: pct(info.utilization), resetsAt: epochMs(info.resetsAt), rejected: info.status === "rejected" }]
    : [];
}

/** Windows from a Codex rollout record carrying `rate_limits` (general `codex` pool only). */
export function codexRateLimitWindows(rec: unknown): QuotaEventWindow[] {
  const payload = obj(rec) && obj(rec.payload) ? rec.payload : rec;
  const rl = obj(payload) ? payload.rate_limits : null;
  if (!obj(rl) || (typeof rl.limit_id === "string" && rl.limit_id !== "codex")) return [];
  const out: QuotaEventWindow[] = [];
  for (const raw of [rl.primary, rl.secondary]) {
    if (!obj(raw) || typeof raw.used_percent !== "number") continue;
    const minutes = typeof raw.window_minutes === "number" && raw.window_minutes > 0 ? raw.window_minutes : undefined;
    out.push({ id: minutes !== undefined && minutes <= 360 ? "five_hour" : "seven_day", usedPercent: raw.used_percent, resetsAt: epochMs(raw.resets_at), rejected: raw.used_percent >= 100, ...(minutes ? { lengthMinutes: minutes } : {}) });
  }
  return out;
}

/** Turns windows that arrived with a model reply into a quota snapshot; unknown window ids are dropped. */
export function quotaSnapshotFromEvent(engine: SchedulerEngineId, windows: readonly QuotaEventWindow[], observedAt: number, sourceAt: number | null = observedAt): QuotaSnapshot {
  const out: QuotaWindow[] = [];
  for (const w of windows) {
    const shape = windowShape(w.id, w.lengthMinutes);
    if (!shape || out.some(o => o.id === w.id)) continue;
    const used = w.rejected ? Math.max(100, w.usedPercent ?? 100) : w.usedPercent;
    out.push({ id: w.id, label: shape.label, usedPercent: used, resetsAt: w.resetsAt, lengthMinutes: shape.lengthMinutes });
  }
  return { engine, windows: out, sourceMode: "subscription", sourceAt, observedAt };
}

/**
 * Applies a runner event to the budget. Quota changes only when an engine reports it alongside a
 * model reply; nothing here schedules timers or makes requests.
 */
export function observeStepEvent(budget: TaskBudgetController, engine: SchedulerEngineId, event: StepRunEvent, at: number): ProviderQuotaState | null {
  if (event.kind !== "quota") return null;
  const snap = quotaSnapshotFromEvent(engine, event.windows, at);
  return snap.windows.length ? budget.observeQuota(engine, snap) : null;
}
