import { STEP_POINTS, type EngineTide, type WindowView } from "./tide.js";
import {
  ENGINE_NAME,
  isSchedulerEngine,
  SCHEDULER_ENGINES,
  type Prefs,
  type SchedulerEngineId,
  type StepKind,
  type StepSize,
} from "./types.js";

export const PRIOR_FIT: Record<StepKind, Record<SchedulerEngineId, number>> = {
  plan: { cc: 0.80, codex: 0.78, cursor: 0.76, grok: 0.74, kimi: 0.74, antigravity: 0.74, opencode: 0.70, hermes: 0.68, openclaw: 0.66, dsh: 0.66, pi: 0.62 },
  research: { cc: 0.82, codex: 0.76, cursor: 0.74, grok: 0.78, kimi: 0.74, antigravity: 0.75, opencode: 0.70, hermes: 0.70, openclaw: 0.68, dsh: 0.68, pi: 0.62 },
  code: { cc: 0.82, codex: 0.85, cursor: 0.82, grok: 0.76, kimi: 0.76, antigravity: 0.78, opencode: 0.72, hermes: 0.70, openclaw: 0.68, dsh: 0.70, pi: 0.64 },
  write: { cc: 0.86, codex: 0.72, cursor: 0.72, grok: 0.74, kimi: 0.76, antigravity: 0.74, opencode: 0.68, hermes: 0.68, openclaw: 0.66, dsh: 0.66, pi: 0.60 },
  review: { cc: 0.82, codex: 0.84, cursor: 0.78, grok: 0.74, kimi: 0.72, antigravity: 0.76, opencode: 0.70, hermes: 0.68, openclaw: 0.66, dsh: 0.68, pi: 0.60 },
  test: { cc: 0.80, codex: 0.82, cursor: 0.80, grok: 0.74, kimi: 0.74, antigravity: 0.76, opencode: 0.72, hermes: 0.68, openclaw: 0.66, dsh: 0.68, pi: 0.62 },
  external: { cc: 0.84, codex: 0.74, cursor: 0.70, grok: 0.70, kimi: 0.70, antigravity: 0.72, opencode: 0.66, hermes: 0.64, openclaw: 0.62, dsh: 0.62, pi: 0.58 },
};

export const FLOOR = 8;
export const FLOOR_IN_USE = 20;
export const PREF_BONUS = 0.15;
export const TIGHT = 0.6;

export type Trust = Partial<Record<StepKind, Partial<Record<SchedulerEngineId, { adopt: number; total: number }>>>>;

export type ExecutionBlocker = (id: SchedulerEngineId, direct?: boolean) => "not_installed" | "network_exit_required" | undefined;

export type AllocInput = {
  executionBlocker?: ExecutionBlocker;
  now: number;
  kind: StepKind;
  size: StepSize;
  tide: EngineTide[];
  trust?: Trust;
  keep?: Partial<Record<string, { total: number; clean: number }>>;
  inUse?: SchedulerEngineId[];
  exclude?: SchedulerEngineId[];
  available?: readonly SchedulerEngineId[];
  prefs?: Prefs;
  picked?: SchedulerEngineId[];
  down?: Partial<Record<SchedulerEngineId, { until: number; why: string }>>;
};

export type Candidate = {
  engine: SchedulerEngineId;
  ok: boolean;
  score: number;
  fit: number;
  price: number | null;
  why: string;
  blockedUntil: number | null;
  unknown?: boolean;
};

export type Allocation =
  | { decision: "dispatch"; engine: SchedulerEngineId; why: string; candidates: Candidate[] }
  | { decision: "wait"; until: number | null; why: string; candidates: Candidate[] };

export function fmtDuration(ms: number): string {
  const totalMinutes = Math.round(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes % 60;
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours} 小时 ${remMinutes} 分` : `${totalHours} 小时`;
  }
  const totalDays = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${totalDays} 天 ${remHours} 小时` : `${totalDays} 天`;
}

function computeBlendedFit(
  kind: StepKind,
  engine: SchedulerEngineId,
  trust?: Trust,
  keep?: AllocInput["keep"],
): number {
  const basePrior = PRIOR_FIT[kind][engine];
  const taskStats = trust?.[kind]?.[engine];
  const keepStats = keep?.[engine];
  const taskTotal = taskStats?.total ?? 0;
  const keepTotal = keepStats?.total ?? 0;
  if (taskTotal === 0 && keepTotal === 0) return basePrior;
  const numerator = basePrior * 4 + (taskStats?.adopt ?? 0) + 0.5 * (keepStats?.clean ?? 0);
  const denominator = 4 + taskTotal + 0.5 * keepTotal;
  return numerator / denominator;
}

export function windowPrice(win: WindowView): number | null {
  if (win.effective === null) return null;
  const usedRatio = 1 - win.effective / 100;
  const timeLeftRatio = win.resetsInMs === null
    ? 1
    : Math.min(1, win.resetsInMs / (win.lengthMinutes * 60_000));
  const rawPrice = timeLeftRatio * (0.35 + 0.65 * usedRatio) + usedRatio * 0.25;
  return Math.max(0, Math.min(1, rawPrice));
}

function formatWindowStatus(win: WindowView): string {
  const quotaPart = win.effective === null ? "额度未知" : `剩 ${Math.round(win.effective)}%`;
  const resetPart = win.resetsInMs === null ? "" : `，${fmtDuration(win.resetsInMs)}后重置`;
  return `${win.label}${quotaPart}${resetPart}`;
}

function formatScarcityHint(win: WindowView): string {
  const p = windowPrice(win);
  if (p === null) return "";
  if (p < 0.3) return "（快作废的额度，先用）";
  if (p >= TIGHT) return "（紧，能省就省）";
  return "";
}

function evaluateEngine(engine: SchedulerEngineId, req: AllocInput): Candidate {
  const label = ENGINE_NAME[engine];
  const fitScore = computeBlendedFit(req.kind, engine, req.trust, req.keep);

  if (req.prefs?.off.includes(engine)) {
    return { engine, ok: false, score: 0, fit: fitScore, price: null, why: `${label}：你关掉了它`, blockedUntil: null };
  }

  const blocker = req.executionBlocker?.(engine);
  if (blocker) {
    const reason = blocker === "not_installed" ? "尚未安装" : "尚未确认可用的执行网络出口";
    return { engine, ok: false, score: 0, fit: fitScore, price: null, why: `${label}：${reason}`, blockedUntil: null };
  }

  const activeOrder = (req.prefs?.order ?? []).filter(
    (id) => isSchedulerEngine(id) && !req.prefs!.off.includes(id),
  );
  const orderIndex = activeOrder.indexOf(engine);
  const rankBoost = orderIndex >= 0 && activeOrder.length >= 2
    ? PREF_BONUS * (1 - orderIndex / (activeOrder.length - 1))
    : 0;
  const preferenceTag = req.picked?.includes(engine)
    ? "，你勾了优先"
    : orderIndex >= 0 && activeOrder.length > 1
      ? `，你排它第 ${orderIndex + 1}`
      : "";

  if (req.exclude?.includes(engine)) {
    return { engine, ok: false, score: 0, fit: fitScore, price: null, why: `${label}：上一步是它做的，检查要换人`, blockedUntil: null };
  }

  const downInfo = req.down?.[engine];
  if (downInfo && downInfo.until > req.now) {
    const waitText = fmtDuration(downInfo.until - req.now);
    return {
      engine,
      ok: false,
      score: 0,
      fit: fitScore,
      price: null,
      why: `${label}：现在用不了（${downInfo.why}），${waitText}后再试`,
      blockedUntil: downInfo.until,
    };
  }

  const engineTide = req.tide.find((entry) => entry.engine === engine);
  if (engineTide?.exhaustedUntil) {
    const waitText = fmtDuration(engineTide.exhaustedUntil - req.now);
    return {
      engine,
      ok: false,
      score: 0,
      fit: fitScore,
      price: null,
      why: `${label}：刚报了额度用完，${waitText}后恢复`,
      blockedUntil: engineTide.exhaustedUntil,
    };
  }

  const quotaWindows = (engineTide?.windows ?? []).filter(window => !window.refilled && !window.displayOnly);
  if (quotaWindows.length === 0) {
    return {
      engine,
      ok: true,
      score: fitScore * 0.45 * (1 + rankBoost),
      fit: fitScore,
      price: 0.85,
      unknown: true,
      why: `${label}：还没读到额度，按未知处理${preferenceTag}`,
      blockedUntil: null,
    };
  }

  const stepCost = STEP_POINTS[req.size];
  let blockingWindow: WindowView | null = null;
  let peakPrice = 0;

  for (const win of quotaWindows) {
    if (win.effective === null) {
      peakPrice = Math.max(peakPrice, 0.85);
      continue;
    }
    const isShortWindow = win.lengthMinutes <= 360;
    const reserveFloor = isShortWindow && req.inUse?.includes(engine) ? FLOOR_IN_USE : FLOOR;
    const neededPoints = isShortWindow ? stepCost.five : stepCost.week;
    if (win.effective - neededPoints < reserveFloor && !blockingWindow) {
      blockingWindow = win;
    }
    peakPrice = Math.max(peakPrice, windowPrice(win) ?? 0.85);
  }

  if (engineTide?.freshness === "stale") {
    peakPrice = Math.min(1, peakPrice + 0.1);
  }

  if (blockingWindow) {
    const activeUserNote = req.inUse?.includes(engine) && blockingWindow.lengthMinutes <= 360
      ? "（你自己正在用，给你留着）"
      : "";
    return {
      engine,
      ok: false,
      score: 0,
      fit: fitScore,
      price: peakPrice,
      why: `${label}：${formatWindowStatus(blockingWindow)}，不够这一步${activeUserNote}`,
      blockedUntil: blockingWindow.resetsAt,
    };
  }

  const winSummary = quotaWindows.map((win) => `${formatWindowStatus(win)}${formatScarcityHint(win)}`).join("，");
  return {
    engine,
    ok: true,
    score: fitScore * (1 - 0.6 * peakPrice) * (1 + rankBoost),
    fit: fitScore,
    price: peakPrice,
    why: `${label}：${winSummary}${preferenceTag}`,
    blockedUntil: null,
  };
}

export function allocate(input: AllocInput): Allocation {
  const pool = input.available ?? SCHEDULER_ENGINES;
  const candidates = pool.map((engine) => evaluateEngine(engine, input));
  const viable = candidates.filter((c) => c.ok).sort((a, b) => b.score - a.score);

  if (viable.length > 0 && input.prefs) {
    const orderedIds = input.prefs.order.filter(isSchedulerEngine);
    const rankOf = (id: SchedulerEngineId): number => {
      const idx = orderedIds.indexOf(id);
      return idx >= 0 ? idx : orderedIds.length;
    };
    const byPreference = [...viable].sort((a, b) => rankOf(a.engine) - rankOf(b.engine) || b.score - a.score);
    const chosen = byPreference.find((c) => c.unknown || (c.price ?? 0) < TIGHT) ?? viable[0]!;
    const chosenRank = rankOf(chosen.engine);
    const skippedNotes = candidates
      .filter((c) => rankOf(c.engine) < chosenRank)
      .map((c) => (c.ok ? `${c.why}，先不用它` : c.why));
    return {
      decision: "dispatch",
      engine: chosen.engine,
      why: [chosen.why, ...skippedNotes].join("；"),
      candidates,
    };
  }

  if (viable.length > 0) {
    const best = viable[0]!;
    const runnerUp = viable[1] ?? candidates.find((c) => !c.ok && c.engine !== best.engine);
    const whyParts = runnerUp ? [best.why, runnerUp.why] : [best.why];
    return { decision: "dispatch", engine: best.engine, why: whyParts.join("；"), candidates };
  }

  const futureUnblocks = candidates
    .map((c) => c.blockedUntil)
    .filter((ts): ts is number => typeof ts === "number" && ts > input.now);
  const earliestUntil = futureUnblocks.length > 0 ? Math.min(...futureUnblocks) : null;
  const resumeSuffix = earliestUntil
    ? `。排到 ${new Date(earliestUntil).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })} 恢复后再做`
    : "";
  return {
    decision: "wait",
    until: earliestUntil,
    why: `${candidates.map((c) => c.why).join("；")}${resumeSuffix}`,
    candidates,
  };
}
