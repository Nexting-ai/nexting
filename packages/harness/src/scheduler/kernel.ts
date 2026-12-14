import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  BYOK_ENGINES, byokProviderLabel, isByokEngine, NATIVE_BILLING_ROUTE, sameBillingRoute, type BillingRoute, type BillingRoutes,
} from "../byok.js";
import { summarizeAgentFacts } from "../portable/agent-facts.js";
import { allocate, fmtDuration, TIGHT, type ExecutionBlocker, type Trust } from "./allocate.js";
import type { Ledger, LedgerEvent } from "./ledger.js";
import { observeDispatch } from "./work-dispatch.js";
export { workDispatch, type WorkDispatch } from "./work-dispatch.js";
import {
  handBack,
  parseProposal,
  parseVerdict,
  planPrompt,
  reviewBrief,
  stepBrief,
  verdictRetryPrompt,
  withReview,
  type Proposal,
} from "./planner.js";
import {
  cleanTouch,
  fallbackDraft,
  keepRecord,
  parsePledge,
  parseRevision,
  pledgeLine,
  pledgePrompt,
  recordText,
  refs,
  whoName,
  type BreachKind,
  type Pledge,
  type PledgeDraft,
} from "./pledge.js";
import type { EngineTide, Tide } from "./tide.js";
import {
  DEFAULT_PREFS,
  ENGINE_NAME,
  isSchedulerEngine,
  normalizePrefs,
  ROSTER,
  SCHEDULER_ENGINES,
  tracksSessionUsage,
  type Mode,
  type Prefs,
  type RunUsage,
  type SchedulerEngineId,
  type StepKind,
  type StepRunEvent,
  type StepRunHandle,
  type StepRunner,
  type StepSize,
  type Usage,
  type WorkOrder,
} from "./types.js";
import {
  canonicalWorkdir,
  changedFiles,
  dirsShareHierarchy,
  escapeScopeLiteral,
  inScope,
  markDir,
  sameCanonicalDir,
  verifyStep,
  workspaceLockRoot,
  workTargetsOverlap,
  type DirMark,
  type GitVerifyContext,
} from "./verify.js";

export const READONLY_CONFINED_ENGINES: readonly SchedulerEngineId[] = ["cc", "codex", "cursor", "grok"];

export type StepStatus = "wait" | "queued" | "run" | "done" | "failed" | "you";
export type StepOrigin = "plan" | "gate" | "redo" | "replan" | "next";
export type AskReason = "redo_limit" | "budget" | "bad_check" | "timeout" | "scope" | "dep";
export type ChangeKind =
  | "reassign"
  | "redo"
  | "replan"
  | "budget"
  | "timeout"
  | "down"
  | "limit"
  | "ask"
  | "owner"
  | "scope"
  | "late"
  | "dep"
  | "pledge";

export type Change = {
  at: number;
  text: string;
  kind?: ChangeKind;
  by?: "next" | SchedulerEngineId;
};

export type Step = {
  id: string;
  i: number;
  act: string;
  kind: StepKind | "gate";
  size: StepSize;
  brief: string;
  inputs: number[];
  acceptance: string;
  status: StepStatus;
  proposed?: SchedulerEngineId;
  proposedWhy?: string;
  engine?: SchedulerEngineId;
  why?: string;
  live?: string;
  out?: string;
  detail?: string;
  error?: string;
  usage?: Usage | null;
  costUsd?: number | null;
  startedAt?: number;
  endedAt?: number;
  queuedUntil?: number | null;
  holdId?: string;
  origin?: StepOrigin;
  proposedBy?: SchedulerEngineId;
  round?: number;
  check?: { pass: boolean; problems: string[]; asks?: string[] };
  verify?: { ok: boolean | null; facts: string[] };
  reason?: AskReason;
  avoid?: SchedulerEngineId[];
  retryOn?: SchedulerEngineId;
  flaky?: number;
  superseded?: boolean;
  changed?: string[];
  outside?: string[];
  dep?: string;
  followup?: boolean;
  nature?: "返工" | "新要求";
};

export type WorkStatus =
  | "planning"
  | "planned"
  | "running"
  | "queued"
  | "waiting_you"
  | "done"
  | "failed"
  | "cancelled";

export type Work = {
  id: string;
  text: string;
  cwd: string;
  workdir: string;
  title: string;
  status: WorkStatus;
  createdAt: number;
  prefer: SchedulerEngineId[];
  go: boolean;
  steps: Step[];
  changes: Change[];
  planner?: { engine: SchedulerEngineId; why: string; usage?: Usage | null };
  used?: number;
  /** Raw counters from unique run receipts, unlike the weighted token budget in used. */
  usageBreakdown?: Usage & { calls: number; missing: number };
  budget?: number;
  followups?: Array<{ text: string; at: number; n?: number }>;
  acceptedDespiteCheck?: boolean;
  error?: string;
  verdict?: "good" | "edit" | "redo";
  owner?: SchedulerEngineId;
  cant?: SchedulerEngineId[];
  ownerWhy?: string;
  /** The first decision of who does it was written down (`work.decided`). */
  decided?: boolean;
  /** The user's say on who it was given to (not on the result): thumbs up or down, and with a thumbs down, who they would rather have had. */
  routeRating?: "up" | "down";
  routeWant?: SchedulerEngineId;
  /** The piece of work this one replaces, when the user handed it to someone else. */
  replaces?: string;
  /** Who named the owner when the work came in already decided: the user's own agent gives its name; absent = the user themselves. */
  decidedBy?: string;
  reviewPlanFirst?: boolean;
  /** Only the named engine may execute owner steps. Planning and independent review are separate roles. */
  strictOwner?: true;
  /** One read-only answer. No model-generated plan, pledge, review, or automatic retries. */
  direct?: true;
  order?: WorkOrder;
  promising?: SchedulerEngineId;
  pledge?: Pledge;
  billing?: BillingRoutes;
  billingPause?: BillingPause & { generation: number; stepId?: string };
};

export const HOT_MS = 2 * 3_600_000;
export const LIMITS = {
  stepMs: 20 * 60_000,
  planMs: 5 * 60_000,
  budget: 1_500_000,
  maxRedo: 2,
};
export type Limits = typeof LIMITS;

export type SchedulerKernelOptions = {
  root: string;
  run: StepRunner;
  billingRoutes?: () => BillingRoutes;
  inUse?: () => SchedulerEngineId[];
  now?: () => number;
  limits?: Partial<Limits>;
  readOnlyEngines?: readonly SchedulerEngineId[];
  executionBlocker?: ExecutionBlocker;
  allowedRoots?: readonly string[];
};
export type KernelOptions = SchedulerKernelOptions;

const NON_TERMINAL_GATES = new Set<AskReason>(["budget", "scope", "dep"]);
const ACTIVE_STATUSES = new Set<WorkStatus>(["planning", "planned", "running", "queued", "waiting_you"]);
const CONTENDING_STATUSES = new Set<WorkStatus>(["running", "queued", "waiting_you"]);
const MAX_CONCURRENT_STEPS = 2;
const MAX_ACTIVE_WORKS = 200;
const MAX_WORK_STEPS = 1_000;
const FLAKY_BACKOFF_MS = 20_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
export const MAX_TOKEN_COUNT = 1_000_000_000;

export function isWorkBudget(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TOKEN_COUNT;
}

export type BudgetProposal = { used: number; current: number; proposed: number };

/** The exact increase shown to the approver and committed by the kernel. */
export function budgetProposal(work: Work, stepId: string): BudgetProposal | undefined {
  if (work.status !== "waiting_you") return;
  const gate = work.steps.find(step => step.id === stepId);
  if (gate?.kind !== "gate" || gate.status !== "you" || gate.reason !== "budget") return;
  return workBudgetIncrease(work.budget, work.used ?? 0);
}

export function workBudgetIncrease(current: number | undefined, used: number): BudgetProposal | undefined {
  if (!isWorkBudget(current) || !Number.isSafeInteger(used) || used < current || used >= MAX_TOKEN_COUNT) return;
  return { used, current, proposed: clampCounter(used + current * 0.5) };
}

const PLANNER_DEFAULT_MODELS: Partial<Record<SchedulerEngineId, string>> = { cc: "sonnet" };
const PERMISSION_DENIED_RE =
  /没有?(?:授权|权限)|没拿到(?:授权|权限)|不能联网|无法联网|没法联网|permission|not (?:allowed|permitted)|no access to (?:the )?(?:web|internet)/i;

type RunOutcome = (StepRunEvent & { usageBooked?: true; quotaAccountChanged?: true }) | { kind: "timeout" } | { kind: "blocked"; text: string };

type BillingPause = {
  engine: SchedulerEngineId;
  phase: "plan" | "pledge" | "step";
  code: string;
};
type BillingResume = { engine: SchedulerEngineId; route?: BillingRoute };
type PlanningDraft = {
  planner?: SchedulerEngineId;
  proposal: Proposal;
  planUsage: Usage | null;
  owner?: { engine: SchedulerEngineId; why: string };
  declined: SchedulerEngineId[];
  pledgeUsage: Usage | null;
};

const billingErrorReasons: Record<string, string> = {
  byok_key_missing: "本机缺少绑定的 Key",
  byok_keychain_unavailable: "本机钥匙串无法读取",
  byok_keychain_unsupported: "当前电脑无法使用本机钥匙串",
  byok_state_unavailable: "读取本机账户配置失败",
  byok_account_changed: "账户刚刚变更",
  byok_model_unconfirmed: "运行器未确认所选账户的模型",
  byok_authentication_failed: "供应商拒绝了选定的 Key",
  byok_quota_exhausted: "选定账户的额度已用完",
  byok_runner_unavailable: "所选账户的运行器暂时不可用",
};
const preLaunchBillingErrors = new Set([
  "byok_key_missing", "byok_keychain_unavailable", "byok_keychain_unsupported",
  "byok_state_unavailable", "byok_account_changed",
]);

function byokRunError(engine: SchedulerEngineId, outcome: RunOutcome, phase: BillingPause["phase"]) {
  if (outcome.kind !== "error" || !outcome.text.startsWith("byok_")) return null;
  const reason = Object.hasOwn(billingErrorReasons, outcome.text) ? billingErrorReasons[outcome.text] : undefined;
  return {
    engine, phase,
    code: reason ? outcome.text : "byok_unavailable",
    message: ENGINE_NAME[engine] + " 的账户已暂停：" + (reason ?? "所选账户不可用") + "。请检查本机账户后重试。",
  };
}
/** Same categories as the task budget ledger (`TokenCategory`). */
type RunCategory = "execution" | "scheduler" | "verification";
type RunReceipt = {
  receiptId: string; taskId: string; category: RunCategory; engine: SchedulerEngineId;
  stepId?: string; countInWork?: true; billing?: BillingRoute;
};
type StepDraft = Step & { inIds: string[] };
type DispatchSlot = {
  workId: string;
  cwd: string;
  scope?: string[];
  readOnly: boolean;
  abort: AbortController;
  done: Promise<void>;
};

function clampCounter(val: unknown): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val <= 0) return 0;
  return Math.min(MAX_TOKEN_COUNT, Math.round(val));
}

export function tokens(usage: Usage | null | undefined): number {
  if (!usage) return 0;
  const weighted =
    clampCounter(usage.input) +
    clampCounter(usage.cacheRead) * 0.1 +
    clampCounter(usage.cacheWrite) +
    clampCounter(usage.output);
  return Math.min(MAX_TOKEN_COUNT, Math.round(weighted));
}

function mergeUsage(left?: Usage | null, right?: Usage | null): Usage | null {
  if (!left) return right ?? null;
  if (!right) return left;
  return {
    input: clampCounter(left.input + right.input),
    cacheRead: clampCounter(left.cacheRead + right.cacheRead),
    cacheWrite: clampCounter(left.cacheWrite + right.cacheWrite),
    output: clampCounter(left.output + right.output),
  };
}

function extractDeliveryNote(detail?: unknown): string {
  const raw = typeof detail === "string" ? detail : "";
  const markerPos = raw.search(/交回\s*[:：]/);
  if (markerPos < 0) return "";
  return raw
    .slice(markerPos)
    .split("\n")
    .slice(1)
    .filter((line) => !/^\s*(过程|思路|我先|步骤记录)\s*[:：]?/.test(line))
    .join("\n")
    .trim()
    .slice(0, 3000);
}

function shorten(text: string, maxLen = 80): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function isWorkCancelled(work: Work): boolean {
  return work.status === "cancelled";
}

export function fmtTokens(count: number): string {
  return count >= 10_000 ? `${Math.round(count / 1000) / 10} 万` : String(count);
}

const SIZE_ORDER: Record<StepSize, number> = { S: 0, M: 1, L: 2 };

export function mainStep<T extends { kind: string; size: StepSize }>(steps: T[]): T | null {
  const candidates = steps.filter((item) => item.kind !== "review" && item.kind !== "gate");
  const nonExternal = candidates.filter((item) => item.kind !== "external");
  const pool = nonExternal.length > 0 ? nonExternal : candidates;
  let picked: T | null = null;
  for (const item of pool) {
    if (!picked || SIZE_ORDER[item.size] > SIZE_ORDER[picked.size]) {
      picked = item;
    }
  }
  return picked;
}

function createsCycle(adj: number[][], fromNode: number, targetNode: number): boolean {
  const stack = [fromNode];
  const seen = new Set<number>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetNode) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const dep of adj[cur] ?? []) {
      stack.push(dep);
    }
  }
  return false;
}

function sanitizeStepArray(rawSteps: unknown[]): Step[] {
  const total = rawSteps.length;
  const acceptedDeps: number[][] = Array.from({ length: total }, () => []);
  return rawSteps.map((rawItem, idx) => {
    const item = rawItem as Step;
    const rawInputs = Array.isArray(item.inputs) ? item.inputs : [];
    const safeInputs: number[] = [];
    for (const dep of rawInputs) {
      if (typeof dep !== "number" || !Number.isInteger(dep) || dep < 0 || dep >= total || dep === idx) continue;
      if (safeInputs.includes(dep) || createsCycle(acceptedDeps, dep, idx)) continue;
      safeInputs.push(dep);
    }
    acceptedDeps[idx] = safeInputs;
    const cloned = structuredClone(item);
    return {
      ...cloned,
      i: idx,
      act: typeof item.act === "string" ? item.act : "",
      brief: typeof item.brief === "string" ? item.brief : "",
      acceptance: typeof item.acceptance === "string" ? item.acceptance : "",
      inputs: safeInputs,
      ...(cloned.out !== undefined ? { out: typeof cloned.out === "string" ? cloned.out : String(cloned.out) } : {}),
      ...(cloned.detail !== undefined ? { detail: typeof cloned.detail === "string" ? cloned.detail : String(cloned.detail) } : {}),
      ...(cloned.error !== undefined ? { error: typeof cloned.error === "string" ? cloned.error : String(cloned.error) } : {}),
    };
  });
}

export class SchedulerKernel {
  mode: Mode = "confirm";
  prefs: Prefs = DEFAULT_PREFS;
  picked: SchedulerEngineId[] = [];
  down: Partial<Record<SchedulerEngineId, { until: number; why: string }>> = {};
  works = new Map<string, Work>();
  pledges = new Map<string, Pledge>();
  readonly limits: Limits;

  private stepHandles = new Map<string, StepRunHandle>();
  private planHandles = new Map<string, { stop: () => void; done: Promise<RunOutcome> } | null>();
  private activeDispatches = new Map<string, DispatchSlot>();
  private activePlans = new Map<string, Promise<void>>();
  private planningDrafts = new Map<string, PlanningDraft>();
  private billingRetries = new Map<string, { engine: SchedulerEngineId; stepId?: string }>();
  private auxTasks = new Map<Promise<void>, () => void>();
  private pendingRunReceipts = new Map<string, RunReceipt & { nativeSessionId: string }>();
  private chargedRunReceipts = new Set<string>();
  private lingeringDirs = new Set<string>();
  private lingerError: Error | null = null;
  private advancingWorks = new Set<string>();
  private pendingReAdvance = new Set<string>();
  private wakeTimers = new Map<string, NodeJS.Timeout>();
  private bootstrapped = false;
  private isStopped = false;
  private subscribers = new Set<() => void>();
  private runner: StepRunner;
  private queryInUse: () => SchedulerEngineId[];
  private clock: () => number;
  private readOnlyPool: readonly SchedulerEngineId[];

  constructor(
    private ledger: Ledger,
    private tide: Tide,
    private opts: SchedulerKernelOptions,
  ) {
    this.runner = opts.run;
    this.queryInUse = opts.inUse ?? (() => []);
    this.clock = opts.now ?? Date.now;
    this.limits = { ...LIMITS, ...opts.limits };
    if (!isWorkBudget(this.limits.budget)) throw new RangeError("invalid_budget");
    this.readOnlyPool = opts.readOnlyEngines ?? READONLY_CONFINED_ENGINES;

    for (const entry of ledger.all()) {
      try {
        this.applyEvent(entry);
      } catch {
        // Ignore unrecoverable historical payload
      }
    }

    // A crash may interrupt the run between its first prompt and the final receipt.
    for (const run of this.pendingRunReceipts.values()) {
      this.recordRunReceipt(run, { nativeSessionId: run.nativeSessionId, usageIncomplete: true });
    }

    for (const work of this.works.values()) {
      for (const step of work.steps) {
        if (step.status === "run") {
          this.markStepFailed(work, step, "调度器重启时中断了，可以重试");
        } else if (step.holdId) {
          this.tide.endHold(step.holdId);
        }
      }
      if (work.status === "planning") {
        const pending = work.steps.at(-1);
        if (pending?.reason === "budget" && pending.status === "wait") {
          this.appendRecord("step.gate", { workId: work.id, stepId: pending.id });
        } else {
          this.appendRecord("work.plan_failed", { id: work.id, error: "调度器重启时规划中断，可以重试" });
        }
      } else if (work.promising) {
        this.appendRecord("work.promised", { id: work.id });
      }
    }

    this.bootstrapped = true;
    tide.setWake(() => this.tick());
    this.tick();
  }

  onChange(listener: () => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private notifySubscribers(): void {
    for (const cb of this.subscribers) cb();
  }

  private appendRecord(type: string, payload: Record<string, unknown>): LedgerEvent {
    if (this.isStopped) {
      return { seq: 0, at: this.clock(), type, ...payload } as LedgerEvent;
    }
    const saved = this.ledger.append(type, payload, this.clock());
    this.applyEvent(saved);
    this.notifySubscribers();
    return saved;
  }

  private applyEvent(ev: LedgerEvent): void {
    const data = ev as Record<string, any>;
    const work = this.works.get(data.workId ?? data.id);
    const step = work?.steps.find((item) => item.id === data.stepId);
    const pledge = this.pledges.get(data.id);
    if (ev.type === "step.done" && (!step || step.status !== "run" || step.holdId !== data.holdId ||
        (data.engine !== undefined && step.engine !== data.engine))) return;
    if (work) observeDispatch(work, step, ev);

    switch (ev.type) {
      case "budget.run_started": {
        const { receiptId, taskId, category, engine, stepId, countInWork, nativeSessionId, billing } = data;
        this.pendingRunReceipts.set(receiptId, { receiptId, taskId, category, engine, stepId, countInWork, nativeSessionId, billing });
        break;
      }
      case "budget.usage_missing":
      case "budget.receipt": {
        this.pendingRunReceipts.delete(data.receiptId);
        if (data.countInWork === true && typeof data.receiptId === "string" && !this.chargedRunReceipts.has(data.receiptId)) {
          const task = this.works.get(data.taskId);
          if (task) {
            this.chargedRunReceipts.add(data.receiptId);
            const received = ev.type === "budget.receipt";
            if (received) task.used = clampCounter((task.used ?? 0) + clampCounter(data.tokens));
            const counts = task.usageBreakdown ??= { calls: 0, missing: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
            counts.calls += 1;
            const fields = ["input", "output", "cacheRead", "cacheWrite"] as const;
            const usage = received ? data.usage : undefined;
            if (data.usageIncomplete || !usage || fields.some(k => !Number.isFinite(usage[k]) || usage[k] < 0)) counts.missing += 1;
            if (usage) for (const k of fields) counts[k] = clampCounter(counts[k] + clampCounter(usage[k]));
          }
        }
        break;
      }
      case "mode.set": {
        if (data.mode === "dryrun" || data.mode === "confirm" || data.mode === "auto") {
          this.mode = data.mode;
        }
        break;
      }
      case "prefs.set": {
        this.prefs = normalizePrefs(data.prefs);
        break;
      }
      case "pick.set": {
        if (Array.isArray(data.picked)) {
          this.picked = data.picked.filter(
            (id: unknown): id is SchedulerEngineId =>
              typeof id === "string" && (SCHEDULER_ENGINES as readonly string[]).includes(id),
          );
        }
        break;
      }
      case "engine.down": {
        if (
          typeof data.engine === "string" &&
          (SCHEDULER_ENGINES as readonly string[]).includes(data.engine) &&
          typeof data.until === "number" &&
          Number.isFinite(data.until) &&
          typeof data.why === "string"
        ) {
          this.down[data.engine as SchedulerEngineId] = { until: data.until, why: data.why };
        }
        break;
      }
      case "work.created": {
        if (typeof data.id === "string" && typeof data.text === "string" && typeof data.workdir === "string") {
          const preferList = Array.isArray(data.prefer)
            ? [...data.prefer]
            : data.prefer
              ? [data.prefer]
              : [];
          const initialBudget = data.budget === undefined ? this.limits.budget : clampCounter(data.budget);
          this.works.set(data.id, {
            id: data.id,
            text: data.text,
            cwd: typeof data.cwd === "string" ? data.cwd : "",
            workdir: data.workdir,
            title: data.text.slice(0, 18),
            status: "planning",
            createdAt: ev.at,
            prefer: preferList,
            go: false,
            steps: [],
            changes: [],
            used: 0,
            budget: initialBudget,
            ...(data.billing ? { billing: structuredClone(data.billing) } : {}),
            ...(typeof data.replaces === "string" && data.replaces ? { replaces: data.replaces } : {}),
            ...(data.reviewPlanFirst === true ? { reviewPlanFirst: true } : {}),
            ...(data.strictOwner === true ? { strictOwner: true } : {}),
            ...(data.direct === true ? { direct: true } : {}),
            ...(typeof data.decidedBy === "string" && data.decidedBy ? { decidedBy: data.decidedBy } : {}),
          });
        }
        break;
      }
      case "work.planning": {
        if (work && typeof data.engine === "string" && typeof data.why === "string") {
          work.status = "planning";
          work.error = undefined;
          work.planner = { engine: data.engine as SchedulerEngineId, why: data.why };
        }
        break;
      }
      case "work.replan": {
        if (work) {
          work.status = "planning";
          work.error = undefined;
          if (work.strictOwner) work.cant = undefined;
          this.applyBillingResume(work, ev.at, data.resumeBilling);
        }
        break;
      }
      case "work.promising":
      case "work.promised": {
        if (work) {
          work.promising = ev.type === "work.promising" ? data.engine : undefined;
        }
        break;
      }
      case "promise.made": {
        if (typeof data.id === "string" && typeof data.who === "string" && typeof data.make === "string") {
          const createdPledge: Pledge = {
            id: data.id,
            who: data.who,
            cwd: typeof data.cwd === "string" ? data.cwd : "",
            make: data.make,
            given: Array.isArray(data.given) ? [...data.given] : [],
            madeAt: ev.at,
            madeBy: data.madeBy,
            status: "live",
            breaches: [],
            revisions: [],
            ...(data.workId ? { workId: data.workId } : {}),
            ...(data.minutes !== undefined ? { minutes: data.minutes } : {}),
            ...(data.by !== undefined ? { by: data.by } : {}),
            ...(Array.isArray(data.touch) ? { touch: [...data.touch] } : {}),
          };
          this.pledges.set(createdPledge.id, createdPledge);
          const ownerWork = data.workId ? this.works.get(data.workId) : undefined;
          if (ownerWork) {
            ownerWork.pledge = createdPledge;
            if (data.usageBooked !== true) ownerWork.used = clampCounter((ownerWork.used ?? 0) + tokens(data.usage));
          }
        }
        break;
      }
      case "promise.revised": {
        if (pledge) {
          for (const field of ["who", "make", "minutes", "by", "touch", "given"] as const) {
            if (data[field] !== undefined) {
              (pledge as Record<string, unknown>)[field] = Array.isArray(data[field]) ? [...data[field]] : data[field];
            }
          }
          pledge.revisions.push({
            at: ev.at,
            why: typeof data.why === "string" ? data.why : "",
            by: typeof data.reviser === "string" ? data.reviser : "",
          });
        }
        break;
      }
      case "promise.breach": {
        if (pledge && typeof data.text === "string") {
          pledge.breaches.push({ at: ev.at, kind: data.kind, text: data.text });
        }
        break;
      }
      case "promise.kept": {
        if (pledge) {
          pledge.status = "kept";
          pledge.keptAt = ev.at;
          if (typeof data.usedMs === "number") pledge.usedMs = data.usedMs;
        }
        break;
      }
      case "promise.dropped": {
        if (pledge) {
          pledge.status = "dropped";
          pledge.revisions.push({
            at: ev.at,
            why: typeof data.why === "string" ? data.why : "撤了",
            by: typeof data.reviser === "string" ? data.reviser : "",
          });
        }
        break;
      }
      case "promise.reopened": {
        if (pledge) {
          pledge.status = "live";
          pledge.keptAt = undefined;
          if (typeof data.minutes === "number") pledge.minutes = data.minutes;
          if (typeof data.text === "string" && data.text) {
            pledge.breaches.push({ at: ev.at, kind: "you", text: data.text });
          }
        }
        break;
      }
      case "work.planned": {
        if (work && Array.isArray(data.steps)) {
          work.title = String(data.title ?? work.title);
          work.steps = sanitizeStepArray(data.steps);
          work.status = "planned";
          work.promising = undefined;
          work.billingPause = undefined;
          this.planningDrafts.delete(work.id);
          this.billingRetries.delete(work.id);
          if (data.usageBooked !== true) work.used = clampCounter((work.used ?? 0) + tokens(data.usage));
          if (data.order) work.order = structuredClone(data.order);
          if (work.planner) work.planner.usage = data.usage ?? null;
        }
        break;
      }
      case "work.plan_failed": {
        if (work) {
          work.status = "failed";
          work.promising = undefined;
          work.error = typeof data.error === "string" ? data.error : "规划失败";
          work.billingPause = data.billingPause ? { ...data.billingPause, generation: ev.seq } : undefined;
          if (data.planningDraft) this.planningDrafts.set(work.id, data.planningDraft);
        }
        break;
      }
      case "work.go": {
        if (work) {
          work.go = true;
          if (work.status === "planned") work.status = "running";
        }
        break;
      }
      case "work.change": {
        if (work && typeof data.text === "string") {
          work.changes.push({
            at: ev.at,
            text: data.text,
            ...(data.kind ? { kind: data.kind } : {}),
            ...(data.by ? { by: data.by } : {}),
          });
        }
        break;
      }
      case "step.queued": {
        if (step && work) {
          step.status = "queued";
          step.queuedUntil = data.until ?? null;
          step.why = typeof data.why === "string" ? data.why : undefined;
          work.status = "queued";
        }
        break;
      }
      case "step.started": {
        if (step && work) {
          step.status = "run";
          if (this.billingRetries.get(work.id)?.stepId === step.id) this.billingRetries.delete(work.id);
          step.engine = data.engine;
          step.why = typeof data.why === "string" ? data.why : undefined;
          step.startedAt = ev.at;
          step.holdId = typeof data.holdId === "string" ? data.holdId : undefined;
          step.live = "已派出";
          step.error = undefined;
          step.queuedUntil = undefined;
          work.status = "running";
        }
        break;
      }
      case "step.done": {
        if (step) {
          step.status = "done";
          step.out = typeof data.out === "string" ? data.out : undefined;
          step.detail = typeof data.detail === "string" ? data.detail : undefined;
          step.usage = data.usage ?? null;
          step.costUsd = typeof data.costUsd === "number" ? data.costUsd : null;
          step.endedAt = ev.at;
          step.live = undefined;
          if (data.check) step.check = structuredClone(data.check);
          if (data.verify) step.verify = structuredClone(data.verify);
          if (Array.isArray(data.changed)) step.changed = [...data.changed];
          if (data.nature === "返工" || data.nature === "新要求") step.nature = data.nature;
        }
        if (work) {
          const unbooked = data.unbookedTokens === undefined ? tokens(data.usage) : clampCounter(data.unbookedTokens);
          work.used = clampCounter((work.used ?? 0) + unbooked);
        }
        break;
      }
      case "step.flaky": {
        if (step && work) {
          step.status = "queued";
          step.queuedUntil = data.until ?? null;
          step.why = typeof data.why === "string" ? data.why : undefined;
          step.retryOn = data.engine;
          step.flaky = (step.flaky ?? 0) + 1;
          step.live = undefined;
          step.error = undefined;
          work.status = "running";
        }
        break;
      }
      case "step.avoid":
      case "step.timeout": {
        if (step && work) {
          step.status = "wait";
          step.avoid = [...(step.avoid ?? []), data.engine];
          step.live = undefined;
          step.error = undefined;
          work.status = "running";
        }
        break;
      }
      case "work.steps": {
        if (work && Array.isArray(data.steps)) {
          const existingById = new Map(work.steps.map((item) => [item.id, item]));
          work.steps = sanitizeStepArray(data.steps).map((incoming) => {
            const prev = existingById.get(incoming.id);
            return prev ? Object.assign(prev, incoming) : incoming;
          });
        }
        break;
      }
      case "work.budget": {
        if (work && typeof data.budget === "number" && Number.isFinite(data.budget)) {
          work.budget = clampCounter(data.budget);
        }
        break;
      }
      case "step.gate": {
        if (step && work) {
          step.status = "you";
          work.status = "waiting_you";
        }
        break;
      }
      case "step.failed": {
        if (step && work) {
          const errText = typeof data.error === "string" ? data.error : "执行失败";
          step.status = "failed";
          step.error = errText;
          step.endedAt = ev.at;
          step.live = undefined;
          work.status = "failed";
          work.error = errText;
          work.billingPause = data.billingPause ? { ...data.billingPause, generation: ev.seq, stepId: step.id } : undefined;
        }
        break;
      }
      case "gate.approved": {
        if (step && work && !isWorkCancelled(work)) {
          if (step.reason === "budget" || data.budget !== undefined) {
            if (data.budget === undefined || budgetProposal(work, step.id)?.proposed !== data.budget) break;
            work.budget = data.budget;
          }
          if (Array.isArray(data.scopeAdd) && data.scopeAdd.length > 0 && work.order) {
            work.order.scope = data.scopeAdd.includes("**")
              ? ["**"]
              : [...new Set([...work.order.scope, ...(data.scopeAdd as string[])])];
          }
          step.status = "done";
          step.out =
            step.reason === "budget"
              ? "你同意继续"
              : step.reason === "scope"
                ? "你同意扩大范围"
                : step.reason === "dep"
                  ? "你同意接着做"
                  : step.reason
                    ? "你同意按现状收下"
                    : "你点头了";
          step.endedAt = ev.at;
          work.status = "running";
          if (step.reason === "redo_limit") work.acceptedDespiteCheck = true;
        }
        break;
      }
      case "step.retry": {
        if (step && work) {
          if (work.strictOwner && step.status === "failed" && step.kind !== "review") work.cant = undefined;
          step.status = "wait";
          step.error = undefined;
          work.status = "running";
          work.error = undefined;
          this.applyBillingResume(work, ev.at, data.resumeBilling, step);
        }
        break;
      }
      case "work.done": {
        if (work) work.status = "done";
        break;
      }
      case "work.cancelled": {
        if (work) {
          work.status = "cancelled";
          work.billingPause = undefined;
          this.planningDrafts.delete(work.id);
          this.billingRetries.delete(work.id);
          for (const item of work.steps) {
            if (item.status === "run" || item.status === "queued" || item.status === "you") {
              item.status = "failed";
              item.error = "已取消";
              item.live = undefined;
              item.queuedUntil = undefined;
              item.endedAt = ev.at;
            }
          }
        }
        break;
      }
      case "work.verdict": {
        if (work && (data.verdict === "good" || data.verdict === "edit" || data.verdict === "redo")) {
          work.verdict = data.verdict;
        }
        break;
      }
      case "work.owner": {
        if (
          work &&
          typeof data.engine === "string" &&
          (SCHEDULER_ENGINES as readonly string[]).includes(data.engine) &&
          typeof data.why === "string"
        ) {
          work.owner = data.engine as SchedulerEngineId;
          work.ownerWhy = data.why;
        }
        break;
      }
      case "work.decided": {
        if (work) work.decided = true;
        break;
      }
      case "work.rated": {
        if (work) {
          work.routeRating = data.rating === "up" || data.rating === "down" ? data.rating : undefined;
          work.routeWant =
            work.routeRating === "down" && typeof data.want === "string" && isSchedulerEngine(data.want)
              ? data.want
              : undefined;
        }
        break;
      }
      case "work.reopened": {
        if (work && typeof data.text === "string") {
          work.status = "running";
          work.followups = [
            ...(work.followups ?? []),
            { text: data.text, at: ev.at, ...(data.n !== undefined ? { n: data.n } : {}) },
          ];
          if (data.n === undefined) work.verdict = "edit";
          if (Array.isArray(data.steps)) {
            const existingById = new Map(work.steps.map((item) => [item.id, item]));
            work.steps = sanitizeStepArray(data.steps).map((incoming) => {
              const prev = existingById.get(incoming.id);
              return prev ? Object.assign(prev, incoming) : incoming;
            });
          }
        }
        break;
      }
      case "work.cant": {
        if (work && typeof data.engine === "string" && (SCHEDULER_ENGINES as readonly string[]).includes(data.engine)) {
          work.cant = [...(work.cant ?? []), data.engine as SchedulerEngineId];
        }
        break;
      }
      case "work.scope": {
        if (work?.order && Array.isArray(data.add)) {
          const extra = data.add.filter((entry: unknown): entry is string => typeof entry === "string");
          work.order = {
            ...work.order,
            scope: extra.includes("**") ? ["**"] : [...new Set([...work.order.scope, ...extra])],
          };
        }
        break;
      }
    }
  }

  trust(): Trust {
    const matrix: Trust = {};
    for (const work of this.works.values()) {
      const outcome = work.verdict ?? (work.status === "done" ? "good" : null);
      if (!outcome) continue;
      const reworked =
        work.verdict === "redo"
        || work.verdict === "edit"
        || work.routeRating === "down"
        || work.steps.some((s) => s.origin === "redo" || s.nature === "返工" || s.check?.pass === false);
      const cleanFirstPass = outcome === "good" && !reworked;
      const countedPairs = new Set<string>();
      for (const step of work.steps) {
        if (step.status !== "done" || !step.engine || step.kind === "gate") continue;
        const pairKey = `${step.kind}:${step.engine}`;
        if (countedPairs.has(pairKey)) continue;
        countedPairs.add(pairKey);
        const kindMap = (matrix[step.kind as StepKind] ??= {});
        const cell = (kindMap[step.engine] ??= { adopt: 0, total: 0 });
        cell.total += 1;
        if (cleanFirstPass) cell.adopt += 1;
      }
    }
    return matrix;
  }

  keep() {
    const allPledges = Array.from(this.pledges.values());
    return keepRecord(allPledges);
  }

  agentFacts() {
    return summarizeAgentFacts([...this.works.values()]);
  }

  snapshot() {
    const recentCompletedPledges = [...this.pledges.values()]
      .filter((p) => !this.isLive(p))
      .sort((a, b) => (b.keptAt ?? b.madeAt) - (a.keptAt ?? a.madeAt))
      .slice(0, 8);
    const orderedWorks = [...this.works.values()].sort((a, b) => b.createdAt - a.createdAt);
    return structuredClone({
      mode: this.mode,
      prefs: this.prefs,
      picked: this.picked,
      down: this.down,
      works: orderedWorks,
      pledges: [...this.livePledges(), ...recentCompletedPledges],
      keep: this.keep(),
      agentFacts: this.agentFacts(),
    });
  }

  setPicked(ids: string[]): void {
    const validIds = ROSTER.map((entry) => entry.id).filter((id) => ids.includes(id));
    this.appendRecord("pick.set", { picked: validIds });
  }

  setPrefs(partial: Partial<Prefs>): void {
    const nextPrefs = normalizePrefs({
      order: partial.order !== undefined ? partial.order : this.prefs.order,
      off: partial.off !== undefined ? partial.off : this.prefs.off,
    });
    this.appendRecord("prefs.set", { prefs: nextPrefs });
    this.tick();
  }

  setMode(nextMode: Mode): void {
    if (nextMode === this.mode) return;
    this.appendRecord("mode.set", { mode: nextMode });
    this.tick();
  }

  /**
   * The decision of who does a piece of work, written down once, so that what the user does next (keeps it, hands
   * it to someone else, sends it back, thumbs up or down) can be read as the judgment of that decision. Later owner
   * changes made by the scheduler itself (it could not start, ran out) are not new decisions.
   */
  private noteDecision(workId: string, engine: SchedulerEngineId, why: string): void {
    const work = this.works.get(workId);
    if (!work || work.decided) return;
    // The submitter named this agent: their own agent says its name (`decidedBy`), otherwise it was the user. Anything else was the scheduler's rule.
    const by = work.prefer.includes(engine) ? work.decidedBy ?? "you" : "rule";
    this.appendRecord("work.decided", {
      id: workId,
      engine,
      by,
      why,
      ...(work.replaces ? { replaces: work.replaces } : {}),
    });
  }

  /**
   * The user's thumbs up or down on who this piece of work was given to (not on the result itself). With a thumbs
   * down they may name who they would rather have had; nothing is re-run. `null` takes the rating back.
   */
  rateDispatch(id: string, rating: "up" | "down" | null, want?: SchedulerEngineId): boolean {
    const work = this.works.get(id);
    if (this.isStopped || !work || !work.owner) return false;
    this.appendRecord("work.rated", {
      id,
      rating,
      engine: work.owner,
      ...(rating === "down" && want && want !== work.owner ? { want } : {}),
    });
    return true;
  }

  /**
   * The user hands this piece of work to someone else. What is in hand stops, the same request starts again with the
   * agent they named, and the change is written down against the first decision. Returns the new piece of work.
   */
  async changeOwner(id: string, to: SchedulerEngineId): Promise<Work | null> {
    const work = this.works.get(id);
    if (this.isStopped || !work || work.status === "cancelled" || work.owner === to || this.executionBlocked(to, work.direct)) return null;
    if (!this.withinBudget(work)) return null;
    const when = work.status === "done" ? "after" : work.status === "running" ? "during" : "before";
    if (work.status !== "done") {
      this.cancel(id);
      // stop() requests cancellation. A runner can report usage only as it exits.
      // Let synchronous runner setup finish, then wait for this work's receipts and cleanup.
      await Promise.resolve();
      await Promise.all([
        this.planHandles.get(id)?.done,
        ...[...this.activeDispatches.values()].filter(slot => slot.workId === id).map(slot => slot.done),
      ]);
      if (this.isStopped || this.executionBlocked(to, work.direct) || this.lingeringDirs.has(work.cwd || work.workdir)) return null;
    }
    const budget = (work.budget ?? this.limits.budget) - (work.used ?? 0);
    if (!isWorkBudget(budget)) return null;
    this.appendRecord("work.override", {
      id,
      when,
      from: work.owner ?? null,
      to,
    });
    this.appendRecord("work.change", {
      workId: id,
      kind: "owner",
      by: "you",
      text: `你把这件事从 ${work.owner ? ENGINE_NAME[work.owner] : "还没定的人"} 换给了 ${ENGINE_NAME[to]}`,
    });
    return this.create(work.text, work.cwd || undefined, [to], {
      budget, replaces: id, reviewPlanFirst: work.reviewPlanFirst, strictOwner: work.strictOwner, direct: work.direct,
    });
  }

  verdict(id: string, value: "good" | "edit" | "redo"): void {
    if (this.works.get(id)?.status === "done") {
      this.appendRecord("work.verdict", { id, verdict: value });
    }
  }

  go(id: string): boolean {
    const work = this.works.get(id);
    if (this.isStopped || !work || work.go || work.status !== "planned") return false;
    this.appendRecord("work.go", { id });
    void this.scheduleAdvance(work);
    return true;
  }

  stop(): void {
    this.isStopped = true;
    for (const timer of this.wakeTimers.values()) clearTimeout(timer);
    this.wakeTimers.clear();
    for (const slot of this.activeDispatches.values()) slot.abort.abort();
    for (const cancelAux of this.auxTasks.values()) cancelAux();
    for (const planRun of this.planHandles.values()) planRun?.stop();
    for (const stepRun of this.stepHandles.values()) stepRun.stop();
    this.tide.stop();
  }

  async shutdown(): Promise<void> {
    this.stop();
    await Promise.allSettled([
      ...this.activePlans.values(),
      ...[...this.activeDispatches.values()].map((slot) => slot.done),
      ...this.auxTasks.keys(),
      ...[...this.stepHandles.values()].map((h) => h.done),
      ...[...this.planHandles.values()].map(h => h?.done),
    ]);
    if (this.lingerError) throw this.lingerError;
  }

  private countActiveWorks(): number {
    let count = 0;
    for (const work of this.works.values()) {
      if (ACTIVE_STATUSES.has(work.status)) count += 1;
    }
    return count;
  }

  async create(
    text: string,
    cwd?: string,
    preferred: SchedulerEngineId[] | undefined = undefined,
    options: {
      budget?: number; replaces?: string; decidedBy?: string; reviewPlanFirst?: boolean;
      strictOwner?: boolean; direct?: boolean;
    } = {},
  ): Promise<Work> {
    if (this.isStopped) throw new Error("scheduler_stopped");
    if (this.countActiveWorks() >= MAX_ACTIVE_WORKS) throw new Error("too_many_active_works");
    if (options.budget !== undefined && !isWorkBudget(options.budget)) throw new RangeError("invalid_budget");

    if ((options.strictOwner || options.direct) &&
        (options.strictOwner !== true || preferred?.length !== 1 || !isSchedulerEngine(preferred[0]))) {
      throw new RangeError("invalid_strict_owner");
    }

    const scratchBase = path.join(this.opts.root, "scratch");
    const rawCwd = typeof cwd === "string" && cwd.trim().length > 0 ? cwd : "";
    const resolvedCwd = rawCwd
      ? canonicalWorkdir(rawCwd, { forbiddenRoots: [this.opts.root], allowedRoots: this.opts.allowedRoots })
      : "";
    const workId = `w${this.clock().toString(36)}_${this.works.size}`;
    const workdir = resolvedCwd || path.join(scratchBase, workId);
    if (!resolvedCwd) {
      mkdirSync(workdir, { recursive: true, mode: 0o700 });
    }

    this.appendRecord("work.created", {
      id: workId,
      text,
      cwd: resolvedCwd,
      workdir,
      prefer: preferred ?? this.picked,
      budget: options.budget ?? this.limits.budget,
      ...(this.opts.billingRoutes ? { billing: this.currentBillingRoutes() } : {}),
      ...(options.replaces ? { replaces: options.replaces } : {}),
      ...(options.reviewPlanFirst ? { reviewPlanFirst: true } : {}),
      ...(options.strictOwner ? { strictOwner: true } : {}),
      ...(options.direct ? { direct: true } : {}),
      ...(options.decidedBy ? { decidedBy: options.decidedBy.slice(0, 40) } : {}),
    });
    const created = this.works.get(workId)!;
    void this.launchPlanTask(created);
    return created;
  }

  approve(workId: string, stepId: string): boolean {
    const work = this.works.get(workId);
    const gate = work?.steps.find((item) => item.id === stepId);
    if (!work || this.isStopped || isWorkCancelled(work) || work.status !== "waiting_you" || !gate || gate.status !== "you") {
      return false;
    }

    const expandedBudget = budgetProposal(work, stepId)?.proposed;
    if (gate.reason === "budget" && expandedBudget === undefined) return false;
    const scopeAdd = gate.reason === "scope" && gate.outside?.length ? [...gate.outside] : undefined;

    // Persist gate closure + budget/scope expansion atomically in a single record
    // so a crash after this write can NEVER leave the gate open to double-apply!
    this.appendRecord("gate.approved", {
      workId,
      stepId,
      ...(expandedBudget !== undefined ? { budget: expandedBudget } : {}),
      ...(scopeAdd ? { scopeAdd } : {}),
    });

    if (expandedBudget !== undefined) {
      this.appendRecord("work.change", {
        workId,
        kind: "budget",
        by: "next",
        text: `你同意继续，预算加到 ${fmtTokens(expandedBudget)} token`,
      });
    }

    if (scopeAdd) {
      if (work.pledge?.status === "live") {
        this.reviseInternalPledge(work.pledge, {
          touch: scopeAdd.includes("**") ? ["**"] : [...new Set([...(work.pledge.touch ?? []), ...scopeAdd])],
          why: "你同意扩大范围",
          by: "you",
        });
      }
      this.appendRecord("work.change", {
        workId,
        kind: "scope",
        by: "next",
        text: `你同意扩大范围：${shorten(scopeAdd.join("、"), 80)}`,
      });
    }

    void this.scheduleAdvance(work);
    return true;
  }

  currentBillingRoutes(): BillingRoutes {
    try { return this.opts.billingRoutes?.() ?? {}; }
    catch { return {}; }
  }

  billingRouteFor(work: Work, engine: SchedulerEngineId): BillingRoute | undefined {
    if (!this.opts.billingRoutes || !isByokEngine(engine)) return undefined;
    // Work written before managed keys used the Agent's own configuration.
    return work.billing === undefined ? NATIVE_BILLING_ROUTE : work.billing[engine];
  }

  billingRecovery(work: Work, current: BillingRoutes) {
    const pause = work.billingPause;
    if (work.status !== "failed" || !pause || !isByokEngine(pause.engine)) return undefined;
    const original = this.billingRouteFor(work, pause.engine);
    const next = current[pause.engine];
    const canRetry = !this.executionBlocked(pause.engine) && next !== undefined && (next.type === "native" || !next.missing);
    const replacement = canRetry && !sameBillingRoute(original, next) ? {
      route: next,
      confirmation: createHash("sha256").update(JSON.stringify([work.id, pause.generation, next])).digest("hex"),
    } : undefined;
    return { ...pause, original, canRetry, replacement };
  }

  private applyBillingResume(work: Work, at: number, resume?: BillingResume, step?: Step): void {
    if (!resume || !isByokEngine(resume.engine)) return;
    this.billingRetries.set(work.id, { engine: resume.engine, ...(step ? { stepId: step.id } : {}) });
    work.billingPause = undefined;
    if (step) step.queuedUntil = undefined;
    if (resume.route) {
      work.billing ??= Object.fromEntries(BYOK_ENGINES.map(engine => [engine, NATIVE_BILLING_ROUTE]));
      work.billing[resume.engine] = resume.route;
      const route = resume.route;
      const label = route.type === "byok" ? [byokProviderLabel(route.provider), route.name, route.model].filter(Boolean).join(" · ") : "Agent 本机账户";
      work.changes.push({ at, kind: "ask", by: "next", text: `你确认 ${ENGINE_NAME[resume.engine]} 本工单后续使用 ${label}` });
    }
  }

  retry(workId: string, stepId?: string, billingConfirmation?: string): boolean {
    const work = this.works.get(workId);
    if (!work || this.isStopped || isWorkCancelled(work) || work.status === "done") return false;
    if (!ACTIVE_STATUSES.has(work.status) && this.countActiveWorks() >= MAX_ACTIVE_WORKS) return false;

    const failedStep = stepId !== undefined
      ? work.steps.find((item) => item.id === stepId && item.status === "failed" && !item.superseded)
      : work.steps.find((item) => item.status === "failed" && !item.superseded);
    const replan = stepId === undefined && work.status === "failed" && !work.go &&
      work.steps.every(step => step.reason === "budget" && step.status === "done");
    if (replan ? this.activePlans.has(work.id) : !failedStep) return false;

    let resumeBilling: BillingResume | undefined;
    if (work.billingPause) {
      const recovery = this.billingRecovery(work, this.currentBillingRoutes());
      if (!recovery?.canRetry || recovery.stepId !== failedStep?.id || recovery.replacement?.confirmation !== billingConfirmation) {
        return false;
      }
      resumeBilling = { engine: recovery.engine, ...(recovery.replacement ? { route: recovery.replacement.route } : {}) };
    } else if (billingConfirmation !== undefined) {
      return false;
    }

    if (replan) {
      this.appendRecord("work.replan", { id: work.id, ...(resumeBilling ? { resumeBilling } : {}) });
      void this.launchPlanTask(work);
    } else if (failedStep) {
      this.appendRecord("step.retry", { workId, stepId: failedStep.id, ...(resumeBilling ? { resumeBilling } : {}) });
      void this.scheduleAdvance(work);
    }
    return true;
  }

  async recheckReview(workId: string, stepId: string): Promise<boolean> {
    const work = this.works.get(workId);
    if (!work || this.isBlockedFromAdvancing(work)) return false;
    const current = () => work.steps.find(step => step.status === "wait" || step.status === "queued");
    const review = current();
    if (review?.id !== stepId || review.kind !== "review" || review.status !== "queued") return false;

    await Promise.all(this.readOnlyPool.filter(engine => !this.executionBlocked(engine)).map(engine => this.tide.refresh(engine, true)));
    if (current() === review && review.status === "queued") await this.scheduleAdvance(work);
    return true;
  }

  cancel(id: string): void {
    const work = this.works.get(id);
    if (!work || work.status === "done" || work.status === "cancelled") return;

    const timer = this.wakeTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.wakeTimers.delete(id);
    }

    this.planHandles.get(id)?.stop();
    for (const slot of this.activeDispatches.values()) {
      if (slot.workId === id) slot.abort.abort();
    }
    const activeHoldIds: string[] = [];
    for (const step of work.steps) {
      this.stepHandles.get(step.id)?.stop();
      if (step.holdId && step.status === "run") {
        activeHoldIds.push(step.holdId);
      }
    }

    this.appendRecord("work.cancelled", { id, ...(activeHoldIds.length > 0 ? { holdIds: activeHoldIds } : {}) });
    for (const hid of activeHoldIds) this.tide.endHold(hid);
    if (work.pledge?.status === "live") {
      this.dropInternalPledge(work.pledge, "这件事取消了", "you");
    }
    this.tick();
  }

  followUp(id: string, text: string): boolean {
    if (this.isStopped || this.countActiveWorks() >= MAX_ACTIVE_WORKS) return false;
    const work = this.works.get(id);
    const message = text.trim().slice(0, 2000);
    if (!work || work.direct || work.status !== "done" || !message || work.steps.length + 2 > MAX_WORK_STEPS) {
      return false;
    }
    const baseStep = [...work.steps]
      .reverse()
      .find((item) => item.kind !== "gate" && item.kind !== "review" && item.status === "done" && !item.superseded);
    if (!baseStep) return false;

    const priorStepCount = work.steps.length;
    let seqNum = this.allocateStepNumber(work);
    const fixDraft: StepDraft = {
      id: `${work.id}s${seqNum++}`,
      i: 0,
      act: "按你说的做",
      kind: baseStep.kind,
      size: baseStep.size,
      brief: `用户说：\n${message}\n\n上一次交回：${(baseStep.detail ?? baseStep.out ?? "").slice(0, 3000)}\n\n在原来的基础上按用户说的做，原来的不能坏。`,
      inputs: [],
      inIds: [baseStep.id],
      acceptance: "用户说的已经做到，原来的没有坏",
      status: "wait",
      origin: "next",
      ...(work.owner ? { proposed: work.owner, proposedWhy: `负责人：${ENGINE_NAME[work.owner]}` } : {}),
    };
    const checkDraft: StepDraft = {
      id: `${work.id}s${seqNum++}`,
      i: 0,
      act: "再查一遍",
      kind: "review",
      size: "S",
      brief: `用户看了结果后说：\n${message}\n\n确认做到了用户说的且原来的没有坏，并单独写一行：「性质：返工」或「性质：新要求」。`,
      inputs: [],
      inIds: [fixDraft.id],
      acceptance: "给出结论和性质",
      status: "wait",
      origin: "next",
      followup: true,
    };
    const reopenedSteps = this.reindexDrafts([...this.toDrafts(work), fixDraft, checkDraft]);

    // Single atomic work.reopened record persists both status="running" and appended follow-up steps
    this.appendRecord("work.reopened", { id, text: message, n: priorStepCount, steps: reopenedSteps });
    if (work.pledge?.status === "kept") {
      this.appendRecord("promise.reopened", { id: work.pledge.id });
      this.notifyPledgeDependents(work.pledge, `又打开了：你说「${shorten(message, 40)}」`);
    }

    const askOwnerPledge = Boolean(work.pledge && work.owner && !this.executionBlocked(work.owner) &&
      work.pledge.status === "live" && this.withinBudget(work));
    if (askOwnerPledge && work.owner) {
      this.appendRecord("work.promising", { id: work.id, engine: work.owner });
    }

    void (async () => {
      const pledge = work.pledge;
      const elapsedMin = Math.round(this.computeOwnerElapsedMs(work) / 60_000);
      let updatedByOwner = false;
      try {
        if (askOwnerPledge && pledge && work.owner && pledge.status === "live") {
          const reply = await this.requestPledgeFromEngine(
            work,
            work.owner,
            {
              title: work.title,
              order: work.order,
              steps: [{ act: fixDraft.act, kind: "code", size: "S", brief: "", inputs: [], acceptance: "" }],
            },
            { said: message, before: pledgeLine(pledge, this.clock()) },
          ).catch(() => ({ answer: null, usage: null, byokError: null }));
          if (this.isStopped || isWorkCancelled(work)) return;

          if (reply.byokError) {
            this.appendRecord("work.change", { workId: work.id, kind: "ask", by: "next", text: reply.byokError.message });
          }
          const draft = reply.answer && !("cannot" in reply.answer) ? reply.answer : null;
          if (draft) {
            const activeScope = work.order?.scope ?? pledge.touch ?? [];
            const constrained = Boolean(work.order || pledge.touch?.length);
            const extraPaths = constrained ? (draft.touch ?? []).filter((p) => !this.isPatternWithinScope(p, activeScope)) : [];
            const inBoundsTouch = draft.touch ? draft.touch.filter((p) => !constrained || this.isPatternWithinScope(p, activeScope)) : [];
            this.reviseInternalPledge(pledge, {
              make: draft.make,
              minutes: elapsedMin + draft.minutes,
              touch: [...new Set([...(pledge.touch ?? []), ...inBoundsTouch])],
              given: draft.given,
              why: `你说：${shorten(message, 80)}`,
              by: work.owner,
            });
            if (extraPaths.length > 0) {
              const targetStep = work.steps.find((st) => st.id === fixDraft.id);
              const insertPos = targetStep ? targetStep.i : work.steps.length;
              const exceedsCap = (work.order?.scope.length ?? 0) + extraPaths.length > 180;
              const gateOutside = exceedsCap ? ["**"] : extraPaths;
              const summaryList = exceedsCap
                ? `累计范围项超过 180 条（批准后放宽为 **）`
                : shorten(extraPaths.join("、"), 160);
              this.insertUserGate(work, insertPos, {
                reason: "scope",
                outside: gateOutside,
                act: "追问涉及工单范围外的文件，要扩大范围吗",
                brief: `追问预计要改工单范围外的文件：${summaryList}，要扩大范围后继续吗？`,
                text: `追问预计涉及范围外文件：${summaryList}`,
              });
            }
            updatedByOwner = true;
          }
        }
      } finally {
        if (work.promising && !this.isStopped) {
          this.appendRecord("work.promised", { id: work.id });
        }
      }
      if (this.isStopped || isWorkCancelled(work)) return;
      if (!updatedByOwner && pledge?.status === "live" && pledge.minutes) {
        this.reviseInternalPledge(pledge, {
          minutes: Math.max(pledge.minutes, elapsedMin) + 10,
          why: `你说：${shorten(message, 80)}`,
          by: "next",
        });
      }
      void this.scheduleAdvance(work);
    })();
    return true;
  }

  private executionBlocked(engine: SchedulerEngineId, direct?: boolean) {
    return this.prefs.off.includes(engine) ? "disabled" : this.opts.executionBlocker?.(engine, direct);
  }

  prefsFor(work: Work): Prefs {
    if (work.prefer.length === 0) return this.prefs;
    return {
      order: [
        ...this.prefs.order.filter((id) => work.prefer.includes(id)),
        ...this.prefs.order.filter((id) => !work.prefer.includes(id)),
      ],
      off: this.prefs.off,
    };
  }

  private recordEngineDown(engine: SchedulerEngineId, errorText: string): void {
    const reason = /ECONNREFUSED/.test(errorText)
      ? "连不上它用的模型服务"
      : /CREDENTIAL|API key/i.test(errorText)
        ? "没有配置模型密钥"
        : /log ?in|unauthori/i.test(errorText)
          ? "没登录"
          : /proxy|preflight/i.test(errorText)
            ? "网络出口不通"
            : errorText.slice(0, 60);
    this.appendRecord("engine.down", { engine, until: this.clock() + 15 * 60_000, why: reason });
  }

  private buildGitVerifyContext(
    signal: AbortSignal,
    targetDir: string,
    collector?: Promise<void>[],
    onLinger?: (err: Error) => void,
  ): GitVerifyContext {
    return {
      signal,
      timeoutMs: 10_000,
      trackTask: (reaped, abortFn) => {
        const watched = reaped
          .catch((rawErr) => {
            const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
            if (err.message.includes("process_group_linger")) {
              this.lingerError = err;
              this.lingeringDirs.add(targetDir);
              onLinger?.(err);
            }
          })
          .finally(() => {
            this.auxTasks.delete(watched);
          });
        this.auxTasks.set(watched, abortFn);
        collector?.push(watched);
      },
    };
  }

  private withinBudget(work: Work): boolean {
    return (work.used ?? 0) < (work.budget ?? this.limits.budget);
  }

  private billingError(work: Work, engine: SchedulerEngineId): Extract<StepRunEvent, { kind: "error" }> | undefined {
    if (!this.opts.billingRoutes || !isByokEngine(engine)) return;
    const expected = this.billingRouteFor(work, engine);
    const current = this.currentBillingRoutes()[engine];
    if (!expected || !current) return { kind: "error", text: "byok_state_unavailable" };
    if (!sameBillingRoute(expected, current)) return { kind: "error", text: "byok_account_changed" };
    if (current.type === "byok" && current.missing) return { kind: "error", text: "byok_key_missing" };
  }

  private dispatchTide(work: Work): EngineTide[] {
    const rows = this.tide.view(true);
    if (!this.opts.billingRoutes) return rows;
    const current = this.currentBillingRoutes();
    return rows.map(row => {
      if (!isByokEngine(row.engine)) return row;
      const expected = this.billingRouteFor(work, row.engine);
      if (sameBillingRoute(expected, current[row.engine]) &&
          (expected?.type === "byok" ? this.tide.accountScope(row.engine) === expected.scope : row.sourceMode !== "byok")) {
        return row;
      }
      // A reading for a different payer cannot reserve budget or rule out this route.
      return {
        engine: row.engine, freshness: "unknown", windows: [], holds: [],
        sourceAt: null, observedAt: null, exhaustedUntil: null, retryAt: null,
      };
    });
  }

  private invokeRunner(
    engine: SchedulerEngineId,
    prompt: string,
    cwd: string,
    timeoutMs: number,
    options: {
      readOnly?: boolean;
      model?: string;
      scope?: string[];
      scratchDir?: string;
      step?: Step;
      planWorkId?: string;
      workId?: string;
      /** Task and token category the run's vendor-reported usage is booked under (one `budget.receipt` per finished run). */
      account?: { taskId: string; category: RunCategory };
    } = {},
  ): Promise<RunOutcome> {
    if (this.isStopped) return Promise.resolve({ kind: "error", text: "stopped" });

    const work = options.account ? this.works.get(options.account.taskId) : undefined;
    if (work && isWorkCancelled(work)) return Promise.resolve({ kind: "error", text: "cancelled" });
    const credentialError = work && this.billingError(work, engine);
    if (credentialError) return Promise.resolve(credentialError);
    const billing = work ? this.billingRouteFor(work, engine) : undefined;
    const accountScope = this.tide.accountScope(engine);
    const accountStillCurrent = () => accountScope === this.tide.accountScope(engine) &&
      (!billing || (isByokEngine(engine) && sameBillingRoute(billing, this.currentBillingRoutes()[engine])));
    const tracksUsage = tracksSessionUsage(engine);
    const receipt: RunReceipt | undefined = options.account && {
      ...options.account,
      receiptId: `${options.account.taskId}:run:${randomUUID()}`,
      engine,
      ...(billing ? { billing } : {}),
      ...(options.step ? { stepId: options.step.id } : {}),
      countInWork: true,
    };
    // Preparing the workdir or a previous review can outlive execution permission.
    const blocked = this.executionBlocked(engine, work?.direct);
    if (blocked) return Promise.resolve({ kind: "blocked", text: blocked });
    const start = () => this.runner(
      {
        engine,
        prompt,
        cwd,
        ...(options.step && options.workId ? { execution: { workId: options.workId, stepId: options.step.id } } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(billing ? { billing } : {}),
        ...(options.readOnly ? { readOnly: true } : {}),
        ...(work?.direct ? { direct: true } : {}),
        ...(options.scope !== undefined ? { scope: options.scope } : {}),
        ...(options.scratchDir ? { scratchDir: options.scratchDir } : {}),
      },
      (event) => {
        if (this.isStopped) return;
        if (event.kind === "quota") {
          if (accountStillCurrent()) this.tide.observeFromEngine(engine, event.windows);
        } else if (event.kind === "usage_started" && receipt && tracksUsage && !this.pendingRunReceipts.has(receipt.receiptId)) {
          this.appendRecord("budget.run_started", { ...receipt, nativeSessionId: event.nativeSessionId });
        } else if (options.step?.status === "run" && (event.kind === "text" || event.kind === "tool")) {
          options.step.live = event.text;
          this.notifySubscribers();
        }
      },
    );

    let handle: StepRunHandle;
    try {
      handle = start();
    } catch (error) {
      // Synchronous startup failures have the same accounting and terminal
      // semantics as a runner that rejects before its first event.
      handle = { done: Promise.reject(error), stop() {} };
    }
    if (options.step) this.stepHandles.set(options.step.id, handle);

    let didTimeout = false;
    const deadlineTimer = setTimeout(() => {
      didTimeout = true;
      handle.stop();
    }, timeoutMs);
    deadlineTimer.unref?.();

    const settled: Promise<RunOutcome> = handle.done
      .then(
        (result): RunOutcome => {
          clearTimeout(deadlineTimer);
          const pending = receipt && this.pendingRunReceipts.get(receipt.receiptId);
          let usageBooked = false;
          if (receipt) {
            const usage = "usage" in result || "nativeSessionId" in result || "usageIncomplete" in result ? result : {};
            this.recordRunReceipt(pending ?? receipt, usage);
            usageBooked = receipt.countInWork === true;
          }
          if (result.kind === "error" && result.text.includes("process_group_linger")) {
            this.lingerError = new Error(result.text);
            this.lingeringDirs.add(cwd);
            return result;
          }
          if (didTimeout) return { kind: "timeout" };
          if (result.kind === "limit" && !accountStillCurrent()) {
            return { ...result, quotaAccountChanged: true };
          }
          return result.kind === "done" && usageBooked ? { ...result, usageBooked: true } : result;
        },
        (err): RunOutcome => {
          clearTimeout(deadlineTimer);
          const pending = receipt && this.pendingRunReceipts.get(receipt.receiptId);
          if (receipt) this.recordRunReceipt(pending ?? receipt, { usageIncomplete: true });
          const msg = String(err?.message ?? err);
          if (msg.includes("process_group_linger")) {
            this.lingerError = new Error(msg);
            this.lingeringDirs.add(cwd);
            return { kind: "error", text: msg };
          }
          return didTimeout ? { kind: "timeout" } : { kind: "error", text: msg };
        },
      )
      .finally(() => {
        if (options.step && this.stepHandles.get(options.step.id) === handle) {
          this.stepHandles.delete(options.step.id);
        }
        if (options.planWorkId && this.planHandles.get(options.planWorkId)?.done === settled) {
          this.planHandles.set(options.planWorkId, null);
        }
      });
    if (options.planWorkId) this.planHandles.set(options.planWorkId, { stop: () => handle.stop(), done: settled });
    if (work && isWorkCancelled(work)) handle.stop();
    return settled;
  }

  /**
   * Book each run with its native session and known usage. For engines that read a session journal,
   * apply the charge even if the run ended before delivering a result.
   */
  private recordRunReceipt(run: RunReceipt & { nativeSessionId?: string }, result: RunUsage): void {
    const { nativeSessionId: startedSession, ...receipt } = run;
    const session = startedSession ?? result.nativeSessionId;
    const nativeSessionId = typeof session === "string" && session ? session : undefined;
    // A completed runner with no usage source is not a zero-token charge.
    const event = !result.usage && !nativeSessionId ? "budget.usage_missing" : "budget.receipt";
    const u = result.usage;
    const usageIncomplete = result.usageIncomplete || !u ||
      [u.input, u.output, u.cacheRead, u.cacheWrite].some(v => !Number.isFinite(v) || v < 0);
    const data = {
      ...receipt,
      ...(event === "budget.receipt" ? { tokens: tokens(u) } : {}),
      ...(u ? { usage: { input: clampCounter(u.input), cacheRead: clampCounter(u.cacheRead), cacheWrite: clampCounter(u.cacheWrite), output: clampCounter(u.output) } } : {}),
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(usageIncomplete ? { usageIncomplete: true } : {}),
    };
    if (this.isStopped) {
      // Graceful shutdown still waits for billable usage from in-flight runs.
      // A late answer with no receipt evidence must not mutate a stopped ledger.
      if (event === "budget.usage_missing") return;
      this.applyEvent(this.ledger.append(event, data, this.clock()));
    } else {
      this.appendRecord(event, data);
    }
  }

  /** A required owner is a constraint. Preference bonuses, a warm folder and retry
   * hints are never allowed to turn this work into somebody else's execution. */
  private requiredOwner(work: Work, kind: StepKind, size: StepSize) {
    const engine = work.prefer[0];
    if (work.prefer.length !== 1 || !isSchedulerEngine(engine)) return { error: "invalid_strict_owner" };
    const blocked = this.executionBlocked(engine, work.direct);
    if (blocked) return { error: ENGINE_NAME[engine] + ": " + blocked };
    const pick = allocate({
      kind, size, available: [engine], tide: this.dispatchTide(work),
      inUse: this.queryInUse(), prefs: this.prefsFor(work), down: this.down, now: this.clock(),
    });
    if (pick.decision === "wait") return { error: pick.candidates[0]?.why ?? "owner_unavailable" };
    return { engine, why: "指定由 " + ENGINE_NAME[engine] + " 执行" };
  }

  private launchPlanTask(work: Work): Promise<void> {
    const existing = this.activePlans.get(work.id);
    if (existing) return existing;
    const task = Promise.resolve().then(() => this.runPlanningFlow(work)).finally(() => {
      this.activePlans.delete(work.id);
      if (!this.isStopped) this.tick();
    });
    this.activePlans.set(work.id, task);
    return task;
  }

  private async runPlanningFlow(work: Work, attempt = 0): Promise<void> {
    if (this.isStopped || isWorkCancelled(work)) return;
    if (attempt === 0) {
      if (this.planHandles.has(work.id)) return;
      this.planHandles.set(work.id, null);
    }

    try {
      if (!this.withinBudget(work)) {
        this.insertBudgetGate(work, work.steps.length);
        this.appendRecord("step.gate", { workId: work.id, stepId: work.steps.at(-1)!.id });
        return;
      }
      // Direct work is still a real order: the same plan/go barrier, workspace
      // guards, billing binding, quota holds, ledger and cancellation apply.
      if (work.direct) {
        const title = shorten(work.text.trim(), 80);
        const action = "只读回答";
        await this.finishPlanning(work, {
          proposal: {
            title,
            order: { goal: title, deliverable: action, done: ["返回非空答案且不改动工作目录"], scope: [], askWhen: [] },
            steps: [{ kind: "research", size: "S", act: action, brief: "", acceptance: "", inputs: [], byCode: true }],
          },
          planUsage: null, pledgeUsage: null, declined: [],
        });
        return;
      }
      if (work.strictOwner) {
        const target = this.requiredOwner(work, "research", "S");
        if (target.error) {
          this.appendRecord("work.plan_failed", { id: work.id, error: target.error });
          return;
        }
      }
      const draft = this.planningDrafts.get(work.id);
      if (draft) {
        await this.finishPlanning(work, draft);
        return;
      }

      const retryEngine = this.billingRetries.get(work.id)?.engine;
      const plannerPick = allocate({
        kind: "plan",
        size: "S",
        tide: this.dispatchTide(work),
        trust: this.trust(),
        keep: this.keep(),
        inUse: this.queryInUse(),
        prefs: this.prefsFor(work),
        executionBlocker: this.opts.executionBlocker,
        picked: work.prefer,
        down: this.down,
        available: retryEngine ? [retryEngine] : this.readOnlyPool,
        now: this.clock(),
      });

      if (plannerPick.decision === "wait") {
        this.appendRecord("work.plan_failed", {
          id: work.id,
          error: `现在没有可用的 Agent 来排计划：${plannerPick.why}`,
        });
        return;
      }

      this.appendRecord("work.planning", { id: work.id, engine: plannerPick.engine, why: plannerPick.why });
      const planResult = await this.invokeRunner(
        plannerPick.engine,
        planPrompt(work.text, work.workdir),
        work.workdir,
        this.limits.planMs,
        {
          model: PLANNER_DEFAULT_MODELS[plannerPick.engine],
          readOnly: true,
          planWorkId: work.id,
          account: { taskId: work.id, category: "scheduler" },
          ...(!work.cwd ? { scratchDir: work.workdir } : {}),
        },
      );
      if (this.isStopped || isWorkCancelled(work)) return;

      if (work.strictOwner && plannerPick.engine === work.prefer[0] &&
          (planResult.kind === "blocked" || planResult.kind === "down" || planResult.kind === "flaky")) {
        this.appendRecord("work.plan_failed", { id: work.id, error: planResult.text || "owner_unavailable" });
        return;
      }
      if (planResult.kind === "blocked" && !retryEngine && attempt < this.readOnlyPool.length) {
        await this.runPlanningFlow(work, attempt + 1);
        return;
      }
      if (planResult.kind === "limit") {
        if (!planResult.quotaAccountChanged) this.tide.markExhausted(plannerPick.engine, planResult.until);
      }
      if (planResult.kind === "flaky" && attempt < 2) {
        if (!this.withinBudget(work)) return await this.runPlanningFlow(work, attempt + 1);
        await new Promise<void>((res) => {
          const t = setTimeout(res, FLAKY_BACKOFF_MS);
          t.unref?.();
        });
        if (this.isStopped || isWorkCancelled(work)) return;
        await this.runPlanningFlow(work, attempt + 1);
        return;
      }
      if (planResult.kind === "down" && !retryEngine && attempt < this.readOnlyPool.length) {
        this.recordEngineDown(plannerPick.engine, planResult.text);
        this.appendRecord("work.change", {
          workId: work.id,
          kind: "down",
          by: "next",
          text: `${ENGINE_NAME[plannerPick.engine]} 现在用不了（${this.down[plannerPick.engine]!.why}），换人排计划`,
        });
        await this.runPlanningFlow(work, attempt + 1);
        return;
      }
      if (planResult.kind === "timeout") {
        this.appendRecord("work.change", {
          workId: work.id,
          kind: "timeout",
          by: "next",
          text: `${ENGINE_NAME[plannerPick.engine]} 排计划超时停掉了`,
        });
        this.appendRecord("work.plan_failed", { id: work.id, error: "排计划超时了，可以重试" });
        return;
      }
      if (planResult.kind !== "done") {
        const detail = "text" in planResult ? planResult.text : "";
        const issue = byokRunError(plannerPick.engine, planResult, "plan");
        this.appendRecord("work.plan_failed", {
          id: work.id, error: issue?.message ?? `排计划失败：${detail}`,
          ...(issue ? { billingPause: issue } : {}),
        });
        return;
      }

      let proposal: Proposal;
      try {
        proposal = withReview(parseProposal(planResult.text, 0, work.workdir));
      } catch (err) {
        this.appendRecord("work.plan_failed", { id: work.id, error: `计划格式不对：${(err as Error).message}` });
        return;
      }

      await this.finishPlanning(work, { planner: plannerPick.engine, proposal, planUsage: planResult.usage, declined: [], pledgeUsage: null });
    } finally {
      if (attempt === 0) {
        this.planHandles.delete(work.id);
      }
    }
  }

  private async finishPlanning(work: Work, draft: PlanningDraft): Promise<void> {
    const { proposal } = draft;
    const primary = mainStep(proposal.steps);
    const declinedOwners = [...draft.declined];
    let chosenOwner = draft.owner ?? null;
    if (work.strictOwner) {
      const target = primary ? this.requiredOwner(work, primary.kind, primary.size) : { error: "missing_owner_step" };
      if (!target.engine || (chosenOwner && chosenOwner.engine !== target.engine)) {
        this.appendRecord("work.plan_failed", { id: work.id, error: target.error ?? "owner_mismatch" });
        return;
      }
      chosenOwner = target;
    } else if (primary && !chosenOwner) {
      chosenOwner = this.selectWorkOwner(work, primary.kind, primary.size, this.dispatchTide(work), declinedOwners);
    }
    let acceptedDraft: PledgeDraft | null = null;
    let pledgeTokensUsed = draft.pledgeUsage;

    if (chosenOwner && !draft.owner) {
      this.appendRecord("work.owner", { id: work.id, engine: chosenOwner.engine, why: chosenOwner.why });
      this.noteDecision(work.id, chosenOwner.engine, chosenOwner.why);
    }

    while (!work.direct && chosenOwner && primary && !this.executionBlocked(chosenOwner.engine) &&
           declinedOwners.length < 3 && this.withinBudget(work)) {
      this.appendRecord("work.promising", { id: work.id, engine: chosenOwner.engine });
      const pledgeResp = await this.requestPledgeFromEngine(work, chosenOwner.engine, proposal);
      if (this.isStopped || isWorkCancelled(work)) return;
      if (pledgeResp.byokError) {
        this.appendRecord("work.plan_failed", {
          id: work.id, error: pledgeResp.byokError.message, billingPause: pledgeResp.byokError,
          planningDraft: { ...draft, owner: chosenOwner, declined: declinedOwners, pledgeUsage: pledgeTokensUsed },
        });
        return;
      }
      if (work.strictOwner && pledgeResp.failure) {
        this.appendRecord("work.plan_failed", { id: work.id, error: ENGINE_NAME[chosenOwner.engine] + ": " + pledgeResp.failure });
        return;
      }
      pledgeTokensUsed = mergeUsage(pledgeTokensUsed, pledgeResp.usage);

      if (pledgeResp.answer && "cannot" in pledgeResp.answer) {
        const previousEngine = chosenOwner.engine;
        declinedOwners.push(previousEngine);
        this.appendRecord("work.cant", { id: work.id, engine: previousEngine, why: pledgeResp.answer.cannot });
        if (work.strictOwner) {
          this.appendRecord("work.plan_failed", { id: work.id, error: ENGINE_NAME[previousEngine] + ": " + pledgeResp.answer.cannot });
          return;
        }
        const replacement = this.selectWorkOwner(work, primary.kind, primary.size, this.dispatchTide(work), declinedOwners);
        if (!replacement) break;
        this.appendRecord("work.owner", {
          id: work.id,
          engine: replacement.engine,
          why: replacement.why,
          from: previousEngine,
        });
        this.appendRecord("work.change", {
          workId: work.id,
          kind: "owner",
          by: "next",
          text: `负责人换成 ${ENGINE_NAME[replacement.engine]}：${ENGINE_NAME[previousEngine]} 说它做不了（${shorten(pledgeResp.answer.cannot, 50)}）`,
        });
        chosenOwner = replacement;
        continue;
      }

      if (pledgeResp.answer) acceptedDraft = pledgeResp.answer;
      break;
    }

    if (this.isStopped || isWorkCancelled(work)) return;

    // Never let an owner pledge silently widen the planner's order.scope (e.g. to "**")!
    const mergedOrder = proposal.order ? { ...proposal.order, scope: [...proposal.order.scope] } : undefined;
    const initialScopeExtra =
      mergedOrder && acceptedDraft?.touch
        ? acceptedDraft.touch.filter((p) => !this.isPatternWithinScope(p, mergedOrder.scope))
        : [];
    const clampedDraftTouch =
      mergedOrder && acceptedDraft?.touch
        ? acceptedDraft.touch.filter((p) => this.isPatternWithinScope(p, mergedOrder.scope))
        : acceptedDraft?.touch;

    const steps = this.buildInitialSteps(work, proposal, draft.planner, this.dispatchTide(work));
    this.appendRecord("work.planned", {
      id: work.id,
      title: proposal.title,
      steps,
      usage: draft.planUsage,
      usageBooked: true,
      ...(mergedOrder ? { order: mergedOrder } : {}),
    });

    if (chosenOwner && work.owner) {
      const basePledge =
        acceptedDraft ??
        fallbackDraft({
          title: proposal.title,
          text: work.text,
          order: mergedOrder,
          sizes: proposal.steps.filter((st) => st.kind !== "review" && st.kind !== "external").map((st) => st.size),
        });
      const finalPledge = {
        ...basePledge,
        ...(mergedOrder
          ? { touch: clampedDraftTouch && clampedDraftTouch.length > 0 ? clampedDraftTouch : [...mergedOrder.scope] }
          : {}),
      };
      this.appendRecord("promise.made", {
        id: `p${this.pledges.size + 1}`,
        workId: work.id,
        who: work.owner,
        cwd: work.cwd,
        ...finalPledge,
        madeBy: acceptedDraft ? "owner" : "next",
        usage: pledgeTokensUsed,
        usageBooked: true,
      });
    }

    if (initialScopeExtra.length > 0 && mergedOrder) {
      const exceedsCap = mergedOrder.scope.length + initialScopeExtra.length > 180 || initialScopeExtra.includes("**");
      const gateOutside = exceedsCap ? ["**"] : initialScopeExtra;
      const summaryList = exceedsCap ? "全目录范围或累计超限（批准后放宽为 **）" : shorten(initialScopeExtra.join("、"), 160);
      this.insertUserGate(this.works.get(work.id)!, 0, {
        reason: "scope",
        outside: gateOutside,
        act: "负责人请求扩大工单范围，要同意吗",
        brief: `负责人在立承诺时请求修改工单范围外的路径：${summaryList}，要扩大范围后开工吗？`,
        text: `负责人请求扩大范围：${summaryList}`,
      });
    }

    if (this.mode === "auto" && !work.reviewPlanFirst) {
      // Started by the scheduler in full-auto, not by the user saying go.
      this.appendRecord("work.go", { id: work.id, by: "auto" });
    }
    void this.scheduleAdvance(this.works.get(work.id)!);
  }

  private allocateStepNumber(work: Work): number {
    let highest = -1;
    for (const step of work.steps) {
      const suffix = step.id.slice(work.id.length);
      const match = suffix.match(/^s(\d+)$/);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return highest + 1;
  }

  private buildInitialSteps(
    work: Work,
    proposal: Proposal,
    plannerEngine: SchedulerEngineId | undefined,
    tideView: EngineTide[],
  ): Step[] {
    let seqNum = this.allocateStepNumber(work);
    const materialized: Step[] = [];
    const proposalDeps = new Map<Step, number[]>();
    const proposalToStepIdx = new Map<number, number>();

    proposal.steps.forEach((propStep, propIdx) => {
      if (propStep.kind === "external") {
        materialized.push({
          id: `${work.id}s${seqNum++}`,
          i: materialized.length,
          act: `你确认后再${propStep.act}`,
          kind: "gate",
          size: "S",
          brief: "",
          inputs: [],
          acceptance: "",
          status: "wait",
          origin: "gate",
        });
      }
      proposalToStepIdx.set(propIdx, materialized.length);
      const created: Step = {
        id: `${work.id}s${seqNum++}`,
        i: materialized.length,
        act: propStep.act,
        kind: propStep.kind,
        size: propStep.size,
        brief: propStep.brief,
        inputs: [],
        acceptance: propStep.acceptance,
        status: "wait",
        ...(propStep.byCode || !plannerEngine ? { origin: "next" } : { origin: "plan", proposedBy: plannerEngine }),
      };
      proposalDeps.set(created, propStep.inputs);
      materialized.push(created);
    });

    for (const step of materialized) {
      if (step.kind === "gate") continue;
      const rawInputs = proposalDeps.get(step) ?? [];
      const priorNonGate = materialized
        .slice(0, step.i)
        .filter((item) => item.kind !== "gate")
        .at(-1);
      step.inputs =
        rawInputs.length > 0
          ? [...new Set(rawInputs.map((idx) => proposalToStepIdx.get(idx)).filter((idx): idx is number => idx !== undefined))]
          : priorNonGate
            ? [priorNonGate.i]
            : [];

      if (step.kind !== "review" && work.owner && (work.strictOwner || !this.executionBlocked(work.owner))) {
        step.proposed = work.owner;
        step.proposedWhy = `负责人：${work.ownerWhy ?? ENGINE_NAME[work.owner]}`;
        continue;
      }

      const excludedEngines =
        step.kind === "review"
          ? [
              ...step.inputs.map((idx) => materialized[idx]?.engine ?? materialized[idx]?.proposed),
              work.owner,
            ].filter((eng): eng is SchedulerEngineId => Boolean(eng))
          : [];
      const pick = allocate({
        kind: step.kind as StepKind,
        size: step.size,
        tide: tideView,
        trust: this.trust(),
        keep: this.keep(),
        inUse: this.queryInUse(),
        prefs: this.prefsFor(work),
        executionBlocker: this.opts.executionBlocker,
        picked: work.prefer,
        down: this.down,
        exclude: excludedEngines,
        ...(step.kind === "review" ? { available: this.readOnlyPool } : {}),
        now: this.clock(),
      });
      if (pick.decision === "dispatch") {
        step.proposed = pick.engine;
        step.proposedWhy = pick.why;
      } else {
        step.proposedWhy = pick.why;
      }
    }

    return materialized;
  }

  tick(): void {
    if (this.isStopped) return;
    for (const work of this.works.values()) {
      if (work.status === "running" || work.status === "queued" || work.status === "planned") {
        void this.scheduleAdvance(work);
      }
    }
  }

  private async scheduleAdvance(work: Work): Promise<void> {
    if (this.isStopped) return;
    if (this.advancingWorks.has(work.id)) {
      this.pendingReAdvance.add(work.id);
      return;
    }

    this.advancingWorks.add(work.id);
    try {
      // Let startup finish before replayed work can call bridge services.
      await Promise.resolve();
      while (!this.isStopped) {
        this.pendingReAdvance.delete(work.id);
        try {
          await this.evaluateWorkProgress(work);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const pendingStep = work.steps.find((item) => item.status === "wait" || item.status === "queued");
          try {
            if (pendingStep) {
              this.markStepFailed(work, pendingStep, `调度异常：${shorten(message, 120)}`);
            } else {
              this.appendRecord("work.plan_failed", { id: work.id, error: `调度异常：${shorten(message, 120)}` });
            }
          } catch {
            // Avoid unhandled rejection if ledger disk write is also failing
          }
          break;
        }
        if (!this.pendingReAdvance.has(work.id)) break;
      }
    } finally {
      this.advancingWorks.delete(work.id);
    }
  }

  private enqueueStepWait(work: Work, step: Step, until: number | null, why: string): void {
    const normalizedUntil = until ?? null;
    if (
      step.status !== "queued" ||
      (step.queuedUntil ?? null) !== normalizedUntil ||
      step.why !== why ||
      work.status !== "queued"
    ) {
      this.appendRecord("step.queued", { workId: work.id, stepId: step.id, until: normalizedUntil, why });
    }
  }

  private canWorkDispatchMutatingNow(candidate: Work): boolean {
    if (candidate.direct || this.isBlockedFromAdvancing(candidate)) return false;
    const nextStep = candidate.steps.find((item) => item.status === "wait" || item.status === "queued");
    if (!nextStep) return false;
    if (!Array.isArray(nextStep.inputs) || nextStep.inputs.some((depIdx) => candidate.steps[depIdx]?.status !== "done")) {
      return false;
    }
    if (nextStep.kind === "gate" || nextStep.kind === "review") return false;
    const workBudget = candidate.budget ?? this.limits.budget;
    if ((candidate.used ?? 0) >= workBudget) return false;
    if (nextStep.retryOn && nextStep.queuedUntil && nextStep.queuedUntil > this.clock()) return false;
    if (candidate.pledge) {
      for (const depPledgeId of refs(candidate.pledge.given)) {
        const prereq = this.pledges.get(depPledgeId);
        if (!prereq || prereq === candidate.pledge || prereq.status === "kept") continue;
        if (this.isLive(prereq) || !candidate.steps.some((st) => st.dep === depPledgeId)) {
          return false;
        }
      }
    }
    const candTargetDir = candidate.cwd || candidate.workdir;
    const candLockRoot = workspaceLockRoot(candTargetDir);
    if (
      this.lingeringDirs.size > 0 &&
      [...this.lingeringDirs].some((dir) => dirsShareHierarchy(workspaceLockRoot(dir), candLockRoot))
    ) {
      return false;
    }
    const candScope = candidate.order?.scope;
    if (
      candidate.cwd &&
      !(candScope !== undefined && candScope.length === 0) &&
      [...this.pledges.values()].some(
        (p) =>
          p.madeBy === "you" &&
          this.isLive(p) &&
          Boolean(p.cwd) &&
          Boolean(p.touch?.length) &&
          workTargetsOverlap(candidate.cwd, candScope, p.cwd, p.touch),
      )
    ) {
      return false;
    }
    if (candidate.strictOwner) return !!this.requiredOwner(candidate, nextStep.kind, nextStep.size).engine;
    const tideView = this.tide.view(true);
    const stepAvoid = [...(nextStep.avoid ?? []), ...(candidate.cant ?? [])];
    const baseAlloc = {
      kind: nextStep.kind as StepKind,
      size: nextStep.size,
      tide: tideView,
      trust: this.trust(),
      keep: this.keep(),
      inUse: this.queryInUse(),
      prefs: this.prefsFor(candidate),
      executionBlocker: this.opts.executionBlocker,
      picked: candidate.prefer,
      down: this.down,
      exclude: stepAvoid,
      now: this.clock(),
    };
    const pinnedRetry = nextStep.retryOn ? allocate({ ...baseAlloc, available: [nextStep.retryOn] }) : null;
    if (pinnedRetry?.decision === "dispatch") return true;
    const allocResult = allocate(baseAlloc);
    const ownerCandidate = candidate.owner
      ? allocResult.candidates.find((c) => c.engine === candidate.owner)
      : undefined;
    if (candidate.owner && ownerCandidate?.ok && !candidate.cant?.includes(candidate.owner)) {
      return true;
    }
    return Boolean(
      this.selectWorkOwner(
        candidate,
        nextStep.kind as StepKind,
        nextStep.size,
        tideView,
        candidate.owner ? [...stepAvoid, candidate.owner] : stepAvoid,
      ),
    );
  }

  private hasWorkspaceConflict(work: Work, candidateStep: Step): boolean {
    const targetDir = work.cwd || work.workdir;
    const targetLockRoot = workspaceLockRoot(targetDir);
    if (
      this.lingeringDirs.size > 0 &&
      [...this.lingeringDirs].some((dir) => dirsShareHierarchy(workspaceLockRoot(dir), targetLockRoot))
    ) {
      this.enqueueStepWait(work, candidateStep, null, "同目录有未退出的残留进程组，暂停进入该目录");
      return true;
    }
    if (!work.cwd) return false;

    const workScope = work.order?.scope;
    const selfLockRoot = workspaceLockRoot(work.cwd);
    const mutatingWorkConflict = (otherCwd: string, otherScope: string[] | undefined): boolean => {
      const otherLockRoot = workspaceLockRoot(otherCwd);
      if (!dirsShareHierarchy(selfLockRoot, otherLockRoot)) return false;
      const selfRestricted = workScope !== undefined && !workScope.includes("**");
      const peerRestricted = otherScope !== undefined && !otherScope.includes("**");
      if (selfRestricted || peerRestricted || !sameCanonicalDir(work.cwd, otherCwd)) {
        return true;
      }
      return workTargetsOverlap(work.cwd, workScope, otherCwd, otherScope);
    };
    const reapingConflict = [...this.activeDispatches.values()].find(
      (slot) =>
        slot.workId !== work.id &&
        !slot.readOnly &&
        mutatingWorkConflict(slot.cwd, slot.scope),
    );
    if (reapingConflict) {
      const holderTitle = this.works.get(reapingConflict.workId)?.title ?? reapingConflict.workId;
      this.enqueueStepWait(work, candidateStep, null, `和「${holderTitle}」要动的文件撞了，排在它后面`);
      return true;
    }

    const pledgeConflict =
      workScope !== undefined && workScope.length === 0
        ? undefined
        : [...this.pledges.values()].find(
            (p) =>
              p.madeBy === "you" &&
              this.isLive(p) &&
              Boolean(p.cwd) &&
              Boolean(p.touch?.length) &&
              workTargetsOverlap(work.cwd, workScope, p.cwd, p.touch),
          );

    const runningConflict = !pledgeConflict
      ? [...this.works.values()].find(
          (other) =>
            other.id !== work.id &&
            Boolean(other.cwd) &&
            other.steps.some((st) => st.status === "run" && st.kind !== "review") &&
            mutatingWorkConflict(other.cwd, other.order?.scope),
        )
      : undefined;

    const earlierOpenConflict =
      runningConflict ??
      (!pledgeConflict
        ? [...this.works.values()].find(
            (other) =>
              other.id !== work.id &&
              Boolean(other.cwd) &&
              (other.createdAt < work.createdAt || (other.createdAt === work.createdAt && other.id < work.id)) &&
              mutatingWorkConflict(other.cwd, other.order?.scope) &&
              this.canWorkDispatchMutatingNow(other),
          )
        : undefined);

    const blockerTitle = pledgeConflict
      ? `${pledgeConflict.id} ${pledgeConflict.who}：${shorten(pledgeConflict.make, 30)}`
      : earlierOpenConflict?.title;
    if (!blockerTitle) return false;

    const waitUntil = pledgeConflict?.by ?? null;
    this.enqueueStepWait(work, candidateStep, waitUntil, `和「${blockerTitle}」要动的文件撞了，排在它后面`);
    if (waitUntil) this.scheduleWakeTimer(work, waitUntil, 1_000);
    return true;
  }

  private countOccupiedSlots(): number {
    const occupiedStepIds = new Set<string>([
      ...[...this.works.values()].flatMap((item) => item.steps.filter((st) => st.status === "run").map((st) => st.id)),
      ...this.activeDispatches.keys(),
      ...this.stepHandles.keys(),
    ]);
    return occupiedStepIds.size + this.lingeringDirs.size;
  }

  private hasDispatchForWork(workId: string): boolean {
    for (const slot of this.activeDispatches.values()) {
      if (slot.workId === workId) return true;
    }
    return false;
  }

  private isBlockedFromAdvancing(work: Work): boolean {
    if (this.isStopped || this.mode === "dryrun" || !work.go || Boolean(work.promising)) return true;
    if (
      work.status === "done" ||
      work.status === "cancelled" ||
      work.status === "failed" ||
      work.status === "planning" ||
      work.status === "waiting_you"
    ) {
      return true;
    }
    if (work.steps.some((st) => st.status === "run") || this.hasDispatchForWork(work.id)) {
      return true;
    }
    return false;
  }

  private isFinalReviewSatisfied(work: Work): boolean {
    for (let idx = work.steps.length - 1; idx >= 0; idx--) {
      const st = work.steps[idx]!;
      if (st.superseded) continue;
      if (st.origin === "next" && st.reason && !NON_TERMINAL_GATES.has(st.reason) && st.status === "done") {
        return true;
      }
      if (st.kind === "review" && st.check) {
        return st.check.pass;
      }
    }
    return true;
  }

  private async evaluateWorkProgress(work: Work): Promise<void> {
    // A pre-plan retry can itself hit the budget. Resume only planning after approval,
    // including when replay ends immediately after the atomic gate.approved record.
    if (!work.go && work.status === "running" && work.steps.length &&
        work.steps.every(step => step.reason === "budget" && step.status === "done")) {
      void this.launchPlanTask(work);
      return;
    }
    if (this.isBlockedFromAdvancing(work)) return;

    const nextStep = work.steps.find((item) => item.status === "wait" || item.status === "queued");
    if (!nextStep) {
      if (!work.steps.every((item) => item.status === "done" || item.superseded)) return;
      if (!this.isFinalReviewSatisfied(work)) {
        this.insertUserGate(work, work.steps.at(-1)!.i + 1, {
          reason: "redo_limit",
          act: "检查没通过，要不要按现状收下",
          brief: "最后一次检查没通过。",
          text: "最后一次检查没通过",
        });
        this.pendingReAdvance.add(work.id);
        return;
      }
      if (work.pledge?.status === "live") {
        this.recordLateBreachIfExceeded(work);
        this.appendRecord("promise.kept", { id: work.pledge.id, usedMs: this.computeOwnerElapsedMs(work) });
        this.notifyPledgeDependents(work.pledge, "兑现了");
      }
      this.appendRecord("work.done", { id: work.id });
      this.tick();
      return;
    }

    if (!Array.isArray(nextStep.inputs) || nextStep.inputs.some((depIdx) => work.steps[depIdx]?.status !== "done")) {
      return;
    }
    if (nextStep.kind === "gate") {
      this.appendRecord("step.gate", { workId: work.id, stepId: nextStep.id });
      return;
    }

    if (!this.withinBudget(work)) {
      this.insertBudgetGate(work, nextStep.i);
      this.pendingReAdvance.add(work.id);
      return;
    }

    const isOwnerStep = nextStep.kind !== "review";
    if (isOwnerStep && work.pledge) {
      for (const depPledgeId of refs(work.pledge.given)) {
        const prereq = this.pledges.get(depPledgeId);
        if (!prereq || prereq === work.pledge || prereq.status === "kept") continue;
        if (this.isLive(prereq)) {
          const waitReason = `等 ${prereq.id}（${whoName(prereq.who)}）兑现：${shorten(prereq.make, 30)}`;
          this.enqueueStepWait(work, nextStep, prereq.by ?? null, waitReason);
          if (prereq.by) this.scheduleWakeTimer(work, prereq.by, 1_000);
          return;
        }
        if (!work.steps.some((st) => st.dep === depPledgeId)) {
          const lostState = prereq.status === "dropped" ? "撤了" : "到点没兑现";
          this.insertUserGate(work, nextStep.i, {
            reason: "dep",
            dep: depPledgeId,
            act: `它依赖的 ${depPledgeId} ${lostState}，还接着做吗`,
            brief: `前提「${depPledgeId}」（${whoName(prereq.who)}：${prereq.make}）${lostState}。`,
            text: `它依赖的 ${depPledgeId}（${whoName(prereq.who)}）${lostState}`,
          });
          this.pendingReAdvance.add(work.id);
          return;
        }
      }
    }

    if (isOwnerStep && this.hasWorkspaceConflict(work, nextStep)) return;
    if (this.countOccupiedSlots() >= MAX_CONCURRENT_STEPS) {
      this.enqueueStepWait(work, nextStep, null, `同时最多跑 ${MAX_CONCURRENT_STEPS} 步`);
      return;
    }
    if (nextStep.retryOn && nextStep.queuedUntil && nextStep.queuedUntil > this.clock()) {
      this.scheduleWakeTimer(work, nextStep.queuedUntil, 0);
      return;
    }

    if (isOwnerStep && work.strictOwner) {
      const target = this.requiredOwner(work, nextStep.kind, nextStep.size);
      if (!target.engine || target.engine !== work.owner || work.cant?.includes(target.engine)) {
        this.markStepFailed(work, nextStep, target.error ?? "required_owner_unavailable");
        return;
      }
      this.startSelectedStep(work, nextStep, target.engine, target.why);
      return;
    }

    const tideView = this.dispatchTide(work);
    const stepAvoid = [...(nextStep.avoid ?? []), ...(isOwnerStep ? work.cant ?? [] : [])];
    const excluded = [
      ...(isOwnerStep
        ? []
        : [...nextStep.inputs.map((idx) => work.steps[idx]?.engine), work.owner].filter(
            (eng): eng is SchedulerEngineId => Boolean(eng),
          )),
      ...stepAvoid,
    ];
    const baseAlloc = {
      kind: nextStep.kind as StepKind,
      size: nextStep.size,
      tide: tideView,
      trust: this.trust(),
      keep: this.keep(),
      inUse: this.queryInUse(),
      prefs: this.prefsFor(work),
      executionBlocker: this.opts.executionBlocker,
      picked: work.prefer,
      down: this.down,
      exclude: excluded,
      ...(!isOwnerStep ? { available: this.readOnlyPool } : {}),
      now: this.clock(),
    };

    const billingRetry = this.billingRetries.get(work.id);
    const resumeEngine = billingRetry?.stepId === nextStep.id ? billingRetry.engine : undefined;
    const retryEngine = resumeEngine ?? nextStep.retryOn;
    const pinnedRetry = retryEngine ? allocate({ ...baseAlloc, available: [retryEngine] }) : null;
    let selectedEngine: SchedulerEngineId;
    let dispatchReason: string;

    if (pinnedRetry?.decision === "dispatch") {
      selectedEngine = pinnedRetry.engine;
      dispatchReason = pinnedRetry.why;
    } else if (resumeEngine && pinnedRetry?.decision === "wait") {
      this.enqueueStepWait(work, nextStep, pinnedRetry.until, pinnedRetry.why);
      this.scheduleWakeTimer(work, pinnedRetry.until);
      return;
    } else if (isOwnerStep) {
      const allocResult = allocate(baseAlloc);
      const ownerCandidate = work.owner
        ? allocResult.candidates.find((c) => c.engine === work.owner)
        : undefined;
      if (work.owner && ownerCandidate?.ok && !work.cant?.includes(work.owner)) {
        selectedEngine = work.owner;
        const suffix =
          allocResult.decision === "dispatch" && allocResult.engine === work.owner
            ? allocResult.why
            : ownerCandidate.why;
        dispatchReason = `负责这件事；${suffix}`;
      } else {
        const nextOwner = this.selectWorkOwner(
          work,
          nextStep.kind as StepKind,
          nextStep.size,
          tideView,
          work.owner ? [...stepAvoid, work.owner] : stepAvoid,
        );
        if (!nextOwner) {
          const fallbackWait = allocate({
            ...baseAlloc,
            exclude: [...excluded, ...(work.owner ? [work.owner] : [])],
          });
          const resumeAt =
            fallbackWait.decision === "wait" ? fallbackWait.until : ownerCandidate?.blockedUntil ?? null;
          this.enqueueStepWait(work, nextStep, resumeAt, fallbackWait.why);
          this.scheduleWakeTimer(work, resumeAt);
          return;
        }
        if (work.owner) {
          const oldOwner = work.owner;
          const recentChange = [...work.changes]
            .reverse()
            .find(
              (ch) =>
                ch.kind &&
                ["timeout", "down", "limit", "reassign"].includes(ch.kind) &&
                ch.text.startsWith(ENGINE_NAME[oldOwner]),
            );
          const handoffWhy = work.cant?.includes(oldOwner)
            ? " 说它做不了（缺工具或权限）"
            : recentChange?.kind === "timeout"
              ? " 超时没做完"
              : recentChange?.kind === "reassign"
                ? " 这一步没做成"
                : ownerCandidate && !ownerCandidate.ok && !ownerCandidate.why.includes("检查要换人")
                  ? ` ${ownerCandidate.why.slice(ownerCandidate.why.indexOf("：") + 1)}`
                  : recentChange?.kind === "limit"
                    ? " 额度用完了"
                    : " 现在用不了";
          this.appendRecord("work.owner", { id: work.id, engine: nextOwner.engine, why: nextOwner.why, from: oldOwner });
          this.appendRecord("work.change", {
            workId: work.id,
            kind: "owner",
            by: "next",
            text: `负责人换成 ${ENGINE_NAME[nextOwner.engine]}：${ENGINE_NAME[oldOwner]}${handoffWhy}`,
          });
          if (work.pledge?.status === "live") {
            this.reviseInternalPledge(work.pledge, {
              who: nextOwner.engine,
              why: `${ENGINE_NAME[nextOwner.engine]} 接手了 ${ENGINE_NAME[oldOwner]} 的承诺`,
              by: "next",
            });
          }
        } else {
          this.appendRecord("work.owner", { id: work.id, engine: nextOwner.engine, why: nextOwner.why });
          this.noteDecision(work.id, nextOwner.engine, nextOwner.why);
        }
        selectedEngine = nextOwner.engine;
        dispatchReason = `负责这件事；${nextOwner.why}`;
      }
    } else {
      const reviewAlloc = allocate(baseAlloc);
      if (reviewAlloc.decision === "wait") {
        this.enqueueStepWait(work, nextStep, reviewAlloc.until, reviewAlloc.why);
        this.scheduleWakeTimer(work, reviewAlloc.until);
        return;
      }
      selectedEngine = reviewAlloc.engine;
      dispatchReason = reviewAlloc.why;
      if (nextStep.proposed && nextStep.proposed !== selectedEngine) {
        this.appendRecord("work.change", {
          workId: work.id,
          kind: "reassign",
          by: "next",
          text: `「${nextStep.act}」原计划给 ${ENGINE_NAME[nextStep.proposed]}，现在改派 ${ENGINE_NAME[selectedEngine]}：${dispatchReason}`,
        });
      }
    }

    this.startSelectedStep(work, nextStep, selectedEngine, dispatchReason);
  }

  private startSelectedStep(work: Work, nextStep: Step, selectedEngine: SchedulerEngineId, dispatchReason: string): void {
    const failure = this.billingError(work, selectedEngine);
    if (failure) {
      const issue = byokRunError(selectedEngine, failure, "step")!;
      this.markStepFailed(work, nextStep, issue.message, issue);
      return;
    }
    if (!isWorkCancelled(work)) {
      void this.executeDispatchedStep(work, nextStep, selectedEngine, dispatchReason);
    }
  }

  private selectWorkOwner(
    work: Work,
    kind: StepKind,
    size: StepSize,
    tideView: EngineTide[],
    exclude: SchedulerEngineId[],
  ): { engine: SchedulerEngineId; why: string } | null {
    const trustMatrix = this.trust();
    const allocResult = allocate({
      kind,
      size,
      tide: tideView,
      trust: trustMatrix,
      keep: this.keep(),
      inUse: this.queryInUse(),
      prefs: this.prefsFor(work),
      executionBlocker: this.opts.executionBlocker,
      picked: work.prefer,
      down: this.down,
      exclude,
      now: this.clock(),
    });
    if (allocResult.decision === "wait") return null;

    let warmContext: { lastActiveAt: number; owner: SchedulerEngineId } | null = null;
    if (work.cwd) {
      for (const other of this.works.values()) {
        if (other.id === work.id || !other.owner || !sameCanonicalDir(other.cwd, work.cwd)) continue;
        const latestAt = Math.max(
          other.createdAt,
          ...other.steps.map((st) => st.endedAt ?? st.startedAt ?? 0),
        );
        if (this.clock() - latestAt <= HOT_MS && (!warmContext || latestAt > warmContext.lastActiveAt)) {
          warmContext = { lastActiveAt: latestAt, owner: other.owner };
        }
      }
    }

    let pickedEngine = allocResult.engine;
    let usedWarmOwner = warmContext?.owner === pickedEngine;
    if (
      warmContext &&
      warmContext.owner !== pickedEngine &&
      (work.prefer.length === 0 || work.prefer.includes(warmContext.owner)) &&
      allocResult.candidates.some((c) => c.engine === warmContext!.owner && c.ok)
    ) {
      pickedEngine = warmContext.owner;
      usedWarmOwner = true;
    }

    const cand = allocResult.candidates.find((c) => c.engine === pickedEngine)!;
    const stats = trustMatrix[kind]?.[pickedEngine];
    const effectivePrefs = this.prefsFor(work);
    const prefIndex = effectivePrefs.order
      .filter((id) => !effectivePrefs.off.includes(id))
      .indexOf(pickedEngine);

    const record = this.keep()[pickedEngine];
    const reasons = [
      usedWarmOwner ? "Recently worked in this folder" : "",
      stats?.total
        ? `${stats.adopt} of ${stats.total} similar tasks accepted`
        : "",
      record?.total ? `${record.clean} of ${record.total} pledges kept without breaches` : "",
      work.prefer.includes(pickedEngine) ? "Preferred for this task" : prefIndex === 0 && !usedWarmOwner ? "First in your list" : "",
      cand.unknown
        ? "Quota unknown"
        : cand.price === null
          ? ""
          : cand.price < 0.3
            ? "Quota resets soon"
            : cand.price < TIGHT
              ? "Quota available"
              : "Limited quota",
    ].filter(Boolean);

    return { engine: pickedEngine, why: reasons.join(" · ") };
  }

  isLive(pledge: Pledge): boolean {
    if (pledge.status !== "live") return false;
    if (pledge.madeBy === "you") {
      return pledge.by === undefined || pledge.by > this.clock();
    }
    const linkedWork = pledge.workId ? this.works.get(pledge.workId) : undefined;
    return Boolean(linkedWork && ACTIVE_STATUSES.has(linkedWork.status));
  }

  livePledges(): Pledge[] {
    const activeList: Pledge[] = [];
    for (const candidate of this.pledges.values()) {
      if (this.isLive(candidate)) activeList.push(candidate);
    }
    return activeList;
  }

  pledgesText(): string {
    const nowTs = this.clock();
    return this.livePledges().map((p) => pledgeLine(p, nowTs)).join("\n");
  }

  private computeOwnerElapsedMs(work: Work): number {
    const nowTs = this.clock();
    let totalMs = 0;
    for (const step of work.steps) {
      if (step.kind === "gate" || step.kind === "review" || !step.startedAt) continue;
      const endTs = step.endedAt ?? (step.status === "run" ? nowTs : step.startedAt);
      totalMs += Math.max(0, endTs - step.startedAt);
    }
    return totalMs;
  }

  private async requestPledgeFromEngine(
    work: Work,
    engine: SchedulerEngineId,
    proposal: Proposal,
    again?: { said: string; before: string },
  ) {
    const peerLines = this.livePledges()
      .filter((p) => p !== work.pledge)
      .slice(0, 12)
      .map((p) => pledgeLine(p, this.clock()))
      .join("\n");
    const prompt = pledgePrompt({
      text: work.text,
      workdir: work.workdir,
      order: proposal.order,
      acts: proposal.steps.filter((st) => st.kind !== "review").map((st) => st.act),
      others: peerLines,
      record: recordText(keepRecord(this.pledges.values())[engine]),
      again,
    });
    const outcome = await this.invokeRunner(engine, prompt, work.workdir, this.limits.planMs, {
      readOnly: true,
      planWorkId: work.id,
      account: { taskId: work.id, category: "scheduler" },
      ...(!work.cwd ? { scratchDir: work.workdir } : {}),
    });
    if (outcome.kind === "limit") {
      if (!outcome.quotaAccountChanged) this.tide.markExhausted(engine, outcome.until);
    }
    if (outcome.kind !== "done") {
      const detail = "text" in outcome && outcome.text ? shorten(outcome.text, 400) : outcome.kind;
      // A scoped write can still execute when the runner only lacks support
      // for a confined pledge. A read-only order would hit the same refusal.
      const canUseLocalPledge = detail === "acp_readonly_unconfined" && Boolean(proposal.order?.scope.length);
      return { answer: null, usage: null, byokError: byokRunError(engine, outcome, "pledge"), failure: canUseLocalPledge ? null : detail };
    }
    return { answer: parsePledge(outcome.text, work.workdir), usage: outcome.usage, byokError: null };
  }

  private reviseInternalPledge(
    pledge: Pledge,
    update: {
      who?: string;
      make?: string;
      minutes?: number;
      deadline?: number;
      touch?: string[];
      given?: string[];
      why: string;
      by: string;
    },
  ): void {
    const { by, deadline, ...fields } = update;
    this.appendRecord("promise.revised", {
      id: pledge.id,
      ...fields,
      ...(deadline !== undefined ? { by: deadline } : {}),
      reviser: by,
    });
    this.notifyPledgeDependents(pledge, `改了：${shorten(update.why, 60)}`);
  }

  private dropInternalPledge(pledge: Pledge, why: string, by: string): void {
    this.appendRecord("promise.dropped", { id: pledge.id, why, reviser: by });
    this.notifyPledgeDependents(pledge, `撤了：${shorten(why, 60)}`);
  }

  private recordPledgeBreach(work: Work, kind: BreachKind, text: string): void {
    if (!work.pledge || work.pledge.status !== "live") return;
    this.appendRecord("promise.breach", { id: work.pledge.id, kind, text });
    if (kind === "late") {
      this.appendRecord("work.change", { workId: work.id, kind: "late", by: "next", text });
    }
    this.notifyPledgeDependents(work.pledge, text);
  }

  private recordLateBreachIfExceeded(work: Work): void {
    const pledge = work.pledge;
    if (!pledge || pledge.status !== "live" || !pledge.minutes) return;
    const latestRevisionAt = pledge.revisions.at(-1)?.at ?? 0;
    const alreadyRecorded = pledge.breaches.some((b) => b.kind === "late" && b.at >= latestRevisionAt);
    const elapsedMs = this.computeOwnerElapsedMs(work);
    if (!alreadyRecorded && elapsedMs > pledge.minutes * 60_000) {
      this.recordPledgeBreach(
        work,
        "late",
        `${whoName(pledge.who)} 承诺 ${pledge.minutes} 分钟，已经用了 ${Math.round(elapsedMs / 60_000)} 分钟还没交回`,
      );
    }
  }

  private notifyPledgeDependents(pledge: Pledge, note: string): void {
    for (const dependent of this.pledges.values()) {
      if (dependent === pledge || dependent.status !== "live" || !dependent.workId) continue;
      if (refs(dependent.given).includes(pledge.id)) {
        this.appendRecord("work.change", {
          workId: dependent.workId,
          kind: "dep",
          by: "next",
          text: `它依赖的 ${pledge.id}（${whoName(pledge.who)}）${note}`,
        });
      }
    }
    if (this.bootstrapped && !this.isStopped) {
      setImmediate(() => this.tick()).unref?.();
    }
  }

  private requireUserPledge(id: string, notOwnedError: string): Pledge | { error: string } {
    const pledge = this.pledges.get(id);
    if (!pledge || pledge.madeBy !== "you") return { error: notOwnedError };
    if (pledge.status !== "live") return { error: "这条承诺已经结束了" };
    return pledge;
  }

  makePledge(input: {
    who: string;
    make: string;
    minutes: number;
    cwd: string;
    touch?: unknown;
    given?: unknown;
  }): { pledge: Pledge; clashes: string[] } | { error: string } {
    const who = String(input.who ?? "").trim().slice(0, 40);
    const make = String(input.make ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    const minutes = Math.round(Number(input.minutes));
    if (!who || !make) return { error: "要写清是谁、要让什么成真" };
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
      return { error: "要写几分钟内（1 到 1440）" };
    }

    const rawCwd = typeof input.cwd === "string" && input.cwd.trim().length > 0 ? input.cwd : "";
    let resolvedCwd = "";
    if (rawCwd) {
      try {
        resolvedCwd = canonicalWorkdir(rawCwd, {
          forbiddenRoots: [this.opts.root],
          allowedRoots: this.opts.allowedRoots,
        });
      } catch (err) {
        return { error: `目录不可用：${(err as Error).message}` };
      }
    }

    const touch = cleanTouch(input.touch, resolvedCwd || undefined);
    const id = `p${this.pledges.size + 1}`;
    const givenSource = Array.isArray(input.given)
      ? input.given
      : typeof input.given === "string" && input.given
        ? input.given.split(/[;；\n]/)
        : [];
    const given = givenSource
      .map((entry) => String(entry).trim().slice(0, 120))
      .filter(Boolean)
      .slice(0, 6);

    const clashes =
      touch?.length && resolvedCwd
        ? this.livePledges()
            .filter(
              (other) =>
                Boolean(other.cwd) &&
                Boolean(other.touch?.length) &&
                workTargetsOverlap(resolvedCwd, touch, other.cwd, other.touch),
            )
            .map((other) => pledgeLine(other, this.clock()))
        : touch?.length && !resolvedCwd
          ? this.livePledges()
              .filter((other) => !other.cwd && Boolean(other.touch?.length) && workTargetsOverlap("/", touch, "/", other.touch))
              .map((other) => pledgeLine(other, this.clock()))
          : [];

    this.appendRecord("promise.made", {
      id,
      who,
      cwd: resolvedCwd,
      make,
      by: this.clock() + minutes * 60_000,
      ...(touch ? { touch } : {}),
      given,
      madeBy: "you",
    });
    this.tick();
    return { pledge: this.pledges.get(id)!, clashes };
  }

  revisePledge(
    id: string,
    input: { minutes?: number; make?: string; touch?: unknown; given?: unknown; why?: string },
  ): { pledge: Pledge } | { error: string } {
    const owned = this.requireUserPledge(id, "只能改自己立的承诺");
    if ("error" in owned) return owned;
    const why = String(input.why ?? "").trim().slice(0, 160);
    if (!why) return { error: "改承诺要写原因" };

    const minutes = input.minutes !== undefined ? Math.round(Number(input.minutes)) : undefined;
    const touch = input.touch !== undefined ? cleanTouch(input.touch, owned.cwd || undefined) : undefined;
    const given =
      input.given !== undefined
        ? (Array.isArray(input.given)
            ? input.given
            : typeof input.given === "string" && input.given
              ? input.given.split(/[;；\n]/)
              : []
          )
            .map((entry) => String(entry).trim().slice(0, 120))
            .filter(Boolean)
            .slice(0, 6)
        : undefined;

    this.reviseInternalPledge(owned, {
      why,
      by: owned.who,
      ...(minutes && minutes > 0 ? { deadline: this.clock() + minutes * 60_000 } : {}),
      ...(input.make ? { make: String(input.make).trim().slice(0, 160) } : {}),
      ...(touch ? { touch } : {}),
      ...(given !== undefined ? { given } : {}),
    });
    return { pledge: owned };
  }

  keepPledge(id: string): { pledge: Pledge } | { error: string } {
    const owned = this.requireUserPledge(id, "只能兑现自己立的承诺");
    if ("error" in owned) return owned;
    this.appendRecord("promise.kept", { id });
    this.notifyPledgeDependents(owned, "兑现了");
    return { pledge: owned };
  }

  dropPledge(id: string, why?: string): { pledge: Pledge } | { error: string } {
    const owned = this.requireUserPledge(id, "只能撤自己立的承诺");
    if ("error" in owned) return owned;
    const dropReason = String(why ?? "").trim().slice(0, 160) || "不做了";
    this.dropInternalPledge(owned, dropReason, owned.who);
    return { pledge: owned };
  }

  private scheduleWakeTimer(work: Work, until: number | null, padMs = 20_000): void {
    const existing = this.wakeTimers.get(work.id);
    if (existing) {
      clearTimeout(existing);
      this.wakeTimers.delete(work.id);
    }
    if (!until || !Number.isFinite(until) || this.isStopped) return;

    const targetAt = until + padMs;
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(1_000, targetAt - this.clock()));
    const handle = setTimeout(() => {
      this.wakeTimers.delete(work.id);
      if (this.isStopped) return;
      if (this.clock() + 1_000 < targetAt) {
        this.scheduleWakeTimer(work, until, padMs);
        return;
      }
      void this.scheduleAdvance(work);
    }, delayMs);
    handle.unref?.();
    this.wakeTimers.set(work.id, handle);
  }

  private executeDispatchedStep(
    work: Work,
    step: Step,
    engine: SchedulerEngineId,
    why: string,
  ): Promise<void> {
    const abort = new AbortController();
    const stepAuxTasks: Promise<void>[] = [];
    const targetDir = work.cwd || work.workdir;
    let gitHelperLingered = false;
    const gitCtx = this.buildGitVerifyContext(abort.signal, targetDir, stepAuxTasks, () => {
      gitHelperLingered = true;
    });

    const slot: DispatchSlot = {
      workId: work.id,
      cwd: targetDir,
      scope: work.order?.scope,
      readOnly: work.direct || step.kind === "review",
      abort,
      done: Promise.resolve(),
    };
    this.activeDispatches.set(step.id, slot);

    let quotaHold: { id: string } | null = null;
    try {
      const preparedHold = this.tide.prepareHold(engine, step.id, step.size);
      this.appendRecord("step.started", {
        workId: work.id,
        stepId: step.id,
        engine,
        why,
        holdId: preparedHold.id,
        hold: { ...preparedHold },
      });
      this.tide.activateHold(preparedHold);
      quotaHold = preparedHold;
    } catch (syncErr) {
      this.activeDispatches.delete(step.id);
      throw syncErr;
    }

    const runPromise = (async () => {
      try {
        const scratchPrefix = path.resolve(this.opts.root, "scratch") + path.sep;
        const useGit = !path.resolve(work.workdir).startsWith(scratchPrefix);
        const engineLabelOf = (st: Step): string => (st.engine ? ENGINE_NAME[st.engine] : "");
        const preRunRestrictedScope = Boolean(step.kind !== "review" && work.order && !work.order.scope.includes("**"));

        const beforeMark: DirMark | null =
          step.kind !== "review" ? await markDir(work.workdir, useGit, gitCtx).catch(() => null) : null;
        await Promise.allSettled(stepAuxTasks.splice(0));
        if (this.isStopped || isWorkCancelled(work) || step.status !== "run") return;
        if (gitHelperLingered) {
          this.markStepFailed(work, step, "Git 辅助进程组未能干净退出（process_group_linger），已隔离工作目录");
          return;
        }
        if (work.direct && !beforeMark?.files) {
          this.markStepFailed(work, step, "direct_workspace_unverified");
          return;
        }
        if (preRunRestrictedScope && beforeMark === null) {
          const msg = "步骤启动前无法建立目录改动基线（批准后放宽工单范围为 ** 继续）";
          this.recordPledgeBreach(work, "scope", `无法建立前置基线：${msg}`);
          this.insertUserGate(work, step.i, {
            reason: "scope",
            outside: ["**"],
            act: "无法核验前置范围基线，要放宽范围继续吗",
            brief: `${msg}？`,
            text: `「${step.act}」${msg}`,
          });
          this.appendRecord("step.retry", { workId: work.id, stepId: step.id, ...(step.holdId ? { holdId: step.holdId } : {}) });
          return;
        }

        const pledgeSummary = work.pledge
          ? `${pledgeLine(work.pledge, this.clock())}${work.pledge.madeBy === "next" ? "（系统按工单代写）" : ""}`
          : undefined;
        const peerPledges =
          this.livePledges()
            .filter((p) => p !== work.pledge)
            .slice(0, 12)
            .map((p) => pledgeLine(p, this.clock()))
            .join("\n") || undefined;

        const prompt = work.direct ? work.text :
          step.kind === "review"
            ? reviewBrief({
                workText: work.text,
                act: step.act,
                brief: step.brief,
                acceptance: step.acceptance,
                workdir: work.workdir,
                order: work.order,
                previous:
                  step.origin === "redo"
                    ? [...work.steps.slice(0, step.i)]
                        .reverse()
                        .find((st) => st.kind === "review" && st.check && !st.check.pass)?.check?.problems
                    : undefined,
                handBacks: work.steps
                  .slice(0, step.i)
                  .filter((st) => st.kind !== "gate" && st.kind !== "review" && st.status === "done" && !st.superseded)
                  .map((st) => ({
                    n: st.i + 1,
                    who: engineLabelOf(st),
                    act: st.act,
                    out: st.out ?? "",
                    report: extractDeliveryNote(st.detail),
                  })),
                changed: [...new Set(work.steps.slice(0, step.i).flatMap((st) => st.changed ?? []))].sort(),
                pledge: work.pledge ? pledgeLine(work.pledge, this.clock()) : undefined,
              })
            : stepBrief({
                kind: step.kind,
                workText: work.text,
                act: step.act,
                brief: step.brief,
                acceptance: step.acceptance,
                workdir: work.workdir,
                order: work.order,
                pledge: pledgeSummary,
                others: peerPledges,
                inputs: step.inputs
                  .map((idx) => work.steps[idx])
                  .filter((st): st is Step => Boolean(st) && st.kind !== "gate")
                  .map((st) => ({
                    n: st.i + 1,
                    who: engineLabelOf(st),
                    act: st.act,
                    out: st.detail ?? st.out ?? "",
                  })),
              });

        const outcome = await this.invokeRunner(engine, prompt, work.workdir, this.limits.stepMs, {
          step, workId: work.id,
          account: { taskId: work.id, category: step.kind === "review" ? "verification" : "execution" },
          ...(!work.cwd ? { scratchDir: work.workdir } : {}),
          ...(work.direct ? { readOnly: true, scope: [] }
            : step.kind === "review" ? { readOnly: true } : work.order ? { scope: work.order.scope } : {}),
        });
        if (this.isStopped || isWorkCancelled(work)) return;

        if (work.direct) {
          const changed = await changedFiles(work.workdir, useGit, beforeMark, gitCtx).catch(() => null);
          await Promise.allSettled(stepAuxTasks);
          if (this.isStopped || isWorkCancelled(work)) return;
          if (gitHelperLingered || !changed || changed.length) {
            const why = gitHelperLingered ? "process_group_linger" : changed ? "direct_workspace_changed" : "direct_workspace_unverified";
            this.recordPledgeBreach(work, "scope", why);
            this.markStepFailed(work, step, why);
          } else if (outcome.kind !== "done") {
            this.failRequiredRun(work, step, engine, outcome);
          } else if (!outcome.text.trim()) {
            this.markStepFailed(work, step, "empty_response");
          } else {
            // A direct answer is opaque, including text that looks like a pledge
            // revision or a hand-back marker. Never parse it as another action.
            this.appendRecord("step.done", {
              workId: work.id, stepId: step.id, holdId: step.holdId,
              out: shorten(outcome.text, 8000), usage: outcome.usage, costUsd: outcome.costUsd,
              ...(outcome.usageBooked ? { unbookedTokens: 0 } : {}),
              changed, verify: { ok: true, facts: ["答案非空，工作目录无改动"] },
            });
          }
          return;
        }

        if (outcome.kind === "blocked") {
          if (work.strictOwner && step.kind !== "review") {
            this.failRequiredRun(work, step, engine, outcome);
            return;
          }
          this.appendRecord("step.retry", { workId: work.id, stepId: step.id, holdId: step.holdId });
          return;
        }

        if (outcome.kind === "done" && step.kind === "review") {
          let combinedText = outcome.text;
          let combinedUsage = outcome.usage;
          let usageBooked = outcome.usageBooked === true;
          let unbookedUsage = usageBooked ? null : outcome.usage;
          const stripNatureLine = (raw: string): string =>
            step.followup ? raw.replace(/^.*性质\s*[:：].*$/gm, "") : raw;
          let parsedVerdict = parseVerdict(stripNatureLine(combinedText));

          if (!parsedVerdict && this.withinBudget(work)) {
            const retryOutcome = await this.invokeRunner(
              engine,
              verdictRetryPrompt(combinedText),
              work.workdir,
              this.limits.stepMs,
              { readOnly: true, step, account: { taskId: work.id, category: "verification" }, ...(!work.cwd ? { scratchDir: work.workdir } : {}) },
            );
            if (this.isStopped || isWorkCancelled(work)) return;
            if (retryOutcome.kind === "blocked") {
              this.appendRecord("step.retry", { workId: work.id, stepId: step.id, holdId: step.holdId });
              return;
            }
            const credentialError = byokRunError(engine, retryOutcome, "step");
            if (credentialError) {
              this.markStepFailed(work, step, credentialError.message, credentialError);
              return;
            }
            if (retryOutcome.kind === "done") {
              combinedUsage = mergeUsage(combinedUsage, retryOutcome.usage);
              if (retryOutcome.usageBooked) usageBooked = true;
              else unbookedUsage = mergeUsage(unbookedUsage, retryOutcome.usage);
              parsedVerdict = parseVerdict(stripNatureLine(retryOutcome.text));
              if (parsedVerdict) combinedText = `${retryOutcome.text}\n\n${combinedText}`;
            }
          }
          if (this.isStopped || isWorkCancelled(work)) return;

          const followupNature = step.followup
            ? (combinedText.match(/性质\s*[:：]\s*(返工|新要求)/)?.[1] as "返工" | "新要求" | undefined)
            : undefined;

          // Persist follow-on gates / redo steps BEFORE step.done so crash recovery never skips them
          if (!parsedVerdict) {
            this.insertUserGate(work, step.i + 1, {
              reason: "bad_check",
              act: "检查没给结论，你来定",
              brief: `${ENGINE_NAME[engine]} 问了两次都没给出结论。`,
              text: `${ENGINE_NAME[engine]} 问了两次都没给出结论`,
            });
          } else if (!parsedVerdict.pass) {
            const reviewedTarget = step.inputs
              .map((idx) => work.steps[idx])
              .filter((st): st is Step => Boolean(st) && st.kind !== "gate" && st.kind !== "review")
              .at(-1);
            this.scheduleRedoOrGate(work, step, reviewedTarget, parsedVerdict.problems, "check");
            this.recordPledgeBreach(
              work,
              "check",
              `${ENGINE_NAME[engine]} 检查没通过：${shorten(parsedVerdict.problems.join("；") || "没说具体问题", 120)}`,
            );
          }

          this.appendRecord("step.done", {
            workId: work.id,
            stepId: step.id,
            out: handBack(combinedText),
            detail: combinedText.slice(0, 6000),
            usage: combinedUsage,
            ...(usageBooked ? { unbookedTokens: tokens(unbookedUsage) } : {}),
            costUsd: outcome.costUsd,
            ...(step.holdId ? { holdId: step.holdId } : {}),
            ...(parsedVerdict ? { check: parsedVerdict } : {}),
            ...(followupNature ? { nature: followupNature } : {}),
          });

          if (followupNature === "返工") {
            if (work.pledge?.status === "live") {
              this.appendRecord("promise.breach", {
                id: work.pledge.id,
                kind: "you",
                text: `你说：${shorten(work.followups?.at(-1)?.text ?? "", 80)}`,
              });
            }
            this.appendRecord("work.verdict", { id: work.id, verdict: "edit" });
          }
        } else if (outcome.kind === "done") {
          const summaryOut = handBack(outcome.text);
          const detectedDiff = beforeMark
            ? await changedFiles(work.workdir, useGit, beforeMark, gitCtx).catch(() => null)
            : null;
          if (this.isStopped || isWorkCancelled(work)) return;

          const attributedChanged = detectedDiff;

          const verification = await verifyStep({
            kind: step.kind,
            workdir: work.workdir,
            useGit,
            before: beforeMark,
            brief: step.brief,
            acceptance: step.acceptance,
            out: summaryOut,
            redo: step.origin === "redo",
            scope: work.order?.scope,
            ctx: gitCtx,
          }).catch(() => null);

          await Promise.allSettled(stepAuxTasks);
          if (this.isStopped || isWorkCancelled(work)) return;
          if (gitHelperLingered) {
            this.markStepFailed(work, step, "Git 辅助进程组未能干净退出（process_group_linger），已隔离工作目录");
            return;
          }

          const hasRestrictedScope = Boolean(work.order && !work.order.scope.includes("**"));
          let escapedOutside: string[] = [];
          let outsideDisplay = "";
          if (hasRestrictedScope && attributedChanged === null) {
            escapedOutside = ["**"];
            outsideDisplay = "无法完整核验改动文件列表（批准后放宽为 **）";
          } else if (work.order && attributedChanged) {
            const rawOutside = attributedChanged.filter((file) => !inScope(file, work.order!.scope));
            if (rawOutside.length > 100 || work.order.scope.length + rawOutside.length > 180) {
              escapedOutside = ["**"];
              outsideDisplay = `共 ${rawOutside.length} 个范围外文件（批准后放宽为 **）`;
            } else if (rawOutside.length > 0) {
              escapedOutside = rawOutside.map(escapeScopeLiteral);
              outsideDisplay = shorten(rawOutside.join("、"), 160);
            }
          }

          if (!outcome.text.trim() && !escapedOutside.length) {
            this.markStepFailed(work, step, "empty_response");
            return;
          }

          // Persist redo / scope gate BEFORE step.done so crash between writes can never bypass approval
          if (verification?.ok === false) {
            if (PERMISSION_DENIED_RE.test(summaryOut) && work.owner === engine && !work.cant?.includes(engine)) {
              this.appendRecord("work.cant", { id: work.id, engine, why: shorten(summaryOut, 80) });
            }
            this.scheduleRedoOrGate(work, step, step, verification.problems, "verify", outcome.text.slice(0, 6000));
          }
          if (escapedOutside.length > 0) {
            this.recordPledgeBreach(work, "scope", `动了承诺之外的文件：${outsideDisplay}`);
            this.insertUserGate(work, step.i + 1, {
              reason: "scope",
              outside: escapedOutside,
              act: "改动超出了工单范围，要扩大范围吗",
              brief: `改动超出了工单范围：${outsideDisplay}，要扩大范围吗？`,
              text: `「${step.act}」改了工单范围外的文件：${outsideDisplay}`,
            });
          }

          this.appendRecord("step.done", {
            workId: work.id,
            stepId: step.id,
            out: summaryOut,
            detail: outcome.text.slice(0, 6000),
            usage: outcome.usage,
            ...(outcome.usageBooked ? { unbookedTokens: 0 } : {}),
            costUsd: outcome.costUsd,
            ...(step.holdId ? { holdId: step.holdId } : {}),
            ...(verification ? { verify: { ok: verification.ok, facts: verification.facts } } : {}),
            ...(attributedChanged ? { changed: attributedChanged.slice(0, 200) } : {}),
          });

          const revision = parseRevision(outcome.text);
          if (revision && work.pledge?.status === "live") {
            const currentMin = work.pledge.minutes ?? 0;
            this.reviseInternalPledge(work.pledge, {
              ...(revision.minutes
                ? { minutes: revision.minutes > currentMin ? revision.minutes : currentMin + revision.minutes }
                : {}),
              why: revision.why,
              by: engine,
            });
            this.appendRecord("work.change", { workId: work.id, kind: "pledge", by: engine, text: revision.why });
          }
          this.recordLateBreachIfExceeded(work);
        } else {
          if (outcome.kind === "error" && outcome.text.includes("process_group_linger")) {
            this.markStepFailed(work, step, "子进程组未能干净退出（process_group_linger），已隔离工作目录");
            return;
          }

          if (step.kind !== "review" && beforeMark && work.order && !work.order.scope.includes("**")) {
            const abortedDiff = await changedFiles(work.workdir, useGit, beforeMark, gitCtx).catch(() => null);
            await Promise.allSettled(stepAuxTasks);
            if (this.isStopped || isWorkCancelled(work)) return;
            if (gitHelperLingered) {
              this.markStepFailed(work, step, "Git 辅助进程组未能干净退出（process_group_linger），已隔离工作目录");
              return;
            }
            const ownScope = work.order.scope;
            const attributedAborted = abortedDiff;
            const rawAbortedOutside = attributedAborted ? attributedAborted.filter((f) => !inScope(f, ownScope)) : [];
            if (attributedAborted === null || rawAbortedOutside.length > 0) {
              const rawAbortedSuffix =
                outcome.kind === "error" && outcome.text.startsWith("scope_violation:")
                  ? outcome.text.slice("scope_violation:".length)
                  : "";
              const reportedViolated =
                rawAbortedSuffix !== "" &&
                rawAbortedSuffix.trim() !== "" &&
                rawAbortedSuffix.trim() !== "unknown_target"
                  ? rawAbortedSuffix
                  : "";
              const forceWildcard =
                attributedAborted === null ||
                reportedViolated === "**" ||
                rawAbortedOutside.length > 100 ||
                ownScope.length + rawAbortedOutside.length + (reportedViolated ? 1 : 0) > 180;
              let mergedOutside: string[];
              let mergedDisplay: string;
              if (forceWildcard) {
                mergedOutside = ["**"];
                mergedDisplay = attributedAborted === null
                  ? "步骤中止后无法完整核验工作区改动（批准后放宽为 **）"
                  : `共 ${rawAbortedOutside.length} 个范围外文件（批准后放宽为 **）`;
              } else {
                const escapedSet = new Set(rawAbortedOutside.map(escapeScopeLiteral));
                if (reportedViolated) {
                  escapedSet.add(escapeScopeLiteral(reportedViolated.replace(/\\([\\*?[\]])/g, "$1")));
                }
                mergedOutside = [...escapedSet];
                mergedDisplay = shorten(rawAbortedOutside.join("、"), 160);
              }
              this.recordPledgeBreach(work, "scope", `动了承诺之外的文件：${mergedDisplay}`);
              this.insertUserGate(work, step.i, {
                reason: "scope",
                outside: mergedOutside,
                act: "改动超出了工单范围，要扩大范围吗",
                brief: `步骤未正常完成前已检测到范围外改动：${mergedDisplay}，要扩大范围后重试吗？`,
                text: `「${step.act}」留下范围外改动：${mergedDisplay}`,
              });
              this.appendRecord("step.retry", { workId: work.id, stepId: step.id, ...(step.holdId ? { holdId: step.holdId } : {}) });
              return;
            }
          }

          if (work.strictOwner && step.kind !== "review" &&
              !(outcome.kind === "error" && outcome.text.startsWith("scope_violation:"))) {
            this.failRequiredRun(work, step, engine, outcome);
            return;
          }
          const credentialError = byokRunError(engine, outcome, "step");
          if (credentialError) {
            this.markStepFailed(work, step, credentialError.message, credentialError);
            return;
          }
          if (outcome.kind === "timeout") {
            this.appendRecord("work.change", {
              workId: work.id,
              kind: "timeout",
              by: "next",
              text: `${ENGINE_NAME[engine]} 做「${step.act}」超时停掉了`,
            });
            if (step.avoid?.length) {
              this.markStepFailed(work, step, `「${step.act}」换人后又超时了，先停下，可以重试`);
              return;
            }
            this.appendRecord("step.timeout", { workId: work.id, stepId: step.id, engine, ...(step.holdId ? { holdId: step.holdId } : {}) });
          } else if (outcome.kind === "flaky" && (step.flaky ?? 0) < 2) {
            const retryAt = this.clock() + FLAKY_BACKOFF_MS;
            this.appendRecord("step.flaky", {
              workId: work.id,
              stepId: step.id,
              engine,
              until: retryAt,
              why: `网络断了一下，稍后让 ${ENGINE_NAME[engine]} 再试`,
              ...(step.holdId ? { holdId: step.holdId } : {}),
            });
            this.scheduleWakeTimer(work, retryAt, 0);
            return;
          } else if (outcome.kind === "down") {
            this.recordEngineDown(engine, outcome.text);
            this.appendRecord("work.change", {
              workId: work.id,
              kind: "down",
              by: "next",
              text: `${ENGINE_NAME[engine]} 现在用不了（${this.down[engine]!.why}），「${step.act}」换人做`,
            });
            this.appendRecord("step.retry", { workId: work.id, stepId: step.id, ...(step.holdId ? { holdId: step.holdId } : {}) });
          } else if (outcome.kind === "limit") {
            if (!outcome.quotaAccountChanged) this.tide.markExhausted(engine, outcome.until);
            this.appendRecord("work.change", {
              workId: work.id,
              kind: "limit",
              by: "next",
              text: `${ENGINE_NAME[engine]} 做「${step.act}」时额度用完了（${outcome.text}），重新分配`,
            });
            this.appendRecord("step.retry", { workId: work.id, stepId: step.id, ...(step.holdId ? { holdId: step.holdId } : {}) });
          } else if (outcome.kind === "error" && outcome.text.includes("process_group_linger")) {
            this.markStepFailed(work, step, "子进程组未能干净退出（process_group_linger），已隔离工作目录");
            return;
          } else if (
            outcome.kind === "error" &&
            outcome.text.startsWith("scope_violation:") &&
            outcome.text.slice("scope_violation:".length).trim() !== "" &&
            outcome.text.slice("scope_violation:".length).trim() !== "unknown_target"
          ) {
            const rawViolated = outcome.text.slice("scope_violation:".length);
            const isExecWildcard = rawViolated === "**" || (work.order?.scope.length ?? 0) + 1 > 180;
            const unescapedLiteral = rawViolated.replace(/\\([\\*?[\]])/g, "$1");
            const escapedPath = isExecWildcard ? "**" : escapeScopeLiteral(unescapedLiteral);
            const displayTarget = rawViolated === "**" ? "**（不受限命令）" : unescapedLiteral;
            this.recordPledgeBreach(work, "scope", `动了承诺之外的文件：${displayTarget}`);
            this.insertUserGate(work, step.i, {
              reason: "scope",
              outside: [escapedPath],
              act: "改动超出了工单范围，要扩大范围吗",
              brief:
                rawViolated === "**"
                  ? "步骤运行中请求执行不受路径限制的命令（Bash），已拦截。要放宽工单范围为 ** 后继续吗？"
                  : isExecWildcard
                    ? `步骤运行中试图修改范围外文件：${unescapedLiteral}，累计范围项超过上限，要放宽为 ** 后继续吗？`
                    : `步骤运行中试图修改范围外文件：${unescapedLiteral}，已拦截。要扩大范围后继续吗？`,
              text: `「${step.act}」试图改范围外文件：${displayTarget}`,
            });
            this.appendRecord("step.retry", { workId: work.id, stepId: step.id, ...(step.holdId ? { holdId: step.holdId } : {}) });
          } else if (!step.avoid?.length && !(work.strictOwner && step.kind !== "review")) {
            const errMsg = "text" in outcome ? outcome.text : "出错了";
            this.appendRecord("work.change", {
              workId: work.id,
              kind: "reassign",
              by: "next",
              text: `${ENGINE_NAME[engine]} 做「${step.act}」出错了（${errMsg.slice(0, 80)}），换人再做一次`,
            });
            this.appendRecord("step.avoid", { workId: work.id, stepId: step.id, engine, ...(step.holdId ? { holdId: step.holdId } : {}) });
          } else {
            this.markStepFailed(work, step, "text" in outcome ? outcome.text : "出错了");
            return;
          }
        }
      } finally {
        await Promise.allSettled(stepAuxTasks);
        if (quotaHold) {
          try {
            this.tide.endHold(quotaHold.id);
          } catch {
            // Preserve WIP slot release even if ledger disk write fails
          }
        }
        this.activeDispatches.delete(step.id);
        if (!this.isStopped) {
          void this.scheduleAdvance(work);
          this.tick();
        }
      }
    })();

    slot.done = runPromise;
    return runPromise;
  }

  private toDrafts(work: Work): StepDraft[] {
    return work.steps.map((st) => ({
      ...st,
      inIds: (Array.isArray(st.inputs) ? st.inputs : [])
        .map((idx) => work.steps[idx]?.id)
        .filter((id): id is string => Boolean(id)),
    }));
  }

  private reindexDrafts(draftList: StepDraft[]): Step[] {
    const indexById = new Map(draftList.map((item, idx) => [item.id, idx]));
    return draftList.map((draft, idx) => {
      const { inIds, live: _live, ...fields } = draft;
      return {
        ...fields,
        i: idx,
        inputs: inIds
          .map((id) => indexById.get(id))
          .filter((mapped): mapped is number => mapped !== undefined),
      };
    });
  }

  private insertBudgetGate(work: Work, index: number): void {
    const used = work.used ?? 0, current = work.budget ?? this.limits.budget;
    this.insertUserGate(work, index, {
      reason: "budget",
      act: used >= MAX_TOKEN_COUNT ? "已到预算上限，不能继续" : "预算用完了，要不要继续",
      brief: `已用 ${used} token，预算 ${current}。`,
      text: `用了 ${fmtTokens(used)} token，到了预算 ${fmtTokens(current)}`,
    });
  }

  private insertUserGate(
    work: Work,
    insertAt: number,
    spec: { reason: AskReason; act: string; brief: string; text: string; outside?: string[]; dep?: string },
  ): void {
    const existing = this.toDrafts(work);
    const gateDraft: StepDraft = {
      id: `${work.id}s${this.allocateStepNumber(work)}`,
      i: insertAt,
      act: spec.act,
      kind: "gate",
      size: "S",
      brief: spec.brief,
      inputs: [],
      inIds: [],
      acceptance: "",
      status: "wait",
      origin: "next",
      reason: spec.reason,
      ...(spec.outside ? { outside: spec.outside } : {}),
      ...(spec.dep ? { dep: spec.dep } : {}),
    };
    const merged = [...existing.slice(0, insertAt), gateDraft, ...existing.slice(insertAt)];
    this.appendRecord("work.steps", {
      workId: work.id,
      why: spec.reason,
      steps: this.reindexDrafts(merged),
    });
    const changeKind: ChangeKind =
      spec.reason === "budget"
        ? "budget"
        : spec.reason === "scope"
          ? "scope"
          : spec.reason === "dep"
            ? "dep"
            : "ask";
    this.appendRecord("work.change", { workId: work.id, kind: changeKind, by: "next", text: spec.text });
  }

  private scheduleRedoOrGate(
    work: Work,
    anchorStep: Step,
    targetStep: Step | undefined,
    problems: string[],
    source: "check" | "verify",
    latestOutput?: string,
  ): void {
    const sourceName = source === "check" ? "检查" : "程序核对";
    const problemItems = problems.length > 0 ? problems : ["没说具体问题"];
    const bulletText = problemItems.map((p) => `- ${p}`).join("\n");
    const nextRound = targetStep?.origin === "redo" ? (targetStep.round ?? 1) + 1 : 1;

    if (!targetStep || nextRound > this.limits.maxRedo) {
      const summaryWhy = !targetStep
        ? `${sourceName}没通过`
        : `「${targetStep.act}」改了 ${this.limits.maxRedo} 轮，${sourceName}还是没通过`;
      this.insertUserGate(work, anchorStep.i + 1, {
        reason: targetStep ? "redo_limit" : "bad_check",
        act: `${sourceName}没过，要不要按现状收下`,
        brief: `${summaryWhy}。\n${bulletText}`,
        text: summaryWhy,
      });
      return;
    }

    const drafts = this.toDrafts(work);
    let seqNum = this.allocateStepNumber(work);
    const priorOutput = (latestOutput ?? targetStep.detail ?? targetStep.out ?? "").slice(0, 3000);
    const redoDraft: StepDraft = {
      id: `${work.id}s${seqNum++}`,
      i: 0,
      act: `按检查意见改（第 ${nextRound} 轮）`,
      kind: targetStep.kind,
      size: targetStep.size,
      brief: `原来这一步：${targetStep.act}\n上一次交回：${priorOutput}\n\n${sourceName}发现的问题：\n${bulletText}`,
      inputs: [],
      inIds: drafts[targetStep.i]?.inIds ?? [],
      acceptance: `${targetStep.acceptance || "按要求完成"}；问题已改好`,
      status: "wait",
      origin: "redo",
      round: nextRound,
      ...(targetStep.engine ? { proposed: targetStep.engine } : {}),
    };
    const inserted: StepDraft[] =
      source === "check"
        ? [
            redoDraft,
            {
              id: `${work.id}s${seqNum++}`,
              i: 0,
              act: `再查一遍（第 ${nextRound} 轮）`,
              kind: "review",
              size: anchorStep.size,
              brief: `${anchorStep.brief.slice(0, 2000)}\n\n上一轮问题：\n${bulletText}`,
              inputs: [],
              inIds: [redoDraft.id],
              acceptance: anchorStep.acceptance,
              status: "wait",
              origin: "redo",
              round: nextRound,
            },
          ]
        : [redoDraft];

    const tail = drafts.slice(anchorStep.i + 1).map((item) =>
      item.status === "wait" || item.status === "queued"
        ? { ...item, inIds: item.inIds.map((depId) => (depId === targetStep.id ? redoDraft.id : depId)) }
        : item,
    );

    this.appendRecord("work.steps", {
      workId: work.id,
      why: "redo",
      steps: this.reindexDrafts([...drafts.slice(0, anchorStep.i + 1), ...inserted, ...tail]),
    });
    this.appendRecord("work.change", {
      workId: work.id,
      kind: "redo",
      by: "next",
      text: `${shorten(problemItems.join("；"), 80)}（「${targetStep.act}」第 ${nextRound} 轮）`,
    });
  }

  private isPatternWithinScope(pattern: string, activeScope: readonly string[]): boolean {
    if (!pattern) return false;
    if (activeScope.includes("**") || activeScope.includes(pattern)) return true;
    const strippedEscapes = pattern.replace(/\\([\\*?[\]])/g, "x");
    if (/[*?[\]]/.test(strippedEscapes)) {
      return false;
    }
    const unescaped = pattern.replace(/\\([\\*?[\]])/g, "$1").replace(/^\.\/+/, "");
    if (!unescaped || unescaped.startsWith("/") || unescaped.split("/").includes("..")) {
      return false;
    }
    return inScope(unescaped, [...activeScope]);
  }

  private failRequiredRun(work: Work, step: Step, engine: SchedulerEngineId, outcome: RunOutcome): void {
    if (outcome.kind === "limit" && !outcome.quotaAccountChanged) this.tide.markExhausted(engine, outcome.until);
    // A refusal of one permission mode is not evidence that the entire engine is down.
    if (!work.direct && outcome.kind === "down" && !outcome.text.includes("acp_readonly_unconfined")) this.recordEngineDown(engine, outcome.text);
    const billing = byokRunError(engine, outcome, "step");
    const detail = "text" in outcome && outcome.text.trim() ? shorten(outcome.text, 400) : outcome.kind;
    this.markStepFailed(work, step, billing?.message ?? ENGINE_NAME[engine] + ": " + detail, billing ?? undefined);
  }

  private markStepFailed(work: Work, step: Step, errorText: string, billingPause?: BillingPause): void {
    const dropHold = step.status === "run" && billingPause && preLaunchBillingErrors.has(billingPause.code);
    this.appendRecord("step.failed", {
      workId: work.id,
      stepId: step.id,
      error: errorText,
      ...(billingPause ? { billingPause } : {}),
      ...(dropHold ? { dropHold: true } : {}),
      ...(step.holdId ? { holdId: step.holdId } : {}),
    });
    if (step.holdId) this.tide.endHold(step.holdId);
    if (this.bootstrapped) this.tick();
  }
}

export { SchedulerKernel as Kernel, fmtDuration };
