import type { Step, Work } from "./kernel.js";
import type { LedgerEvent } from "./ledger.js";
import { isSchedulerEngine, type SchedulerEngineId } from "./types.js";

type Attempt = {
  stepId: string;
  engine: SchedulerEngineId;
  role: "execution" | "review";
  status: "running" | "done" | "failed" | "retry" | "cancelled";
  startedAt: number;
  endedAt?: number;
};
export type WorkDispatch = {
  preferred: SchedulerEngineId[];
  strictOwner?: true;
  direct?: true;
  planner: SchedulerEngineId | null;
  owner: SchedulerEngineId | null;
  running: SchedulerEngineId | null;
  completedBy: SchedulerEngineId[];
  reviewedBy: SchedulerEngineId[];
  attempts: Attempt[];
  attemptsTruncated: boolean;
  fallback: boolean;
};

const MAX_ATTEMPTS = 32;
type History = {
  firstOwner?: SchedulerEngineId;
  lastExecutor?: SchedulerEngineId;
  attempts: Attempt[];
  truncated: boolean;
  fallback: boolean;
};

// Rebuilt from the same events on restart. Keep this out of ordinary Work/Step
// serialization, including work.steps records made while a step is running.
const histories = new WeakMap<Work, History>();
const latest = new WeakMap<Step, Attempt>();

export function observeDispatch(work: Work, step: Step | undefined, event: LedgerEvent): void {
  let history = histories.get(work);
  if (!history) {
    history = { attempts: [], truncated: false, fallback: false };
    histories.set(work, history);
  }
  if (event.type === "work.owner" && typeof event.engine === "string" && isSchedulerEngine(event.engine)) {
    history.firstOwner ??= event.engine;
  }
  if (event.type === "work.cancelled") {
    for (const attempt of history.attempts) {
      if (attempt.status === "running") {
        attempt.status = "cancelled";
        attempt.endedAt = event.at;
      }
    }
  }
  if (!step || step.kind === "gate" || step.kind === "plan" || work.status === "cancelled") return;
  if (event.type === "step.started") {
    const engine = event.engine;
    if (typeof engine !== "string" || !isSchedulerEngine(engine)) return;
    const role = step.kind === "review" ? "review" : "execution";
    if (role === "execution") {
      history.fallback ||= (work.prefer.length > 0 && !work.prefer.includes(engine)) ||
        (history.firstOwner !== undefined && history.firstOwner !== engine) ||
        (history.lastExecutor !== undefined && history.lastExecutor !== engine);
      history.lastExecutor = engine;
    }
    // Only scheduler-generated IDs cross this boundary. An imported ID may contain arbitrary text.
    const stepId = /^w[a-z0-9]+_\d+s\d+$/.test(step.id) ? step.id : "s" + step.i;
    const attempt: Attempt = { stepId, engine, role, status: "running", startedAt: event.at };
    latest.set(step, attempt);
    history.attempts.push(attempt);
    if (history.attempts.length > MAX_ATTEMPTS) {
      history.attempts.shift();
      history.truncated = true;
    }
    return;
  }
  const attempt = latest.get(step);
  if (!attempt || attempt.status !== "running" || step.status !== "run" || step.engine !== attempt.engine) return;
  switch (event.type) {
    case "step.done":
      attempt.status = "done";
      break;
    case "step.failed":
      attempt.status = "failed";
      break;
    case "step.retry":
    case "step.timeout":
    case "step.avoid":
    case "step.flaky":
      attempt.status = "retry";
      break;
    default:
      return;
  }
  attempt.endedAt = event.at;
}

/** Project a live or ledger-replayed kernel work. A proposal, a charge, and a review never prove execution. */
export function workDispatch(work: Work): WorkDispatch {
  const history = histories.get(work);
  let running: SchedulerEngineId | null = null;
  const completed = new Set<SchedulerEngineId>(), reviewed = new Set<SchedulerEngineId>();
  // Summaries use all current steps, even when earlier attempts have fallen out of the detail window.
  for (const step of work.steps) {
    const attempt = latest.get(step);
    if (!attempt || step.superseded || step.engine !== attempt.engine) continue;
    if (step.status === "run" && attempt.status === "running" && attempt.role === "execution") running = attempt.engine;
    if (step.status !== "done" || attempt.status !== "done") continue;
    if (attempt.role === "review") {
      if (step.check) reviewed.add(attempt.engine);
    } else if (step.verify?.ok !== false) {
      completed.add(attempt.engine);
    }
  }
  return {
    ...(work.strictOwner ? { strictOwner: true } : {}),
    ...(work.direct ? { direct: true } : {}),
    preferred: [...new Set(work.prefer)], planner: work.planner?.engine ?? null, owner: work.owner ?? null,
    running, completedBy: [...completed], reviewedBy: [...reviewed], fallback: history?.fallback ?? false,
    attempts: history?.attempts.map(a => ({ ...a })) ?? [], attemptsTruncated: history?.truncated ?? false,
  };
}
