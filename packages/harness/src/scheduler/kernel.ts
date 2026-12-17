import { assertDispatchAdmission } from "../dispatch.js";
import {
  computePortableUsage1x8x, assertPlanIntegrity, rerouteUnsentStep, canonicalJsonStringify, sha256Hex, attachApprovalGrantAndResume, buildBridgeAdmissionPrecondition, plannerReceipt, scopesConflict,
  type CompletedStep, type ExecutionPlanV2, type ApprovalGrant, type PlanningPortableTokenReceipt as PortableTokenReceipt, type ReworkTicketV2,
} from "../portable/contracts-v2.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  BYOK_ENGINES, byokProviderLabel, isByokEngine, NATIVE_BILLING_ROUTE, sameBillingRoute, type BillingRoute, type BillingRoutes,
} from "../byok.js";
import { summarizeAgentFacts } from "../portable/agent-facts.js";
import { allocate, fmtDuration, TIGHT, type Trust } from "./allocate.js";
import type { Ledger, LedgerEvent } from "./ledger.js";
import {
  handBack, planFromHost, proposalFromPlan, type HostPlanningRequest,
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
  artifactHashes, readArtifactText, fileRequirements, criterionFiles, patternTarget, matchesTarget, conflictingCreation, hasBeforeFile, actionProblem,
  canonicalWorkdir,
  changedFiles,
  dirsShareHierarchy,
  escapeScopeLiteral,
  inScope,
  markDir,
  sameCanonicalDir,
  verifyAnswer,
  verifyStep,
  workspaceLockRoot,
  workTargetsOverlap,
  type DirMark,
  type GitVerifyContext,
} from "./verify.js";

/** Agents that can run commands inside a workspace sandbox during a step limited to named files. */
export const SANDBOXED_COMMAND_ENGINES: readonly SchedulerEngineId[] = ["codex"];
export const READONLY_CONFINED_ENGINES: readonly SchedulerEngineId[] = ["cc", "codex", "cursor", "grok", "pi"];

export type StepStatus = "wait" | "queued" | "run" | "done" | "failed" | "you";
export type StepOrigin = "plan" | "gate" | "redo" | "replan" | "next";
export type AskReason = "accept" | "redo_limit" | "budget" | "bad_check" | "timeout" | "scope" | "dep";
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
  model?: string;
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
  matterId?: string;
  matterRevision?: number;
  planId?: string;
  acceptanceDigest?: string;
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
  executionPlan?: ExecutionPlanV2;
  report?: { reportId: string; originSessionKey: string; matterId: string; matterRevision: number; text: string };
  plannerReceipts?: PortableTokenReceipt[];
  pendingOperations?: { operationId: string; dispatchId: string }[];
  reworkTicket?: ReworkTicketV2;
  structured?: boolean;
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
  used?: number | null;
  knownUsedTokens?: number;
  usageIncomplete?: boolean;
  plannerUsageIncomplete?: boolean;
  executionUsageIncomplete?: boolean;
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
  /** Caller explicitly locked this work to one owner; never silently fall back to another agent. */
  lockedOwner?: SchedulerEngineId;
  /** Optional explicit model identifier for owner planning, pledge, and execution. */
  model?: string;
  /** Optional explicit model identifier for the read-only review step; enables same-agent cross-model review when distinct from `model`. */
  reviewModel?: string;
  reviewPlanFirst?: boolean;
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

function fullDeliveryText(text: string): string {
  if (Buffer.byteLength(text) > 4 * 1024 * 1024) throw Error("delivery_too_large");
  return text;
}

function charge(work: Work, amount: number, incomplete = false) {
  work.knownUsedTokens = clampCounter((work.knownUsedTokens ?? work.used ?? 0) + amount);
  if (incomplete) work.usageIncomplete = true;
  // Legacy runners expose a running subtotal internally. Public snapshots always separate incomplete totals.
  work.used = work.usageIncomplete && (work.structured || work.used === null) ? null : work.knownUsedTokens;
}

type ReportAck = { written: boolean; actualMessageCountForReportId: number };
export type SchedulerKernelOptions = {
  planning?: (work: Work) => HostPlanningRequest | undefined;
  followUpRequest?: (work: Work, text: string) => HostPlanningRequest | undefined;
  verifyIssued?: (work: Work, grant: ApprovalGrant) => boolean;
  verifyExternal?: (binding: { operationId: string; dispatchId: string; nativeSessionId: string; nativeTurnId: string; action: string }) =>
    { operationId: string; dispatchId: string; nativeSessionId: string; nativeTurnId: string; actionReceiptId: string; delivered: true } | null;
  verifyDelivery?: (criteria: readonly string[], output: string, workdir: string) => boolean | null;
  readReport?: (report: NonNullable<Work["report"]>) => Promise<ReportAck>;
  originSessionKey?: string;
  requireOrigin?: boolean;
  requireReportSink?: boolean;
  beforeReconcile?: (kernel: SchedulerKernel) => void;
  reportOnce?: (report: NonNullable<Work["report"]>) => ReportAck | Promise<ReportAck>;
  deferredSend?: boolean;
  occupied?: () => readonly SchedulerEngineId[];
  budgetGeneration?: (work: Work) => number;
  root: string;
  run: StepRunner;
  billingRoutes?: () => BillingRoutes;
  inUse?: () => SchedulerEngineId[];
  now?: () => number;
  limits?: Partial<Limits>;
  readOnlyEngines?: readonly SchedulerEngineId[];
  /** Agents that can run commands inside a sandbox during a step limited to named files. */
  commandEngines?: readonly SchedulerEngineId[];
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
const MAX_TOKEN_COUNT = 1_000_000_000;
/** Agents with no file-reading tool of their own: they read through shell commands inside their read-only sandbox. */
const READS_BY_COMMAND: ReadonlySet<SchedulerEngineId> = new Set(["codex"]);
const PLANNER_DEFAULT_MODELS: Partial<Record<SchedulerEngineId, string>> = { cc: "sonnet" };
const MODEL_ID_RE = /^[a-zA-Z0-9@][a-zA-Z0-9._:/@+~-]{0,191}$/;
function normalizeModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!MODEL_ID_RE.test(trimmed)) throw new Error("invalid_model_id");
  return trimmed;
}
function parseStoredModelId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed && MODEL_ID_RE.test(trimmed) ? trimmed : undefined;
}
const PERMISSION_DENIED_RE =
  /没有?(?:授权|权限)|没拿到(?:授权|权限)|不能联网|无法联网|没法联网|permission|not (?:allowed|permitted)|no access to (?:the )?(?:web|internet)/i;

type RunOutcome = (StepRunEvent & { usageBooked?: true; quotaAccountChanged?: true }) | { kind: "timeout"; usage?: Usage | null };

type BillingPause = {
  engine: SchedulerEngineId;
  phase: "plan" | "pledge" | "step";
  code: string;
};
type BillingResume = { engine: SchedulerEngineId; route?: BillingRoute };
type PlanningDraft = {
  planner: SchedulerEngineId;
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
  dispatchId?: string; operationId?: string; stepId?: string; countInWork?: true; billing?: BillingRoute;
};
type StepDraft = Step & { inIds: string[] };
type DispatchSlot = {
  dispatchId?: string;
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

/** A planned check of what was already there (the user's own changes), not of anything this work produced:
 * the problems it finds are what was asked for, not a reason to redo or stop. */
function reviewsWhatWasThere(work: Pick<Work, "steps">, step: Step): boolean {
  // The independent check the scheduler adds itself has origin "next": it still judges and can stop the work.
  return step.origin === "plan" && !step.inputs.some((idx) => {
    const input = work.steps[idx];
    return Boolean(input) && input!.kind !== "gate" && input!.kind !== "review";
  });
}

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
  private planHandles = new Map<string, StepRunHandle | null>();
  private readonly retainedEvidence = new Map<string, CompletedStep>();
  private evidenceKey(step: { planId: string; participantId: string }) {
    return JSON.stringify([step.planId, step.participantId]);
  }

  private readonly planDigests = new Map<string, string>();
  private readonly latestMatter = new Map<string, { workId: string; revision: number }>();
  private readonly reportWrites = new Set<string>();
  private readonly reviewRechecks = new Set<string>();
  private readonly reports = new Set<string>();
  private readonly pledgeOrigins = new Map<string, string>();
  private readonly origins = new Map<string, { key: string; account?: string | null }>();

  ownsPledge(id: string, origin: unknown): boolean {
    const work = this.pledges.get(id)?.workId;
    if (work) return (!this.opts.planning || this.origins.has(work)) && this.ownsWork(work, origin);
    const owner = this.pledgeOrigins.get(id);
    return owner ? owner === origin : !this.opts.planning;
  }

  workOrigin(id: string) {
    return this.origins.get(id)?.key;
  }

  private sameOrigin(id: string, other: string) {
    const a = this.origins.get(id), b = this.origins.get(other);
    return !a && !b ? !this.opts.planning : !!a && !!b && a.key === b.key && a.account === b.account;
  }

  ownsWork(id: string, origin: unknown): boolean {
    const caller = this.origins.get(id);
    return caller ? caller.key === origin : !this.works.get(id)?.structured;
  }

  private readonly createdArtifacts = new Map<string, Map<string, string>>();
  private readonly matterBaselines = new Map<string, Map<string, boolean>>();
  private readonly startedOperations = new Map<string, string>();
  private readonly failedRoutes = new Map<string, Set<SchedulerEngineId>>();
  private readonly evidence = new Map<string, string>();
  private activeDispatches = new Map<string, DispatchSlot>();
  private activePlans = new Map<string, Promise<void>>();
  private planningDrafts = new Map<string, PlanningDraft>();
  private billingRetries = new Map<string, { engine: SchedulerEngineId; stepId?: string }>();
  private auxTasks = new Map<Promise<void>, () => void>();
  private pendingRunReceipts = new Map<string, RunReceipt & { nativeSessionId: string }>();
  private readonly incompleteCharges = new Map<string, { taskId: string; tokens: number }>();
  private chargedRunReceipts = new Set<string>();
  private lingeringDirs = new Set<string>();
  private lingerError: Error | null = null;
  private readonly cancelReports = new Map<string, () => void>();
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
  private commandPool: readonly SchedulerEngineId[];

  constructor(
    private ledger: Ledger,
    private tide: Tide,
    private opts: SchedulerKernelOptions,
  ) {
    this.runner = opts.run;
    this.queryInUse = opts.inUse ?? (() => []);
    this.clock = opts.now ?? Date.now;
    this.limits = { ...LIMITS, ...opts.limits };
    this.readOnlyPool = opts.readOnlyEngines ?? READONLY_CONFINED_ENGINES;
    this.commandPool = opts.commandEngines ?? SANDBOXED_COMMAND_ENGINES;

    for (const entry of ledger.all()) {
      try {
        this.applyEvent(entry);
      } catch {
        // Ignore unrecoverable historical payload
      }
    }

    opts.beforeReconcile?.(this);
    this.reconcileSends();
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
      if (work.executionPlan && work.status !== "done" && !isWorkCancelled(work) && work.steps.every(s => s.status === "done")
          && ledger.all().some(e => e.type === "report.pending" && e.workId === work.id && e.matterRevision === work.executionPlan!.matterRevision)) {
        work.status = "waiting_you";
        work.error = "report_pending";
        queueMicrotask(() => { void this.recheckReport(work.id).catch(() => false); });
      }
      if (work.status === "planning") {
        this.appendRecord("work.plan_failed", { id: work.id, error: "调度器重启时规划中断，可以重试" });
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
    if (this.isStopped && !["work.planner_receipt", "budget.receipt", "operation.audit", "operation.finished"].includes(type)) {
      return { seq: 0, at: this.clock(), type, ...payload } as LedgerEvent;
    }
    const saved = this.ledger.append(type, payload, this.clock());
    this.applyEvent(saved);
    if (type === "operation.sending") queueMicrotask(() => this.notifySubscribers());
    else this.notifySubscribers();
    return saved;
  }

  reconcilePendingSend(workId: string, dispatchId: string) {
    const work = this.works.get(workId);
    if (!work) return;
    if (work.pendingOperations?.some(p => p.dispatchId === dispatchId) ||
        this.ledger.all().some(e => e.type === "operation.finished" && e.dispatchId === dispatchId))
      this.reconcileSends(dispatchId);
  }

  private reconcileSends(onlyDispatch?: string) {
    const records = this.ledger.all();
    for (const sent of records) {
      if (onlyDispatch && sent.dispatchId !== onlyDispatch) continue;
      if (sent.type !== "operation.sending" || typeof sent.dispatchId !== "string" || typeof sent.operationId !== "string") continue;
      const { operationId, dispatchId } = sent;
      const work = this.works.get(String(sent.workId));
      if (!work || this.startedOperations.get(operationId) !== dispatchId) continue;
      const matches = (e: LedgerEvent) => e.taskId === work.id && e.stepId === sent.stepId &&
        (!e.operationId || e.operationId === operationId) &&
        (e.dispatchId === dispatchId || (!e.dispatchId && e.seq > sent.seq));
      const booked = records.filter(e => e.type === "budget.receipt" && matches(e)).at(-1);
      if (booked && !booked.recoveredUnknown && !booked.usageIncomplete && typeof booked.tokens === "number") continue;
      const bridge = records.filter(e => e.type === "send.settling" && (e.receipt as PortableTokenReceipt)?.receiptId === dispatchId + "-receipt").at(-1)?.receipt as PortableTokenReceipt | undefined;
      const correction = records.find(e => e.type === "budget.receipt_resolved" && e.dispatchId === dispatchId)?.receipt as PortableTokenReceipt | undefined;
      const settled = correction ?? records.filter(e => e.type === "local.budget").reverse().map(e => e.event as PortableTokenReceipt & { type: string })
        .find(e => e.type === "budget.receipt" && e.operationId === operationId && e.taskId === work.id &&
          (e.receiptId === dispatchId + "-receipt" || records.some(r => r.type === "local.budget" &&
            (r.event as Record<string, unknown>)?.dispatchId === dispatchId && (r.event as Record<string, unknown>).reservationId === e.reservationId)))
        ?? (bridge && records.some(e => e.type === "send.settled" && e.receiptId === bridge.receiptId) ? bridge : undefined);
      const pending = records.find(e => e.type === "budget.run_started" && matches(e));
      const known = settled && settled.operationId === operationId && settled.taskId === work.id &&
        settled.stepId === sent.stepId && settled.engine === sent.engine ? settled : undefined;
      let valid = false;
      try {
        valid = !!known?.rawUsage && !known.usageIncomplete && known.engine !== "deterministic_rule" &&
          computePortableUsage1x8x(known.engine, known.rawUsage).budget1x === known.tokens;
      } catch { /* Keep unverifiable usage pending. */ }
      if (!valid) {
        if (!work.pendingOperations?.some(p => p.dispatchId === dispatchId))
          (work.pendingOperations ??= []).push({ operationId, dispatchId });
        charge(work, 0, true);
        work.used = null;
        if (booked) continue;
      }
      this.appendRecord("budget.receipt", { taskId: work.id, stepId: sent.stepId, category: known?.category ?? "execution",
        receiptId: (booked ? undefined : pending?.receiptId) ?? dispatchId + (valid ? "-replay" : "-unresolved"), engine: sent.engine, operationId, dispatchId, countInWork: true,
        tokens: valid ? known!.tokens : null, ...(!valid && { recoveredUnknown: true }),
        ...((!valid || known?.usageIncomplete) && { usageIncomplete: true }) });
    }
  }

  private accountPlan(work: Work, receipts: readonly PortableTokenReceipt[], booked = false) {
    for (const receipt of receipts) {
      if (work.plannerReceipts?.some(p => p.receiptId === receipt.receiptId)) continue;
      (work.plannerReceipts ??= []).push(receipt);
      const incomplete = receipt.tokens === null || !!receipt.usageIncomplete;
      if (incomplete) work.plannerUsageIncomplete = true;
      charge(work, booked ? 0 : receipt.tokens ?? 0, incomplete);
      if (work.usageIncomplete && (work.structured || !booked)) work.used = null;
    }
  }

  private applyEvent(ev: LedgerEvent): void {
    const data = ev as Record<string, any>;
    const work = this.works.get(data.workId ?? data.id);
    const step = work?.steps.find((item) => item.id === data.stepId);
    const pledge = this.pledges.get(data.id);

    switch (ev.type) {
      case "budget.run_started": {
        const { receiptId, taskId, category, engine, stepId, countInWork, nativeSessionId, billing, dispatchId, operationId } = data;
        this.pendingRunReceipts.set(receiptId, { receiptId, taskId, category, engine, stepId, countInWork, nativeSessionId, billing, dispatchId, operationId });
        break;
      }
      case "budget.receipt": {
        this.pendingRunReceipts.delete(data.receiptId);
        // Recompute pending usage on replay so a subsequent bridge settlement can resolve it.
        if (data.recoveredUnknown) break;
        if ((data.countInWork === true || this.works.get(data.taskId)?.structured) && typeof data.receiptId === "string" && !this.chargedRunReceipts.has(data.receiptId)) {
          const task = this.works.get(data.taskId);
          if (task) {
            this.chargedRunReceipts.add(data.receiptId);
            const incomplete = data.tokens === null || data.usageIncomplete === true;
            if (data.dispatchId && incomplete && data.operationId) {
              if (!task.pendingOperations?.some(p => p.dispatchId === data.dispatchId))
                (task.pendingOperations ??= []).push({ dispatchId: data.dispatchId, operationId: data.operationId });
            } else if (incomplete && data.category !== "scheduler") task.executionUsageIncomplete = true;
            if (data.dispatchId && !incomplete && task.pendingOperations) {
              task.pendingOperations = task.pendingOperations.filter(p => p.dispatchId !== data.dispatchId);
              if (!task.pendingOperations.length) {
                delete task.pendingOperations;
                if (!task.plannerUsageIncomplete && !task.executionUsageIncomplete) delete task.usageIncomplete;
              }
            }
            const prior = data.dispatchId && this.incompleteCharges.get(data.dispatchId);
            if (prior && prior.taskId === task.id) task.knownUsedTokens = Math.max(0, (task.knownUsedTokens ?? 0) - prior.tokens);
            if (data.dispatchId && incomplete) this.incompleteCharges.set(data.dispatchId, { taskId: task.id, tokens: clampCounter(data.tokens) });
            else if (data.dispatchId) this.incompleteCharges.delete(data.dispatchId);
            charge(task, clampCounter(data.tokens), incomplete);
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
          const initialBudget =
            typeof data.budget === "number" && Number.isFinite(data.budget) ? data.budget : this.limits.budget;
          if (typeof data.originSessionKey === "string") this.origins.set(data.id, { key: data.originSessionKey });
          this.works.set(data.id, {
            id: data.id,
            text: data.text,
            cwd: typeof data.cwd === "string" ? data.cwd : "",
            workdir: data.workdir,
            title: data.text.slice(0, 18),
            status: "planning",
            createdAt: ev.at,
            prefer: preferList,
            ...(data.structured ? { structured: true } : {}),
            go: false,
            steps: [],
            changes: [],
            used: 0,
            budget: initialBudget,
            ...(data.billing ? { billing: structuredClone(data.billing) } : {}),
            ...(typeof data.replaces === "string" && data.replaces ? { replaces: data.replaces } : {}),
            ...(data.reviewPlanFirst === true ? { reviewPlanFirst: true } : {}),
            ...(typeof data.decidedBy === "string" && data.decidedBy ? { decidedBy: data.decidedBy } : {}),
            ...(typeof data.lockedOwner === "string" && isSchedulerEngine(data.lockedOwner) ? { lockedOwner: data.lockedOwner } : {}),
            ...(parseStoredModelId(data.model) ? { model: parseStoredModelId(data.model) } : {}),
            ...(parseStoredModelId(data.reviewModel) ? { reviewModel: parseStoredModelId(data.reviewModel) } : {}),
          });
        }
        break;
      }
      case "work.planner_receipt":
        if (work) this.accountPlan(work, [data.receipt], data.usageBooked === true);
        break;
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
          const owner = data.ownerOriginSessionKey ?? data.originSessionKey;
          if (owner) this.pledgeOrigins.set(createdPledge.id, owner);
          this.pledges.set(createdPledge.id, createdPledge);
          const ownerWork = data.workId ? this.works.get(data.workId) : undefined;
          if (ownerWork) {
            ownerWork.pledge = createdPledge;
            if (data.usageBooked !== true) charge(ownerWork, tokens(data.usage));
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
        if (work) this.cancelReports.get(work.id)?.();
        if (work && Array.isArray(data.steps)) {
          work.title = String(data.title ?? work.title);
          work.steps = sanitizeStepArray(data.steps);
          work.status = "planned";
          if (data.executionPlan) {
            const plan: ExecutionPlanV2 = data.executionPlan;
            for (const [key, proof] of data.retainedEvidence ?? []) this.retainedEvidence.set(key, proof);
            if (data.originSessionKey) this.origins.set(work.id, { key: data.originSessionKey, account: data.accountScope });
            const prior = this.latestMatter.get(plan.matterId);
            if (prior && prior.workId !== work.id) {
              const older = this.works.get(prior.workId);
              if (older && older.status !== "done" && older.status !== "cancelled")
                this.applyEvent({ ...ev, type: "work.cancelled", id: older.id });
            }
            this.latestMatter.set(plan.matterId, { workId: work.id, revision: plan.matterRevision });
            this.planDigests.set(work.id, data.planDigest);
            work.report = undefined;
            work.error = plan.clarificationQuestions?.join("\n");
            if (typeof data.intentText === "string") work.text = data.intentText;
            work.executionPlan = data.executionPlan;
            this.accountPlan(work, plan.plannerReceipts);
            work.reworkTicket = data.ticket;
            work.go = false;
            switch (data.executionPlan.topology) {
              case "awaiting_user_confirmation":
              case "clarify_needed": work.status = "waiting_you"; break;
              case "cancelled_by_revision": work.status = "cancelled"; break;
              case "blocked_no_planner":
              case "blocked_max_redo":
                work.status = "failed";
                work.error = JSON.stringify(data.executionPlan.blockedDetail ?? data.executionPlan.topology);
            }
          }
          work.promising = undefined;
          work.billingPause = undefined;
          this.planningDrafts.delete(work.id);
          this.billingRetries.delete(work.id);
          if (data.plannerReceipts) this.accountPlan(work, data.plannerReceipts, data.usageBooked);
          if (!data.executionPlan && !data.plannerReceipts && data.usageBooked !== true && data.usage) charge(work, tokens(data.usage));
          if (data.order) work.order = structuredClone(data.order);
          if (work.planner) work.planner.usage = data.usage ?? null;
        }
        break;
      }
      case "work.plan_failed": {
        if (work) {
          this.accountPlan(work, data.plannerReceipts ?? [], data.usageBooked);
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
          work.status = work.steps.some(s => s.status === "run") ? "running" : "queued";
        }
        break;
      }
      case "operation.created_files": {
        const artifacts = this.createdArtifacts.get(data.matterId) ?? new Map<string, string>();
        for (const [file, digest] of data.files) artifacts.set(file, digest);
        this.createdArtifacts.set(data.matterId, artifacts);
        break;
      }
      case "operation.baseline": {
        const baseline = this.matterBaselines.get(data.matterId) ?? new Map<string, boolean>();
        for (const [name, present] of Object.entries(data.files)) {
          if (typeof present === "boolean" && !baseline.has(name)) baseline.set(name, present);
        }
        this.matterBaselines.set(data.matterId, baseline);
        break;
      }
      case "operation.route_failed": {
        const failed = this.failedRoutes.get(data.operationId) ?? new Set<SchedulerEngineId>();
        failed.add(data.engine);
        this.failedRoutes.set(data.operationId, failed);
        break;
      }
      case "operation.rerouted": {
        if (!work || work.executionPlan?.planId !== data.plan.planId) break;
        const plan: ExecutionPlanV2 = data.plan;
        const active = plan.steps.filter(s => s.requiredForAcceptance);
        work.steps.forEach((row, i) => {
          if (row.id !== active[i].stepId) {
            row.id = active[i].stepId;
            row.proposed = active[i].pinnedEngine;
            row.engine = undefined;
          }
        });
        work.executionPlan = plan;
        work.owner = active[0]?.pinnedEngine;
        this.planDigests.set(work.id, data.planDigest);
        break;
      }
      case "operation.sending":
        this.startedOperations.set(data.operationId, data.dispatchId);
        break;
      case "operation.not_sent":
        if (this.startedOperations.get(data.operationId) === data.dispatchId) this.startedOperations.delete(data.operationId);
        break;
      case "step.started": {
        if (step && work) {
          step.status = "run";
          if (this.billingRetries.get(work.id)?.stepId === step.id) this.billingRetries.delete(work.id);
          step.engine = data.engine;
          step.model = parseStoredModelId(data.model);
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
        if (step && data.evidence) this.evidence.set(step.id, canonicalJsonStringify(data.evidence));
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
          charge(work, unbooked);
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
      case "local.budget": {
        if (data.event?.type === "budget.resumed_approved") {
          const owner = this.works.get(data.event.taskId);
          if (owner) owner.budget = data.event.newMaxTokens;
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
          if (typeof data.budget === "number" && Number.isFinite(data.budget)) {
            work.budget = clampCounter(data.budget);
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
          step.status = "wait";
          step.error = undefined;
          work.status = "running";
          work.error = undefined;
          this.applyBillingResume(work, ev.at, data.resumeBilling, step);
        }
        break;
      }
      case "review.waiting":
      case "report.waiting":
        if (work && work.executionPlan?.planId === data.planId) {
          work.status = "waiting_you";
          work.error = data.error ?? "report_pending";
        }
        break;
      case "report.confirmed":
        if (data.written && data.actualMessageCountForReportId === 1) this.reports.add(data.reportId);
        break;
      case "work.done": {
        if (work) {
          work.status = "done";
          if (data.report) {
            work.error = undefined;
            work.report = data.report;
            this.reports.add(data.report.reportId);
          }
        }
        break;
      }
      case "work.cancelled": {
        if (work) this.cancelReports.get(work.id)?.();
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
      works: orderedWorks.map(work => work.usageIncomplete ? { ...work, used: null } : work),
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
      ...(work.model ? { model: work.model } : {}),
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
    if (this.isStopped || !work || work.executionPlan || work.status === "cancelled" || work.owner === to) return null;
    this.appendRecord("work.override", {
      id,
      when: work.status === "done" ? "after" : work.status === "running" ? "during" : "before",
      from: work.owner ?? null,
      to,
    });
    this.appendRecord("work.change", {
      workId: id,
      kind: "owner",
      by: "you",
      text: `你把这件事从 ${work.owner ? ENGINE_NAME[work.owner] : "还没定的人"} 换给了 ${ENGINE_NAME[to]}`,
    });
    if (work.status !== "done") this.cancel(id);
    return this.create(work.text, work.cwd || undefined, [to], {
      replaces: id,
      reviewPlanFirst: work.reviewPlanFirst,
      ...(work.lockedOwner ? { lockedOwner: to } : {}),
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
    for (const cancel of this.cancelReports.values()) cancel();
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
      ...[...this.planHandles.values()].filter((h): h is StepRunHandle => Boolean(h)).map((h) => h.done),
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
    prefer: SchedulerEngineId[] = this.picked,
    options: {
      originSessionKey?: string;
      request?: { id: string; digest: string };
      budget?: number;
      replaces?: string;
      decidedBy?: string;
      reviewPlanFirst?: boolean;
      lockedOwner?: SchedulerEngineId;
      model?: string;
      reviewModel?: string;
    } = {},
  ): Promise<Work> {
    if (this.isStopped) throw new Error("scheduler_stopped");
    const explicitOrigin = options.originSessionKey ?? this.opts.originSessionKey;
    if (this.opts.requireOrigin && !explicitOrigin?.trim()) throw Error("origin_session_required");
    if (this.opts.originSessionKey && explicitOrigin !== this.opts.originSessionKey) throw Error("origin_mismatch");
    const originSessionKey = explicitOrigin;
    if (originSessionKey !== undefined && (typeof originSessionKey !== "string" || !originSessionKey.trim() || originSessionKey.length > 200))
      throw Error("invalid_origin");
    if (options.request) {
      const previous = this.ledger.all().find(e => e.type === "work.created" && e.requestId === options.request!.id &&
        (explicitOrigin ? e.originSessionKey === explicitOrigin : !e.callerOrigin));
      if (previous) {
        const replay = this.works.get(String(previous.id));
        if (!replay || previous.requestDigest !== options.request.digest) throw Error("request_replay_mismatch");
        return replay;
      }
    }
    if ((this.opts.requireReportSink || (this.opts.planning && explicitOrigin)) && !this.opts.reportOnce) throw Error("origin_report_sink_unavailable");
    if (this.countActiveWorks() >= MAX_ACTIVE_WORKS) throw new Error("too_many_active_works");

    const lockedOwner = options.lockedOwner;
    if (lockedOwner !== undefined && !isSchedulerEngine(lockedOwner)) throw new Error("invalid_owner");
    const model = normalizeModelId(options.model);
    const reviewModel = normalizeModelId(options.reviewModel);
    const effectivePrefer = lockedOwner
      ? (prefer.includes(lockedOwner) ? prefer : [lockedOwner, ...prefer])
      : prefer;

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
      ...(originSessionKey ? { originSessionKey, callerOrigin: !!explicitOrigin } : {}),
      id: workId,
      ...(this.opts.planning ? { structured: true } : {}),
      ...(options.request && { requestId: options.request.id, requestDigest: options.request.digest }),
      text,
      cwd: resolvedCwd,
      workdir,
      prefer: effectivePrefer,
      budget: options.budget ?? this.limits.budget,
      ...(this.opts.billingRoutes ? { billing: this.currentBillingRoutes() } : {}),
      ...(options.replaces ? { replaces: options.replaces } : {}),
      ...(options.reviewPlanFirst ? { reviewPlanFirst: true } : {}),
      ...(options.decidedBy ? { decidedBy: options.decidedBy.slice(0, 40) } : {}),
      ...(lockedOwner ? { lockedOwner } : {}),
      ...(model ? { model } : {}),
      ...(reviewModel ? { reviewModel } : {}),
    });
    const created = this.works.get(workId)!;
    void this.launchPlanTask(created);
    return created;
  }

  approve(workId: string, stepId: string, expectedAcceptanceDigest?: string): boolean {
    const work = this.works.get(workId);
    const gate = work?.steps.find((item) => item.id === stepId);
    if (!work || this.isStopped || isWorkCancelled(work) || work.status !== "waiting_you" || !gate || gate.status !== "you") {
      return false;
    }

    if (gate.reason === "accept" && (!work.executionPlan || !gate.acceptanceDigest ||
        gate.acceptanceDigest !== expectedAcceptanceDigest || gate.planId !== work.executionPlan.planId ||
        gate.matterId !== work.executionPlan.matterId || gate.matterRevision !== work.executionPlan.matterRevision ||
        this.acceptanceDigest(work, work.executionPlan, gate.brief) !== expectedAcceptanceDigest)) return false;
    const expandedBudget =
      gate.reason === "budget"
        ? clampCounter(Math.max((work.budget ?? this.limits.budget) * 1.5, (work.knownUsedTokens ?? work.used ?? 0) + (work.budget ?? this.limits.budget) * 0.5))
        : undefined;
    const scopeAdd = gate.reason === "scope" && gate.outside?.length ? [...gate.outside] : undefined;

    // Persist gate closure + budget/scope expansion atomically in a single record
    // so a crash after this write can NEVER leave the gate open to double-apply!
    this.appendRecord("gate.approved", {
      workId,
      stepId,
      ...(gate.reason === "accept" && { acceptanceDigest: gate.acceptanceDigest, matterRevision: gate.matterRevision, planId: gate.planId, matterId: gate.matterId }),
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
    const canRetry = next !== undefined && (next.type === "native" || !next.missing);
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

  canRetryBudget(workId: string): boolean {
    const work = this.works.get(workId);
    const failed = work?.steps.find(s => !s.superseded && s.status === "failed" && s.error?.includes("budget_exceeded"));
    const frozen = work?.executionPlan?.steps.find(s => s.stepId === failed?.id && s.requiredForAcceptance);
    return !!work && !!frozen && work.status === "failed" && !work.billingPause && !this.isStopped &&
      this.isCurrent(work) && !this.startedOperations.has(frozen.operationId) && this.countActiveWorks() < MAX_ACTIVE_WORKS;
  }

  retry(workId: string, stepId?: string, billingConfirmation?: string): boolean {
    const work = this.works.get(workId);
    if (!work || this.isStopped || isWorkCancelled(work) || work.status === "done") return false;
    if (!ACTIVE_STATUSES.has(work.status) && this.countActiveWorks() >= MAX_ACTIVE_WORKS) return false;

    const failedStep = stepId !== undefined
      ? work.steps.find((item) => item.id === stepId && item.status === "failed" && !item.superseded)
      : work.steps.find((item) => item.status === "failed" && !item.superseded);
    const replan = work.steps.length === 0 && stepId === undefined;
    if (work.executionPlan) {
      const frozen = work.executionPlan.steps.find(s => s.stepId === failedStep?.id);
      if (!frozen || this.startedOperations.has(frozen.operationId) || !this.isCurrent(work)) return false;
    }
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

  reviewChallenge(workId: string) {
    const work = this.works.get(workId);
    const plan = work?.executionPlan;
    if (!work || work.error !== "review_pending" || work.status !== "waiting_you" || !plan || !this.isCurrent(work)) return;
    for (const step of plan.steps.filter(s => s.requiredForAcceptance && s.role === "reviewer")) {
      const dispatchId = this.startedOperations.get(step.operationId);
      const event = this.ledger.all().find(e => e.type === "operation.verified" && e.dispatchId === dispatchId);
      if (!event?.pendingReview || !Array.isArray(event.checks)) continue;
      const proof = sha256Hex(canonicalJsonStringify(event.checks));
      if (this.ledger.all().some(e => (e.type === "review.validated" || e.type === "review.attested") &&
          e.dispatchId === dispatchId && e.proof === proof && e.workId === workId)) continue;
      const brief = canonicalJsonStringify({ workId, planId: plan.planId, matterRevision: plan.matterRevision,
        stepId: step.stepId, dispatchId, reviewer: step.pinnedEngine, delivery: this.deliverable(work, plan), checks: event.checks });
      return { stepId: step.stepId, dispatchId, proof, brief, planId: plan.planId, matterRevision: plan.matterRevision };
    }
  }

  async attestReview(workId: string, expected: NonNullable<ReturnType<SchedulerKernel["reviewChallenge"]>>) {
    const challenge = this.reviewChallenge(workId);
    if (!challenge || challenge.brief !== expected.brief || this.isStopped) return false;
    const work = this.works.get(workId)!;
    const { brief, planId, ...identity } = challenge;
    if (this.reviewRechecks.has(planId)) return false;
    this.reviewRechecks.add(planId);
    try {
      this.verifyBeforeDone(work, work.executionPlan!, true);
      if (this.reviewChallenge(workId)?.brief !== brief) return false;
      this.appendRecord("review.attested", { ...identity, planId, workId, digest: sha256Hex(brief) });
      await this.completePlan(work);
      return true;
    } finally { this.reviewRechecks.delete(planId); }
  }

  async recheckReview(workId: string, stepId: string): Promise<boolean> {
    const work = this.works.get(workId);
    if (work?.executionPlan && work.error === "review_pending" && !this.isStopped && this.isCurrent(work) &&
        work.executionPlan.steps.some(s => s.requiredForAcceptance && s.role === "reviewer" && s.stepId === stepId)) {
      const { planId } = work.executionPlan;
      if (this.reviewRechecks.has(planId)) return false;
      this.reviewRechecks.add(planId);
      try {
        await this.completePlan(work);
        return work.executionPlan?.planId === planId && work.error !== "review_pending";
      } finally { this.reviewRechecks.delete(planId); }
    }
    if (!work || this.isBlockedFromAdvancing(work)) return false;
    const current = () => work.steps.find(step => step.status === "wait" || step.status === "queued");
    const review = current();
    if (review?.id !== stepId || review.kind !== "review" || review.status !== "queued") return false;

    await Promise.all(this.readOnlyPool.map(engine => this.tide.refresh(engine, true)));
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
    for (const [stepId, slot] of this.activeDispatches.entries()) {
      if (slot.workId === id) {
        slot.abort.abort();
        this.stepHandles.get(stepId)?.stop();
      }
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
    if (work.executionPlan) this.releasePledges(work);
    if (work.pledge?.status === "live") {
      this.dropInternalPledge(work.pledge, "这件事取消了", "you");
    }
    this.tick();
  }

  followUp(id: string, text: string, requestRef?: { id: string; digest: string }): boolean {
    const work = this.works.get(id);
    if (this.isStopped || !work || (!ACTIVE_STATUSES.has(work.status) &&
        this.countActiveWorks() >= MAX_ACTIVE_WORKS && !(work.executionPlan && /^(取消|停止|cancel|stop)[。.!！]?$/i.test(text.trim())))) return false;
    const message = work?.executionPlan && text.trim() ? text : text.trim().slice(0, 2000);
    if (work?.executionPlan && message) {
      const request = this.opts.followUpRequest?.(work, message);
      if (!request) return false;
      this.revisePlan(id, request, requestRef);
      return true;
    }
    if (!work || work.status !== "done" || !message || work.steps.length + 2 > MAX_WORK_STEPS) {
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

    const askOwnerPledge = Boolean(work.pledge && work.owner && work.pledge.status === "live" && this.withinBudget(work));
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

  prefsFor(work: Work): Prefs {
    if (work.prefer.length === 0) return this.prefs;
    return {
      order: [
        ...this.prefs.order.filter((id) => work.prefer.includes(id)),
        ...this.prefs.order.filter((id) => !work.prefer.includes(id)),
      ],
      off: this.prefs.off.filter((id) => !work.prefer.includes(id)),
    };
  }

  private recordEngineDown(engine: SchedulerEngineId, errorText: string): void {
    const reason = /ECONNREFUSED/.test(errorText)
      ? "连不上它用的模型服务"
      : /CREDENTIAL|API key/i.test(errorText)
        ? "没有配置模型密钥"
        : /log ?in|sign ?in|signed in|unauthori/i.test(errorText)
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
    if (work.executionPlan) {
      const ctx = this.opts.planning?.(work)?.context;
      return !!ctx && !ctx.budget.readonlyView(ctx.taskId).halted;
    }
    return (work.knownUsedTokens ?? work.used ?? 0) < (work.budget ?? this.limits.budget);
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
    const contract = work?.executionPlan?.steps.find(s => s.stepId === options.step?.id);
    const admissionPrecondition = contract && work && buildBridgeAdmissionPrecondition(contract, work.executionPlan,
      this.opts.planning?.(work)?.context.hostAuth.defaultComputerId ?? undefined);
    if (work?.executionPlan) {
      try {
        const host = this.opts.planning?.(work);
        if (!this.isCurrent(work) || !host || !contract || !admissionPrecondition || contract.pinnedEngine !== engine
          || host.intent.accountScope !== host.context.hostAuth.accountScope
          || host.intent.pinnedSessionId || !host.context.hostAuth.defaultComputerId
          || !host.context.hostAuth.authorizedComputerIds.includes(host.context.hostAuth.defaultComputerId)
          || (host.intent.pinnedComputerId && host.intent.pinnedComputerId !== host.context.hostAuth.defaultComputerId)
          || !host.context.engineCapabilities.deliverableEngines.includes(engine)
          || (host.context.currentMatter && host.context.currentMatter.currentRevision > contract.matterRevision)
          || host.context.activePledges.some(p => !contract.readOnly && (p.expiresAt === null || p.expiresAt > this.clock())
            && scopesConflict(p.lockedPaths, contract.touchScope))) throw Error("stale_or_conflicting_step");
        const view = host.context.budget.readonlyView(host.context.taskId);
        if (view.halted || view.usedTokens >= view.maxTokens || view.usedTokens >= (view.budgetGeneration > 1 ? view.maxTokens : work.executionPlan.stopConditions.maxBudgetTokens))
          throw Error("budget_exceeded");
        this.checkPledge(work, contract.stepId);
        assertPlanIntegrity(work.executionPlan, host.context.hostAuth);
        assertDispatchAdmission(admissionPrecondition, host.context.hostAuth, this.clock(), !this.queryInUse().includes(engine));
      } catch (error) { return Promise.resolve({ kind: "error", text: String(error) }); }
    }
    const dispatchId = randomUUID();
    if (receipt && contract) Object.assign(receipt, { dispatchId, operationId: contract.operationId });
    const dispatchAbort = new AbortController();
    const slot = options.step && this.activeDispatches.get(options.step.id);
    const planAtLaunch = work?.executionPlan;
    if (slot) slot.dispatchId = dispatchId;
    const assertLive = () => {
      if (!work || !slot || slot.abort.signal.aborted || dispatchAbort.signal.aborted || this.isStopped ||
          options.step?.status !== "run" || this.activeDispatches.get(options.step.id)?.dispatchId !== dispatchId ||
          work.executionPlan !== planAtLaunch || !this.isCurrent(work, planAtLaunch)) throw Error("send_forbidden_expired");
    };
    let sent = false;
    const beforeSend = contract && work ? () => {
      assertLive();
      if (this.startedOperations.has(contract.operationId)) throw Error("send_forbidden");
      this.checkPledge(work, contract.stepId);
      const live = this.opts.planning?.(work)?.context;
      if (!live || this.prefs.off.includes(engine) || !accountStillCurrent() || (live.currentMatter && live.currentMatter.currentRevision > contract.matterRevision)
          || !live.engineCapabilities.deliverableEngines.includes(engine)
          || live.activePledges.some(p => !contract.readOnly && (p.expiresAt === null || p.expiresAt > this.clock())
            && scopesConflict(p.lockedPaths, contract.touchScope))) throw Error("stale_send");
      assertDispatchAdmission(admissionPrecondition!, live.hostAuth, this.clock(), true);
      assertLive();
      this.appendRecord("operation.sending", { accountScope: live.hostAuth.accountScope, computerId: live.hostAuth.defaultComputerId, workId: work.id, operationId: contract.operationId, stepId: contract.stepId, dispatchId, engine, promptDigest: sha256Hex(prompt) });
      sent = true;
    } : undefined;
    let handle: StepRunHandle;
    try {
      if (!this.opts.deferredSend) beforeSend?.();
      handle = this.runner(
        {
          ...(admissionPrecondition ? { admissionPrecondition, beforeSend, dispatchId,
            onLaunchFailure: () => {
              if (!sent || !contract) return;
              sent = false;
              this.appendRecord("operation.not_sent", { operationId: contract.operationId, dispatchId });
            } } : {}),
          engine,
          prompt,
          cwd,
          ...(options.step && options.workId ? { execution: { workId: options.workId, stepId: options.step.id } } : {}),
          ...(options.model ? { model: options.model } : {}),
          ...(billing ? { billing } : {}),
          ...(options.readOnly ? { readOnly: true } : {}),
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
    } catch (error) {
      dispatchAbort.abort();
      if (contract) this.appendRecord(sent ? "operation.uncertain" : "operation.not_sent", { operationId: contract.operationId, dispatchId });
      return Promise.resolve({ kind: "error", text: String(error) });
    }

    if (options.step) {
      const runner = handle;
      handle = { done: runner.done, stop() { dispatchAbort.abort(); runner.stop(); } };
      this.stepHandles.set(options.step.id, handle);
    }
    if (options.planWorkId) this.planHandles.set(options.planWorkId, handle);

    let didTimeout = false;
    const deadlineTimer = setTimeout(() => {
      didTimeout = true;
      dispatchAbort.abort();
      handle.stop();
    }, timeoutMs);
    deadlineTimer.unref?.();

    return handle.done
      .then(
        (result): RunOutcome => {
          dispatchAbort.abort();
          clearTimeout(deadlineTimer);
          const pending = receipt && this.pendingRunReceipts.get(receipt.receiptId);
          let usageBooked = false;
          if (receipt && (sent || result.kind === "done" || ("usage" in result && result.usage) || ("usageIncomplete" in result && result.usageIncomplete) || (tracksUsage && (pending || "nativeSessionId" in result)))) {
            const usage = "usage" in result || "nativeSessionId" in result || "usageIncomplete" in result ? result : {};
            this.recordRunReceipt(pending ?? receipt, usage);
            usageBooked = receipt.countInWork === true;
          }
          if (result.kind === "error" && result.text.includes("process_group_linger")) {
            this.lingerError = new Error(result.text);
            this.lingeringDirs.add(cwd);
            return result;
          }
          if (didTimeout && !byokRunError(engine, result, "step")) return { ...result, kind: "timeout" };
          if (result.kind === "limit" && !accountStillCurrent()) {
            return { ...result, quotaAccountChanged: true };
          }
          return result.kind === "done" && usageBooked ? { ...result, usageBooked: true } : result;
        },
        (err): RunOutcome => {
          dispatchAbort.abort();
          clearTimeout(deadlineTimer);
          const pending = receipt && this.pendingRunReceipts.get(receipt.receiptId);
          if (pending || (sent && receipt)) this.recordRunReceipt(pending ?? receipt!, { usageIncomplete: true });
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
        if (options.planWorkId && this.planHandles.get(options.planWorkId) === handle) {
          this.planHandles.set(options.planWorkId, null);
        }
      });
  }

  /**
   * Book each run with its native session and known usage. For engines that read a session journal,
   * apply the charge even if the run ended before delivering a result.
   */
  private recordRunReceipt(run: RunReceipt & { nativeSessionId?: string }, result: RunUsage): void {
    const { nativeSessionId: startedSession, ...receipt } = run;
    const session = startedSession ?? result.nativeSessionId;
    const nativeSessionId = typeof session === "string" && session ? session : undefined;
    const structured = !!this.works.get(run.taskId)?.executionPlan;
    if (!structured && !result.usage && !nativeSessionId && !result.usageIncomplete) return;
    const u = result.usage;
    const tracksUsage = tracksSessionUsage(run.engine);
    const usageIncomplete = result.usageIncomplete || ((structured || tracksUsage) && !u);
    const data = {
      ...receipt,
      tokens: !u && usageIncomplete && this.works.get(run.taskId)?.executionPlan ? null : tokens(u),
      ...(u ? { usage: { input: clampCounter(u.input), cacheRead: clampCounter(u.cacheRead), cacheWrite: clampCounter(u.cacheWrite), output: clampCounter(u.output) } } : {}),
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(usageIncomplete ? { usageIncomplete: true } : {}),
    };
    if (this.isStopped) {
      // Graceful shutdown still waits for usage from in-flight runs.
      this.applyEvent(this.ledger.append("budget.receipt", data, this.clock()));
    } else {
      this.appendRecord("budget.receipt", data);
    }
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

  private allowsCrossModelSameEngineReview(work: Work): boolean {
    return Boolean(
      work.owner &&
      work.model &&
      work.reviewModel &&
      work.reviewModel !== work.model &&
      this.readOnlyPool.includes(work.owner),
    );
  }

  private isCurrent(work: Work, plan = work.executionPlan): boolean {
    if (isWorkCancelled(work) || plan !== work.executionPlan) return false;
    if (!plan) return true;
    const current = this.latestMatter.get(plan.matterId);
    const proposal = proposalFromPlan(plan);
    const active = plan.steps.filter(s => !s.cancelledInRevision);
    const steps = work.steps.at(-1)?.reason === "accept" && work.steps.at(-1)?.kind === "gate" ? work.steps.slice(0,-1) : work.steps;
    if (steps.length !== active.length || canonicalJsonStringify(work.order) !== canonicalJsonStringify(proposal.order)
        || steps.some(({ id, i, act, brief, acceptance, kind, size, inputs }, index) =>
          id !== active[index].stepId || i !== index || active[index].workspaceDir !== work.workdir
          || canonicalJsonStringify({ act, brief, acceptance, kind, size, inputs }) !== canonicalJsonStringify(proposal.steps[index]))) return false;
    return current?.workId === work.id && current.revision === plan.matterRevision
      && this.planDigests.get(work.id) === sha256Hex(canonicalJsonStringify([plan, work.text]));
  }

  private releasePledges(work: Work, kept = false): void {
    for (const pledge of this.pledges.values()) {
      if (pledge.workId !== work.id || pledge.status !== "live") continue;
      this.appendRecord(kept ? "promise.kept" : "promise.dropped", { id: pledge.id, why: "revision" });
      this.notifyPledgeDependents(pledge, kept ? "兑现了" : "已释放");
    }
  }

  private checkPledge(work: Work, id: string): void {
    const step = work.executionPlan?.steps.find(s => s.stepId === id);
    if (!step?.requiresPledge) return;
    const own = this.pledges.get("pledge-" + id);
    if (!own || !this.isLive(own) || own.workId !== work.id || own.who !== step.pinnedEngine
        || own.cwd !== work.workdir || canonicalJsonStringify(own.touch) !== canonicalJsonStringify(step.touchScope)
        || this.livePledges().some(p => p.workId !== work.id && p.cwd === work.workdir && p.touch && scopesConflict(p.touch, step.touchScope)))
      throw Error("invalid_or_conflicting_pledge");
  }

  private executionEvidence(work: Work, step: Step, out: string, detail: string) {
    const frozen = work.executionPlan!.steps.find(s => s.stepId === step.id)!;
    const dispatchId = this.startedOperations.get(frozen.operationId);
    if (!dispatchId || frozen.pinnedEngine !== step.engine) throw Error("missing_dispatch");
    const inputs = step.inputs.map(i => {
      const source = work.steps[i];
      const record = this.evidence.get(source.id);
      if (!record || source.status !== "done") throw Error("missing_input_evidence");
      return { stepId: source.id, receiptDigest: sha256Hex(record) };
    });
    const execution = this.ledger.all().find(e => e.type === "operation.finished" && e.dispatchId === dispatchId
      && e.operationId === frozen.operationId && e.outcome === "done");
    if (!execution || execution.engine !== step.engine || !execution.computerId ||
        [execution.nativeTurnId, execution.nativeSessionId, execution.deliveryId].some(v => typeof v !== "string" || !v.trim()))
      throw Error("missing_delivery_evidence");
    if (this.ledger.all().some(e => e.type === "operation.finished" && e.seq < execution.seq &&
        (e.deliveryId === execution.deliveryId || (e.accountScope === execution.accountScope && e.computerId === execution.computerId &&
        e.engine === execution.engine && e.nativeSessionId === execution.nativeSessionId && e.nativeTurnId === execution.nativeTurnId))))
      throw Error("duplicate_delivery_evidence");
    const artifact = this.ledger.all().find(e => e.type === "operation.verified" && e.dispatchId === dispatchId);
    if (!artifact?.digest || (artifact.ok !== true && artifact.pendingReview !== true))
      throw Error("missing_verification");
    return { operationId: frozen.operationId, dispatchId, participantId: frozen.participantId, engine: step.engine,
      accountScope: execution.accountScope, computerId: execution.computerId, nativeTurnId: execution.nativeTurnId, nativeSessionId: execution.nativeSessionId, deliveryId: execution.deliveryId,
      inputs, artifactDigest: artifact.digest,
      ...(Array.isArray(artifact.files) && { files: artifact.files.map(([path, digest]: [string, string]) => {
        const text = digest === "deleted" ? null : readArtifactText(work.workdir, path);
        return { path, digest, ...(Array.isArray(artifact.existing) && { existedBefore: artifact.existing.includes(path), createdByMatter: Array.isArray(artifact.created) && artifact.created.includes(path) }), kind: digest === "deleted" ? "deleted" : text === "" ? "empty" :
          text === null || text.includes("\0") ? "binary" : "text" };
      }) }),
      responseDigest: sha256Hex(canonicalJsonStringify([out, detail])) };
  }

  private deliverable(work: Work, plan: ExecutionPlanV2): string {
    const deliveries = work.steps.filter(s => s.kind !== "review" && s.kind !== "gate");
    return deliveries.map(s => deliveries.length > 1 && plan.aggregationMode === "single_summary"
      ? s.act + " " + (s.out ?? "") : s.out ?? "").join("\n");
  }

  private acceptanceDigest(work: Work, plan: ExecutionPlanV2, brief: string) {
    return sha256Hex(canonicalJsonStringify([plan.planId, plan.matterRevision, this.deliverable(work, plan), brief]));
  }

  private verifyBeforeDone(work: Work, plan: ExecutionPlanV2, allowGate = false) {
    const host = this.opts.planning?.(work);
    if (!host || !this.isCurrent(work, plan) || host.intent.accountScope !== host.context.hostAuth.accountScope ||
        (host.context.currentMatter && host.context.currentMatter.currentRevision > plan.matterRevision)) throw Error("stale_completion");
    assertPlanIntegrity(plan, host.context.hostAuth);
    const required = plan.steps.filter(s => s.requiredForAcceptance);
    const reviewers = new Set<SchedulerEngineId>();
    const pendingReviewers = new Set<SchedulerEngineId>();
    const pendingAcceptance: string[] = [];
    const artifacts = new Map<string, string>();
    for (const frozen of required) {
      const actual = work.steps.find(s => s.id === frozen.stepId);
      assertDispatchAdmission(buildBridgeAdmissionPrecondition(frozen, plan), host.context.hostAuth, this.clock(), true);
      if (!actual || actual.status !== "done" || actual.engine !== frozen.pinnedEngine || !actual.engine
          || this.evidence.get(actual.id) !== canonicalJsonStringify(this.executionEvidence(work, actual, actual.out ?? "", actual.detail ?? "")))
        throw Error("missing_step_evidence");
      const dispatch = this.startedOperations.get(frozen.operationId);
      const event = this.ledger.all().find(e => e.type === "operation.verified" && e.dispatchId === dispatch);
      if (event?.pendingReview && frozen.role !== "reviewer") pendingAcceptance.push(...frozen.acceptanceCriteria, actual.out ?? "");
      if ((!frozen.readOnly && frozen.kind !== "external") || event?.retained) {
        if (!Array.isArray(event?.files) || !event.files.length || sha256Hex(canonicalJsonStringify(event.files)) !== event.digest)
          throw Error("missing_artifact");
        for (const [file, hash] of event.files) {
          artifacts.set(file, hash);
          if (event.pendingReview) pendingAcceptance.push(file, readArtifactText(work.workdir, file) ?? hash);
        }
      }
      if (frozen.role === "reviewer") {
        if (!actual.check?.pass || frozen.excludeEngines.includes(actual.engine)
            || reviewers.has(actual.engine) || pendingReviewers.has(actual.engine)) throw Error("invalid_independent_judgment");
        if (event?.ok === true && !event.pendingReview) reviewers.add(actual.engine);
        if (event?.pendingReview) {
          if (!Array.isArray(event.checks) || !event.checks.length) throw Error("missing_review_evidence");
          const proof = sha256Hex(canonicalJsonStringify(event.checks));
          const verified = this.ledger.all().some(e => (e.type === "review.validated" ||
            (e.type === "review.attested" && e.planId === plan.planId && e.matterRevision === plan.matterRevision)) &&
            e.workId === work.id && e.stepId === actual.id && e.dispatchId === dispatch && e.proof === proof);
          if (verified) reviewers.add(actual.engine);
          else if (event.checks.every(check => verifyAnswer([check.criterion], check.actual) === true ||
              this.opts.verifyDelivery?.([check.criterion], check.actual, work.workdir) === true)) {
            this.appendRecord("review.validated", { workId: work.id, stepId: actual.id, dispatchId: dispatch, proof });
            reviewers.add(actual.engine);
          } else pendingReviewers.add(actual.engine);
          pendingAcceptance.push("验收仅确认交付，以下独立复核意见另行核验（" + actual.engine + "）",
            ...event.checks.map(check => [check.criterion, check.actual, ...(check.verifiedFacts ?? []).map(
              (fact: { clause: string; evidence: string }) => fact.clause + " — " + fact.evidence)].join("\n")));
        } else if (pendingAcceptance.length) pendingAcceptance.push(actual.out ?? "");
      }
    }
    for (const [file, hash] of artifactHashes(work.workdir, [...artifacts.keys()])) {
      if (artifacts.get(file) !== hash) throw Error("artifact_changed");
    }
    if (pendingAcceptance.length) {
      const brief = pendingAcceptance.join("\n");
      const gate = work.steps.at(-1);
      if (gate?.reason !== "accept") {
        if (!allowGate) throw Error("missing_user_acceptance");
        this.insertUserGate(work, work.steps.length, { reason: "accept", act: "请验收交付内容", brief, text: "等待你验收" });
        this.appendRecord("step.gate", { workId: work.id, stepId: work.steps.at(-1)!.id });
        return;
      }
      const digest = this.acceptanceDigest(work, plan, brief);
      if (!this.ledger.all().some(e => e.type === "gate.approved" && e.workId === work.id &&
          e.stepId === gate.id && e.acceptanceDigest === digest)) throw Error("missing_user_acceptance");
      if (pendingReviewers.size) {
        if (!allowGate) throw Error("missing_judgments");
        if (work.error !== "review_pending")
          this.appendRecord("review.waiting", { workId: work.id, planId: plan.planId, error: "review_pending" });
        return;
      }
    }
    if (plan.acceptanceSteps.some(spec => spec.minIndependentJudgments > reviewers.size))
      throw Error("missing_judgments");
    return host.intent;
  }

  private async completePlan(work: Work): Promise<void> {
    const plan = work.executionPlan!;
    const intent = this.verifyBeforeDone(work, plan, true);
    if (!intent) return;
    this.releasePledges(work, true);
    const { originSessionKey } = intent;
    const { matterId, matterRevision } = plan;
    const reportId = sha256Hex(canonicalJsonStringify([originSessionKey, matterId, matterRevision]));
    const text = this.deliverable(work, plan);
    const report = { reportId, originSessionKey, matterId, matterRevision, text };
    if (!this.reports.has(reportId)) {
      const pending = this.ledger.all().find(e => e.type === "report.pending" && e.reportId === reportId);
      if (pending && pending.text !== text) throw Error("report_changed");
      if (!pending) this.appendRecord("report.pending", { workId: work.id, ...report });
      if (!this.isCurrent(work, plan) || this.isStopped) return;
      let ack: ReportAck | undefined;
      let cancel!: () => void;
      const interrupted = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
      this.cancelReports.set(work.id, cancel);
      const timer = setTimeout(cancel, 5000);
      try {
        this.reportWrites.add(reportId);
        const delivery = Promise.resolve().then(() => this.validReport(work, plan, report) ? this.opts.reportOnce?.(report) : undefined).finally(() => this.reportWrites.delete(reportId)).then(result => {
          this.confirmReport(work, plan, report, result);
          return result;
        });
        ack = await Promise.race([delivery, interrupted]);
      }
      catch { ack = undefined; }
      finally {
        clearTimeout(timer);
        this.cancelReports.delete(work.id);
      }
      if (this.isStopped || !this.isCurrent(work, plan) || this.reports.has(reportId) || work.error === "stale_or_tampered_before_done") return;
      if (ack?.written !== true || ack.actualMessageCountForReportId !== 1) {
        this.appendRecord("report.waiting", { workId: work.id, reportId, planId: plan.planId });
        return;
      }
      return;
    }
    this.confirmReport(work, plan, report, { written: true, actualMessageCountForReportId: 1 });
  }

  private validReport(work: Work, plan: ExecutionPlanV2, report: NonNullable<Work["report"]>) {
    if (this.isStopped || !this.isCurrent(work, plan)) return false;
    try {
      const intent = this.verifyBeforeDone(work, plan);
      if (intent?.originSessionKey !== report.originSessionKey || report.text !== this.deliverable(work, plan) ||
          report.reportId !== sha256Hex(canonicalJsonStringify([report.originSessionKey, plan.matterId, plan.matterRevision])))
        throw Error("stale_report");
      return !this.isStopped && this.isCurrent(work, plan);
    } catch {
      this.appendRecord("report.waiting", { workId: work.id, planId: plan.planId, reportId: report.reportId, error: "stale_or_tampered_before_done" });
      return false;
    }
  }

  private confirmReport(work: Work, plan: ExecutionPlanV2, report: NonNullable<Work["report"]>, ack?: ReportAck): boolean {
    if (this.isStopped || !this.isCurrent(work, plan) || !ack?.written || ack.actualMessageCountForReportId !== 1) return false;
    if (!this.validReport(work, plan, report)) return false;
    if (!this.reports.has(report.reportId)) {
      this.reports.add(report.reportId);
      try { this.appendRecord("report.confirmed", { workId: work.id, reportId: report.reportId, written: true, actualMessageCountForReportId: 1 }); }
      catch (error) { this.reports.delete(report.reportId); throw error; }
    }
    if (!this.validReport(work, plan, report)) return false;
    if (work.report?.reportId !== report.reportId) this.appendRecord("work.done", { id: work.id, report });
    return true;
  }

  syncBudget(workId: string): void {
    const work = this.works.get(workId);
    const context = work && this.opts.planning?.(work)?.context;
    if (work && context) work.budget = context.budget.readonlyView(context.taskId).maxTokens;
  }

  private async reportDeadline(action: Promise<ReportAck | undefined>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([action, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 5000);
      })]);
    } catch { return undefined; }
    finally { clearTimeout(timer); }
  }

  async recheckReport(workId: string): Promise<boolean> {
    const work = this.works.get(workId);
    const plan = work?.executionPlan;
    if (!work || !plan || !this.isCurrent(work, plan) || this.isStopped) return false;
    if (work.report?.matterRevision === plan.matterRevision) return true;
    if (work.error !== "report_pending") return false;
    const pending = this.ledger.all().find(e => e.type === "report.pending" && e.workId === workId &&
      e.matterId === plan.matterId && e.matterRevision === plan.matterRevision);
    if (!pending) return false;
    const { reportId, originSessionKey, matterId, matterRevision, text } = pending as unknown as NonNullable<Work["report"]>;
    const report = { reportId, originSessionKey, matterId, matterRevision, text };
    if (this.reports.has(reportId)) return this.confirmReport(work, plan, report, { written: true, actualMessageCountForReportId: 1 });
    if (!this.opts.readReport) return false;
    const ack = await this.reportDeadline(Promise.resolve().then(() => this.opts.readReport!(report)));
    if (ack?.actualMessageCountForReportId !== 0) return this.confirmReport(work, plan, report, ack);
    if (!this.opts.reportOnce || this.reportWrites.has(reportId) || this.reports.has(reportId) || !this.validReport(work, plan, report)) return false;
    this.reportWrites.add(reportId);
    // A timed-out write remains in flight until its actual settlement.
    const delivery = Promise.resolve().then(() => this.opts.reportOnce!(report))
      .finally(() => this.reportWrites.delete(reportId));
    return this.confirmReport(work, plan, report, await this.reportDeadline(delivery));
  }

  private installPlan(work: Work, executionPlan: ExecutionPlanV2, ticket?: ReworkTicketV2, resume = false, intentText = work.text, requestRef?: { id: string; digest: string }, intent?: HostPlanningRequest["intent"], completed: readonly CompletedStep[] = []): void {
    const binding = this.origins.get(work.id);
    if (intent && binding && (intent.originSessionKey !== binding.key ||
        (binding.account !== undefined && intent.accountScope !== binding.account))) throw Error("origin_mismatch");
    // Replaying a request must not create another runnable copy, even in a fresh scratch directory.
    for (const existing of this.works.values()) {
      const prior = existing.executionPlan;
      if (existing !== work && prior?.matterId === executionPlan.matterId && prior.matterRevision >= executionPlan.matterRevision)
        throw Error("duplicate_or_stale_matter");
    }
    const prev = this.latestMatter.get(executionPlan.matterId);
    const replaced = prev && prev.workId !== work.id ? this.works.get(prev.workId) : undefined;
    if (replaced && replaced.status !== "done") this.cancel(replaced.id);
    const proposal = proposalFromPlan(executionPlan);
    const active = executionPlan.steps.filter(s => s.cancelledInRevision === undefined);
    const steps = proposal.steps.map((s, i): Step => ({
      ...s, id: active[i].stepId, i, proposed: active[i].pinnedEngine,
      status: "wait", origin: ticket ? "redo" : "plan",
    }));
    if (work.executionPlan && work.executionPlan !== executionPlan) {
      for (const step of work.steps) {
        this.activeDispatches.get(step.id)?.abort.abort();
        this.stepHandles.get(step.id)?.stop();
      }
      if (!resume) this.releasePledges(work);
    }
    const priorWorkers = work.executionPlan?.steps.filter(s => s.requiredForAcceptance && s.role !== "reviewer");
    const retainedEvidence = ticket && !resume ? active.flatMap((step, i) => {
      const old = priorWorkers?.[i];
      const proof = old && completed.find(e => e.stepId === old.stepId);
      return step.readOnly && proof?.files?.length && !ticket.failedStepIds.includes(proof.stepId)
        ? [[this.evidenceKey(step), proof]] : [];
    }) : [];
    this.appendRecord("work.planned", {
      retainedEvidence,
      ...(intent && { originSessionKey: intent.originSessionKey, accountScope: intent.accountScope, constraints: { pinnedEngine: intent.pinnedEngine, explicitCollaboration: intent.explicitCollaboration,
        hardConstraints: intent.hardConstraints, forbiddenActions: intent.forbiddenActions } }),
      ...(requestRef && { followupId: requestRef.id, followupDigest: requestRef.digest }),
      planDigest: sha256Hex(canonicalJsonStringify([executionPlan, intentText])),
      id: work.id, title: proposal.title, steps, order: proposal.order, executionPlan, ticket, resume, intentText,
    });
    const owner = active.find(s => s.role === "owner")?.pinnedEngine;
    if (owner) this.appendRecord("work.owner", { id: work.id, engine: owner, why: "执行计划" });
    if (work.status === "planned" && !work.reviewPlanFirst && (resume || this.mode === "auto")) this.go(work.id);
  }

  resumeApproved(workId: string, grant: ApprovalGrant | readonly ApprovalGrant[]): ExecutionPlanV2 {
    const work = this.works.get(workId);
    const host = work && this.opts.planning?.(work);
    if (this.isStopped || !work?.executionPlan || work.status !== "waiting_you" || !host) throw Error("not_awaiting_confirmation");
    const grants: readonly ApprovalGrant[] = Array.isArray(grant) ? grant : [grant as ApprovalGrant];
    if (!this.isCurrent(work) || !grants.every(g => this.opts.verifyIssued?.(work, g))) throw Error("untrusted_approval");
    if (host.intent.accountScope !== host.context.hostAuth.accountScope) throw Error("account_changed");
    const plan = attachApprovalGrantAndResume(work.executionPlan, grant, host.context.hostAuth, this.clock());
    this.installPlan(work, plan, work.reworkTicket, true);
    return plan;
  }

  revisePlan(workId: string, request: HostPlanningRequest, requestRef?: { id: string; digest: string }): ExecutionPlanV2 {
    const work = this.works.get(workId);
    const previous = work?.executionPlan;
    if (!work || !previous || !this.isCurrent(work) || this.isStopped || request.context.currentMatter?.matterId !== previous.matterId
      || request.context.currentMatter.currentRevision !== previous.matterRevision) throw Error("stale_matter");
    const completed: CompletedStep[] = work.steps.flatMap(step => {
        if (step.kind === "gate") return [];
        const record = this.evidence.get(step.id);
        const verified = record ? this.ledger.all().find(e => e.type === "operation.verified" && e.dispatchId === JSON.parse(record).dispatchId) : undefined;
        const files = verified?.files;
        return step.status === "done" && record && record === canonicalJsonStringify(this.executionEvidence(work, step, step.out ?? "", step.detail ?? ""))
          ? [{ stepId: step.id, evidenceDigest: sha256Hex(record), accepted: verified?.ok === true && !verified.pendingReview, output: step.out ?? "", ...(Array.isArray(files) && { files }) }] : [];
    });
    const plan = planFromHost({ ...request, inputs: { ...request.inputs, previousPlan: previous, completed },
      context: { ...request.context, currentMatter: { ...request.context.currentMatter,
        activeStepIds: previous.steps.filter(s => s.requiredForAcceptance).map(s => s.stepId) } } }, work.workdir, this.clock());
    this.installPlan(work, plan, request.context.reworkTicket ?? undefined, false, request.intent.rawText, requestRef, request.intent, completed);
    return plan;
  }

  private rework(work: Work, target: Step, failedCriteria: string[], counterexample?: string): void {
    const previous = work.executionPlan!;
    const host = this.opts.planning?.(work);
    const failed = previous.steps.find(s => s.stepId === target.id);
    if (!host || !failed) { this.markStepFailed(work, target, "missing_rework_context"); return; }
    const ticket: ReworkTicketV2 = { matterId: previous.matterId, fromMatterRevision: previous.matterRevision,
      failedStepIds: [target.id], failedCriteria, counterexample, requiresNewOperationIds: true };
    this.revisePlan(work.id, {
      intent: { ...host.intent, followUpKind: "rework", initialApprovalGrant: null },
      inputs: { executionEngines: host.inputs?.executionEngines, reviewerEngines: host.inputs?.reviewerEngines },
      context: { ...host.context, reworkTicket: ticket, reworkCount: previous.reworkCount + 1,
        currentMatter: { matterId: previous.matterId, currentRevision: previous.matterRevision, activePlanId: previous.planId, activeStepIds: [] } },
    });
  }

  private async runPlanningFlow(work: Work, attempt = 0, tried: SchedulerEngineId[] = [], lastError = ""): Promise<void> {
    if (this.isStopped || isWorkCancelled(work)) return;
    if (attempt === 0) {
      if (this.planHandles.has(work.id)) return;
      this.planHandles.set(work.id, null);
    }

    try {
      if (this.opts.planning) {
        try {
          const host = this.opts.planning(work);
          if (!host) throw Error("missing_planning_context");
          this.installPlan(work, planFromHost(host, work.workdir, this.clock()), host.context.reworkTicket ?? undefined, false, host.intent.rawText, undefined, host.intent);
        } catch (err) {
          this.appendRecord("work.plan_failed", { id: work.id, error: String(err) });
        }
        return;
      }
      if (work.structured) {
        this.appendRecord("work.plan_failed", { id: work.id, error: "missing_planning_context" });
        return;
      }
      const draft = this.planningDrafts.get(work.id);
      if (draft) {
        await this.finishPlanning(work, draft);
        return;
      }

      if (work.lockedOwner && !this.readOnlyPool.includes(work.lockedOwner)) {
        this.appendRecord("work.plan_failed", {
          id: work.id,
          error: `${ENGINE_NAME[work.lockedOwner]} 当前不支持只读规划，已按指定负责人停止派发（未自动切换其他 Agent）`,
        });
        return;
      }

      const retryEngine = this.billingRetries.get(work.id)?.engine;
      const plannerPool = retryEngine
        ? [retryEngine]
        : work.lockedOwner
          ? [work.lockedOwner]
          : this.readOnlyPool;
      const plannerPick = allocate({
        kind: "plan",
        size: "S",
        tide: this.dispatchTide(work),
        trust: this.trust(),
        keep: this.keep(),
        inUse: this.queryInUse(),
        prefs: this.prefsFor(work),
        picked: work.prefer,
        down: this.down,
        available: retryEngine ? plannerPool : plannerPool.filter(e => !tried.includes(e)),
        now: this.clock(),
      });

      if (plannerPick.decision === "wait") {
        this.appendRecord("work.plan_failed", {
          id: work.id,
          error: work.lockedOwner
            ? `${ENGINE_NAME[work.lockedOwner]} 当前无法排计划（${plannerPick.why}），未自动切换其他 Agent`
            : lastError || `现在没有 Agent 有额度来排计划：${plannerPick.why}`,
        });
        return;
      }

      this.appendRecord("work.planning", { id: work.id, engine: plannerPick.engine, why: plannerPick.why });
      const planModel =
        work.model && (!work.lockedOwner || plannerPick.engine === work.lockedOwner)
          ? work.model
          : PLANNER_DEFAULT_MODELS[plannerPick.engine];
      const planResult = await this.invokeRunner(
        plannerPick.engine,
        planPrompt(work.text, work.workdir),
        work.workdir,
        this.limits.planMs,
        {
          model: planModel,
          readOnly: true,
          planWorkId: work.id,
          account: { taskId: work.id, category: "scheduler" },
          ...(!work.cwd ? { scratchDir: work.workdir } : {}),
        },
      );
      const usage = "usage" in planResult ? planResult.usage : null;
      const receipt = plannerReceipt(work.id, work.id + "-" + (work.plannerReceipts?.length ?? 0),
        plannerPick.engine, this.clock(), this.opts.budgetGeneration?.(work) ?? 1, usage ? {
          uncachedInput: usage.input, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
          output: usage.output, reasoningIncludedInOutput: true, dedupStrategy: "message_or_turn_delta",
        } : null);
      this.appendRecord("work.planner_receipt", { id: work.id, usageBooked: !!usage || planResult.kind === "done", receipt: {
        ...receipt, ...("nativeSessionId" in planResult ? { nativeSessionId: planResult.nativeSessionId ?? null } : {}),
        ...("usageIncomplete" in planResult && planResult.usageIncomplete ? { usageIncomplete: true } : {}),
      } });
      if (this.isStopped || isWorkCancelled(work)) return;

      if (planResult.kind === "limit") {
        if (!planResult.quotaAccountChanged) this.tide.markExhausted(plannerPick.engine, planResult.until);
      }
      if (planResult.kind === "flaky" && attempt < 2 && this.withinBudget(work)) {
        await new Promise<void>((res) => {
          const t = setTimeout(res, FLAKY_BACKOFF_MS);
          t.unref?.();
        });
        if (this.isStopped || isWorkCancelled(work)) return;
        await this.runPlanningFlow(work, attempt + 1, tried, lastError);
        return;
      }
      if (planResult.kind !== "done") {
        const detail = "text" in planResult ? planResult.text : "排计划超时了，可以重试";
        const issue = byokRunError(plannerPick.engine, planResult, "plan");
        const engines = [...tried, plannerPick.engine];
        const error = (work.lockedOwner ? ENGINE_NAME[plannerPick.engine] : plannerPick.engine) + " 排计划失败 " + planResult.kind + " " + (issue?.message ?? detail)
          + " triedEngines=" + engines.join(",") + (work.lockedOwner ? "，未自动切换其他 Agent" : "");
        if (planResult.kind === "down") this.recordEngineDown(plannerPick.engine, detail);
        if (!issue && !work.lockedOwner && !retryEngine && !this.lingerError && this.withinBudget(work)
          && this.readOnlyPool.some(e => !engines.includes(e))) {
          this.appendRecord("work.change", { workId: work.id, kind: planResult.kind === "timeout" ? "timeout" : "down",
            by: "next", text: error + "，换人排计划" });
          await this.runPlanningFlow(work, attempt + 1, engines, error);
          return;
        }
        this.appendRecord("work.plan_failed", { id: work.id, error, ...(issue ? { billingPause: issue } : {}) });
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
    let chosenOwner = draft.owner ?? (primary
      ? this.selectWorkOwner(work, primary.kind, primary.size, this.dispatchTide(work), declinedOwners) : null);
    let acceptedDraft: PledgeDraft | null = null;
    let pledgeTokensUsed = draft.pledgeUsage;

    if (chosenOwner && !draft.owner) {
      this.appendRecord("work.owner", { id: work.id, engine: chosenOwner.engine, why: chosenOwner.why });
      this.noteDecision(work.id, chosenOwner.engine, chosenOwner.why);
    }

    while (chosenOwner && primary && declinedOwners.length < 3 && this.withinBudget(work)) {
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
      pledgeTokensUsed = mergeUsage(pledgeTokensUsed, pledgeResp.usage);

      if (pledgeResp.answer && "cannot" in pledgeResp.answer) {
        const previousEngine = chosenOwner.engine;
        declinedOwners.push(previousEngine);
        this.appendRecord("work.cant", { id: work.id, engine: previousEngine, why: pledgeResp.answer.cannot });
        if (work.lockedOwner) {
          this.appendRecord("work.plan_failed", {
            id: work.id,
            error: `${ENGINE_NAME[previousEngine]} 表示无法承接该任务（${shorten(pledgeResp.answer.cannot, 120)}），已按指定负责人停止派发（未自动切换其他 Agent）`,
          });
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
    const historical = this.ledger.all().flatMap(e => (e.workId ?? e.id) === work.id && Array.isArray(e.steps) ? e.steps : []);
    for (const step of [...historical, ...work.steps]) {
      const suffix = step.id.slice(work.id.length);
      const match = suffix.match(/^s(\d+)$/);
      if (match) highest = Math.max(highest, Number(match[1]));
    }
    return highest + 1;
  }

  private buildInitialSteps(
    work: Work,
    proposal: Proposal,
    plannerEngine: SchedulerEngineId,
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
        ...(propStep.byCode ? { origin: "next" } : { origin: "plan", proposedBy: plannerEngine }),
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

      if (step.kind !== "review" && work.owner) {
        step.proposed = work.owner;
        step.proposedWhy = `负责人：${work.ownerWhy ?? ENGINE_NAME[work.owner]}`;
        continue;
      }

      const standaloneLockedReview = step.kind === "review" && !work.owner && Boolean(work.lockedOwner);
      const crossModelSameEngine = step.kind === "review" && this.allowsCrossModelSameEngineReview(work);
      const excludedEngines =
        step.kind === "review" && !crossModelSameEngine && !standaloneLockedReview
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
        picked: work.prefer,
        down: this.down,
        exclude: excludedEngines,
        ...(step.kind === "review"
          ? {
              available:
                standaloneLockedReview && work.lockedOwner
                  ? [work.lockedOwner]
                  : crossModelSameEngine && work.owner
                    ? [work.owner]
                    : this.readOnlyPool,
            }
          : {}),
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
        const evaluating = work.executionPlan;
        try {
          await this.evaluateWorkProgress(work);
        } catch (err) {
          if (evaluating && (evaluating !== work.executionPlan || isWorkCancelled(work))) continue;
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
    if (this.isBlockedFromAdvancing(candidate)) return false;
    const nextStep = candidate.steps.find((item) => item.status === "wait" || item.status === "queued");
    if (!nextStep) return false;
    if (!Array.isArray(nextStep.inputs) || nextStep.inputs.some((depIdx) => candidate.steps[depIdx]?.status !== "done")) {
      return false;
    }
    if (nextStep.kind === "gate" || nextStep.kind === "review") return false;
    const workBudget = candidate.budget ?? this.limits.budget;
    if ((candidate.knownUsedTokens ?? candidate.used ?? 0) >= workBudget) return false;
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
      picked: candidate.prefer,
      down: this.down,
      exclude: stepAvoid,
      ...(candidate.lockedOwner ? { available: [candidate.lockedOwner] } : {}),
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
    const hiddenConflict = "工作区存在占用或冲突，暂停等待释放";
    const reapingConflict = [...this.activeDispatches.values()].find(
      (slot) =>
        slot.workId !== work.id &&
        !slot.readOnly &&
        mutatingWorkConflict(slot.cwd, slot.scope),
    );
    if (reapingConflict) {
      const holderTitle = this.works.get(reapingConflict.workId)?.title ?? reapingConflict.workId;
      this.enqueueStepWait(work, candidateStep, null, this.sameOrigin(work.id, reapingConflict.workId) ? `和「${holderTitle}」要动的文件撞了，排在它后面` : hiddenConflict);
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
    const visible = pledgeConflict
      ? this.ownsPledge(pledgeConflict.id, this.workOrigin(work.id)) && this.origins.get(work.id)?.account == null
      : earlierOpenConflict && this.sameOrigin(work.id, earlierOpenConflict.id);
    this.enqueueStepWait(work, candidateStep, waitUntil, visible ? `和「${blockerTitle}」要动的文件撞了，排在它后面` : hiddenConflict);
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
    if (!this.isCurrent(work) || this.isStopped || this.mode === "dryrun" || !work.go || Boolean(work.promising)) return true;
    if (
      work.status === "done" ||
      work.status === "cancelled" ||
      work.status === "failed" ||
      work.status === "planning" ||
      work.status === "waiting_you"
    ) {
      return true;
    }
    const running = work.steps.filter(st => st.status === "run");
    if (!running.length) return this.hasDispatchForWork(work.id);
    // A shared directory has one diff baseline. Only independent readers may overlap here.
    const plan = work.executionPlan;
    const next = work.steps.find(s => s.status === "wait" || s.status === "queued");
    return plan?.topology !== "parallel_dag" || !next || next.inputs.length > 0
      || this.countOccupiedSlots() >= MAX_CONCURRENT_STEPS
      || !plan.steps.find(s => s.stepId === next.id)?.readOnly
      || running.some(st => st.engine === next.proposed || !plan.steps.find(s => s.stepId === st.id)?.readOnly);
  }

  private isFinalReviewSatisfied(work: Work): boolean {
    for (let idx = work.steps.length - 1; idx >= 0; idx--) {
      const st = work.steps[idx]!;
      if (st.superseded) continue;
      if (st.origin === "next" && st.reason && !NON_TERMINAL_GATES.has(st.reason) && st.status === "done") {
        return true;
      }
      if (st.kind === "review" && st.check && !reviewsWhatWasThere(work, st)) {
        return st.check.pass;
      }
    }
    return true;
  }

  private async evaluateWorkProgress(work: Work): Promise<void> {
    if (this.isBlockedFromAdvancing(work)) return;

    const nextStep = work.steps.find((item) => item.status === "wait" || item.status === "queued");
    if (!nextStep) {
      if (!work.steps.every((item) => item.status === "done" || item.superseded)) return;
      if (work.executionPlan) { await this.completePlan(work); return; }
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

    const plan = work.executionPlan;
    if (nextStep.status === "queued" && nextStep.why === "awaiting_parallel_reservation") {
      const ctx = this.opts.planning?.(work)?.context;
      if (ctx && ctx.budget.readonlyView(ctx.taskId).reservedTokens > 0) return;
    }
    const route = plan?.steps.find(s => s.stepId === nextStep.id);
    const failed = route && this.failedRoutes.get(route.operationId);
    if (plan && route?.pinnedEngine && failed?.has(route.pinnedEngine)) {
      // Do not change sibling contracts while their runner still holds the previous snapshot.
      if (this.hasDispatchForWork(work.id)) return;
      const host = this.opts.planning?.(work);
      const alternate = host?.context.availablePlannerEngines.find(e => e.healthy && e.authStatus === "ok" &&
        !failed.has(e.engine) && !this.prefs.off.includes(e.engine) && this.readOnlyPool.includes(e.engine) &&
        host.context.hostAuth.authorizedEngines.includes(e.engine) && host.context.engineCapabilities.deliverableEngines.includes(e.engine) &&
        !plan.steps.some(s => s.requiredForAcceptance && s.pinnedEngine === e.engine));
      if (!host || !alternate || !host.intent.allowEngineFallback || host.intent.pinnedEngine ||
          host.inputs?.reviewerEngines?.includes(route.pinnedEngine) || this.startedOperations.has(route.operationId)) {
        this.markStepFailed(work, nextStep, route.pinnedEngine + " no_safe_fallback");
        return;
      }
      const retry = rerouteUnsentStep(plan, route.operationId, alternate.engine, host.context.hostAuth);
      this.appendRecord("operation.rerouted", { workId: work.id, plan: retry, operationId: route.operationId,
        planDigest: sha256Hex(canonicalJsonStringify([retry, work.text])) });
      this.appendRecord("work.change", { workId: work.id, kind: "down", by: "next", userVisible: true,
        text: route.pinnedEngine + " 未送达，改派 " + alternate.engine });
      this.pendingReAdvance.add(work.id);
      return;
    }

    if (!Array.isArray(nextStep.inputs) || nextStep.inputs.some((depIdx) => work.steps[depIdx]?.status !== "done")) {
      return;
    }
    if (nextStep.kind === "gate") {
      this.appendRecord("step.gate", { workId: work.id, stepId: nextStep.id });
      return;
    }

    const workBudget = work.budget ?? this.limits.budget;
    if (!this.withinBudget(work)) {
      if (work.executionPlan) { this.markStepFailed(work, nextStep, "budget_exceeded"); return; }
      this.insertUserGate(work, nextStep.i, {
        reason: "budget",
        act: "预算用完了，要不要继续",
        brief: `已用 ${fmtTokens(work.knownUsedTokens ?? work.used ?? 0)} token，预算 ${fmtTokens(workBudget)}。`,
        text: `用了 ${fmtTokens(work.knownUsedTokens ?? work.used ?? 0)} token，到了预算 ${fmtTokens(workBudget)}`,
      });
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

    const tideView = this.dispatchTide(work);
    const standaloneLockedReview = !isOwnerStep && !work.owner && Boolean(work.lockedOwner);
    const crossModelSameEngine = !isOwnerStep && this.allowsCrossModelSameEngineReview(work);
    const stepAvoid = [...(nextStep.avoid ?? []), ...(isOwnerStep ? work.cant ?? [] : [])];
    const excluded = [
      ...(isOwnerStep || crossModelSameEngine || standaloneLockedReview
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
      picked: work.prefer,
      down: this.down,
      exclude: excluded,
      ...(isOwnerStep
        ? (work.lockedOwner ? { available: [work.lockedOwner] } : {})
        : {
            available:
              standaloneLockedReview && work.lockedOwner
                ? [work.lockedOwner]
                : crossModelSameEngine && work.owner
                  ? [work.owner]
                  : this.readOnlyPool,
          }),
      now: this.clock(),
    };

    if (work.executionPlan) {
      const contract = work.executionPlan.steps.find(s => s.stepId === nextStep.id);
      const engine = contract?.pinnedEngine;
      if (!engine || this.prefs.off.includes(engine) || excluded.includes(engine) || (contract.readOnly && !this.readOnlyPool.includes(engine))) {
        this.markStepFailed(work, nextStep, "no_authorized_engine");
        return;
      }
      if ((work.executionPlan.topology === "parallel_dag" && baseAlloc.inUse.includes(engine)) ||
          this.opts.occupied?.().includes(engine) || [...this.works.values()].some(other =>
          other !== work && other.steps.some(s => s.engine === engine && s.status === "run"))) {
        this.enqueueStepWait(work, nextStep, null, "等待目标空闲");
        return;
      }
      const pick = allocate({ ...baseAlloc, available: [engine] });
      if (pick.decision === "wait") {
        this.enqueueStepWait(work, nextStep, pick.until, pick.why);
        this.scheduleWakeTimer(work, pick.until);
        return;
      }
      if (contract.requiresPledge) {
        if (this.livePledges().some(p => p.workId !== work.id && p.cwd === work.workdir && p.touch && scopesConflict(p.touch, contract.touchScope))) {
          this.enqueueStepWait(work, nextStep, null, "等待写入范围释放");
          return;
        }
        const id = "pledge-" + contract.stepId;
        if (!this.pledges.has(id)) this.appendRecord("promise.made", {
          id, workId: work.id, who: engine, cwd: work.workdir, make: contract.act,
          touch: [...contract.touchScope], given: [], madeBy: "next", usageBooked: true,
        });
      }
      void this.executeDispatchedStep(work, nextStep, engine, pick.why);
      if (contract.readOnly && work.executionPlan.topology === "parallel_dag") this.pendingReAdvance.add(work.id);
      return;
    }

    const billingRetry = this.billingRetries.get(work.id);
    const resumeEngine = billingRetry?.stepId === nextStep.id ? billingRetry.engine : undefined;
    const retryEngine = resumeEngine ?? nextStep.retryOn;
    const pinnedRetry = retryEngine ? allocate({ ...baseAlloc, available: [retryEngine] }) : null;
    let selectedEngine: SchedulerEngineId;
    let dispatchReason: string;
    const restrictedTestStep =
      isOwnerStep && nextStep.kind === "test" && Boolean(work.order?.scope.length) && !work.order!.scope.includes("**");
    const findTestRunner = () => {
      const testAlloc = allocate({ ...baseAlloc, available: this.commandPool, exclude: stepAvoid });
      return testAlloc.decision === "dispatch" || testAlloc.until !== null ? testAlloc : undefined;
    };
    const ownerCannotTest =
      restrictedTestStep && Boolean(work.owner) && !this.commandPool.includes(work.owner!);
    // If a sandboxed command agent is available (or coming back), hand off the test step; otherwise gate after verifying owner eligibility.
    const testRunner = ownerCannotTest ? findTestRunner() : undefined;

    if (pinnedRetry?.decision === "dispatch") {
      selectedEngine = pinnedRetry.engine;
      dispatchReason = pinnedRetry.why;
    } else if (resumeEngine && pinnedRetry?.decision === "wait") {
      this.enqueueStepWait(work, nextStep, pinnedRetry.until, pinnedRetry.why);
      this.scheduleWakeTimer(work, pinnedRetry.until);
      return;
    } else if (testRunner && work.owner) {
      // The owner cannot run commands in a step limited to named files, so the tests would never run and the
      // check could only send the work back. Only this step goes to an agent that runs commands in a sandbox.
      const runner = testRunner;
      if (runner.decision === "wait") {
        this.enqueueStepWait(work, nextStep, runner.until, `${ENGINE_NAME[work.owner]} 在这一步跑不了命令，等能跑的：${runner.why}`);
        this.scheduleWakeTimer(work, runner.until);
        return;
      }
      selectedEngine = runner.engine;
      dispatchReason = `${ENGINE_NAME[work.owner]} 在限定文件的步骤里跑不了命令，「${nextStep.act}」交给 ${ENGINE_NAME[runner.engine]}；${runner.why}`;
      this.appendRecord("work.change", { workId: work.id, kind: "reassign", by: "next", text: dispatchReason });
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
      } else if (work.lockedOwner) {
        const locked = work.lockedOwner;
        const lockedCand = allocResult.candidates.find((c) => c.engine === locked);
        if (work.cant?.includes(locked)) {
          this.markStepFailed(work, nextStep, `${ENGINE_NAME[locked]} 表示无法执行该步骤，已停止执行（未自动切换其他 Agent）`);
          return;
        }
        const downInfo = this.down[locked];
        if (downInfo && downInfo.until > this.clock()) {
          this.markStepFailed(work, nextStep, `${ENGINE_NAME[locked]} 现在用不了（${downInfo.why}），已停止执行（未自动切换其他 Agent）`);
          return;
        }
        const resumeAt = allocResult.decision === "wait" ? allocResult.until : lockedCand?.blockedUntil ?? null;
        this.enqueueStepWait(work, nextStep, resumeAt, lockedCand?.why ?? allocResult.why);
        this.scheduleWakeTimer(work, resumeAt);
        return;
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

      if (restrictedTestStep && !this.commandPool.includes(selectedEngine)) {
        const lateTestRunner = ownerCannotTest ? undefined : findTestRunner();
        if (lateTestRunner) {
          if (lateTestRunner.decision === "wait") {
            this.enqueueStepWait(work, nextStep, lateTestRunner.until, `${ENGINE_NAME[selectedEngine]} 在这一步跑不了命令，等能跑的：${lateTestRunner.why}`);
            this.scheduleWakeTimer(work, lateTestRunner.until);
            return;
          }
          selectedEngine = lateTestRunner.engine;
          dispatchReason = `${ENGINE_NAME[work.owner!]} 在限定文件的步骤里跑不了命令，「${nextStep.act}」交给 ${ENGINE_NAME[lateTestRunner.engine]}；${lateTestRunner.why}`;
          this.appendRecord("work.change", { workId: work.id, kind: "reassign", by: "next", text: dispatchReason });
        } else {
          // No sandboxed command agent can take this test step; ask the user before running so the eligible owner
          // does not enter a doomed test -> review -> redo loop with shell commands disabled.
          const ownerLabel = ENGINE_NAME[selectedEngine];
          this.insertUserGate(work, nextStep.i, {
            reason: "scope",
            outside: ["**"],
            act: `允许 ${ownerLabel} 运行测试命令吗（需放宽范围为 **）`,
            brief: `${ownerLabel} 在限定文件范围内无法运行测试命令，且当前没有可用的沙箱命令 Agent 接手「${nextStep.act}」。同意后会将范围放宽为 ** 以允许运行命令（完成后仍会列出改动文件）；否则可取消或交给其他 Agent。`,
            text: `${ownerLabel} 在限定范围内无法运行「${nextStep.act}」所需命令，且无可用的沙箱命令 Agent`,
          });
          this.pendingReAdvance.add(work.id);
          return;
        }
      }
    } else {
      const reviewAlloc = allocate(baseAlloc);
      if (reviewAlloc.decision === "wait") {
        const pinnedReviewEngine = standaloneLockedReview ? work.lockedOwner : crossModelSameEngine ? work.owner : undefined;
        if (pinnedReviewEngine) {
          const downInfo = this.down[pinnedReviewEngine];
          if (downInfo && downInfo.until > this.clock()) {
            this.markStepFailed(
              work,
              nextStep,
              `${ENGINE_NAME[pinnedReviewEngine]} 现在用不了（${downInfo.why}），已停止审查（未自动切换其他 Agent）`,
            );
            return;
          }
        }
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
      picked: work.prefer,
      down: this.down,
      exclude,
      ...(work.lockedOwner ? { available: [work.lockedOwner] } : {}),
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
      !work.lockedOwner &&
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

  private visiblePeer(work: Work, pledge: Pledge) {
    if (pledge === work.pledge) return false;
    const peer = pledge.workId && this.works.get(pledge.workId);
    if (!work.structured) return !peer || !peer.structured;
    const origin = this.origins.get(work.id);
    const other = peer && this.origins.get(peer.id);
    return !!peer && !!origin && !!other && peer.workdir === work.workdir &&
      origin.account !== undefined && origin.account === other.account && origin.key === other.key;
  }

  private async requestPledgeFromEngine(
    work: Work,
    engine: SchedulerEngineId,
    proposal: Proposal,
    again?: { said: string; before: string },
  ) {
    const peerLines = this.livePledges()
      .filter(p => this.visiblePeer(work, p))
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
      ...(work.model ? { model: work.model } : {}),
      planWorkId: work.id,
      account: { taskId: work.id, category: "scheduler" },
      ...(!work.cwd ? { scratchDir: work.workdir } : {}),
    });
    if (outcome.kind === "limit") {
      if (!outcome.quotaAccountChanged) this.tide.markExhausted(engine, outcome.until);
    }
    if (outcome.kind !== "done") {
      return { answer: null, usage: null, byokError: byokRunError(engine, outcome, "pledge") };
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
    originSessionKey?: string;
    who: string;
    make: string;
    minutes: number;
    cwd: string;
    touch?: unknown;
    given?: unknown;
  }): { pledge: Pledge; clashes: string[] } | { error: string } {
    if (this.opts.planning && (!input.originSessionKey?.trim() || input.originSessionKey.length > 200 ||
        (this.opts.originSessionKey && input.originSessionKey !== this.opts.originSessionKey))) return { error: "origin_session_required" };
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
            .map(other => this.ownsPledge(other.id, input.originSessionKey) ? pledgeLine(other, this.clock()) : "文件已有活动承诺")
        : touch?.length && !resolvedCwd
          ? this.livePledges()
              .filter((other) => !other.cwd && Boolean(other.touch?.length) && workTargetsOverlap("/", touch, "/", other.touch))
              .map(other => this.ownsPledge(other.id, input.originSessionKey) ? pledgeLine(other, this.clock()) : "文件已有活动承诺")
          : [];

    this.appendRecord("promise.made", {
      ...(input.originSessionKey && { originSessionKey: input.originSessionKey, ownerOriginSessionKey: input.originSessionKey }),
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

    const plan = work.executionPlan;
    const contract = plan?.steps.find(s => s.stepId === step.id);
    const scope = contract ? (contract.readOnly ? [] : [...contract.touchScope]) : work.order?.scope;
    if (contract && this.startedOperations.has(contract.operationId)) {
      this.markStepFailed(work, step, "operation_already_started");
      return Promise.resolve();
    }
    const slot: DispatchSlot = {
      workId: work.id,
      cwd: targetDir,
      scope,
      readOnly: contract?.readOnly ?? step.kind === "review",
      abort,
      done: Promise.resolve(),
    };
    this.activeDispatches.set(step.id, slot);

    const standaloneLockedReview = step.kind === "review" && !work.owner && Boolean(work.lockedOwner);
    const stepModel =
      step.kind === "review"
        ? (work.reviewModel ?? (standaloneLockedReview ? work.model : undefined))
        : work.model;
    const pinnedToEngine =
      (step.kind !== "review" && work.lockedOwner === engine) ||
      (step.kind === "review" &&
        ((this.allowsCrossModelSameEngineReview(work) && work.owner === engine) ||
          (standaloneLockedReview && work.lockedOwner === engine)));

    let quotaHold: { id: string } | null = null;
    try {
      const preparedHold = this.tide.prepareHold(engine, step.id, step.size);
      this.appendRecord("step.started", {
        workId: work.id,
        stepId: step.id,
        ...(contract ? { operationId: contract.operationId } : {}),
        engine,
        ...(stepModel ? { model: stepModel } : {}),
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
          (contract || step.kind !== "review") ? await markDir(work.workdir, useGit, gitCtx).catch(() => null) : null;
        await Promise.allSettled(stepAuxTasks.splice(0));
        if (this.isStopped || isWorkCancelled(work) || step.status !== "run") return;
        if (gitHelperLingered) {
          this.markStepFailed(work, step, "Git 辅助进程组未能干净退出（process_group_linger），已隔离工作目录");
          return;
        }
        if (plan !== work.executionPlan) return;
        if (contract && !contract.readOnly && !beforeMark) { this.markStepFailed(work, step, "missing_scope_baseline"); return; }
        const createdByMatter = new Set<string>();
        let initialExistence: ReadonlyMap<string, boolean> | undefined;
        if (beforeMark && !contract?.readOnly && step.kind !== "review" && step.kind !== "gate" &&
            (contract || beforeMark.repoTop)) {
          // Clean tracked files do not appear in Git status.
          const targets = (contract?.acceptanceCriteria ?? [step.acceptance]).flatMap(criterionFiles);
          const patterns = targets.filter(patternTarget);
          const names = targets.filter(name => !patternTarget(name) && (!scope || inScope(name, scope)) &&
            !name.split("/").some(p => !p || p === "." || p === ".."));
          if (patterns.length) {
            const prefix = beforeMark.prefix ?? "";
            for (const key of new Set([...(beforeMark.tracked ?? []), ...Object.keys(beforeMark.files ?? {})])) {
              if (!key.startsWith(prefix)) continue;
              const file = key.slice(prefix.length);
              if (inScope(file, patterns) && (!scope || inScope(file, scope)) && hasBeforeFile(beforeMark, file)) names.push(file);
            }
          }
          const beforeHashes = artifactHashes(work.workdir, names);
          beforeMark.existence = new Map(beforeHashes.map(([name, digest]) => [name, digest !== "deleted"]));
          if (contract) {
            const matterId = contract.matterId;
            const baseline = this.matterBaselines.get(matterId);
            const additions = [...beforeMark.existence].filter(([name]) => !baseline?.has(name));
            if (step.origin === "redo") {
              const previous = this.createdArtifacts.get(matterId);
              for (const [name, hash] of beforeHashes) {
                if (baseline?.get(name) === false && previous?.get(name) === hash) createdByMatter.add(name);
              }
            }
            if (additions.length) this.appendRecord("operation.baseline", { matterId, files: Object.fromEntries(additions) });
            if (plan !== work.executionPlan || this.isStopped || isWorkCancelled(work)) return;
            initialExistence = this.matterBaselines.get(matterId);
            if (step.kind !== "external") {
              for (const rule of contract.acceptanceCriteria.flatMap(fileRequirements)) {
                if (rule.unresolved) { this.markStepFailed(work, step, "无法解析交付路径"); return; }
                if (rule.actionKind === "delete" && rule.paths.some(name =>
                    !patternTarget(name) && !hasBeforeFile(beforeMark, name))) {
                  this.markStepFailed(work, step, "原目标文件不存在"); return;
                }
                if (rule.actionKind !== "create") continue;
                for (const name of rule.paths) {
                  if (patternTarget(name) || !beforeMark.existence.has(name)) {
                    this.markStepFailed(work, step, "新建需要明确的文件路径"); return;
                  }
                  if (conflictingCreation(work.workdir, name)) {
                    this.markStepFailed(work, step, "文件名与已有目标存在歧义，请确认完整路径"); return;
                  }
                  const problem = actionProblem("create", initialExistence?.get(name) === true || hasBeforeFile(beforeMark, name),
                    createdByMatter.has(name));
                  if (problem) { this.markStepFailed(work, step, problem); return; }
                }
              }
            }
          }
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
            .filter(p => this.visiblePeer(work, p))
            .slice(0, 12)
            .map((p) => pledgeLine(p, this.clock()))
            .join("\n") || undefined;

        const reviewTargets = contract && step.kind === "review" ? step.inputs.flatMap(i => {
          const input = work.steps[i];
          const record = this.evidence.get(input.id);
          const frozen = plan!.steps.find(s => s.stepId === input.id);
          if (!record || !frozen) throw Error("missing_review_input");
          const receipt = frozen.kind === "external" ? this.ledger.all().find(e =>
            e.type === "operation.verified" && e.dispatchId === this.startedOperations.get(frozen.operationId))?.external : undefined;
          const files = JSON.parse(record).files as { path: string; digest: string; kind: string; existedBefore?: boolean; createdByMatter?: boolean }[] | undefined;
          const targets = [...new Set(frozen.acceptanceCriteria)].flatMap(criterion => {
            const rules = fileRequirements(criterion);
            if (files && rules.some(rule => rule.unresolved)) throw Error("unresolved_review_target");
            const names = files ? rules.flatMap(rule => rule.paths) : [];
            if (names.some(name => !files?.some(file => matchesTarget(name, file.path)))) throw Error("missing_review_input");
            const selected = names.length ? files!.filter(file => names.some(name => matchesTarget(name, file.path))) : files?.length ? files : [undefined];
            return selected.map(file => ({
              stepId: input.id, receiptDigest: sha256Hex(record), criterion,
              ...(receipt ? { external: receipt, actionReceiptId: (receipt as { actionReceiptId: string }).actionReceiptId } : {}),
              file, ...(file && { actionKind: rules.find(rule => rule.paths.some(name => matchesTarget(name, file.path)))?.actionKind,
                existedBefore: file.existedBefore }), retainedFiles: file ? [file.path] : undefined, ...(!file && frozen.readOnly && { output: input.out }) }));
          });
          if (files?.some(file => !targets.some(target => target.file === file))) throw Error("missing_review_evidence");
          return targets;
        }) : [];
        const prompt =
          step.kind === "review"
            ? reviewBrief({
                workText: work.text,
                act: step.act,
                brief: contract ? step.brief + "\n反例须附 failedStepId，选择 " +
                  step.inputs.map(i => work.steps[i].id + " " + work.steps[i].act).join("、") +
                  "\n通过时必须独立核验每项，在单独一行输出 checks: JSON数组，依序保留下列字段并逐项补充 expected、actual。文本任务的 actual 必须是交付原文，文件任务逐项给出 path 和实际文件内容，删除或二进制文件用 file.digest 作为观察值，空文件使用空串。保留文件必须读取 retainedFiles 原文件。外部动作须返回 actionReceiptId 和规范化 external JSON 原文，expected 必须是 sent。无法直接计算时须附 observationDigest（原文 SHA256）和 verifiedFacts 数组，每项包含 clause（条件原文片段）、satisfied（布尔值）、evidence（交付原文片段），片段至少两个字符，单字交付可引用该字。\n" +
                  "reviewTargets: " + JSON.stringify(reviewTargets) : step.brief,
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
                fullDelivery: !!contract,
                noCommands: work.order?.scope.length === 0
                  ? READS_BY_COMMAND.has(engine) ? undefined : "read"
                  : !this.commandPool.includes(engine) && Boolean(work.order?.scope.length) && !work.order!.scope.includes("**") ? "write" : undefined,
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

        if (plan !== work.executionPlan) return;
        const outcome = await this.invokeRunner(engine, prompt, work.workdir, this.limits.stepMs, {
          step, workId: work.id,
          ...(stepModel ? { model: stepModel } : {}),
          account: { taskId: work.id, category: step.kind === "review" ? "verification" : "execution" },
          ...(!work.cwd ? { scratchDir: work.workdir } : {}),
          ...(step.kind === "review" || contract?.readOnly ? { readOnly: true } : scope ? { scope } : {}),
        });
        if (contract) {
          const dispatchId = this.startedOperations.get(contract.operationId);
          const sent = dispatchId && this.ledger.all().find(e => e.type === "operation.sending" && e.dispatchId === dispatchId);
          this.appendRecord(dispatchId ? "operation.finished" : "operation.not_sent", {
            operationId: contract.operationId, dispatchId, outcome: outcome.kind, engine,
            ...(sent && { accountScope: sent.accountScope, computerId: sent.computerId }),
            ...(outcome.kind === "done" && { nativeSessionId: outcome.nativeSessionId, nativeTurnId: outcome.nativeTurnId, deliveryId: outcome.deliveryId }),
          });
        }
        if (contract && !contract.readOnly && (outcome.kind !== "done" || !this.isCurrent(work, plan) || this.isStopped)) {
          const files = beforeMark ? await changedFiles(work.workdir, useGit, beforeMark).catch(() => null) : null;
          const violation = !files || files.some(f => !inScope(f, scope!));
          this.appendRecord("operation.audit", { operationId: contract.operationId, files, violation, outcome: outcome.kind });
          if (violation && this.isCurrent(work, plan)) { this.markStepFailed(work, step, "scope_violation"); return; }
        }
        if (this.isStopped || !this.isCurrent(work, plan)) return;
        if (contract && outcome.kind !== "done") {
          const issue = byokRunError(engine, outcome, "step");
          const reason = "text" in outcome ? outcome.text : outcome.kind;
          if (reason.includes("awaiting_parallel_reservation") && !this.startedOperations.has(contract.operationId)) {
            this.enqueueStepWait(work, step, null, "awaiting_parallel_reservation");
            return;
          }
          const host = this.opts.planning?.(work);
          if (!issue && host && !this.startedOperations.has(contract.operationId) && host.intent.allowEngineFallback
              && contract.readOnly && !contract.requiresConfirmBeforeSideEffect && !host.intent.pinnedEngine
              && !host.inputs?.reviewerEngines?.includes(engine)
              && (outcome.kind === "down" || /oauth_expired|rate_limited/.test(reason))) {
            this.appendRecord("operation.route_failed", { operationId: contract.operationId, engine, reason });
            this.appendRecord("step.retry", { workId: work.id, stepId: step.id, holdId: step.holdId });
            return;
          }
          this.markStepFailed(work, step, issue?.message ?? engine + " " + reason, issue ?? undefined);
          return;
        }
        if (contract && outcome.kind === "done" && (!outcome.nativeTurnId || !outcome.deliveryId || !outcome.nativeSessionId)) {
          this.markStepFailed(work, step, "missing_delivery_evidence");
          return;
        }
        if (outcome.kind === "done" && step.kind === "review") {
          if (contract) {
            const changes = await changedFiles(work.workdir, useGit, beforeMark, gitCtx).catch(() => null);
            if (!this.isCurrent(work, plan) || this.isStopped) return;
            if (!changes || changes.length) { this.markStepFailed(work, step, "review_scope_violation"); return; }
          }
          let combinedText = outcome.text;
          let combinedUsage = outcome.usage;
          let usageBooked = outcome.usageBooked === true;
          let unbookedUsage = usageBooked ? null : outcome.usage;
          const stripNatureLine = (raw: string): string =>
            step.followup ? raw.replace(/^.*性质\s*[:：].*$/gm, "") : raw;
          let parsedVerdict = parseVerdict(stripNatureLine(combinedText));

          if (!contract && !parsedVerdict && this.withinBudget(work)) {
            const retryOutcome = await this.invokeRunner(
              engine,
              verdictRetryPrompt(combinedText),
              work.workdir,
              this.limits.stepMs,
              { readOnly: true, ...(stepModel ? { model: stepModel } : {}), step, account: { taskId: work.id, category: "verification" }, ...(!work.cwd ? { scratchDir: work.workdir } : {}) },
            );
            if (this.isStopped || isWorkCancelled(work)) return;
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
          if (contract && !parsedVerdict) { this.markStepFailed(work, step, "missing_review_verdict"); return; }
          if (!parsedVerdict) {
            this.insertUserGate(work, step.i + 1, {
              reason: "bad_check",
              act: "检查没给结论，你来定",
              brief: `${ENGINE_NAME[engine]} 问了两次都没给出结论。`,
              text: `${ENGINE_NAME[engine]} 问了两次都没给出结论`,
            });
          } else if (!parsedVerdict.pass && !reviewsWhatWasThere(work, step)) {
            const reviewedTarget = step.inputs
              .map((idx) => work.steps[idx])
              .filter((st): st is Step => Boolean(st) && st.kind !== "gate" && st.kind !== "review")
              .at(-1);
            if (contract && reviewedTarget) {
              const ref = parsedVerdict.counterexample?.failedStepId;
              const matches = step.inputs.map(i => work.steps[i]).filter(s => s.id === ref || s.act === ref);
              const failed = matches.length === 1 ? matches[0] : !ref && step.inputs.length === 1 ? reviewedTarget : undefined;
              if (!failed) { this.markStepFailed(work, step, "ambiguous_review_target"); return; }
              if (!parsedVerdict.counterexample) { this.markStepFailed(work, step, "missing_counterexample"); return; }
              this.rework(work, failed, parsedVerdict.problems, JSON.stringify(parsedVerdict.counterexample));
              return;
            }
            this.scheduleRedoOrGate(work, step, reviewedTarget, parsedVerdict.problems, "check");
            this.recordPledgeBreach(
              work,
              "check",
              `${ENGINE_NAME[engine]} 检查没通过：${shorten(parsedVerdict.problems.join("；") || "没说具体问题", 120)}`,
            );
          }

          if (contract) {
            let pendingReview = false;
            const checks: unknown = JSON.parse(combinedText.match(/^checks\s*[:：]\s*(\[.*\])\s*$/m)?.[1] ?? "null");
            if (!parsedVerdict?.pass || !reviewTargets.length || !Array.isArray(checks) || checks.length !== reviewTargets.length ||
                reviewTargets.some(({ stepId, receiptDigest, criterion, file }, i) => {
                  const check = checks[i];
                  if (check?.stepId !== stepId || check.receiptDigest !== receiptDigest || check.criterion !== criterion ||
                      typeof check.expected !== "string" || (!check.expected.length && file?.kind !== "empty")) return true;
                  const source = plan!.steps.find(s => s.stepId === stepId)!;
                  const input = work.steps.find(s => s.id === stepId)!;
                  const action = source.kind === "external" && this.ledger.all().find(e => e.type === "operation.verified"
                    && e.dispatchId === this.startedOperations.get(source.operationId) && e.ok === true);
                  if (source.kind === "external" && (!action || !action.external || check.actionReceiptId !== action.actionReceiptId)) return true;
                  if (file && (check.path !== file.path || artifactHashes(work.workdir, [file.path])[0][1] !== file.digest)) return true;
                  const observation = action ? canonicalJsonStringify(action.external) : file ?
                    file.kind === "deleted" || file.kind === "binary" ? file.digest : readArtifactText(work.workdir, file.path)
                    : source.readOnly ? input.out : null;
                  if (typeof observation !== "string" || observation !== check.actual) return true;
                  if (file) {
                    const rules = fileRequirements(criterion);
                    const rule = rules.find(r => r.paths.some(name => matchesTarget(name, file.path))) ??
                      (rules.length === 1 && !rules[0].paths.length ? rules[0] : undefined);
                    if (rule?.actionKind && (file.existedBefore === undefined ||
                        actionProblem(rule.actionKind, file.existedBefore || (rule.actionKind === "create" &&
                          this.matterBaselines.get(source.matterId)?.get(file.path) === true),
                          !!file.createdByMatter && this.matterBaselines.get(source.matterId)?.get(file.path) === false) || rule.deleted !== (file.kind === "deleted"))) return true;
                    if (rule?.expected !== undefined) return check.expected !== observation || observation !== rule.expected;
                    if (rule?.simple && rule.paths.length)
                      return check.expected !== observation || (rule.deleted ? file.kind !== "deleted" : file.kind !== "text" || !observation.trim());
                    if (file.kind !== "text") {
                      if (check.expected !== observation || check.observationDigest !== sha256Hex(observation)) return true;
                      const valid = this.opts.verifyDelivery?.([criterion], observation, work.workdir);
                      if (valid === false) return true;
                      if (!valid) pendingReview = true;
                      return false;
                    }
                  }
                  const verdict = verifyAnswer([criterion], observation);
                  if (verdict !== null) return !verdict || check.expected !== observation || verifyAnswer([criterion], check.expected) !== true;
                  if (action) return check.expected !== "sent" || action.digest !== sha256Hex(observation);
                  if (check.expected !== observation) return true;
                  const oracle = this.opts.verifyDelivery?.([criterion], observation, work.workdir);
                  if (oracle === false) return true;
                  if (oracle !== true) {
                    if (/翻译|translate/i.test(criterion) &&
                        (!/\p{L}/u.test(observation) || (/中文|汉语/.test(criterion) && !/\p{Script=Han}/u.test(observation)))) return true;
                    pendingReview = true;
                  }
                  return check.observationDigest !== sha256Hex(observation) || !Array.isArray(check.verifiedFacts) ||
                    !check.verifiedFacts.length || !check.verifiedFacts.every((fact: { clause?: unknown; evidence?: unknown; satisfied?: unknown }) =>
                      fact?.satisfied === true && typeof fact.clause === "string" && typeof fact.evidence === "string" &&
                      [...fact.clause.trim()].length >= 2 && criterion.includes(fact.clause) &&
                      (oracle === true || (/\p{L}/u.test(fact.clause) && /\p{L}/u.test(fact.evidence) &&
                        (!/翻译|translate/i.test(criterion) || (/翻译|translate/i.test(fact.clause) && fact.evidence.trim() === observation.trim())))) &&
                      [...fact.evidence.trim()].length >= ([...observation.trim()].length === 1 ? 1 : 2) && observation.includes(fact.evidence) && fact.evidence !== fact.clause);
                })) { this.markStepFailed(work, step, "missing_review_evidence"); return; }
            this.appendRecord("operation.verified", { dispatchId: this.startedOperations.get(contract.operationId),
              ok: pendingReview ? null : true, pendingReview, checks, digest: sha256Hex(combinedText) });
          }
          this.appendRecord("step.done", {
            workId: work.id,
            stepId: step.id,
            ...(contract && { evidence: this.executionEvidence(work, step, fullDeliveryText(combinedText), combinedText.slice(0, 6000)) }),
            out: contract ? fullDeliveryText(combinedText) : handBack(combinedText),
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
          const summaryOut = contract ? fullDeliveryText(outcome.text) : handBack(outcome.text);
          // Scope attribution and change verification must see the same snapshot.
          const afterMark = beforeMark ? await markDir(work.workdir, useGit, gitCtx).catch(() => null) : null;
          const detectedDiff = beforeMark
            ? await changedFiles(work.workdir, useGit, beforeMark, gitCtx, afterMark).catch(() => null)
            : null;
          if (contract && !contract.readOnly) this.appendRecord("operation.audit", {
            operationId: contract.operationId, files: detectedDiff, violation: !detectedDiff || detectedDiff.some(f => !inScope(f, scope!)), outcome: outcome.kind,
          });
          if (this.isStopped || !this.isCurrent(work, plan)) return;

          const attributedChanged = detectedDiff;

          let verification = await verifyStep({
            kind: step.kind,
            workdir: work.workdir,
            useGit,
            before: beforeMark,
            after: afterMark,
            brief: step.brief,
            acceptance: step.acceptance,
            acceptanceCriteria: contract?.acceptanceCriteria,
            out: summaryOut,
            redo: step.origin === "redo", createdByMatter, initialExistence,
            requireChange: !!contract && !contract.readOnly,
            scope,
            // Files a later step of this work is there to write are not this step's to produce yet.
            later: work.steps
              .filter((st) => st.i > step.i && !st.superseded && st.kind !== "gate" && st.kind !== "review" && st.status !== "done")
              .map((st) => `${st.act}\n${st.brief}`),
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

          if (plan !== work.executionPlan) return;
          if (contract && scope) {
            if (!attributedChanged || attributedChanged.some(f => !inScope(f, scope))) {
              this.markStepFailed(work, step, "scope_violation");
              return;
            }
            const retained = contract.readOnly && this.retainedEvidence.get(this.evidenceKey(contract)) && step.origin === "redo";
            let files = contract.readOnly || contract.kind === "external" ? undefined : artifactHashes(work.workdir, attributedChanged);
            let existing = files?.filter(([name]) => hasBeforeFile(beforeMark!, name)).map(([name]) => name);
            // A retry may continue only the bytes actually left by this matter.
            const produced = files?.filter(([name, digest]) => initialExistence?.get(name) === false && digest !== "deleted" &&
              (!hasBeforeFile(beforeMark!, name) || createdByMatter.has(name)));
            if (produced?.length) {
              this.appendRecord("operation.created_files", { matterId: contract.matterId, operationId: contract.operationId, files: produced });
              if (plan !== work.executionPlan || this.isStopped || isWorkCancelled(work)) return;
            }
            let created = [...createdByMatter];
            if (contract.kind === "external") {
              const dispatchId = this.startedOperations.get(contract.operationId)!;
              const action = this.opts.verifyExternal?.({ operationId: contract.operationId, dispatchId,
                nativeSessionId: outcome.nativeSessionId!, nativeTurnId: outcome.nativeTurnId!, action: contract.act });
              if (attributedChanged.length || !action?.delivered || action.dispatchId !== dispatchId ||
                  action.nativeSessionId !== outcome.nativeSessionId || action.nativeTurnId !== outcome.nativeTurnId ||
                  action.operationId !== contract.operationId || !action.actionReceiptId?.trim() ||
                  this.ledger.all().some(e => e.type === "operation.verified" && e.actionReceiptId === action.actionReceiptId))
                throw Error("external_receipt_missing");
              verification = { ok: true, facts: [action.actionReceiptId], problems: [] };
              const { operationId, nativeSessionId, nativeTurnId, actionReceiptId } = action;
              const external = { operationId, nativeSessionId, nativeTurnId, dispatchId, actionReceiptId };
              this.appendRecord("operation.verified", { dispatchId, ok: true, actionReceiptId, external,
                digest: sha256Hex(canonicalJsonStringify(external)) });
            }
            if (retained) {
              const prior = this.retainedEvidence.get(this.evidenceKey(contract))!;
              if (!prior.files?.length) throw Error("invalid_retained_evidence");
              const evidence = this.evidence.get(prior.stepId);
              if (!evidence || sha256Hex(evidence) !== prior.evidenceDigest ||
                  JSON.parse(evidence).artifactDigest !== sha256Hex(canonicalJsonStringify(prior.files))) throw Error("invalid_retained_evidence");
              files = artifactHashes(work.workdir, prior.files.map(([file]) => file));
              if (!files.length || canonicalJsonStringify(files) !== canonicalJsonStringify(prior.files)) throw Error("artifact_changed");
              const priorEvent = this.ledger.all().find(e => e.type === "operation.verified" && e.dispatchId === JSON.parse(evidence).dispatchId);
              existing = priorEvent?.existing as string[] | undefined;
              created = (priorEvent?.created as string[] | undefined) ?? [];
              const accepted = prior.accepted && priorEvent?.ok === true && !priorEvent.pendingReview;
              verification = { ok: accepted ? true : null, facts: ["原文件摘要匹配"], problems: [] };
            } else if (contract.readOnly && verification && verification.ok !== false) {
              const verdict = verifyAnswer(contract.acceptanceCriteria, summaryOut);
              verification = { ...verification, ok: verdict, facts: [...verification.facts,
                verdict === true ? "验收条件匹配" : "未能验证交付结果"] };
            }
            if (verification?.ok === null && this.opts.verifyDelivery)
              verification = { ...verification, ok: this.opts.verifyDelivery(contract.acceptanceCriteria,
                files?.length === 1 ? readArtifactText(work.workdir, files[0][0]) ?? "" : summaryOut, work.workdir) };
            const pendingReview = verification?.ok === null;
            if (!verification || (!pendingReview && typeof verification.ok !== "boolean")) {
              this.markStepFailed(work, step, "unverified");
              return;
            }
            if (verification.ok === false) {
              if (contract.readOnly) this.markStepFailed(work, step, "invalid_output");
              else this.rework(work, step, verification.problems);
              return;
            }
            if (contract.kind !== "external") {
              const digest = contract.readOnly && !retained ? sha256Hex(summaryOut) : sha256Hex(canonicalJsonStringify(files));
              if (!this.isCurrent(work, plan) || this.isStopped) return;
              if (!digest || (!contract.readOnly && !attributedChanged.length)) { this.markStepFailed(work, step, "missing_artifact"); return; }
              this.appendRecord("operation.verified", { dispatchId: this.startedOperations.get(contract.operationId), ok: pendingReview ? null : true, pendingReview, digest, files, retained, existing, created });
            }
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
            ...(contract && { evidence: this.executionEvidence(work, step, summaryOut, outcome.text.slice(0, 6000)) }),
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
            if (pinnedToEngine || step.avoid?.length) {
              this.markStepFailed(
                work,
                step,
                pinnedToEngine
                  ? `${ENGINE_NAME[engine]} 做「${step.act}」超时停掉了，先停下，可以重试`
                  : `「${step.act}」换人后又超时了，先停下，可以重试`,
              );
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
            if (pinnedToEngine) {
              this.markStepFailed(work, step, `${ENGINE_NAME[engine]} 现在用不了（${this.down[engine]!.why}），已停止执行（未自动切换其他 Agent）`);
              return;
            }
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
          } else if (!pinnedToEngine && !step.avoid?.length) {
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
      } catch (error) {
        if (!this.isStopped && this.isCurrent(work, plan) && step.status === "run")
          this.markStepFailed(work, step, "execution_verification_failed: " + shorten(String(error), 160));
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
      ...(spec.reason === "accept" && work.executionPlan && {
        planId: work.executionPlan.planId, matterId: work.executionPlan.matterId, matterRevision: work.executionPlan.matterRevision,
        acceptanceDigest: this.acceptanceDigest(work, work.executionPlan, spec.brief),
      }),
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
