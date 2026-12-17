import type { RoutingBudgetController } from "./routing-budget.js";
import {
  canonicalJsonStringify, validateStepApprovalGrant7Checks, verifyBridgeAdmissionPrecondition,
  type BridgeAdmissionPrecondition, type HostAuthContext, type SessionRef,
} from "./portable/contracts-v2.js";
import { createHash } from "node:crypto";
import { DEFAULT_QUOTA_PRESSURE_PERCENT, validateUsageTokens, type TaskBudgetController } from "./budget.js";
import {
  computeCodexBillingTokens,
  evaluateCodexShadowAdvice,
  summarizeCodexShadowRecords,
  type CodexShadowAdvice,
  type CodexShadowSummary,
  type ContextHandoffMetadata,
  type DispatchOutcomeInput,
  type DispatchOutcomeRecord,
} from "./codex-shadow.js";
import type { Ledger } from "./scheduler/ledger.js";
import { ENGINE_NAME, SCHEDULER_ENGINES, type SchedulerEngineId, type Usage } from "./scheduler/types.js";
import { isSyntheticSession, normalizeWorkspacePath, type SessionCard, type SessionSnapshotReader } from "./snapshot.js";

export const MAX_DISPATCH_CANDIDATES = 5;
const HOT_CACHE_WEIGHT = 0.1, NEW_SESSION_BOOTSTRAP_TOKENS = 1_200, DEFAULT_OUTPUT_TOKENS = 600;

export type DispatchAction = "resume_hot" | "resume_cold" | "open_new";
export type DispatchAdmission = "dispatch_now" | "enqueue" | "none";
export type DispatchStatus = "dispatched" | "queued" | "target_unavailable" | "delivery_uncertain" | "budget_exceeded";

export type DispatchCostEstimate = {
  action: DispatchAction; estimatedTokens: number; contextReadTokens: number; promptTokens: number; expectedOutputTokens: number;
};
export type DispatchCandidate = {
  session: SessionCard; score: number; matchedFiles: string[]; matchedKeywords: string[]; estimate: DispatchCostEstimate;
};
/** Copy of one ranked candidate as seen by the decision, so the record stays auditable after the snapshot moves on. */
export type DispatchCandidateSnapshot = Readonly<{
  sessionId: string; engine: SchedulerEngineId; computerId: string; lifecycle: SessionCard["lifecycle"]; cacheState: SessionCard["cacheState"];
  contextTokens: number; turnCount: number; lastActivityAt: number; score: number;
  matchedFiles: readonly string[]; matchedKeywords: readonly string[]; action: DispatchAction; estimatedTokens: number;
}>;
export type DispatchRecord = Readonly<{
  accountScope?: string | null; operationId?: string; payloadDigest?: string; delivery?: Extract<DeliveryOutcome, { status: "delivered" }>;
  dispatchId: string; taskId: string; createdAt: number; snapshotDigest: string;
  /** Candidate cards (≤ MAX_DISPATCH_CANDIDATES) used by this decision. */
  candidates: readonly DispatchCandidateSnapshot[];
  /** Pinned session / engine from the request; unchanged by availability so a refusal still names the original target. */
  requestedSessionId: string | null; requestedEngine: SchedulerEngineId | null;
  selectedSessionId: string | null; computerId: string | null; engine: SchedulerEngineId; action: DispatchAction;
  admission: DispatchAdmission; status: DispatchStatus; reasonCode: DispatchReasonCode; unavailableCause?: import("./dispatch.js").UnavailableCause; reason: string;
  estimatedTokens: number; estimate: DispatchCostEstimate | null;
  actualTokens: number | null;
  /** Codex billing-equivalent actual tokens (U + 0.1R + W + 8O) when reconciled with raw Usage on codex; null otherwise. */
  actualBillingTokens: number | null;
  /** (estimated − actual) / actual after reconcileTokens; positive = over-estimate. null until reconciled or when actual is 0. */
  estimateRelativeError: number | null;
  /** Non-invasive Codex shadow-mode comparison (never alters routing in shadow v1); null for non-Codex or fresh dispatches. */
  shadowAdvice: CodexShadowAdvice | null;
  /** Post-run acceptance & rework telemetry recorded via recordOutcome; null until recorded. */
  outcome: DispatchOutcomeRecord | null;
  provenanceBanner: string;
}>;
export type QueuedDispatchItem = Readonly<{
  targetRef: SessionRef;
  dispatchId: string; taskId: string; sessionId: string; engine: SchedulerEngineId;
  prompt: string; decoratedPrompt: string; enqueuedAt: number; record: DispatchRecord;
  promptTokens?: number; expectedOutputTokens?: number;
  expectedFollowupSteps?: number; contextHandoff?: ContextHandoffMetadata;
}>;
/**
 * Result of handing a decorated prompt to a native session. `delivered` may name what actually received it (the new
 * session for `open_new`, the computer it ran on, a transport delivery id) so run records can show it; the decision
 * engine itself does not act on those fields.
 */
export type DeliveryOutcome =
  | { status: "delivered"; sessionId?: string; computerId?: string; deliveryId?: string; engine?: SchedulerEngineId; operationId?: string; dispatchId?: string; nativeTurnId?: string }
  | { status: "target_unavailable"; detail?: string }
  | { status: "delivery_uncertain"; detail?: string };

/** What `deliver` is asked to hand over; `computerId` is the session's computer, or the requested one for `open_new`. */
export type FrozenDispatch = Readonly<{
  taskId: string; prompt: string; computerId: string; sessionId: string | null; admissionPrecondition: BridgeAdmissionPrecondition;
}>;
type ResolveDispatch = (operationId: string) => FrozenDispatch | undefined;
function payloadDigest(req: Omit<DispatchRequest, "deliver">) {
  return createHash("sha256").update(canonicalJsonStringify([req.taskId, req.prompt, req.workspaceDir,
    req.computerId ?? null, req.targetSessionId ?? null, req.admissionPrecondition ?? null])).digest("hex");
}

export type DeliveryTarget = {
  admissionPrecondition?: BridgeAdmissionPrecondition; operationId?: string; authorizationRevision?: number;
  beforeSend?: () => void;
  dispatchId: string; taskId: string; sessionId: string | null; computerId: string | null;
  engine: SchedulerEngineId; action: DispatchAction; decoratedPrompt: string;
};
/** Delivery callback that may await real bridge or native CLI acknowledgement. */
export type AsyncDeliveryFn = (target: DeliveryTarget) => Promise<DeliveryOutcome> | DeliveryOutcome;

import { assertDispatchAdmission } from "./dispatch.js";
export type DispatchRequest = {
  admissionPrecondition?: BridgeAdmissionPrecondition;
  dispatchId?: string; taskId: string; prompt: string; workspaceDir: string;
  /** Computer to open a new session on when no existing session is chosen; recorded as the dispatch's computerId. */
  computerId?: string;
  targetFiles?: readonly string[]; workItemId?: string; targetSessionId?: string;
  engine?: SchedulerEngineId; allowEngineFallback?: boolean; availableEngines?: readonly SchedulerEngineId[];
  /** Utilization % above which fallback-enabled requests route away from a pressured engine. */
  quotaPressureThreshold?: number;
  promptTokens?: number; expectedOutputTokens?: number;
  /** Optional shadow-mode hints for Codex resume-vs-fresh cost comparison (does not change actual routing). */
  expectedFollowupSteps?: number; contextHandoff?: ContextHandoffMetadata;
  deliver?: (target: DeliveryTarget) => DeliveryOutcome;
};
export type AsyncDispatchRequest = Omit<DispatchRequest, "deliver"> & { deliver?: AsyncDeliveryFn };
export type DispatchDecision = {
  status: DispatchStatus; admission: DispatchAdmission; selectedSession: SessionCard | null;
  engine: SchedulerEngineId; action: DispatchAction; candidates: DispatchCandidate[];
  decoratedPrompt: string; reason: string; record: DispatchRecord;
};

// ---------------------------------------------------------------------------------------------
// Reason sentences: the single place where user-facing wording lives (one sentence per outcome).
// ---------------------------------------------------------------------------------------------
export type DispatchReasonLocale = "en" | "zh";
export type DispatchReasonCode = "resume" | "queued" | "drained" | "open_new" | "target_unavailable" | "delivery_uncertain" | "budget_exceeded";
export type DispatchEvidence =
  | { kind: "files"; items: readonly string[] } | { kind: "keywords"; items: readonly string[] }
  | { kind: "work_item" } | { kind: "workspace" } | { kind: "explicit" };
export type UnavailableCause = "missing" | "archived" | "engine" | "computer" | "engine_mismatch" | "no_engine" | "busy" | "transport";
export type UncertainCause = "in_progress" | "unconfirmed" | "threw" | "drain_error";
export type DispatchTarget = { sessionId: string | null; engine: SchedulerEngineId };
export type DispatchReasonInput =
  | { code: "resume"; target: DispatchTarget; evidence: DispatchEvidence; cache: "hot" | "cold"; tokens: number; substitutedFrom?: SchedulerEngineId; substitutedQuotaPercent?: number }
  | { code: "queued"; target: DispatchTarget; busy: "working" | "waiting_user" | "pending"; tokens: number }
  | { code: "drained"; target: DispatchTarget; cache: "hot" | "cold"; tokens: number }
  | {
      code: "open_new";
      target: DispatchTarget;
      tokens: number;
      substitutedFrom?: SchedulerEngineId;
      substitutedQuotaPercent?: number;
      overrideFromSessionId?: string;
      overrideBoundaryTier?: string;
      overrideSavingsPct?: number;
    }
  | { code: "target_unavailable"; target: DispatchTarget; cause: UnavailableCause; detail?: string }
  | { code: "delivery_uncertain"; target: DispatchTarget; cause: UncertainCause; detail?: string }
  | { code: "budget_exceeded"; target: DispatchTarget; taskId: string; maxTokens: number; usedTokens: number; tokens: number };

const list2 = (items: readonly string[]) => items.slice(0, 2).join(", ");
const fmt = (n: number) => Math.round(n).toLocaleString("en-US");

export const DISPATCH_REASON_TEMPLATES: Record<DispatchReasonLocale, (r: DispatchReasonInput) => string> = {
  en: r => {
    const E = ENGINE_NAME[r.target.engine];
    const target = r.target.sessionId ? `${r.target.sessionId} on ${E}` : `a new ${E} session`;
    const subPct = "substitutedQuotaPercent" in r && typeof r.substitutedQuotaPercent === "number" ? `${Math.round(r.substitutedQuotaPercent)}% quota used, ` : "";
    const sub = "substitutedFrom" in r && r.substitutedFrom ? ` instead of ${ENGINE_NAME[r.substitutedFrom]} (${subPct}fallback allowed)` : "";
    const cache = (c: "hot" | "cold") => (c === "hot" ? "its cache is still hot" : "its cache has gone cold so the context will be re-read");
    switch (r.code) {
      case "resume": {
        const ev = r.evidence.kind === "files" ? `it recently touched ${list2(r.evidence.items)}`
          : r.evidence.kind === "keywords" ? `its recent work mentions ${list2(r.evidence.items)}`
          : r.evidence.kind === "work_item" ? "it is working on the same work item"
          : r.evidence.kind === "workspace" ? "it works in the same folder" : "you picked this session";
        return `Resume ${target}${sub}: ${ev}, ${cache(r.cache)}, about ${fmt(r.tokens)} tokens`;
      }
      case "queued": {
        const busy = r.busy === "working" ? "in the middle of a turn" : r.busy === "waiting_user" ? "waiting for your reply" : "about to start Next's previous dispatch";
        return `Queued for ${target}: it is ${busy}, so this will be sent once it is idle (about ${fmt(r.tokens)} tokens)`;
      }
      case "drained": return `Sent the queued task to ${target}: it is idle now, ${cache(r.cache)}, about ${fmt(r.tokens)} tokens`;
      case "open_new": {
        if (r.overrideFromSessionId) {
          const pct = typeof r.overrideSavingsPct === "number" && r.overrideSavingsPct > 0 ? ` (~${Math.round(r.overrideSavingsPct)}% cheaper)` : "";
          const tier = r.overrideBoundaryTier ? ` [${r.overrideBoundaryTier}]` : "";
          return `Open ${target}${sub}: existing session ${r.overrideFromSessionId} is too cold or bloated${tier}, so starting fresh is estimated better${pct} (about ${fmt(r.tokens)} tokens)`;
        }
        return `Open ${target}${sub}: no existing session matches this folder, about ${fmt(r.tokens)} tokens`;
      }
      case "target_unavailable": {
        const cause = { busy: "session busy", missing: "session not found", archived: "session archived", engine: "engine not ready or out of quota", computer: "computer offline",
          engine_mismatch: "the session runs a different engine than requested", no_engine: "no engine is ready or has quota", transport: r.detail ?? "offline" }[r.cause];
        const head = r.cause === "no_engine" ? `Not sent: ${cause}` : `Not sent: ${r.target.sessionId ? target : E} is unavailable (${cause})`;
        return `${head}, and Next will not switch to another session, engine, or computer`;
      }
      case "delivery_uncertain": {
        const cause = r.cause === "in_progress" ? "delivery in progress" : r.detail ?? (r.cause === "threw" ? "transport error" : "unconfirmed");
        return `Not confirmed: ${target} has not acknowledged delivery (${cause}), and Next will not resend or switch targets`;
      }
      case "budget_exceeded":
        return `Not sent: task ${r.taskId} would exceed its ${fmt(r.maxTokens)}-token budget (${fmt(r.usedTokens)} used, about ${fmt(r.tokens)} more needed)`;
    }
  },
  zh: r => {
    const E = ENGINE_NAME[r.target.engine];
    const target = r.target.sessionId ? `${r.target.sessionId}（${E}）` : `新的 ${E} 会话`;
    const subPct = "substitutedQuotaPercent" in r && typeof r.substitutedQuotaPercent === "number" ? `额度已用 ${Math.round(r.substitutedQuotaPercent)}%，` : "";
    const sub = "substitutedFrom" in r && r.substitutedFrom ? `，代替 ${ENGINE_NAME[r.substitutedFrom]}（${subPct}你允许替换）` : "";
    const cache = (c: "hot" | "cold") => (c === "hot" ? "缓存还热" : "缓存已冷，需要重读上下文");
    switch (r.code) {
      case "resume": {
        const ev = r.evidence.kind === "files" ? `它刚改过 ${list2(r.evidence.items)}`
          : r.evidence.kind === "keywords" ? `它最近的工作提到 ${list2(r.evidence.items)}`
          : r.evidence.kind === "work_item" ? "它在做同一个工作项"
          : r.evidence.kind === "workspace" ? "它在同一个文件夹里工作" : "你指定了这个会话";
        return `接 ${target}${sub}：${ev}，${cache(r.cache)}，预计约 ${fmt(r.tokens)} Token`;
      }
      case "queued": {
        const busy = r.busy === "working" ? "正在干活" : r.busy === "waiting_user" ? "在等你回复" : "刚收到 Next 上一条派发、还没开始";
        return `排队等 ${target}：它${busy}，空闲后再发，预计约 ${fmt(r.tokens)} Token`;
      }
      case "drained": return `把排队任务发给 ${target}：它现在空闲，${cache(r.cache)}，预计约 ${fmt(r.tokens)} Token`;
      case "open_new": {
        if (r.overrideFromSessionId) {
          const pct = typeof r.overrideSavingsPct === "number" && r.overrideSavingsPct > 0 ? `（预计省约 ${Math.round(r.overrideSavingsPct)}%）` : "";
          const tier = r.overrideBoundaryTier ? `，命中 ${r.overrideBoundaryTier}` : "";
          return `新开${target}${sub}：旧会话 ${r.overrideFromSessionId} 缓存已冷或上下文膨胀${tier}，改用新开更省${pct}，预计约 ${fmt(r.tokens)} Token`;
        }
        return `新开${target}${sub}：没有匹配这个文件夹的会话，预计约 ${fmt(r.tokens)} Token`;
      }
      case "target_unavailable": {
        const cause = { busy: "会话正在使用", missing: "找不到这个会话", archived: "会话已归档", engine: "引擎未就绪或额度用完", computer: "电脑离线",
          engine_mismatch: "会话的引擎与指定的不同", no_engine: "没有就绪且有额度的引擎", transport: r.detail ?? "离线" }[r.cause];
        const head = r.cause === "no_engine" ? `没有发出：${cause}` : `没有发出：${r.target.sessionId ? target : E} 不可用（${cause}）`;
        return `${head}，Next 不会改派到其他会话、引擎或电脑`;
      }
      case "delivery_uncertain": {
        const cause = r.cause === "in_progress" ? "正在发送" : r.detail ?? (r.cause === "threw" ? "传输出错" : "未确认");
        return `未确认送达：${target} 还没回执（${cause}），Next 不会重发或改派`;
      }
      case "budget_exceeded":
        return `没有发出：任务 ${r.taskId} 会超出 ${fmt(r.maxTokens)} Token 预算（已用 ${fmt(r.usedTokens)}，还需约 ${fmt(r.tokens)}）`;
    }
  },
};

function singleSentence(raw: string, locale: DispatchReasonLocale): string {
  if (locale === "zh") {
    const cleaned = raw.replace(/\s+/g, " ").replace(/[。！？]+(?=\S)|[.!?]+(?=\s+\S)/g, "；").trim().replace(/[.!?。！？;；]+$/, "");
    return `${cleaned || "已记录派发决定"}。`;
  }
  const cleaned = raw.replace(/\s+/g, " ").replace(/[.!?。！？]+(?=\s+\S)/g, ";").trim().replace(/[.!?。！？;；]+$/, "");
  return `${cleaned || "Dispatch decision recorded"}.`;
}

/** Builds the one-sentence, never-empty reason for a dispatch outcome from DISPATCH_REASON_TEMPLATES. */
export function formatDispatchReason(input: DispatchReasonInput, locale: DispatchReasonLocale = "en"): string {
  return singleSentence(DISPATCH_REASON_TEMPLATES[locale](input), locale);
}

function requireNonNegFinite(val: number, name: string): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  return Math.round(val);
}

/**
 * Cache rule: resume_hot reads the cached context at HOT_CACHE_WEIGHT, resume_cold re-reads (re-writes the cache for) the
 * full context, open_new pays only a fresh bootstrap prompt. All three add the task prompt and the expected output.
 */
export function estimateDispatchCost(
  action: DispatchAction, contextTokens: number, prompt: string,
  overrides: { promptTokens?: number; expectedOutputTokens?: number } = {},
): DispatchCostEstimate {
  const clampedCtx = requireNonNegFinite(contextTokens, "contextTokens");
  const promptTokens = overrides.promptTokens !== undefined ? requireNonNegFinite(overrides.promptTokens, "promptTokens") : Math.max(1, Math.ceil(prompt.length / 4));
  const expectedOutputTokens = overrides.expectedOutputTokens !== undefined ? requireNonNegFinite(overrides.expectedOutputTokens, "expectedOutputTokens") : DEFAULT_OUTPUT_TOKENS;
  const contextReadTokens = action === "resume_hot" ? Math.round(clampedCtx * HOT_CACHE_WEIGHT)
    : action === "resume_cold" ? clampedCtx : NEW_SESSION_BOOTSTRAP_TOKENS;
  return { action, estimatedTokens: contextReadTokens + promptTokens + expectedOutputTokens, contextReadTokens, promptTokens, expectedOutputTokens };
}

export const DISPATCH_PROVENANCE_LABEL = "Dispatched by Next";
export function formatProvenanceBanner(meta: { dispatchId: string; taskId: string; engine: SchedulerEngineId; action: DispatchAction; sessionId: string | null }): string {
  return `[${DISPATCH_PROVENANCE_LABEL} | id=${meta.dispatchId} | task=${meta.taskId} | engine=${meta.engine} | action=${meta.action} | target=${meta.sessionId ?? "new"}]`;
}

const extractKeywords = (text: string): string[] => [...new Set(text.toLowerCase().match(/[a-z0-9_/-]{3,}|[\u3400-\u9fff]{2,}/g) ?? [])].slice(0, 32);

function dirsCompatible(sessionDir: string, requestDir: string): boolean {
  const a = normalizeWorkspacePath(sessionDir), b = normalizeWorkspacePath(requestDir);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function computeSnapshotDigest(cards: readonly SessionCard[]): string {
  const rows = [...cards].sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    .map(c => `${c.sessionId}:${c.engine}:${c.lifecycle}:${c.cacheState}:${c.turnCount}:${c.contextTokens}:${c.lastActivityAt}`);
  return createHash("sha256").update(rows.join("|"), "utf8").digest("hex").slice(0, 16);
}

/** Any observed change of this signature after a confirmed delivery means the target has picked the dispatch up. */
const sessionLockKey = (card: Pick<SessionCard, "accountScope" | "computerId" | "engine" | "sessionId">) => canonicalJsonStringify([card.accountScope ?? null, card.computerId, card.engine, card.sessionId]);
const activitySignature = (c: SessionCard) => `${c.turnCount}:${c.lifecycle}:${c.lastActivityAt}:${c.activeTurnId ?? ""}`;

const snapshotCandidate = (c: DispatchCandidate): DispatchCandidateSnapshot => Object.freeze({
  sessionId: c.session.sessionId, engine: c.session.engine, computerId: c.session.computerId, lifecycle: c.session.lifecycle,
  cacheState: c.session.cacheState, contextTokens: c.session.contextTokens, turnCount: c.session.turnCount, lastActivityAt: c.session.lastActivityAt,
  score: c.score, matchedFiles: Object.freeze([...c.matchedFiles]), matchedKeywords: Object.freeze([...c.matchedKeywords]),
  action: c.estimate.action, estimatedTokens: c.estimate.estimatedTokens,
});

type Commit = { record: DispatchRecord; enqueue?: QueuedDispatchItem; dequeue?: { sessionId: string; dispatchId: string }; hold?: { accountScope?: string | null; sessionId: string; signature: string } };
const DISPATCH_LEDGER_EVENT = "dispatch.commit";

/**
 * Idle-only admission: a session accepts a dispatch only when it is not working / waiting_user, no delivery to it is in
 * flight, and it has shown activity since Next's last confirmed delivery. Automatic ranking never offers a busy session;
 * an explicitly pinned busy session gets the task queued (never interrupted) and drained once it is idle.
 */
export type CodexRoutingPolicy = import("./dispatch.js").CodexRoutingPolicy;

class DispatchState {
  readonly records = new Map<string, DispatchRecord>();
  readonly inFlightIds = new Set<string>();
  readonly deliveringSessions = new Map<string, string>();
  readonly holds = new Map<string, string>();
  readonly queues = new Map<string, QueuedDispatchItem[]>();
  readonly planning = new Set<string>();
  seq = 0n;
}
const ledgerStates = new WeakMap<Ledger, DispatchState>();

export class DispatchDecisionEngine {
  private readonly state: DispatchState;
  private readonly snapshots: SessionSnapshotReader;
  private readonly budget: TaskBudgetController | RoutingBudgetController | null;
  private readonly isEngineReady: ((engine: SchedulerEngineId) => boolean) | null;
  private readonly isComputerReady: ((computerId: string) => boolean) | null;
  private readonly ledger: Ledger | null;
  private readonly locale: DispatchReasonLocale;
  private readonly quotaPressureThreshold: number;
  private readonly codexRoutingPolicy: CodexRoutingPolicy;
  private readonly resolveOperation?: ResolveDispatch;
  private readonly hostAuth?: () => HostAuthContext;
  private readonly now: () => number;

  constructor(options: {
    resolveOperation?: ResolveDispatch;
    hostAuth?: () => HostAuthContext;
    snapshots: SessionSnapshotReader; budget?: TaskBudgetController | RoutingBudgetController | null; isEngineReady?: (engine: SchedulerEngineId) => boolean;
    isComputerReady?: (computerId: string) => boolean; ledger?: Ledger | null; reasonLocale?: DispatchReasonLocale;
    quotaPressureThreshold?: number; codexRoutingPolicy?: CodexRoutingPolicy; now?: () => number;
  }) {
    this.snapshots = options.snapshots; this.budget = options.budget ?? null;
    this.isEngineReady = options.isEngineReady ?? null; this.isComputerReady = options.isComputerReady ?? null;
    this.ledger = options.ledger ?? null; this.locale = options.reasonLocale ?? "en";
    this.quotaPressureThreshold = options.quotaPressureThreshold ?? DEFAULT_QUOTA_PRESSURE_PERCENT;
    this.codexRoutingPolicy = options.codexRoutingPolicy ?? "shadow";
    this.resolveOperation = options.resolveOperation;
    this.hostAuth = options.hostAuth;
    this.now = options.now ?? Date.now;
    const shared = this.ledger && ledgerStates.get(this.ledger);
    this.state = shared ?? new DispatchState();
    if (shared) return;
    if (this.ledger) ledgerStates.set(this.ledger, this.state);
    for (const entry of this.ledger?.all() ?? []) if (entry.type === DISPATCH_LEDGER_EVENT) this.replay(entry as unknown as Commit);
  }

  private targetCard(req: Omit<DispatchRequest, "deliver">, sessionId: string) {
    const auth = this.hostAuth?.();
    const engine = req.admissionPrecondition?.step.pinnedEngine ?? req.engine;
    const computerId = req.computerId ?? auth?.defaultComputerId;
    const strict = !!req.targetSessionId || !req.allowEngineFallback;
    const ref = engine && computerId && strict
      ? { sessionId, engine, computerId, accountScope: auth?.accountScope ?? null } : undefined;
    const card = (ref && this.snapshots.getByRef?.(ref)) ?? this.snapshots.get(sessionId);
    if (!card) return;
    if (card.sessionId !== sessionId || (computerId && card.computerId !== computerId) ||
        (strict && engine && card.engine !== engine) || (req.targetSessionId && req.engine && card.engine !== req.engine) ||
        (card.accountScope ?? null) !== (auth?.accountScope ?? null)) throw Error("unauthorized_target");
    return card;
  }

  private eligibleSessions(req: Omit<DispatchRequest, "deliver">) {
    const auth = this.hostAuth?.();
    return this.snapshots.list({ includeArchived: false }).filter(card =>
      (card.accountScope ?? null) === (auth?.accountScope ?? null) &&
      (!auth || (auth.authorizedComputerIds.includes(card.computerId) && auth.authorizedEngines.includes(card.engine) &&
        card.workspaceDir === req.workspaceDir)) && (!req.computerId || card.computerId === req.computerId));
  }

  selectCandidates(req: Omit<DispatchRequest, "deliver">): DispatchCandidate[] {
    if (req.promptTokens !== undefined) requireNonNegFinite(req.promptTokens, "promptTokens");
    if (req.expectedOutputTokens !== undefined) requireNonNegFinite(req.expectedOutputTokens, "expectedOutputTokens");
    const targetFiles = (req.targetFiles ?? []).map(f => f.replace(/\\/g, "/").trim()).filter(Boolean);
    const keywords = extractKeywords(req.prompt), restrictEngine = req.engine && !req.allowEngineFallback ? req.engine : null;
    const threshold = req.quotaPressureThreshold ?? this.quotaPressureThreshold;
    const pool = req.availableEngines ?? SCHEDULER_ENGINES;
    const avoidPressured = Boolean(req.allowEngineFallback) && this.hasUnpressuredAlternative(pool, req.availableEngines, threshold);
    const scored: DispatchCandidate[] = [];
    for (const session of this.eligibleSessions(req)) {
      if (req.admissionPrecondition && (session.computerId !== req.computerId || session.workspaceDir !== req.workspaceDir)) continue;
      if (session.lifecycle === "archived" || (restrictEngine && session.engine !== restrictEngine) || this.busyState(session) !== null) continue;
      if (isSyntheticSession({ sessionId: session.sessionId, workspaceDir: session.workspaceDir, humanMessage: session.lastHumanMessage })) continue;
      if (this.unusableCause(session, req.availableEngines)) continue;
      if (avoidPressured && this.enginePressured(session.engine, threshold)) continue;
      const sameWorkspace = dirsCompatible(session.workspaceDir, req.workspaceDir);
      const isAbs = (p: string) => p.startsWith("/") || /^[a-zA-Z]:\//.test(p);
      const matchedFiles = targetFiles.filter(tf => session.touchedFiles.some(sf => {
        if (sameWorkspace) return sf === tf || sf.endsWith(`/${tf}`) || tf.endsWith(`/${sf}`);
        // Across different worktrees/folders, relative file paths refer to different files and must never match.
        return isAbs(tf) && isAbs(sf) && sf === tf;
      }));
      const sameWorkItem = Boolean(req.workItemId && session.workItemId === req.workItemId);
      if (!sameWorkspace && !sameWorkItem && matchedFiles.length === 0) continue;
      const haystack = [session.lastHumanMessage ?? "", session.gitContext?.branch ?? "", ...session.touchedFiles].join(" ").toLowerCase();
      const matchedKeywords = keywords.filter(kw => haystack.includes(kw));
      const action: DispatchAction = session.cacheState === "hot" ? "resume_hot" : "resume_cold";
      const estimate = estimateDispatchCost(action, session.contextTokens, req.prompt, req);
      const lifecycleScore = session.lifecycle === "idle_open" ? 18 : session.lifecycle === "closed_recoverable" ? 12 : 4;
      const score = (sameWorkItem ? 50 : 0) + (sameWorkspace ? 25 : 0) + matchedFiles.length * 20 + matchedKeywords.length * 6 + lifecycleScore + (session.cacheState === "hot" ? 15 : 0);
      scored.push({ session, score, matchedFiles, matchedKeywords, estimate });
    }
    return scored.sort((a, b) => b.score - a.score || a.estimate.estimatedTokens - b.estimate.estimatedTokens).slice(0, MAX_DISPATCH_CANDIDATES);
  }

  decide(req: DispatchRequest): DispatchDecision {
    const planned = this.reserveDecision(req);
    if (planned.kind === "settled") return planned.decision;
    try {
      return this.deliverImmediate(planned.ctx, planned.selectedSession, planned.engine, planned.action, planned.estimate, planned.success, req.deliver);
    } finally { this.releaseSession(planned.ctx.dispatchId, planned.ctx.lockKey); }
  }

  /** Async counterpart to `decide` for real bridges and CLI runners whose delivery confirmation takes time. */
  async decideAsync(req: AsyncDispatchRequest): Promise<DispatchDecision> {
    const planned = this.reserveDecision(req);
    if (planned.kind === "settled") return planned.decision;
    try {
      return await this.deliverImmediateAsync(planned.ctx, planned.selectedSession, planned.engine, planned.action, planned.estimate, planned.success, req.deliver);
    } finally { this.releaseSession(planned.ctx.dispatchId, planned.ctx.lockKey); }
  }

  private verifyFrozen(req: Omit<DispatchRequest, "deliver">) {
    const pre = req.admissionPrecondition!;
    const frozen = this.resolveOperation?.(pre.step.operationId);
    if (!frozen || canonicalJsonStringify(pre) !== canonicalJsonStringify(frozen.admissionPrecondition)
      || frozen.taskId !== req.taskId || frozen.prompt !== req.prompt || frozen.computerId !== req.computerId
      || frozen.sessionId !== (req.targetSessionId ?? null)) throw Error("dispatch_payload_mismatch");
    const current = req.targetSessionId ? this.targetCard(req, req.targetSessionId) : null;
    if (current && (current.workspaceDir !== req.workspaceDir || current.computerId !== frozen.computerId
      || current.engine !== req.engine || current.lifecycle === "archived")) throw Error("dispatch_identity_changed");
    const auth = this.hostAuth!();
    if (current && (current.accountScope ?? null) !== auth.accountScope) throw Error("unauthorized_target");
    if (auth.defaultComputerId !== frozen.computerId || !auth.authorizedComputerIds.includes(frozen.computerId)) throw Error("computer_revoked");
    assertDispatchAdmission(pre, auth, this.now(), !current || (current.lifecycle !== "working" && current.lifecycle !== "waiting_user"));
    return auth.accountScope;
  }

  private transport(ctx: DecisionContext, target: DeliveryTarget): DeliveryTarget {
    const { req } = ctx;
    const pre = req.admissionPrecondition;
    if (!pre) return target;
    const beforeSend = () => {
      if (ctx.admitted || !this.state.inFlightIds.has(target.dispatchId)) throw Error("inactive_dispatch");
      const accountScope = this.verifyFrozen(req);
      if (target.engine !== req.engine || target.sessionId !== (req.targetSessionId ?? null)
          || target.computerId !== req.computerId || (target.sessionId && !this.targetCard(req, target.sessionId)))
        throw Error("dispatch_identity_changed");
      if (target.sessionId && (!ctx.lockKey || this.state.deliveringSessions.get(ctx.lockKey) !== target.dispatchId))
        throw Error("session_not_owned");
      const owner = this.state.records.get(target.dispatchId);
      if (owner?.operationId !== pre.step.operationId || owner.status !== "delivery_uncertain" || ctx.admitted)
        throw Error("inactive_dispatch");
      ctx.accountScope = accountScope;
      ctx.admitted = true;
    };
    return { ...target, admissionPrecondition: pre, operationId: pre.step.operationId,
      authorizationRevision: pre.step.expectedAuthorizationRevision, beforeSend };
  }

  private verifyDelivery(ctx: DecisionContext, result: DeliveryOutcome): DeliveryOutcome {
    const pre = ctx.req.admissionPrecondition;
    if (!pre) return result;
    if (result.status !== "delivered") return ctx.admitted ? { status: "delivery_uncertain" } : result;
    if (!ctx.admitted || !result.deliveryId?.trim() || !result.sessionId?.trim() || !result.nativeTurnId?.trim()
      || result.operationId !== pre.step.operationId || result.dispatchId !== ctx.dispatchId
      || result.computerId !== ctx.req.computerId || result.engine !== ctx.req.engine
      || (ctx.req.targetSessionId && result.sessionId !== ctx.req.targetSessionId)
      || [...this.state.records.values()].some(r => r.delivery?.deliveryId === result.deliveryId ||
        (r.delivery && (r.accountScope ?? null) === ctx.accountScope && r.delivery.computerId === result.computerId &&
         r.delivery.engine === result.engine && r.delivery.sessionId === result.sessionId && r.delivery.nativeTurnId === result.nativeTurnId)))
      return { status: "delivery_uncertain", detail: "missing_or_mismatched_receipt" };
    ctx.delivery = Object.freeze({ ...result });
    return result;
  }

  private releaseSession(dispatchId: string, sessionId?: string) {
    if (sessionId && this.state.deliveringSessions.get(sessionId) === dispatchId)
      this.state.deliveringSessions.delete(sessionId);
  }

  private reserveDecision(req: DispatchRequest | AsyncDispatchRequest): PlannedDispatch {
    const operation = req.admissionPrecondition?.step.operationId;
    if (operation && this.state.planning.has(operation)) {
      const reserved = [...this.state.records.values()].find(r => r.operationId === operation && r.status === "delivery_uncertain");
      if (!reserved) throw Error("operation_in_progress");
      return this.planDecision(req);
    }
    if (operation) this.state.planning.add(operation);
    try {
      const plan = this.planDecision(req);
      if (plan.kind === "settled") return plan;
      const { ctx, selectedSession, engine, action, estimate } = plan;
      if (operation && !req.deliver) throw Error("missing_transport");
      // The session claim must precede ledger subscribers and survive the final hold commit.
      if (selectedSession) {
        if (this.busyState(selectedSession)) return this.busyDecision(ctx, selectedSession, estimate);
        ctx.lockKey = sessionLockKey(selectedSession);
        this.state.deliveringSessions.set(ctx.lockKey, ctx.dispatchId);
      }
      try {
        if (req.deliver) {
          const target = { sessionId: selectedSession?.sessionId ?? null, engine };
          ctx.reservation = this.finalize(ctx, target, selectedSession?.computerId ?? ctx.req.computerId ?? null, action,
            "none", "delivery_uncertain", estimate, { code: "delivery_uncertain", target, cause: "in_progress" });
        }
        return plan;
      } catch (error) {
        this.releaseSession(ctx.dispatchId, ctx.lockKey);
        throw error;
      }
    } finally { if (operation) this.state.planning.delete(operation); }
  }

  private planDecision(req: Omit<DispatchRequest, "deliver">): PlannedDispatch {
    if (req.promptTokens !== undefined) requireNonNegFinite(req.promptTokens, "promptTokens");
    if (req.expectedOutputTokens !== undefined) requireNonNegFinite(req.expectedOutputTokens, "expectedOutputTokens");
    if (req.admissionPrecondition || this.hostAuth || this.resolveOperation) {
      const pre = req.admissionPrecondition, auth = this.hostAuth?.();
      if (!pre || !auth || pre.step.workspaceDir !== req.workspaceDir) throw Error("missing_dispatch_authority");
      const target = req.targetSessionId ? this.targetCard(req, req.targetSessionId) : null;
      if (target && (target.accountScope ?? null) !== auth.accountScope) throw Error("unauthorized_target");
      const engine = pre.step.pinnedEngine ?? req.engine;
      const computer = target?.computerId ?? req.computerId ?? auth.defaultComputerId;
      if (!engine || !auth.authorizedEngines.includes(engine) || pre.step.excludeEngines.includes(engine)
        || !computer || !auth.authorizedComputerIds.includes(computer) || (target && (target.engine !== engine || target.workspaceDir !== req.workspaceDir || (req.computerId && req.computerId !== target.computerId)))
        || (req.engine && req.engine !== engine)) throw Error("unauthorized_target");
      req = { ...req, engine, computerId: computer, allowEngineFallback: false, dispatchId: undefined };
      this.verifyFrozen(req);
      const digest = payloadDigest(req);
      for (const record of this.state.records.values()) {
        if (record.operationId !== pre.step.operationId) continue;
        if (record.payloadDigest !== digest) throw Error("operation_payload_changed");
        if (record.status === "dispatched" || record.status === "delivery_uncertain") {
          req = { ...req, dispatchId: record.dispatchId };
          break;
        }
      }
      if (!req.dispatchId) assertDispatchAdmission(pre, auth, this.now(), true);
    }
    const { id: dispatchId, existing } = this.resolveDispatchId(req.dispatchId);
    if (existing) {
      return {
        kind: "settled",
        decision: {
          status: existing.status, admission: existing.admission,
          selectedSession: existing.selectedSessionId ? (this.targetCard(req, existing.selectedSessionId) ?? null) : null,
          engine: existing.engine, action: existing.action, candidates: [],
          decoratedPrompt: `${existing.provenanceBanner}\n\n${req.prompt}`, reason: existing.reason, record: existing,
        },
      };
    }
    const snapshotDigest = computeSnapshotDigest(this.eligibleSessions(req));
    const candidates = req.admissionPrecondition && !req.targetSessionId ? [] : this.selectCandidates(req);
    const ctx: DecisionContext = { dispatchId, req, snapshotDigest, candidates, decisionAt: this.now() };

    if (req.targetSessionId) {
      const explicit = this.targetCard(req, req.targetSessionId);
      const cause: UnavailableCause | null = !explicit ? "missing" : explicit.lifecycle === "archived" ? "archived"
        : req.engine && !req.allowEngineFallback && explicit.engine !== req.engine ? "engine_mismatch" : this.unusableCause(explicit, req.availableEngines);
      if (cause) {
        const eng = explicit?.engine ?? req.engine ?? "cc";
        const target = { sessionId: req.targetSessionId, engine: eng };
        return {
          kind: "settled",
          decision: this.finalize(ctx, target, explicit?.computerId ?? null, "resume_cold", "none", "target_unavailable", null,
            { code: "target_unavailable", target, cause }),
        };
      }
      const action: DispatchAction = explicit!.cacheState === "hot" ? "resume_hot" : "resume_cold";
      return this.planAdmitSession(ctx, explicit!, estimateDispatchCost(action, explicit!.contextTokens, req.prompt, req), { kind: "explicit" });
    }

    if (req.engine && !req.allowEngineFallback && this.engineUnusable(req.engine, req.availableEngines)) {
      const target = { sessionId: null, engine: req.engine };
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, req.computerId?.trim() || null, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: "engine" }),
      };
    }

    const best = candidates[0];
    let activeShadowOverride: CodexShadowAdvice | null = null;
    if (best) {
      if (this.codexRoutingPolicy === "codex_smart_v1" && best.session.engine === "codex") {
        const evaluated = evaluateCodexShadowAdvice({
          session: best.session,
          actualAction: best.estimate.action,
          now: this.now(),
          explicitTargetSession: false,
          ...(req.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: req.expectedFollowupSteps } : {}),
          ...(req.contextHandoff !== undefined ? { contextHandoff: req.contextHandoff } : {}),
        });
        if (evaluated.safeForAutoSwitch) {
          activeShadowOverride = Object.freeze({ ...evaluated, mode: "active", actualAction: "open_new" });
        }
      }
      if (!activeShadowOverride) {
        const evidence: DispatchEvidence = best.matchedFiles.length > 0 ? { kind: "files", items: best.matchedFiles }
          : best.matchedKeywords.length > 0 ? { kind: "keywords", items: best.matchedKeywords }
          : req.workItemId && best.session.workItemId === req.workItemId ? { kind: "work_item" } : { kind: "workspace" };
        return this.planAdmitSession(ctx, best.session, best.estimate, evidence);
      }
    }
    const ctxWithOverride: DecisionContext = activeShadowOverride ? { ...ctx, activeShadowOverride } : ctx;

    const pool = req.availableEngines ?? SCHEDULER_ENGINES;
    const threshold = req.quotaPressureThreshold ?? this.quotaPressureThreshold;
    const chosenEngine = activeShadowOverride ? "codex" : this.chooseNewSessionEngine(req, pool, threshold);
    if (!chosenEngine) {
      const target = { sessionId: null, engine: req.engine ?? pool[0] ?? "cc" };
      return {
        kind: "settled",
        decision: this.finalize(ctxWithOverride, target, req.computerId?.trim() || null, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: "no_engine" }),
      };
    }
    const target = { sessionId: null, engine: chosenEngine };
    const newComputer = req.computerId?.trim() || (activeShadowOverride ? best!.session.computerId : null);
    if (newComputer && this.isComputerReady && !this.isComputerReady(newComputer)) {
      return {
        kind: "settled",
        decision: this.finalize(ctxWithOverride, target, newComputer, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: "computer" }),
      };
    }
    const newEst = estimateDispatchCost("open_new", 0, req.prompt, req);
    const gate = this.budget?.canDispatch(req.taskId, newEst.estimatedTokens);
    if (gate && !gate.allowed) {
      return {
        kind: "settled",
        decision: this.finalize(ctxWithOverride, target, newComputer, "open_new", "none", "budget_exceeded", newEst,
          { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: newEst.estimatedTokens }),
      };
    }
    const substitutedFrom = req.engine && req.engine !== chosenEngine ? req.engine : undefined;
    const substitutedQuotaPercent = substitutedFrom ? (this.budget?.quotaUtilizationPercent(substitutedFrom) ?? undefined) : undefined;
    return {
      kind: "deliver",
      ctx: ctxWithOverride,
      selectedSession: null,
      engine: chosenEngine,
      action: "open_new",
      estimate: newEst,
      success: {
        code: "open_new", target, tokens: newEst.estimatedTokens,
        ...(substitutedFrom ? { substitutedFrom } : {}),
        ...(substitutedQuotaPercent !== undefined ? { substitutedQuotaPercent } : {}),
        ...(activeShadowOverride && best ? {
          overrideFromSessionId: best.session.sessionId,
          overrideBoundaryTier: activeShadowOverride.boundaryTier,
          overrideSavingsPct: activeShadowOverride.estimatedBudgetSavingsPct,
        } : {}),
      },
    };
  }

  private chooseNewSessionEngine(
    req: Omit<DispatchRequest, "deliver">,
    pool: readonly SchedulerEngineId[],
    threshold: number,
  ): SchedulerEngineId | undefined {
    const usable = (eng: SchedulerEngineId) => !this.engineUnusable(eng, req.availableEngines);
    const healthy = (eng: SchedulerEngineId) => usable(eng) && !this.enginePressured(eng, threshold);
    if (req.engine && usable(req.engine)) {
      if (!req.allowEngineFallback || !this.enginePressured(req.engine, threshold)) return req.engine;
      return pool.find(eng => eng !== req.engine && healthy(eng)) ?? req.engine;
    }
    return pool.find(healthy) ?? pool.find(usable);
  }

  queuedForSession(sessionId: string): readonly QueuedDispatchItem[] { return [...(this.state.queues.get(sessionId) ?? [])]; }

  drainNextIfIdle(sessionId: string, deliver?: DispatchRequest["deliver"]): { item: QueuedDispatchItem; status: DispatchStatus; record: DispatchRecord } | null {
    const list = this.state.queues.get(sessionId);
    if (!list || list.length === 0) return null;
    const item = list[0]!;
    const key = item.targetRef ? sessionLockKey(item.targetRef) : sessionId;
    if (this.state.deliveringSessions.has(key)) return null;
    this.state.deliveringSessions.set(key, item.dispatchId);
    try { return this.drainClaimed(sessionId, item, deliver); }
    finally { this.releaseSession(item.dispatchId, key); }
  }

  private drainClaimed(sessionId: string, item: QueuedDispatchItem, deliver?: DispatchRequest["deliver"]) {
    const lookup = () => {
      const ref = item.targetRef;
      if (!ref || ref.sessionId !== sessionId || ref.engine !== item.engine || this.hostAuth) return;
      const live = this.snapshots.getByRef ? this.snapshots.getByRef(ref) : this.snapshots.get(sessionId);
      return live && sessionLockKey(live) === sessionLockKey(ref) ? live : undefined;
    };
    const card = lookup();
    if (card && this.busyState(card, item.dispatchId) !== null) return null;
    const current = this.state.records.get(item.dispatchId) ?? item.record;
    const target = { sessionId, engine: item.engine };
    let nextAction: DispatchAction = current.action;
    let nextEstimate: DispatchCostEstimate | null = current.estimate;
    let nextBanner = current.provenanceBanner;
    let nextPrompt = item.decoratedPrompt;
    let nextShadow: CodexShadowAdvice | null = current.shadowAdvice;
    let dequeued = false;
    const settle = (status: DispatchStatus, admission: DispatchAdmission, reasonInput: DispatchReasonInput, hold?: Commit["hold"]) => {
      const record: DispatchRecord = Object.freeze({
        ...current, action: nextAction, estimate: nextEstimate, estimatedTokens: nextEstimate?.estimatedTokens ?? current.estimatedTokens,
        shadowAdvice: nextShadow,
        provenanceBanner: nextBanner, computerId: card?.computerId ?? current.computerId,
        status, admission, reasonCode: reasonInput.code, reason: formatDispatchReason(reasonInput, this.locale),
      });
      this.commit({ record, ...(dequeued ? {} : { dequeue: { sessionId, dispatchId: item.dispatchId } }), ...(hold ? { hold } : {}) });
      dequeued = true;
      return { item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record }), status, record };
    };

    try {
      const cause: UnavailableCause | null = !card ? "missing" : card.lifecycle === "archived" ? "archived" : this.unusableCause({ ...card, engine: item.engine });
      if (cause) return settle("target_unavailable", "none", { code: "target_unavailable", target, cause });
      const live = card!;
      nextAction = live.cacheState === "hot" ? "resume_hot" : "resume_cold";
      nextEstimate = estimateDispatchCost(nextAction, live.contextTokens, item.prompt, {
        ...(item.promptTokens !== undefined ? { promptTokens: item.promptTokens } : {}),
        ...(item.expectedOutputTokens !== undefined ? { expectedOutputTokens: item.expectedOutputTokens } : {}),
      });
      nextShadow = item.engine === "codex"
        ? evaluateCodexShadowAdvice({
            session: live,
            actualAction: nextAction,
            now: this.now(),
            explicitTargetSession: current.requestedSessionId !== null,
            ...(item.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: item.expectedFollowupSteps } : {}),
            ...(item.contextHandoff !== undefined ? { contextHandoff: item.contextHandoff } : {}),
          })
        : null;
      nextBanner = formatProvenanceBanner({ dispatchId: item.dispatchId, taskId: item.taskId, engine: item.engine, action: nextAction, sessionId });
      nextPrompt = `${nextBanner}\n\n${item.prompt}`;

      const gate = this.budget?.canDispatch(item.taskId, nextEstimate.estimatedTokens);
      if (gate && !gate.allowed) {
        return settle("budget_exceeded", "none",
          { code: "budget_exceeded", target, taskId: item.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: nextEstimate.estimatedTokens });
      }
      if (deliver) {
        settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "in_progress" });
        this.state.inFlightIds.add(item.dispatchId);
        try {
          const fresh = lookup();
          if (!fresh || fresh.lifecycle === "archived" || this.busyState(fresh, item.dispatchId) !== null)
            return settle("target_unavailable", "none", { code: "target_unavailable", target, cause: "missing" });
          const res = deliver({
            dispatchId: item.dispatchId, taskId: item.taskId, sessionId, computerId: card?.computerId ?? current.computerId,
            engine: item.engine, action: nextAction, decoratedPrompt: nextPrompt,
          });
          if (res.status === "delivery_uncertain") return settle(res.status, "none", { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
          if (res.status !== "delivered") return settle(res.status, "none", { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
        } finally {
          this.state.inFlightIds.delete(item.dispatchId);
        }
      }
      return settle("dispatched", "dispatch_now", { code: "drained", target, cache: live.cacheState, tokens: nextEstimate.estimatedTokens },
        { sessionId, accountScope: live.accountScope, signature: activitySignature(live) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "drain_error", ...(msg ? { detail: msg } : {}) });
    }
  }

  reconcileTokens(dispatchId: string, actual: Usage | number): DispatchRecord | undefined {
    const existing = this.state.records.get(dispatchId);
    if (!existing) return undefined;
    const actualTokens = typeof actual === "number" ? requireNonNegFinite(actual, "actualTokens") : validateUsageTokens(actual);
    const actualBillingTokens = typeof actual === "number"
      ? existing.actualBillingTokens
      : (existing.engine === "codex" ? computeCodexBillingTokens(actual) : null);
    const estimateRelativeError = actualTokens > 0 ? (existing.estimatedTokens - actualTokens) / actualTokens : null;
    const outcome = existing.outcome
      ? Object.freeze({ ...existing.outcome, totalTokensWithRework: actualTokens + existing.outcome.reworkTokens })
      : null;
    const updated: DispatchRecord = Object.freeze({ ...existing, actualTokens, actualBillingTokens, estimateRelativeError, outcome });
    this.commit({ record: updated });
    return updated;
  }

  /**
   * Records post-run acceptance and rework telemetry (plus optional token usage) durably on the dispatch record,
   * enabling shadow-mode evaluation of accepted-task cost without altering routing.
   */
  recordOutcome(dispatchId: string, input: DispatchOutcomeInput): DispatchRecord | undefined {
    const existing = this.state.records.get(dispatchId);
    if (!existing) return undefined;
    const reworkTokens = input.reworkTokens !== undefined ? requireNonNegFinite(input.reworkTokens, "reworkTokens") : 0;
    const reworkRequired = input.reworkRequired ?? (!input.accepted || reworkTokens > 0);
    const reworkReason = typeof input.reworkReason === "string" && input.reworkReason.trim() ? input.reworkReason.trim() : null;
    let actualTokens = existing.actualTokens;
    let actualBillingTokens = existing.actualBillingTokens;
    let estimateRelativeError = existing.estimateRelativeError;
    if (input.actual !== undefined) {
      actualTokens = typeof input.actual === "number"
        ? requireNonNegFinite(input.actual, "actualTokens")
        : validateUsageTokens(input.actual);
      actualBillingTokens = typeof input.actual === "number"
        ? existing.actualBillingTokens
        : (existing.engine === "codex" ? computeCodexBillingTokens(input.actual) : null);
      estimateRelativeError = actualTokens > 0 ? (existing.estimatedTokens - actualTokens) / actualTokens : null;
    }
    const outcome: DispatchOutcomeRecord = Object.freeze({
      accepted: Boolean(input.accepted),
      reworkRequired,
      reworkTokens,
      totalTokensWithRework: actualTokens !== null ? actualTokens + reworkTokens : null,
      reworkReason,
      recordedAt: this.now(),
    });
    const updated: DispatchRecord = Object.freeze({ ...existing, actualTokens, actualBillingTokens, estimateRelativeError, outcome });
    this.commit({ record: updated });
    return updated;
  }

  summarizeCodexShadow(): CodexShadowSummary { return summarizeCodexShadowRecords(this.listRecords()); }

  getRecord(dispatchId: string): DispatchRecord | undefined { return this.state.records.get(dispatchId); }
  listRecords(): DispatchRecord[] { return [...this.state.records.values()]; }
  listRecordsForTask(taskId: string): DispatchRecord[] { return this.listRecords().filter(r => r.taskId === taskId); }

  private resolveDispatchId(requested?: string): { id: string; existing?: DispatchRecord } {
    if (requested !== undefined) {
      const id = requested.trim();
      if (!id) throw new RangeError("dispatchId must be non-empty");
      return { id, existing: this.state.records.get(id) };
    }
    let id = "";
    do {
      this.state.seq += 1n;
      id = `dsp_${this.state.seq}`;
    } while (this.state.records.has(id) || this.state.inFlightIds.has(id));
    return { id };
  }

  private busyDecision(ctx: DecisionContext, session: SessionCard, estimate: DispatchCostEstimate): PlannedDispatch {
    const target = { sessionId: session.sessionId, engine: session.engine };
    return { kind: "settled", decision: this.finalize(ctx, target, session.computerId, estimate.action,
      "none", "target_unavailable", estimate, { code: "target_unavailable", target, cause: "busy" }) };
  }

  private planAdmitSession(ctx: DecisionContext, session: SessionCard, estimate: DispatchCostEstimate, evidence: DispatchEvidence): PlannedDispatch {
    const { req } = ctx, action = estimate.action;
    if (req.admissionPrecondition && (session.accountScope ?? null) !== this.hostAuth?.().accountScope) throw Error("unauthorized_target");
    const target = { sessionId: session.sessionId, engine: session.engine };
    const gate = this.budget?.canDispatch(req.taskId, estimate.estimatedTokens);
    if (gate && !gate.allowed) {
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, session.computerId, action, "none", "budget_exceeded", estimate,
          { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: estimate.estimatedTokens }),
      };
    }
    const busy = this.busyState(session);
    if (busy && req.admissionPrecondition) return this.busyDecision(ctx, session, estimate);
    if (busy) {
      const decision = this.finalize(ctx, target, session.computerId, action, "enqueue", "queued", estimate,
        { code: "queued", target, busy, tokens: estimate.estimatedTokens }, record => Object.freeze({
          targetRef: Object.freeze({ accountScope: session.accountScope ?? null, computerId: session.computerId, engine: session.engine, sessionId: session.sessionId }),
          dispatchId: ctx.dispatchId, taskId: req.taskId, sessionId: session.sessionId, engine: session.engine,
          prompt: req.prompt, decoratedPrompt: `${record.provenanceBanner}\n\n${req.prompt}`, enqueuedAt: record.createdAt, record,
          ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
          ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
          ...(req.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: req.expectedFollowupSteps } : {}),
          ...(req.contextHandoff !== undefined ? { contextHandoff: req.contextHandoff } : {}),
        }));
      return { kind: "settled", decision };
    }
    const substitutedFrom = req.engine && req.engine !== session.engine ? req.engine : undefined;
    const substitutedQuotaPercent = substitutedFrom ? (this.budget?.quotaUtilizationPercent(substitutedFrom) ?? undefined) : undefined;
    return {
      kind: "deliver",
      ctx,
      selectedSession: session,
      engine: session.engine,
      action,
      estimate,
      success: {
        code: "resume", target, evidence, cache: session.cacheState, tokens: estimate.estimatedTokens,
        ...(substitutedFrom ? { substitutedFrom } : {}),
        ...(substitutedQuotaPercent !== undefined ? { substitutedQuotaPercent } : {}),
      },
    };
  }

  private deliverImmediate(
    ctx: DecisionContext, selectedSession: SessionCard | null, engine: SchedulerEngineId, action: DispatchAction,
    estimate: DispatchCostEstimate, success: DispatchReasonInput, deliver?: DispatchRequest["deliver"],
  ): DispatchDecision {
    const dctx: DecisionContext = selectedSession ? { ...ctx, preDispatchSession: selectedSession } : ctx;
    const { req, dispatchId } = dctx, computerId = selectedSession ? selectedSession.computerId : (req.computerId?.trim() || null);
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    if (req.admissionPrecondition && !deliver) throw Error("missing_transport");
    if (deliver) {
      const reserved = ctx.reservation!;
      this.state.inFlightIds.add(dispatchId);
      try {
        const res = this.verifyDelivery(dctx, deliver(this.transport(dctx, { dispatchId, taskId: req.taskId, sessionId: target.sessionId, computerId, engine, action, decoratedPrompt: reserved.decoratedPrompt })));
        if (res.status === "delivery_uncertain") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (res.status !== "delivered") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate, { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
      } finally {
        this.state.inFlightIds.delete(dispatchId);
      }
    }
    const hold = selectedSession ? { sessionId: selectedSession.sessionId, accountScope: selectedSession.accountScope, signature: activitySignature(selectedSession) } : undefined;
    return this.finalize(dctx, target, computerId, action, "dispatch_now", "dispatched", estimate, success, undefined, hold);
  }

  private async deliverImmediateAsync(
    ctx: DecisionContext, selectedSession: SessionCard | null, engine: SchedulerEngineId, action: DispatchAction,
    estimate: DispatchCostEstimate, success: DispatchReasonInput, deliver?: AsyncDeliveryFn,
  ): Promise<DispatchDecision> {
    const dctx: DecisionContext = selectedSession ? { ...ctx, preDispatchSession: selectedSession } : ctx;
    const { req, dispatchId } = dctx, computerId = selectedSession ? selectedSession.computerId : (req.computerId?.trim() || null);
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    if (req.admissionPrecondition && !deliver) throw Error("missing_transport");
    if (deliver) {
      const reserved = ctx.reservation!;
      this.state.inFlightIds.add(dispatchId);
      try {
        const res = this.verifyDelivery(dctx, await deliver(this.transport(dctx, { dispatchId, taskId: req.taskId, sessionId: target.sessionId, computerId, engine, action, decoratedPrompt: reserved.decoratedPrompt })));
        if (res.status === "delivery_uncertain") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
        }
        if (res.status !== "delivered") {
          return this.finalize(dctx, target, computerId, action, "none", res.status, estimate, { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate, { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
      } finally {
        this.state.inFlightIds.delete(dispatchId);
      }
    }
    const hold = selectedSession ? { sessionId: selectedSession.sessionId, accountScope: selectedSession.accountScope, signature: activitySignature(selectedSession) } : undefined;
    return this.finalize(dctx, target, computerId, action, "dispatch_now", "dispatched", estimate, success, undefined, hold);
  }

  private finalize(
    ctx: DecisionContext, target: DispatchTarget, computerId: string | null, action: DispatchAction, admission: DispatchAdmission,
    status: DispatchStatus, estimate: DispatchCostEstimate | null, reasonInput: DispatchReasonInput,
    toQueueItem?: (record: DispatchRecord) => QueuedDispatchItem, hold?: Commit["hold"],
  ): DispatchDecision {
    const { dispatchId, req, snapshotDigest, candidates } = ctx;
    const createdAt = this.now();
    const provenanceBanner = formatProvenanceBanner({ dispatchId, taskId: req.taskId, engine: target.engine, action, sessionId: target.sessionId });
    const decoratedPrompt = `${provenanceBanner}\n\n${req.prompt}`;
    const reason = formatDispatchReason(reasonInput, this.locale);
    const selectedSession = target.sessionId && status !== "target_unavailable" ? (this.targetCard(req, target.sessionId) ?? null) : null;
    const shadowSession = status !== "target_unavailable" ? (ctx.preDispatchSession ?? selectedSession) : null;
    const shadowAdvice: CodexShadowAdvice | null = ctx.activeShadowOverride
      ? ctx.activeShadowOverride
      : target.engine === "codex" && shadowSession !== null && (action === "resume_hot" || action === "resume_cold")
        ? evaluateCodexShadowAdvice({
            session: shadowSession,
            actualAction: action,
            now: ctx.decisionAt,
            explicitTargetSession: Boolean(req.targetSessionId),
            ...(req.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: req.expectedFollowupSteps } : {}),
            ...(req.contextHandoff !== undefined ? { contextHandoff: req.contextHandoff } : {}),
          })
        : null;
    const record: DispatchRecord = Object.freeze({
      ...(ctx.delivery && { delivery: ctx.delivery, accountScope: ctx.accountScope }),
      ...(req.admissionPrecondition ? { operationId: req.admissionPrecondition.step.operationId, payloadDigest: payloadDigest(req) } : {}),
      dispatchId, taskId: req.taskId, createdAt, snapshotDigest, candidates: Object.freeze(candidates.map(snapshotCandidate)),
      requestedSessionId: req.targetSessionId ?? null, requestedEngine: req.engine ?? null,
      selectedSessionId: target.sessionId, computerId, engine: target.engine, action, admission, status, reasonCode: reasonInput.code, reason,
      estimatedTokens: estimate?.estimatedTokens ?? 0, estimate, actualTokens: null, actualBillingTokens: null,
      estimateRelativeError: null, shadowAdvice, outcome: null, provenanceBanner,
    });
    this.commit({ record, ...(toQueueItem ? { enqueue: toQueueItem(record) } : {}), ...(hold ? { hold } : {}) });
    return { status, admission, selectedSession, engine: target.engine, action, candidates, decoratedPrompt, reason, record };
  }

  /** Writes the transition to the ledger (if any) before mutating memory, so a crash never forgets a reservation. */
  private commit(change: Commit): void {
    const timestamp = this.now();
    const { delivery, dispatchId, operationId, accountScope } = change.record;
    // No host callbacks between the final uniqueness check and persistence.
    if (operationId && delivery && [...this.state.records.values()].some(r => r.dispatchId !== dispatchId && r.delivery &&
        (r.operationId === operationId || r.delivery.deliveryId === delivery.deliveryId ||
         (r.accountScope === accountScope && r.delivery.engine === delivery.engine && r.delivery.computerId === delivery.computerId &&
          r.delivery.sessionId === delivery.sessionId && r.delivery.nativeTurnId === delivery.nativeTurnId))))
      throw Error("duplicate_dispatch_receipt");
    if (!this.ledger) this.apply(change);
    else this.ledger.append(DISPATCH_LEDGER_EVENT, change as unknown as Record<string, unknown>, timestamp, () => this.apply(change));
  }

  private apply(change: Commit): void {
    this.state.records.set(change.record.dispatchId, change.record);
    if (change.enqueue) {
      const list = this.state.queues.get(change.enqueue.sessionId) ?? [];
      if (!list.some(i => i.dispatchId === change.enqueue!.dispatchId)) list.push(change.enqueue);
      this.state.queues.set(change.enqueue.sessionId, list);
    }
    if (change.dequeue) {
      const list = this.state.queues.get(change.dequeue.sessionId)?.filter(i => i.dispatchId !== change.dequeue!.dispatchId) ?? [];
      if (list.length) this.state.queues.set(change.dequeue.sessionId, list); else this.state.queues.delete(change.dequeue.sessionId);
    }
    if (change.hold) {
      const { computerId, engine } = change.record;
      const key = computerId && engine ? canonicalJsonStringify([change.hold.accountScope ?? change.record.accountScope ?? null, computerId, engine, change.hold.sessionId]) : change.hold.sessionId;
      this.state.holds.set(key, change.hold.signature);
    }
  }

  private replay(raw: Commit): void {
    const r = raw?.record as Record<string, unknown> | undefined;
    if (!r || typeof r.dispatchId !== "string" || typeof r.taskId !== "string" || typeof r.status !== "string") return;
    const rec = r as unknown as Partial<DispatchRecord>;
    const record = Object.freeze({
      ...(rec as DispatchRecord),
      actualBillingTokens: rec.actualBillingTokens ?? null,
      shadowAdvice: rec.shadowAdvice ?? null,
      outcome: rec.outcome ?? null,
    });
    const enqueue = raw.enqueue && typeof raw.enqueue.sessionId === "string" ? Object.freeze({ ...raw.enqueue, record }) : undefined;
    this.apply({ record, ...(enqueue ? { enqueue } : {}), ...(raw.dequeue ? { dequeue: raw.dequeue } : {}), ...(raw.hold ? { hold: raw.hold } : {}) });
  }

  private busyState(card: SessionCard, owner?: string): "working" | "waiting_user" | "pending" | null {
    if (card.lifecycle === "working" || card.lifecycle === "waiting_user") return card.lifecycle;
    for (const key of [sessionLockKey(card), card.sessionId]) {
      const claim = this.state.deliveringSessions.get(key);
      if (claim && claim !== owner) return "pending";
    }
    const key = this.state.holds.has(sessionLockKey(card)) ? sessionLockKey(card) : card.sessionId;
    const held = this.state.holds.get(key);
    if (held === undefined) return null;
    if (held !== activitySignature(card)) { this.state.holds.delete(key); return null; }
    return "pending";
  }

  private unusableCause(card: SessionCard, available?: readonly SchedulerEngineId[]): UnavailableCause | null {
    if (this.engineUnusable(card.engine, available)) return "engine";
    return this.isComputerReady && !this.isComputerReady(card.computerId) ? "computer" : null;
  }

  private engineUnusable(engine: SchedulerEngineId, available?: readonly SchedulerEngineId[]): boolean {
    if (available && !available.includes(engine)) return true;
    if (this.isEngineReady && !this.isEngineReady(engine)) return true;
    return this.budget ? !this.budget.hasAvailableQuota(engine) : false;
  }

  private enginePressured(engine: SchedulerEngineId, threshold: number): boolean {
    return this.budget ? this.budget.isQuotaPressured(engine, threshold) : false;
  }

  private hasUnpressuredAlternative(pool: readonly SchedulerEngineId[], available: readonly SchedulerEngineId[] | undefined, threshold: number): boolean {
    return pool.some(eng => !this.engineUnusable(eng, available) && !this.enginePressured(eng, threshold));
  }
}

type DecisionContext = {
  accountScope?: string | null; admitted?: boolean; delivery?: DispatchRecord["delivery"];
  dispatchId: string; req: Omit<DispatchRequest, "deliver">; snapshotDigest: string; candidates: DispatchCandidate[];
  decisionAt: number;
  lockKey?: string;
  reservation?: DispatchDecision;
  preDispatchSession?: SessionCard;
  activeShadowOverride?: CodexShadowAdvice;
};
type PlannedDispatch =
  | { kind: "settled"; decision: DispatchDecision }
  | {
    kind: "deliver"; ctx: DecisionContext; selectedSession: SessionCard | null; engine: SchedulerEngineId;
    action: DispatchAction; estimate: DispatchCostEstimate; success: DispatchReasonInput;
  };
