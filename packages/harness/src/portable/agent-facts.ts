// Per-agent performance and real end-to-end cost facts derived directly from settled works in the ledger.
// Pure and dependency-free outside this folder so both local schedulers and external services share one definition.

import { isSchedulerEngine, type SchedulerEngineId } from "./engines.js";

export type AgentFactKind = "plan" | "research" | "code" | "write" | "review" | "test" | "external";

const FACT_KINDS = new Set<string>(["plan", "research", "code", "write", "review", "test", "external"]);

export type AgentFactUsageLike = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
};

export type AgentFactStepLike = {
  kind: string;
  status: string;
  origin?: string;
  nature?: string;
  engine?: string;
  usage?: AgentFactUsageLike | null;
  startedAt?: number;
  endedAt?: number;
  check?: { pass: boolean };
};

export type AgentFactWorkLike = {
  status: string;
  owner?: string;
  createdAt?: number;
  used?: number | null;
  verdict?: string;
  routeRating?: string;
  pledge?: { keptAt?: number; usedMs?: number };
  steps: readonly AgentFactStepLike[];
};

export type AgentKindFacts = {
  /** Settled works (done or failed) of this primary kind assigned to this agent. */
  total: number;
  /** Works that reached status "done". */
  done: number;
  /** Works that finished cleanly on the first pass with no review rejection, redo step, or rework follow-up. */
  firstPass: number;
  /** firstPass / total, rounded to 3 decimal places. */
  firstPassRate: number;
};

export type AgentEndToEndFacts = {
  /** Completed works counted in the averages below. */
  completedWorks: number;
  /** Completed works that required at least one rework step, failed check, or user send-back. */
  reworkedWorks: number;
  /** Mean full wall-clock duration (ms) from work start to completion, including planning, review, and rework. */
  avgDurationMs: number | null;
  /** Mean full token total (`work.used`), including planning, pledge, execution, review, and rework. */
  avgTotalTokens: number | null;
  /** Mean execution-only step tokens (excluding review and gate steps), for comparing overhead vs real total. */
  avgWorkOnlyTokens: number | null;
  /** Mean number of executed steps per completed work (including review and rework), rounded to 1 decimal. */
  avgSteps: number;
};

export type AgentFacts = {
  byKind: Partial<Record<AgentFactKind, AgentKindFacts>>;
  endToEnd: AgentEndToEndFacts;
};

function usageTokens(usage: AgentFactUsageLike | null | undefined): number {
  if (!usage) return 0;
  const clamp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  return Math.round(clamp(usage.input) + clamp(usage.cacheRead) + clamp(usage.cacheWrite) + clamp(usage.output));
}

function primaryWorkKind(steps: readonly AgentFactStepLike[]): AgentFactKind | null {
  for (const step of steps) {
    if (step.kind !== "gate" && step.kind !== "review" && FACT_KINDS.has(step.kind)) {
      return step.kind as AgentFactKind;
    }
  }
  for (const step of steps) {
    if (step.kind === "review") return "review";
  }
  return null;
}

function workHadRework(work: AgentFactWorkLike): boolean {
  if (work.verdict === "redo" || work.verdict === "edit" || work.routeRating === "down") return true;
  for (const step of work.steps) {
    if (step.origin === "redo") return true;
    if (step.nature === "rework" || step.nature === "返工") return true;
    if (step.check && step.check.pass === false) return true;
  }
  return false;
}

function workDurationMs(work: AgentFactWorkLike): number | null {
  if (typeof work.pledge?.usedMs === "number" && Number.isFinite(work.pledge.usedMs) && work.pledge.usedMs > 0) {
    return Math.round(work.pledge.usedMs);
  }
  let startMs = typeof work.createdAt === "number" && Number.isFinite(work.createdAt) ? work.createdAt : Number.POSITIVE_INFINITY;
  let endMs = typeof work.pledge?.keptAt === "number" && Number.isFinite(work.pledge.keptAt) ? work.pledge.keptAt : 0;
  for (const step of work.steps) {
    if (typeof step.startedAt === "number" && Number.isFinite(step.startedAt) && step.startedAt < startMs) {
      startMs = step.startedAt;
    }
    if (typeof step.endedAt === "number" && Number.isFinite(step.endedAt) && step.endedAt > endMs) {
      endMs = step.endedAt;
    }
  }
  if (!Number.isFinite(startMs) || endMs <= startMs) return null;
  return Math.round(endMs - startMs);
}

type Accumulator = {
  byKind: Map<AgentFactKind, { total: number; done: number; firstPass: number }>;
  completedWorks: number;
  reworkedWorks: number;
  durationSum: number;
  durationCount: number;
  totalTokenSum: number;
  totalTokenCount: number;
  workOnlyTokenSum: number;
  workOnlyTokenCount: number;
  executedStepSum: number;
};

/**
 * Aggregate per-task-kind first-pass accuracy and full end-to-end cost (planning + review + rework included)
 * for each agent from settled works in the ledger.
 */
export function summarizeAgentFacts(works: readonly AgentFactWorkLike[]): Partial<Record<SchedulerEngineId, AgentFacts>> {
  const accs = new Map<SchedulerEngineId, Accumulator>();

  for (const work of works) {
    if (work.status !== "done" && work.status !== "failed") continue;
    if (!work.owner || !isSchedulerEngine(work.owner)) continue;
    const owner = work.owner;

    let acc = accs.get(owner);
    if (!acc) {
      acc = {
        byKind: new Map(),
        completedWorks: 0,
        reworkedWorks: 0,
        durationSum: 0,
        durationCount: 0,
        totalTokenSum: 0,
        totalTokenCount: 0,
        workOnlyTokenSum: 0,
        workOnlyTokenCount: 0,
        executedStepSum: 0,
      };
      accs.set(owner, acc);
    }

    const done = work.status === "done";
    const reworked = workHadRework(work);
    const firstPass = done && !reworked;

    const kind = primaryWorkKind(work.steps);
    if (kind) {
      const cell = acc.byKind.get(kind) ?? { total: 0, done: 0, firstPass: 0 };
      cell.total += 1;
      if (done) cell.done += 1;
      if (firstPass) cell.firstPass += 1;
      acc.byKind.set(kind, cell);
    }

    if (done) {
      acc.completedWorks += 1;
      if (reworked) acc.reworkedWorks += 1;

      const dur = workDurationMs(work);
      if (dur !== null) {
        acc.durationSum += dur;
        acc.durationCount += 1;
      }

      if (typeof work.used === "number" && Number.isFinite(work.used) && work.used > 0) {
        acc.totalTokenSum += Math.round(work.used);
        acc.totalTokenCount += 1;
      }

      let workOnly = 0;
      let hasWorkOnly = false;
      let executedSteps = 0;
      for (const step of work.steps) {
        if (step.status === "done" || step.status === "failed") executedSteps += 1;
        if (step.kind !== "review" && step.kind !== "gate" && step.usage) {
          workOnly += usageTokens(step.usage);
          hasWorkOnly = true;
        }
      }
      acc.executedStepSum += executedSteps;
      if (hasWorkOnly) {
        acc.workOnlyTokenSum += workOnly;
        acc.workOnlyTokenCount += 1;
      }
    }
  }

  const result: Partial<Record<SchedulerEngineId, AgentFacts>> = {};
  for (const [engine, acc] of accs) {
    const byKind: Partial<Record<AgentFactKind, AgentKindFacts>> = {};
    for (const [kind, cell] of acc.byKind) {
      byKind[kind] = {
        total: cell.total,
        done: cell.done,
        firstPass: cell.firstPass,
        firstPassRate: Math.round((cell.firstPass / cell.total) * 1000) / 1000,
      };
    }
    result[engine] = {
      byKind,
      endToEnd: {
        completedWorks: acc.completedWorks,
        reworkedWorks: acc.reworkedWorks,
        avgDurationMs: acc.durationCount > 0 ? Math.round(acc.durationSum / acc.durationCount) : null,
        avgTotalTokens: acc.totalTokenCount > 0 ? Math.round(acc.totalTokenSum / acc.totalTokenCount) : null,
        avgWorkOnlyTokens: acc.workOnlyTokenCount > 0 ? Math.round(acc.workOnlyTokenSum / acc.workOnlyTokenCount) : null,
        avgSteps: acc.completedWorks > 0 ? Math.round((acc.executedStepSum / acc.completedWorks) * 10) / 10 : 0,
      },
    };
  }
  return result;
}
