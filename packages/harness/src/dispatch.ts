import type { RoutingBudgetController } from "./routing-budget.js";
import { executeDispatchV2, prepareQueuedHandoff } from "./handoff-dispatch.js";
import type { DispatchExecutionInputV2, DeliveryReceiptV2 } from "./portable/contracts-v2.js";
import { decoratePromptWithProvenanceV2, stripProvenanceBanners } from "./portable/contracts-v2.js";
import { createHash, randomUUID } from "node:crypto";
import {
  canonicalJsonStringify, validateStepApprovalGrant7Checks, verifyBridgeAdmissionPrecondition,
  type BridgeAdmissionPrecondition, type HostAuthContext, type SessionRef,
} from "./portable/contracts-v2.js";
import { DispatchDecisionEngine as PlanningDispatch, type FrozenDispatch } from "./planning-dispatch.js";
import { DispatchDecisionEngine as SnapshotDispatch, type DispatchReader } from "./snapshot-dispatch.js";
import type { HandoffSourceEvidenceBundle, TrustedSnapshotAuthScope } from "./portable/contracts-v2.js";
export { authorizedDispatchReader, evaluateHandoffSourceEvidence } from "./snapshot-dispatch.js";
export type { FrozenDispatch };
export * from "./handoff-dispatch.js";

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
import {
  analyzePromptRelevance,
  analyzeSessionFeatures,
  buildPoolIdf,
  hasAmbiguousRelevanceTie,
  scoreCandidateRelevance,
  workspaceDirsCompatible,
  type CandidateFeatureAnalysis,
  type RelevanceScoreDetail,
} from "./relevance.js";
import {
  verifyBridgeDeliveryIdentity,
  type PortableDispatchStatusV2,
  type RawBridgeDeliveryAck,
} from "./portable/contracts-v2.js";
import {
  extractDesensitizedFeatures,
  type EligibleCandidateView,
  type LocalPreferenceMode,
  type LocalPreferenceReadPort,
  type PreferenceScopeKey,
} from "./portable/local-preference.js";
import type { Ledger } from "./scheduler/ledger.js";
import { ENGINE_NAME, isSchedulerEngine, SCHEDULER_ENGINES, type SchedulerEngineId, type Usage } from "./scheduler/types.js";
import { isSyntheticSession, normalizeWorkspacePath, readSnapshotStateEpoch, type SessionCard, type SessionSnapshotReader } from "./snapshot.js";

export const MAX_DISPATCH_CANDIDATES = 5;
const HOT_CACHE_WEIGHT = 0.1, NEW_SESSION_BOOTSTRAP_TOKENS = 1_200, DEFAULT_OUTPUT_TOKENS = 600;

export type DispatchAction = "resume_hot" | "resume_cold" | "open_new";
export type DispatchAdmission = "dispatch_now" | "enqueue" | "none";
export type DispatchStatus = PortableDispatchStatusV2;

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
export type DispatchPreferenceTrace = Readonly<{
  mode: LocalPreferenceMode;
  policyVersion: string;
  applied: boolean;
  shadowPreferredSessionId: string | null;
  adjustments: readonly Readonly<{
    sessionId: string;
    scoreDelta: number;
    contributingCorrectionIds: readonly string[];
  }>[];
}>;
export type DispatchRecord = Readonly<{
  dispatchId: string; taskId: string; createdAt: number; snapshotDigest: string;
  /** Candidate cards (≤ MAX_DISPATCH_CANDIDATES) used by this decision. */
  candidates: readonly DispatchCandidateSnapshot[];
  /** Pinned session / engine from the request; unchanged by availability so a refusal still names the original target. */
  requestedSessionId: string | null; requestedEngine: SchedulerEngineId | null;
  selectedSessionId: string | null; computerId: string | null; engine: SchedulerEngineId; action: DispatchAction;
  admission: DispatchAdmission; status: DispatchStatus; reasonCode: DispatchReasonCode; unavailableCause?: UnavailableCause; reason: string;
  estimatedTokens: number; estimate: DispatchCostEstimate | null;
  actualTokens: number | null;
  /** Codex billing-equivalent actual tokens (U + 0.1R + W + 8O) when reconciled with raw Usage on codex; null otherwise. */
  actualBillingTokens: number | null;
  /** (estimated − actual) / actual after reconcileTokens; positive = over-estimate. null until reconciled or when actual is 0. */
  estimateRelativeError: number | null;
  /** Non-invasive Codex shadow-mode comparison (never alters routing in shadow v1); null for non-Codex or fresh dispatches. */
  shadowAdvice: CodexShadowAdvice | null;
  /** Optional read-only local preference evaluation trace (present only when a preferencePort is attached). */
  preferenceTrace?: DispatchPreferenceTrace | null;
  /** Post-run acceptance & rework telemetry recorded via recordOutcome; null until recorded. */
  outcome: DispatchOutcomeRecord | null;
  provenanceBanner: string;
}>;
export type QueuedDispatchItem = Readonly<{
  targetRef?: SessionRef;
  dispatchId: string; operationId?: string; accountScope?: string | null; computerId?: string | null;
  sessionWorkspaceDir?: string; lockedWorkItemId?: string;
  availableEngines?: readonly SchedulerEngineId[];
  taskId: string; sessionId: string; engine: SchedulerEngineId;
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
  | { status: "delivered"; sessionId?: string; computerId?: string; engine?: SchedulerEngineId; deliveryId?: string; operationId?: string; dispatchId?: string; nativeTurnId?: string }
  | { status: "target_unavailable"; detail?: string }
  | { status: "delivery_uncertain"; detail?: string };

/** What `deliver` is asked to hand over; `computerId` is the session's computer, or the requested one for `open_new`. */
export type DeliveryTarget = {
  admissionPrecondition?: BridgeAdmissionPrecondition; operationId?: string; authorizationRevision?: number;
  beforeSend?: () => void;

  dispatchId: string; taskId: string; sessionId: string | null; computerId: string | null;
  engine: SchedulerEngineId; action: DispatchAction; decoratedPrompt: string;
};
/** Delivery callback that may await real bridge or native CLI acknowledgement. */
export type AsyncDeliveryFn = (target: DeliveryTarget) => Promise<DeliveryOutcome> | DeliveryOutcome;

export function assertDispatchAdmission(pre: BridgeAdmissionPrecondition, auth: HostAuthContext, now: number, idle: boolean) {
  if (!verifyBridgeAdmissionPrecondition(pre, auth, now, idle)
    || (pre.step.approvalGrant && !validateStepApprovalGrant7Checks(pre.step, pre.step.approvalGrant, auth, now))) {
    throw Error("dispatch_admission_denied");
  }
}

export function verifyDeliveryOutcome(res: DeliveryOutcome, sessionId: string | null, computerId: string | null): DeliveryOutcome {
  if (res.status !== "delivered") return res;
  if (!res.sessionId?.trim() || (sessionId !== null && res.sessionId !== sessionId) ||
      !res.computerId?.trim() || (computerId !== null && res.computerId !== computerId)) {
    return { status: "delivery_uncertain", detail: "missing or mismatched native delivery identity" };
  }
  return res;
}

export type DispatchRequest = {
  admissionPrecondition?: BridgeAdmissionPrecondition;
  handoffEvidence?: HandoffSourceEvidenceBundle;
  handoffAuth?: TrustedSnapshotAuthScope;
  expectedSnapshotDigest?: string;
  provenanceV2?: { matterId: string; matterRevision: number; operationId: string; label?: string };

  dispatchId?: string; operationId?: string; accountScope?: string | null; taskId: string; prompt: string; workspaceDir: string;
  /** Computer to open a new session on when no existing session is chosen; recorded as the dispatch's computerId. */
  computerId?: string;
  targetFiles?: readonly string[]; workItemId?: string; targetSessionId?: string;
  engine?: SchedulerEngineId; allowEngineFallback?: boolean; availableEngines?: readonly SchedulerEngineId[];
  /** Utilization % above which fallback-enabled requests route away from a pressured engine. */
  quotaPressureThreshold?: number;
  promptTokens?: number; expectedOutputTokens?: number;
  /** Optional shadow-mode hints for Codex resume-vs-fresh cost comparison (does not change actual routing). */
  expectedFollowupSteps?: number; contextHandoff?: ContextHandoffMetadata;
  /** Optional explicit request to start a fresh session; skips learned preference ranking. */
  forceNew?: boolean;
  /** Optional local preference isolation scope (used only when a read-only preferencePort is configured). */
  accountScopeId?: string; deviceScopeId?: string; projectScopeId?: string;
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
export type DispatchReasonCode = "resume" | "queued" | "drained" | "open_new" | "target_unavailable" | "delivery_uncertain" | "budget_exceeded" | "clarify";
export type DispatchEvidence =
  | { kind: "files"; items: readonly string[] } | { kind: "keywords"; items: readonly string[] }
  | { kind: "work_item" } | { kind: "workspace" } | { kind: "explicit" };
export type UnavailableCause = "quota_exhausted" | "unsupported_engine" | "context_unknown" | "missing" | "archived" | "engine" | "computer" | "engine_mismatch" | "workspace" | "work_item" | "no_engine" | "transport";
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
  | { code: "budget_exceeded"; target: DispatchTarget; taskId: string; maxTokens: number; usedTokens: number; tokens: number }
  | { code: "clarify"; target: DispatchTarget; sessionIds: readonly string[] };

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
        const cause = { missing: "session not found", archived: "session archived", context_unknown: "context unknown", engine: "engine not ready", quota_exhausted: "quota exhausted", unsupported_engine: "unsupported engine", computer: "computer offline",
          engine_mismatch: "the session runs a different engine than requested", workspace: "the session moved to a different workspace",
          work_item: "the session switched to a different work item",
          no_engine: "no engine is ready or has quota", transport: r.detail ?? "offline" }[r.cause];
        const head = r.cause === "no_engine" ? `Not sent: ${cause}` : `Not sent: ${r.target.sessionId ? target : E} is unavailable (${cause})`;
        return `${head}, and Next will not switch to another session, engine, or computer`;
      }
      case "delivery_uncertain": {
        const cause = r.cause === "in_progress" ? "delivery in progress" : r.detail ?? (r.cause === "threw" ? "transport error" : "unconfirmed");
        return `Not confirmed: ${target} has not acknowledged delivery (${cause}), and Next will not resend or switch targets`;
      }
      case "budget_exceeded":
        return `Not sent: task ${r.taskId} would exceed its ${fmt(r.maxTokens)}-token budget (${fmt(r.usedTokens)} used, about ${fmt(r.tokens)} more needed)`;
      case "clarify":
        return `Needs confirmation: ${r.sessionIds.length} sessions match closely (${r.sessionIds.join(", ")}), so clarify which thread to continue before dispatching`;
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
        const cause = { missing: "找不到这个会话", archived: "会话已归档", context_unknown: "上下文未知", engine: "引擎未就绪", quota_exhausted: "额度用完", unsupported_engine: "不支持此引擎", computer: "电脑离线",
          engine_mismatch: "会话的引擎与指定的不同", workspace: "会话的工作区目录已变更",
          work_item: "会话已切换到其他工作项",
          no_engine: "没有就绪且有额度的引擎", transport: r.detail ?? "离线" }[r.cause];
        const head = r.cause === "no_engine" ? `没有发出：${cause}` : `没有发出：${r.target.sessionId ? target : E} 不可用（${cause}）`;
        return `${head}，Next 不会改派到其他会话、引擎或电脑`;
      }
      case "delivery_uncertain": {
        const cause = r.cause === "in_progress" ? "正在发送" : r.detail ?? (r.cause === "threw" ? "传输出错" : "未确认");
        return `未确认送达：${target} 还没回执（${cause}），Next 不会重发或改派`;
      }
      case "budget_exceeded":
        return `没有发出：任务 ${r.taskId} 会超出 ${fmt(r.maxTokens)} Token 预算（已用 ${fmt(r.usedTokens)}，还需约 ${fmt(r.tokens)}）`;
      case "clarify":
        return `需先确认：有 ${r.sessionIds.length} 个相关性相近的会话（${r.sessionIds.join("、")}），请在澄清目标后再派发`;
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

const IGNORED_LEGACY_CLASSIFICATIONS = new WeakSet<LegacyCommitClassification>();
const INFERRED_DIRECT_CLASSIFICATIONS = new WeakSet<LegacyCommitClassification>();
const CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL = "concurrent unattributed delivery detected before initial commit";
const EXTRA_QUARANTINE_SCOPED_KEYS = new WeakMap<LegacyCommitClassification, readonly string[]>();
type CrossTaskQuarantineTarget = {
  dispatchId: string;
  taskId: string;
  sessionId: string;
  scopedTaskKey: string;
  scopedQueueKey?: string | null;
  sessionScopedOnly?: boolean;
};
const EXTRA_CROSS_TASK_QUARANTINES = new WeakMap<LegacyCommitClassification, readonly CrossTaskQuarantineTarget[]>();

type RecordOriginIdentity = {
  createdAt: number | undefined;
  snapshotDigest: string | undefined;
  requestedSessionId: string | null | undefined;
  requestedEngine: string | null | undefined;
  engine: string | undefined;
  computerId: string | null | undefined;
  promptTokens: number | undefined;
  expectedOutputTokens: number | undefined;
};

type OriginDeliveryStatus = "queued" | "in_progress" | "failed" | "dispatched";

type OriginStateEntry = {
  origin: RecordOriginIdentity;
  state: OriginDeliveryStatus;
};

type AmbiguousOriginRecord = {
  origin: RecordOriginIdentity;
  canonicalOrigin?: RecordOriginIdentity;
  sessionId?: string;
};

type ScopedTelemetryUpdate = {
  hasActual: boolean;
  hasBillingActual?: boolean;
  actualTokens?: number | null;
  actualBillingTokens?: number | null;
  estimateRelativeError?: number | null;
  hasOutcome: boolean;
  outcome?: DispatchOutcomeRecord | null;
};

type HoldMetaEntry = {
  dispatchId: string;
  signature: string;
  seq?: number;
  order?: number;
  sourceObj: object;
  prev?: HoldMetaEntry;
};

type RevokedInferredRecordEntry = {
  origin: RecordOriginIdentity;
  record: Partial<DispatchRecord>;
  restoredOrigin?: RecordOriginIdentity;
};

type HistoricalSnapshotEntry = {
  origin: RecordOriginIdentity;
  canonicalOrigin?: RecordOriginIdentity;
  sessionId: string;
  record: Partial<DispatchRecord>;
};

type LinkedSettledOriginEntry = {
  fromOrigin: RecordOriginIdentity;
  toOrigin: RecordOriginIdentity;
  sessionId: string;
};

type SettledSessionOriginEntry = {
  sessionId: string;
  status: DispatchStatus;
  origin: RecordOriginIdentity;
};

type ScopedLifecycleMeta = {
  scope: string | null | undefined;
  did: string;
  taskId: string;
  isModernPartition?: boolean;
  settledPos?: number;
  settledRecord?: Partial<DispatchRecord>;
  queuedRecord?: Partial<DispatchRecord>;
  preDequeuedRecord?: Partial<DispatchRecord>;
  inferredSettledRecord?: Partial<DispatchRecord>;
  revokedInferredRecords?: RevokedInferredRecordEntry[];
  historicalSnapshots?: HistoricalSnapshotEntry[];
  linkedSettledOrigins?: LinkedSettledOriginEntry[];
  enqueuedPos?: number;
  explicitDispatchedSeq?: number;
  everQueued: boolean;
  inFlightDirect: boolean;
  directSettled: boolean;
  confirmedDispatched: boolean;
  quarantineOnQueueFallback: boolean;
  quarantineOnQueueFallbackSessions?: Set<string>;
  origin?: RecordOriginIdentity;
  alternateOrigins: RecordOriginIdentity[];
  queuedCanonicalOrigins?: Array<{
    sessionId: string;
    rawOrigin: RecordOriginIdentity;
    canonicalOrigin: RecordOriginIdentity;
  }>;
  queueOriginSessions?: Array<{ sessionId: string; origin: RecordOriginIdentity }>;
  settledSessionOrigins?: SettledSessionOriginEntry[];
  rejectedSessionOrigins: AmbiguousOriginRecord[];
  ambiguousOrigins: RecordOriginIdentity[];
  ambiguousSessionOrigins?: AmbiguousOriginRecord[];
  originStates: OriginStateEntry[];
};

function isPureTelemetryCommit(settledRec: Partial<DispatchRecord> | undefined, incoming: Partial<DispatchRecord> | undefined): boolean {
  if (!settledRec || !incoming) return false;
  if (incoming.status !== undefined && settledRec.status !== undefined && incoming.status !== settledRec.status) return false;
  if (incoming.admission !== undefined && settledRec.admission !== undefined && incoming.admission !== settledRec.admission) return false;
  if (incoming.reasonCode !== undefined && settledRec.reasonCode !== undefined && incoming.reasonCode !== settledRec.reasonCode) return false;
  if (incoming.reason !== undefined && settledRec.reason !== undefined && incoming.reason !== settledRec.reason) return false;
  if (incoming.estimatedTokens !== undefined && settledRec.estimatedTokens !== undefined && incoming.estimatedTokens !== settledRec.estimatedTokens) return false;
  if (incoming.provenanceBanner !== undefined && settledRec.provenanceBanner !== undefined && incoming.provenanceBanner !== settledRec.provenanceBanner) return false;
  return true;
}

function isDispatchedRecord(record?: Partial<DispatchRecord>): boolean {
  return Boolean(record && (record.status === "dispatched" || record.admission === "dispatch_now"));
}

function sameRecordOrigin(a: RecordOriginIdentity, b: RecordOriginIdentity): boolean {
  return a.createdAt === b.createdAt
    && a.snapshotDigest === b.snapshotDigest
    && a.requestedSessionId === b.requestedSessionId
    && a.requestedEngine === b.requestedEngine
    && a.engine === b.engine
    && a.computerId === b.computerId
    && a.promptTokens === b.promptTokens
    && a.expectedOutputTokens === b.expectedOutputTokens;
}

function sameImmutableOrigin(a: RecordOriginIdentity, b: RecordOriginIdentity): boolean {
  return a.snapshotDigest === b.snapshotDigest
    && a.requestedSessionId === b.requestedSessionId
    && a.requestedEngine === b.requestedEngine
    && a.engine === b.engine
    && a.computerId === b.computerId
    && a.promptTokens === b.promptTokens
    && a.expectedOutputTokens === b.expectedOutputTokens;
}

function appendUniqueOrigin(list: RecordOriginIdentity[], origin: RecordOriginIdentity): void {
  if (!list.some(existing => sameRecordOrigin(existing, origin))) {
    list.push(origin);
  }
}

function appendAlternateOrigin(meta: ScopedLifecycleMeta, origin: RecordOriginIdentity): void {
  appendUniqueOrigin(meta.alternateOrigins, origin);
}

function promoteAlternateOrigin(meta: ScopedLifecycleMeta, nextOrigin: RecordOriginIdentity): void {
  if (meta.origin && !sameRecordOrigin(meta.origin, nextOrigin)) {
    appendAlternateOrigin(meta, meta.origin);
  }
  meta.origin = nextOrigin;
}

function setOriginDeliveryState(meta: ScopedLifecycleMeta, origin: RecordOriginIdentity, state: OriginDeliveryStatus): void {
  const existing = meta.originStates.find(entry => sameRecordOrigin(entry.origin, origin));
  if (existing) {
    if (existing.state === "dispatched") return;
    if (existing.state === "failed" && state === "in_progress") return;
    existing.state = state;
  } else {
    meta.originStates.push({ origin, state });
  }
}

function hasOtherInProgressOrigin(meta: ScopedLifecycleMeta, origin: RecordOriginIdentity): boolean {
  return meta.originStates.some(entry => entry.state === "in_progress" && !sameRecordOrigin(entry.origin, origin));
}

function hasOtherClearInProgressOrigin(
  meta: ScopedLifecycleMeta,
  origin: RecordOriginIdentity,
  sessionId?: string,
): boolean {
  return meta.originStates.some(
    entry => entry.state === "in_progress"
      && !sameRecordOrigin(entry.origin, origin)
      && !meta.ambiguousOrigins.some(amb => sameRecordOrigin(amb, entry.origin))
      && !meta.ambiguousSessionOrigins?.some(
        amb => (!sessionId || !amb.sessionId || amb.sessionId === sessionId) && sameRecordOrigin(amb.origin, entry.origin),
      ),
  );
}

function appendMetaAmbiguousOrigin(
  meta: ScopedLifecycleMeta,
  origin: RecordOriginIdentity,
  sessionId?: string,
): void {
  if (sessionId) {
    if (!meta.ambiguousSessionOrigins) meta.ambiguousSessionOrigins = [];
    if (!meta.ambiguousSessionOrigins.some(item => item.sessionId === sessionId && sameRecordOrigin(item.origin, origin))) {
      meta.ambiguousSessionOrigins.push({ origin, sessionId });
    }
    return;
  }
  appendUniqueOrigin(meta.ambiguousOrigins, origin);
}

function advanceDirectOriginState(
  meta: ScopedLifecycleMeta,
  prevOrigin: RecordOriginIdentity | undefined,
  nextOrigin: RecordOriginIdentity,
  state: OriginDeliveryStatus,
): void {
  if (prevOrigin && !sameRecordOrigin(prevOrigin, nextOrigin)) {
    const prevEntry = meta.originStates.find(
      entry => sameRecordOrigin(entry.origin, prevOrigin) && entry.state === "in_progress",
    );
    const nextEntry = meta.originStates.find(entry => sameRecordOrigin(entry.origin, nextOrigin));
    if (prevEntry && !nextEntry) {
      prevEntry.origin = nextOrigin;
      prevEntry.state = state;
      return;
    }
    if (prevEntry && nextEntry) {
      prevEntry.state = state;
    }
  }
  setOriginDeliveryState(meta, nextOrigin, state);
}

function isOriginAmbiguousForMeta(
  meta: ScopedLifecycleMeta,
  record: Partial<DispatchRecord> | undefined,
  sessionId?: string,
): boolean {
  if (meta.ambiguousOrigins.some(amb => recordOriginMatches(amb, record))) return true;
  const effSess = sessionId ?? (typeof record?.selectedSessionId === "string" ? record.selectedSessionId : "");
  return Boolean(meta.ambiguousSessionOrigins?.some(
    amb => (!effSess || !amb.sessionId || amb.sessionId === effSess) && recordOriginMatches(amb.origin, record),
  ));
}

function extractRecordOrigin(record?: Partial<DispatchRecord>): RecordOriginIdentity {
  const est = record && "estimate" in record && record.estimate && typeof record.estimate === "object"
    ? (record.estimate as { promptTokens?: unknown; expectedOutputTokens?: unknown })
    : undefined;
  return {
    createdAt: typeof record?.createdAt === "number" ? record.createdAt : undefined,
    snapshotDigest: typeof record?.snapshotDigest === "string" ? record.snapshotDigest : undefined,
    requestedSessionId: record && "requestedSessionId" in record ? (record.requestedSessionId ?? null) : undefined,
    requestedEngine: record && "requestedEngine" in record ? (record.requestedEngine ?? null) : undefined,
    engine: typeof record?.engine === "string" ? record.engine : undefined,
    computerId: record && "computerId" in record ? (record.computerId ?? null) : undefined,
    promptTokens: typeof est?.promptTokens === "number" ? est.promptTokens : undefined,
    expectedOutputTokens: typeof est?.expectedOutputTokens === "number" ? est.expectedOutputTokens : undefined,
  };
}

function recordOriginMatches(
  origin: RecordOriginIdentity | undefined,
  record: Partial<DispatchRecord> | undefined,
  allowClockAdvance = false,
): boolean {
  if (!origin || !record) return true;
  if (!allowClockAdvance && origin.createdAt !== undefined && typeof record.createdAt === "number" && origin.createdAt !== record.createdAt) {
    return false;
  }
  if (allowClockAdvance && origin.createdAt !== undefined && typeof record.createdAt === "number" && record.createdAt < origin.createdAt) {
    return false;
  }
  if (origin.snapshotDigest !== undefined && typeof record.snapshotDigest === "string" && origin.snapshotDigest !== record.snapshotDigest) {
    return false;
  }
  if (origin.requestedSessionId !== undefined && "requestedSessionId" in record && origin.requestedSessionId !== (record.requestedSessionId ?? null)) {
    return false;
  }
  if (origin.requestedEngine !== undefined && "requestedEngine" in record && origin.requestedEngine !== (record.requestedEngine ?? null)) {
    return false;
  }
  if (origin.engine !== undefined && typeof record.engine === "string" && origin.engine !== record.engine) {
    return false;
  }
  if (origin.computerId !== undefined && "computerId" in record && origin.computerId !== (record.computerId ?? null)) {
    return false;
  }
  const est = "estimate" in record && record.estimate && typeof record.estimate === "object"
    ? (record.estimate as { promptTokens?: unknown; expectedOutputTokens?: unknown })
    : undefined;
  if (origin.promptTokens !== undefined && typeof est?.promptTokens === "number" && origin.promptTokens !== est.promptTokens) {
    return false;
  }
  if (origin.expectedOutputTokens !== undefined && typeof est?.expectedOutputTokens === "number" && origin.expectedOutputTokens !== est.expectedOutputTokens) {
    return false;
  }
  return true;
}

function extractNormalizedQueueOrigin(
  record?: Partial<DispatchRecord>,
  enqueue?: Partial<QueuedDispatchItem>,
): RecordOriginIdentity {
  const base = extractRecordOrigin(record);
  if (!enqueue) return base;
  const safeNonNeg = (val: unknown): number | undefined =>
    typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
  const normPT = safeNonNeg(enqueue.promptTokens)
    ?? safeNonNeg(base.promptTokens)
    ?? (typeof enqueue.prompt === "string" ? Math.max(1, Math.ceil(enqueue.prompt.length / 4)) : undefined);
  const normOT = safeNonNeg(enqueue.expectedOutputTokens)
    ?? safeNonNeg(base.expectedOutputTokens)
    ?? DEFAULT_OUTPUT_TOKENS;
  return {
    ...base,
    ...(enqueue.computerId !== undefined ? { computerId: enqueue.computerId } : {}),
    ...(normPT !== undefined ? { promptTokens: normPT } : {}),
    ...(normOT !== undefined ? { expectedOutputTokens: normOT } : {}),
  };
}

function appendQueuedCanonicalOrigin(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  record: Partial<DispatchRecord> | undefined,
  enqueue?: Partial<QueuedDispatchItem>,
): void {
  if (!record || !enqueue) return;
  const rawOrigin = extractRecordOrigin(record);
  const canonicalOrigin = extractNormalizedQueueOrigin(record, enqueue);
  if (!meta.queuedCanonicalOrigins) meta.queuedCanonicalOrigins = [];
  if (!meta.queuedCanonicalOrigins.some(
    entry => entry.sessionId === sessionId
      && sameRecordOrigin(entry.rawOrigin, rawOrigin)
      && sameRecordOrigin(entry.canonicalOrigin, canonicalOrigin),
  )) {
    meta.queuedCanonicalOrigins.push({ sessionId, rawOrigin, canonicalOrigin });
  }
}

function appendQueueOriginSession(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  origin: RecordOriginIdentity,
): void {
  if (!sessionId) return;
  if (!meta.queueOriginSessions) meta.queueOriginSessions = [];
  if (!meta.queueOriginSessions.some(e => e.sessionId === sessionId && sameRecordOrigin(e.origin, origin))) {
    meta.queueOriginSessions.push({ sessionId, origin });
  }
}

function parseActivitySignature(sig: string): { turnCount: number; lastActivityAt: number } | null {
  const firstColon = sig.indexOf(":");
  if (firstColon <= 0) return null;
  const turnCount = Number(sig.slice(0, firstColon));
  const secondColon = sig.indexOf(":", firstColon + 1);
  if (secondColon <= firstColon + 1) return null;
  const thirdColon = sig.indexOf(":", secondColon + 1);
  const atRaw = thirdColon >= 0 ? sig.slice(secondColon + 1, thirdColon) : sig.slice(secondColon + 1);
  const lastActivityAt = Number(atRaw);
  if (!Number.isFinite(turnCount) || !Number.isFinite(lastActivityAt)) return null;
  return { turnCount, lastActivityAt };
}

function isHoldSignatureOlderThan(incomingSig: string, existingSig: string): boolean {
  const inc = parseActivitySignature(incomingSig);
  const prev = parseActivitySignature(existingSig);
  if (!inc || !prev) return false;
  return inc.lastActivityAt < prev.lastActivityAt
    || (inc.lastActivityAt === prev.lastActivityAt && inc.turnCount < prev.turnCount);
}

function isHoldSignatureNewerThan(incomingSig: string, existingSig: string): boolean {
  return isHoldSignatureOlderThan(existingSig, incomingSig);
}

function isPriorQueuedOrInFlightAttempt(
  meta: ScopedLifecycleMeta | undefined,
  record: Partial<DispatchRecord>,
  sessId: string,
): boolean {
  if (!meta) return false;
  for (const snap of meta.historicalSnapshots ?? []) {
    if (snap.record.status !== "queued" && snap.record.status !== "delivery_uncertain") continue;
    const sameSessOrLinked = snap.sessionId === sessId || (
      !snap.sessionId && Boolean(meta.linkedSettledOrigins?.some(
        link => link.sessionId === sessId
          && sameRecordOrigin(link.fromOrigin, snap.origin)
          && recordOriginMatches(link.toOrigin, record, false),
      ))
    );
    if (!sameSessOrLinked) continue;
    const effectiveOrigin = snap.canonicalOrigin ?? snap.origin;
    if (recordOriginMatches(effectiveOrigin, record, true)) return true;
  }
  return false;
}

function appendSettledSessionOrigin(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  status: DispatchStatus,
  origin: RecordOriginIdentity,
): void {
  if (!sessionId) return;
  if (!meta.settledSessionOrigins) meta.settledSessionOrigins = [];
  if (!meta.settledSessionOrigins.some(e => e.sessionId === sessionId && e.status === status && sameRecordOrigin(e.origin, origin))) {
    meta.settledSessionOrigins.push({ sessionId, status, origin });
  }
}

function appendRejectedSessionOrigin(
  meta: ScopedLifecycleMeta,
  origin: RecordOriginIdentity,
  sessionId: string,
  canonicalOrigin?: RecordOriginIdentity,
): void {
  if (!meta.rejectedSessionOrigins.some(
    entry => entry.sessionId === sessionId
      && sameRecordOrigin(entry.origin, origin)
      && (!canonicalOrigin ? !entry.canonicalOrigin : Boolean(entry.canonicalOrigin && sameRecordOrigin(entry.canonicalOrigin, canonicalOrigin))),
  )) {
    meta.rejectedSessionOrigins.push({
      origin,
      ...(canonicalOrigin ? { canonicalOrigin } : {}),
      sessionId,
    });
  }
}

function matchesAmbiguousRecords(
  list: readonly AmbiguousOriginRecord[] | undefined,
  sessId: string,
  record: Partial<DispatchRecord> | undefined,
): boolean {
  if (!list || list.length === 0) return false;
  return list.some(a => (!a.sessionId || !sessId || a.sessionId === sessId) && recordOriginMatches(a.origin, record));
}

type InferredDirectSettlement = {
  raw: Partial<Commit>;
  sKey: string;
  scope: string | null | undefined;
  dispatchId: string;
  taskId: string;
  sessionId: string;
  origin: RecordOriginIdentity;
  commitSeq: number | undefined;
  prevRecord: DispatchRecord | undefined;
  prevSeq: number | undefined;
  prevNonTelemetrySeq: number | undefined;
  prevSettledPos: number | undefined;
  prevSettledRecord: Partial<DispatchRecord> | undefined;
  prevInferredSettledRecord: Partial<DispatchRecord> | undefined;
  prevInFlightDirect: boolean;
  prevDirectSettled: boolean;
  prevConfirmedDispatched: boolean;
  prevOrigin: RecordOriginIdentity | undefined;
  prevOriginStates: OriginStateEntry[];
  prevTaskSettled: boolean;
  hadPrevHold: boolean;
  prevHold: string | undefined;
  holdSessionId: string;
};

type EngineLegacyTracker = {
  taskScopeEntries: Map<string, Set<string>>;
  dispatchScopeEntries: Map<string, Set<string>>;
  sKeyMeta: Map<string, ScopedLifecycleMeta>;
  ambiguousUnattributedTasks: Set<string>;
  ambiguousUnattributedEntries: Map<string, AmbiguousOriginRecord[]>;
  mismatchedDequeueEntries: Map<string, AmbiguousOriginRecord[]>;
  ambiguousMultiAccountQueueKeys: Set<string>;
  ambiguousMultiAccountQueueSessionKeys: Set<string>;
  modernActiveQueueKeys: Set<string>;
  modernActiveQueueSessionKeys: Set<string>;
  legacyEverQueuedKeys: Set<string>;
  ambiguousOriginsByTask: Map<string, AmbiguousOriginRecord[]>;
  unattributedDirectDispatchedSessionsByTask: Map<string, Set<string>>;
  revokedDirectConflictOriginsByTask: Map<string, AmbiguousOriginRecord[]>;
  inferredDirectHistoryByTask: Map<string, InferredDirectSettlement[]>;
};

const ENGINE_LEGACY_TRACKERS = new WeakMap<SmartDispatch, EngineLegacyTracker>();

function getLegacyTracker(engine: SmartDispatch): EngineLegacyTracker {
  let tracker = ENGINE_LEGACY_TRACKERS.get(engine);
  if (!tracker) {
    tracker = {
      taskScopeEntries: new Map(),
      dispatchScopeEntries: new Map(),
      sKeyMeta: new Map(),
      ambiguousUnattributedTasks: new Set(),
      ambiguousUnattributedEntries: new Map(),
      mismatchedDequeueEntries: new Map(),
      ambiguousMultiAccountQueueKeys: new Set(),
      ambiguousMultiAccountQueueSessionKeys: new Set(),
      modernActiveQueueKeys: new Set(),
      modernActiveQueueSessionKeys: new Set(),
      legacyEverQueuedKeys: new Set(),
      ambiguousOriginsByTask: new Map(),
      unattributedDirectDispatchedSessionsByTask: new Map(),
      revokedDirectConflictOriginsByTask: new Map(),
      inferredDirectHistoryByTask: new Map(),
    };
    ENGINE_LEGACY_TRACKERS.set(engine, tracker);
  }
  return tracker;
}

function appendAmbiguousOrigin(
  tracker: EngineLegacyTracker,
  tKey: string,
  origin: RecordOriginIdentity,
  sessionId?: string,
  targetMap: Map<string, AmbiguousOriginRecord[]> = tracker.ambiguousOriginsByTask,
): void {
  let list = targetMap.get(tKey);
  if (!list) {
    list = [];
    targetMap.set(tKey, list);
  }
  if (!list.some(item => item.sessionId === sessionId && sameRecordOrigin(item.origin, origin))) {
    list.push({ origin, ...(sessionId !== undefined ? { sessionId } : {}) });
  }
}

function legacyScopedQueueKey(
  scope: string | null | undefined,
  dispatchId: string,
  taskId: string,
  sessionId: string,
): string {
  return JSON.stringify([scopeCacheKey(scope), dispatchId, taskId, sessionId]);
}

function isTerminalLegacyRecord(record?: Partial<DispatchRecord>): boolean {
  if (!record) return false;
  return record.status === "dispatched"
    || record.admission === "dispatch_now"
    || record.status === "cancelled"
    || record.status === "target_unavailable"
    || record.status === "budget_exceeded";
}

function outcomeSemanticsEqual(
  a: DispatchOutcomeRecord | null | undefined,
  b: DispatchOutcomeRecord | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.accepted === b.accepted
    && a.reworkRequired === b.reworkRequired
    && a.reworkTokens === b.reworkTokens
    && a.reworkReason === b.reworkReason
    && a.recordedAt === b.recordedAt;
}

type IdentityTelemetryState = {
  record: DispatchRecord;
  seq: number;
  supersededActuals: Set<number>;
  supersededBilling: Set<number>;
  supersededOutcomes: DispatchOutcomeRecord[];
};

function enqueueOrderKey(scope: string | null | undefined, sessionId: string, dispatchId: string): string {
  return JSON.stringify([scopeCacheKey(scope), sessionId, dispatchId]);
}

function holdTargetKey(signature: string, dispatchId: string, seq?: number): string {
  return JSON.stringify([signature, dispatchId, seq ?? null]);
}

function recordIdentityKey(
  dispatchId: string,
  taskId: string,
  sessionId: string,
  origin: RecordOriginIdentity,
): string {
  return JSON.stringify([
    dispatchId,
    taskId,
    sessionId,
    origin.createdAt ?? null,
    origin.snapshotDigest ?? null,
    origin.requestedSessionId ?? null,
    origin.requestedEngine ?? null,
    origin.engine ?? null,
    origin.computerId ?? null,
    origin.promptTokens ?? null,
    origin.expectedOutputTokens ?? null,
  ]);
}

function normalizeScopedTelemetryUpdate(
  update: ScopedTelemetryUpdate,
  existingBefore?: DispatchRecord,
  revokedBaselines?: readonly Partial<DispatchRecord>[],
): ScopedTelemetryUpdate {
  if (update.hasBillingActual !== undefined) return update;
  const incomingBilling = update.actualBillingTokens ?? null;
  const matchesRevokedBilling = Boolean(
    revokedBaselines?.some(rev => incomingBilling === (rev.actualBillingTokens ?? null)),
  );
  return {
    ...update,
    hasBillingActual: Boolean(
      update.hasActual
      && !matchesRevokedBilling
      && (!existingBefore || incomingBilling !== (existingBefore.actualBillingTokens ?? null)),
    ),
  };
}

function applyScopedTelemetryUpdate(
  record: DispatchRecord,
  update: ScopedTelemetryUpdate,
  existingBefore?: DispatchRecord,
  revokedBaselines?: readonly Partial<DispatchRecord>[],
): DispatchRecord {
  const normalized = normalizeScopedTelemetryUpdate(update, existingBefore ?? record, revokedBaselines);
  const actualTokens = normalized.hasActual ? (normalized.actualTokens ?? null) : record.actualTokens;
  const actualBillingTokens = normalized.hasBillingActual ? (normalized.actualBillingTokens ?? null) : record.actualBillingTokens;
  const estimateRelativeError = normalized.hasActual
    ? (actualTokens !== null && actualTokens > 0
        ? (record.estimatedTokens - actualTokens) / actualTokens
        : (normalized.estimateRelativeError ?? null))
    : record.estimateRelativeError;
  const baseOutcome = normalized.hasOutcome ? (normalized.outcome ?? null) : record.outcome;
  const outcome = baseOutcome
    ? Object.freeze({
        ...baseOutcome,
        totalTokensWithRework: actualTokens !== null ? actualTokens + baseOutcome.reworkTokens : null,
      })
    : null;
  return Object.freeze({
    ...record,
    actualTokens,
    actualBillingTokens,
    estimateRelativeError,
    outcome,
  });
}

function applyRecordTelemetryFields(
  target: DispatchRecord,
  primary: Partial<DispatchRecord>,
  fallback: Partial<DispatchRecord>,
): DispatchRecord {
  const actualTokens = primary.actualTokens ?? fallback.actualTokens ?? null;
  const actualBillingTokens = primary.actualBillingTokens ?? fallback.actualBillingTokens ?? null;
  const estimateRelativeError = actualTokens === null
    ? (primary.estimateRelativeError ?? fallback.estimateRelativeError ?? null)
    : (actualTokens > 0 ? (target.estimatedTokens - actualTokens) / actualTokens : null);
  const baseOutcome = primary.outcome ?? fallback.outcome ?? null;
  const outcome = baseOutcome
    ? Object.freeze({
        ...baseOutcome,
        totalTokensWithRework: actualTokens !== null ? actualTokens + baseOutcome.reworkTokens : null,
      })
    : null;
  return Object.freeze({
    ...target,
    actualTokens,
    actualBillingTokens,
    estimateRelativeError,
    outcome,
  });
}

function mergeTelemetryRecord(existingRecord: DispatchRecord, rec: Partial<DispatchRecord>): DispatchRecord {
  return applyRecordTelemetryFields(existingRecord, rec, existingRecord);
}

function filterSupersededTelemetry(
  existingRecord: DispatchRecord,
  rec: Partial<DispatchRecord>,
  priorIdState: IdentityTelemetryState | undefined,
): DispatchRecord {
  if (!priorIdState) return mergeTelemetryRecord(existingRecord, rec);
  const chosenActual = rec.actualTokens != null && !priorIdState.supersededActuals.has(rec.actualTokens)
    ? rec.actualTokens
    : existingRecord.actualTokens;
  const chosenBilling = rec.actualBillingTokens != null && !priorIdState.supersededBilling.has(rec.actualBillingTokens)
    ? rec.actualBillingTokens
    : existingRecord.actualBillingTokens;
  const chosenOutcome = rec.outcome != null && !priorIdState.supersededOutcomes.some(o => outcomeSemanticsEqual(o, rec.outcome))
    ? rec.outcome
    : existingRecord.outcome;
  if (
    chosenActual === existingRecord.actualTokens
    && chosenBilling === existingRecord.actualBillingTokens
    && outcomeSemanticsEqual(chosenOutcome, existingRecord.outcome)
  ) {
    return existingRecord;
  }
  return applyRecordTelemetryFields(existingRecord, {
    actualTokens: chosenActual,
    actualBillingTokens: chosenBilling,
    outcome: chosenOutcome,
  }, existingRecord);
}

function mergeUnsetTelemetryRecord(existingRecord: DispatchRecord, rec: Partial<DispatchRecord>): DispatchRecord {
  const actual = existingRecord.actualTokens === null && rec.actualTokens !== undefined ? rec.actualTokens : existingRecord.actualTokens;
  const billing = existingRecord.actualBillingTokens === null && rec.actualBillingTokens !== undefined
    ? rec.actualBillingTokens
    : existingRecord.actualBillingTokens;
  const outcome = existingRecord.outcome === null && rec.outcome !== undefined ? rec.outcome : existingRecord.outcome;
  if (actual === existingRecord.actualTokens && billing === existingRecord.actualBillingTokens && outcome === existingRecord.outcome) {
    return existingRecord;
  }
  return applyRecordTelemetryFields(existingRecord, {
    actualTokens: actual,
    actualBillingTokens: billing,
    outcome,
  }, existingRecord);
}

function appendHistoricalSnapshot(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  record: Partial<DispatchRecord> | undefined,
  enqueue?: Partial<QueuedDispatchItem>,
): void {
  if (!record) return;
  const origin = extractRecordOrigin(record);
  const canonicalOrigin = enqueue ? extractNormalizedQueueOrigin(record, enqueue) : undefined;
  if (!meta.historicalSnapshots) meta.historicalSnapshots = [];
  if (!meta.historicalSnapshots.some(
    s => s.sessionId === sessionId
      && sameRecordOrigin(s.origin, origin)
      && (!canonicalOrigin ? !s.canonicalOrigin : Boolean(s.canonicalOrigin && sameRecordOrigin(s.canonicalOrigin, canonicalOrigin)))
      && isPureTelemetryCommit(s.record, record),
  )) {
    meta.historicalSnapshots.push({
      origin,
      ...(canonicalOrigin ? { canonicalOrigin } : {}),
      sessionId,
      record,
    });
  }
}

function resolveSettlementPriorTelemetry(
  baseRecord: DispatchRecord,
  incomingRec: Partial<DispatchRecord>,
  priorIdState: IdentityTelemetryState | undefined,
  existingWinnerRecord?: DispatchRecord,
): DispatchRecord {
  const fallbackRecord = priorIdState?.record ?? existingWinnerRecord;
  if (!fallbackRecord) return baseRecord;
  const chosenActual = incomingRec.actualTokens != null && !priorIdState?.supersededActuals.has(incomingRec.actualTokens)
    ? incomingRec.actualTokens
    : fallbackRecord.actualTokens;
  const chosenBilling = incomingRec.actualBillingTokens != null && !priorIdState?.supersededBilling.has(incomingRec.actualBillingTokens)
    ? incomingRec.actualBillingTokens
    : fallbackRecord.actualBillingTokens;
  const chosenOutcome = incomingRec.outcome != null && !priorIdState?.supersededOutcomes.some(o => outcomeSemanticsEqual(o, incomingRec.outcome))
    ? incomingRec.outcome
    : fallbackRecord.outcome;
  const resolvedActual = chosenActual ?? fallbackRecord.actualTokens ?? null;
  const resolvedBilling = chosenBilling ?? fallbackRecord.actualBillingTokens ?? null;
  const resolvedError = resolvedActual === null
    ? (chosenActual === null ? (fallbackRecord.estimateRelativeError ?? null) : null)
    : (resolvedActual > 0 ? (baseRecord.estimatedTokens - resolvedActual) / resolvedActual : null);
  const resolvedBaseOutcome = chosenOutcome ?? fallbackRecord.outcome ?? null;
  const resolvedReworkTotal = resolvedBaseOutcome
    ? (resolvedActual !== null ? resolvedActual + resolvedBaseOutcome.reworkTokens : null)
    : null;
  if (
    resolvedActual === baseRecord.actualTokens
    && resolvedBilling === baseRecord.actualBillingTokens
    && resolvedError === baseRecord.estimateRelativeError
    && outcomeSemanticsEqual(resolvedBaseOutcome, baseRecord.outcome)
    && (baseRecord.outcome?.totalTokensWithRework ?? null) === resolvedReworkTotal
  ) {
    return baseRecord;
  }
  return applyRecordTelemetryFields(baseRecord, {
    actualTokens: chosenActual,
    actualBillingTokens: chosenBilling,
    outcome: chosenOutcome,
  }, fallbackRecord);
}

function canPreserveDirectAttemptTelemetry(
  fromOrigin: RecordOriginIdentity | undefined,
  toOrigin: RecordOriginIdentity,
  sessionId: string,
  prevSessionId?: string,
): fromOrigin is RecordOriginIdentity {
  if (!fromOrigin || !sameImmutableOrigin(fromOrigin, toOrigin)) return false;
  if (prevSessionId !== undefined && prevSessionId !== "" && prevSessionId !== sessionId) return false;
  return fromOrigin.createdAt === undefined || toOrigin.createdAt === undefined || toOrigin.createdAt >= fromOrigin.createdAt;
}

function isValidDirectContinuation(
  fromOrigin: RecordOriginIdentity | undefined,
  toOrigin: RecordOriginIdentity,
  sessionId: string,
  prevSessionId?: string,
): fromOrigin is RecordOriginIdentity {
  return canPreserveDirectAttemptTelemetry(fromOrigin, toOrigin, sessionId, prevSessionId)
    && !sameRecordOrigin(fromOrigin, toOrigin);
}

function appendLinkedSettledOrigin(
  meta: ScopedLifecycleMeta,
  fromOrigin: RecordOriginIdentity | undefined,
  toOrigin: RecordOriginIdentity,
  sessionId: string,
  prevSessionId?: string,
): void {
  if (!isValidDirectContinuation(fromOrigin, toOrigin, sessionId, prevSessionId)) return;
  if (!meta.linkedSettledOrigins) meta.linkedSettledOrigins = [];
  const pushUnique = (from: RecordOriginIdentity, to: RecordOriginIdentity): void => {
    if (!meta.linkedSettledOrigins!.some(
      e => e.sessionId === sessionId && sameRecordOrigin(e.fromOrigin, from) && sameRecordOrigin(e.toOrigin, to),
    )) {
      meta.linkedSettledOrigins!.push({ fromOrigin: from, toOrigin: to, sessionId });
    }
  };
  for (const existing of [...meta.linkedSettledOrigins]) {
    if ((existing.sessionId === sessionId || existing.sessionId === "") && sameRecordOrigin(existing.toOrigin, fromOrigin)) {
      pushUnique(existing.fromOrigin, toOrigin);
    }
  }
  pushUnique(fromOrigin, toOrigin);
}

function appendRepeatedSettledOriginLink(
  meta: ScopedLifecycleMeta,
  aliasOrigin: RecordOriginIdentity,
  settledOrigin: RecordOriginIdentity,
  sessionId: string,
): void {
  if (sameRecordOrigin(aliasOrigin, settledOrigin)) return;
  if (!meta.linkedSettledOrigins) meta.linkedSettledOrigins = [];
  if (!meta.linkedSettledOrigins.some(
    e => e.sessionId === sessionId && sameRecordOrigin(e.fromOrigin, aliasOrigin) && sameRecordOrigin(e.toOrigin, settledOrigin),
  )) {
    meta.linkedSettledOrigins.push({ fromOrigin: aliasOrigin, toOrigin: settledOrigin, sessionId });
  }
}

function linkQueuedAliasesToSettledOrigin(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  settledOrigin: RecordOriginIdentity,
): void {
  if (!sessionId) return;
  for (const qc of meta.queuedCanonicalOrigins ?? []) {
    if (qc.sessionId !== sessionId) continue;
    appendLinkedSettledOrigin(meta, qc.canonicalOrigin, settledOrigin, sessionId, sessionId);
    appendLinkedSettledOrigin(meta, qc.rawOrigin, settledOrigin, sessionId, sessionId);
  }
  for (const snap of meta.historicalSnapshots ?? []) {
    if (snap.sessionId && snap.sessionId !== sessionId) continue;
    appendLinkedSettledOrigin(meta, snap.origin, settledOrigin, sessionId, sessionId);
  }
}

function findSettledSessionOriginForCommit(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  incomingRecord?: Partial<DispatchRecord>,
): RecordOriginIdentity | undefined {
  if (sessionId && meta.settledSessionOrigins && meta.settledSessionOrigins.length > 0) {
    for (let idx = meta.settledSessionOrigins.length - 1; idx >= 0; idx--) {
      const se = meta.settledSessionOrigins[idx]!;
      if (se.sessionId === sessionId && se.status === "dispatched") {
        if (!incomingRecord || sameImmutableOrigin(se.origin, extractRecordOrigin(incomingRecord))) {
          return se.origin;
        }
      }
    }
    for (let idx = meta.settledSessionOrigins.length - 1; idx >= 0; idx--) {
      const se = meta.settledSessionOrigins[idx]!;
      if (se.sessionId === sessionId && se.status === "dispatched") {
        return se.origin;
      }
    }
  }
  return meta.settledRecord
    ? extractRecordOrigin(meta.settledRecord)
    : (meta.inferredSettledRecord ? extractRecordOrigin(meta.inferredSettledRecord) : meta.origin);
}

function isKnownSessionAttemptOriginAlias(
  meta: ScopedLifecycleMeta,
  sessionId: string,
  incomingRecord: Partial<DispatchRecord> | undefined,
  settledOrigin: RecordOriginIdentity | undefined,
): boolean {
  if (!incomingRecord || !settledOrigin || !sameImmutableOrigin(settledOrigin, extractRecordOrigin(incomingRecord))) {
    return false;
  }
  if (meta.linkedSettledOrigins?.some(
    link => (!link.sessionId || !sessionId || link.sessionId === sessionId)
      && recordOriginMatches(link.fromOrigin, incomingRecord, false)
      && sameRecordOrigin(link.toOrigin, settledOrigin),
  )) {
    return true;
  }
  if (sessionId && meta.queuedCanonicalOrigins?.some(
    qc => qc.sessionId === sessionId
      && (recordOriginMatches(qc.canonicalOrigin, incomingRecord, false) || recordOriginMatches(qc.rawOrigin, incomingRecord, false))
      && (canPreserveDirectAttemptTelemetry(qc.canonicalOrigin, settledOrigin, sessionId, sessionId)
        || canPreserveDirectAttemptTelemetry(qc.rawOrigin, settledOrigin, sessionId, sessionId)),
  )) {
    return true;
  }
  return Boolean(meta.historicalSnapshots?.some(
    snap => (!snap.sessionId || !sessionId || snap.sessionId === sessionId)
      && recordOriginMatches(snap.origin, incomingRecord, false)
      && canPreserveDirectAttemptTelemetry(snap.origin, settledOrigin, sessionId, snap.sessionId || sessionId),
  ));
}

type ScoredCandidateEntry = {
  candidate: DispatchCandidate;
  detail: RelevanceScoreDetail;
  features: CandidateFeatureAnalysis;
};

function computeSnapshotDigest(cards: readonly SessionCard[]): string {
  const rows = [...cards].sort((a, b) => a.sessionId.localeCompare(b.sessionId))
    .map(c => `${c.sessionId}:${c.engine}:${c.lifecycle}:${c.cacheState}:${c.turnCount}:${c.contextTokens}:${c.lastActivityAt}`);
  return createHash("sha256").update(rows.join("|"), "utf8").digest("hex").slice(0, 16);
}

/** Any observed change of this signature after a confirmed delivery means the target has picked the dispatch up. */
const activitySignature = (c: SessionCard) => `${c.turnCount}:${c.lifecycle}:${c.lastActivityAt}:${c.activeTurnId ?? ""}`;

const snapshotCandidate = (c: DispatchCandidate): DispatchCandidateSnapshot => Object.freeze({
  sessionId: c.session.sessionId, engine: c.session.engine, computerId: c.session.computerId, lifecycle: c.session.lifecycle,
  cacheState: c.session.cacheState, contextTokens: c.session.contextTokens, turnCount: c.session.turnCount, lastActivityAt: c.session.lastActivityAt,
  score: c.score, matchedFiles: Object.freeze([...c.matchedFiles]), matchedKeywords: Object.freeze([...c.matchedKeywords]),
  action: c.estimate.action, estimatedTokens: c.estimate.estimatedTokens,
});

type CommitPreCommitConflictMeta = {
  eventSeq?: number;
  windowStartPos?: number;
  windowStartSeq?: number;
  sessionId: string | null;
  origin: RecordOriginIdentity;
  scopedTaskKey: string;
  quarantineQueue?: boolean;
  conflicts?: ReadonlyArray<{ eventSeq?: number; sessionId: string | null; origin: RecordOriginIdentity }>;
};

type HoldSupersededTarget = {
  signature: string;
  dispatchId: string;
  seq?: number;
};

type Commit = {
  accountScope?: string | null;
  accountScopeUnscoped?: true;
  record: DispatchRecord;
  enqueue?: QueuedDispatchItem;
  dequeue?: { sessionId: string; dispatchId: string };
  hold?: {
    sessionId: string;
    signature: string;
    supersedes?: readonly string[];
    supersedesTargets?: readonly HoldSupersededTarget[];
  };
  confirmedSession?: { key: string; dispatchId: string };
  preCommitConflict?: CommitPreCommitConflictMeta;
  telemetryOnly?: true;
  telemetryUpdate?: ScopedTelemetryUpdate;
  conflictHoldOnly?: true;
};
const DISPATCH_LEDGER_EVENT = "dispatch.commit";

type ActivePreCommitReservation = {
  accountScope: string | null | undefined;
  dispatchId: string;
  taskId: string;
  startLedgerPos: number;
  startSeq: number;
  resolvedTarget?: { kind: "session"; sessionId: string } | { kind: "open_new" };
  active: boolean;
};

type LedgerDispatchCoordinator = {
  reservedIds: Set<string>;
  inFlightScopedIds: Set<string>;
  deliveringScopedSessions: Map<string, string>;
  pendingEnqueueScopedSessions: Map<Commit, { scopeKey: string; sessionId: string }>;
  claimingOpenNewSessions: Map<string, string>;
  confirmedOpenNewSessions: Map<string, string>;
  activePreCommitReservations: Map<string, ActivePreCommitReservation>;
  conflictedLegacyDirectCommits: WeakSet<object>;
  quarantinedConflictQueues: Map<string, {
    dispatchId: string;
    taskId: string;
    sessionId?: string;
    scopedTaskKey: string;
    accountScope?: string | null;
    uncertainRecord?: DispatchRecord;
  }>;
};

type LegacyCommitClassification = {
  scope: string | null | undefined;
  isModern: boolean;
  quarantineScopedTaskKey: string | null;
  quarantineByDispatchSession: {
    dispatchId: string;
    sessionId: string;
    taskId?: string;
    scopedTaskKey?: string | null;
    scopedQueueKey?: string | null;
    sessionScopedOnly?: boolean;
    scopeKey?: string;
  } | null;
  preserveSettledRecord?: boolean;
  mergeTelemetryIntoExisting?: boolean;
  mergeNullTelemetryOnSettled?: boolean;
  filterSupersededOnSettled?: boolean;
  preservePriorTelemetryOnSettlement?: boolean;
  isLegacyPureTelemetry?: boolean;
  settlementOriginOverride?: RecordOriginIdentity;
  revokedInferredEntries?: readonly RevokedInferredRecordEntry[];
  revokedInferredTelemetryList?: readonly Partial<DispatchRecord>[];
  revokedBillingBaselines?: readonly Partial<DispatchRecord>[];
  recordUncertainOnQuarantine?: boolean;
  uncertainReplayAccountScopeKeys?: readonly string[];
};

const LEDGER_COORDINATORS = new WeakMap<Ledger, LedgerDispatchCoordinator>();

function scopeCacheKey(scope: string | null | undefined): string {
  return scope === undefined ? "U:" : scope === null ? "N:" : `S:${scope}`;
}

function legacyTaskKey(dispatchId: string, taskId: string): string {
  return JSON.stringify([dispatchId, taskId]);
}

function legacyScopedTaskKey(scope: string | null | undefined, dispatchId: string, taskId: string): string {
  return JSON.stringify([scopeCacheKey(scope), dispatchId, taskId]);
}

function legacyQueueOwnerKey(dispatchId: string, taskId: string, sessionId: string): string {
  return JSON.stringify([dispatchId, taskId, sessionId]);
}

const V2_ACK_EXCLUSIVE_KEYS = [
  "transportStatus", "operationId", "dispatchId", "queueTicket",
  "nativeAccountScopePresent", "nativeAccountScope", "nativeComputerId",
  "nativeEngine", "nativeSessionId", "nativeTurnId", "handoffAcceptance", "lateDeliveredAfterCancel",
] as const;

/**
 * Idle-only admission: a session accepts a dispatch only when it is not working / waiting_user, no delivery to it is in
 * flight, and it has shown activity since Next's last confirmed delivery. Automatic ranking never offers a busy session;
 * an explicitly pinned busy session gets the task queued (never interrupted) and drained once it is idle.
 */
export type CodexRoutingPolicy = import("./portable/contracts-v2.js").DispatchDecisionInputV2["routingPolicy"];

/**
 * Single-pass session-ranking bonus hook (Harness 4.0 SessionPolicy / session-pair-v3 compatible).
 * Mutually exclusive with `preferencePort` so one correction can never be double-counted.
 */
export type SessionBonusFn = (session: SessionCard) => Readonly<{ adjustment: number; fresh: number }>;

class SmartDispatch {
  private readonly records = new Map<string, DispatchRecord>();
  private readonly foreignDispatchIds = new Set<string>();
  private readonly legacyTaskOwners = new Map<string, { scope: string | null | undefined; sessionId: string }>();
  private readonly legacyQueueOwners = new Map<string, string | null | undefined>();
  private readonly legacyQueueSessionsByTaskKey = new Map<string, Set<string>>();
  private readonly confirmedWinnersByQueueKey = new Map<string, Array<{ record: DispatchRecord; seq: number }>>();
  private readonly sessionSettledOutcomeByQueueKey = new Map<string, Array<{ record: DispatchRecord; seq: number }>>();
  private readonly confirmedRecordsByDispatchSession = new Map<string, DispatchRecord[]>();
  private readonly legacyDequeuedQueueKeys = new Set<string>();
  private readonly legacyActiveQueueKeys = new Set<string>();
  private readonly legacyActiveQueueSessionKeys = new Set<string>();
  private readonly legacySettledDispatchedKeys = new Set<string>();
  private readonly legacySettledQueueKeys = new Set<string>();
  private readonly ambiguousLegacyTaskKeys = new Set<string>();
  private readonly quarantinedLegacyScopedKeys = new Set<string>();
  private readonly quarantinedLegacyQueueKeys = new Set<string>();
  private readonly supersededSameTsHolds = new Map<string, {
    lastActivityAt: number;
    signatures: Set<string>;
    targetKeys: Set<string>;
    consumedSupersedeTargets: Set<string>;
    supersededSignatureDispatches: Set<string>;
    boundLegacyClaims: Map<string, string>;
  }>();
  private readonly sameTimestampHoldCandidates = new Map<string, {
    lastActivityAt: number;
    entries: Array<{ signature: string; seq?: number; order: number; dispatchId: string; sourceObj: object }>;
  }>();
  private holdOrderSeq = 0;
  private inCommitPostSync = 0;
  private readonly legacyQueuedItems = new WeakSet<object>();
  private readonly quarantinedLegacyQueueObjects = new WeakSet<object>();
  private readonly quarantinedQueueItems = new WeakSet<object>();
  private readonly commitClassifications = new WeakMap<object, LegacyCommitClassification>();
  private readonly deferredTentativeSyncs: Array<{
    entry: Commit;
    rawPos: number;
    entrySeq: number | undefined;
    resvs: ActivePreCommitReservation[];
  }> = [];
  private readonly pendingOwnRecords = new WeakSet<object>();
  private readonly pendingCommitByRecord = new WeakMap<object, { change: Commit; order: number }>();
  private readonly appliedOwnRecords = new WeakSet<object>();
  private readonly appliedHoldOnlyRecords = new WeakSet<object>();
  private readonly ownCommittedRecord = new WeakMap<object, DispatchRecord>();
  private ledgerScanPos = 0;
  private readonly inFlightIds = new Set<string>();
  private readonly deliveringSessions = new Map<string, string>();
  private readonly holds = new Map<string, string>();
  private readonly holdMeta = new Map<string, HoldMetaEntry>();
  private readonly revokedHoldSources = new WeakSet<object>();
  private readonly clearedHoldTargets = new Map<string, HoldSupersededTarget[]>();
  private readonly confirmedOpenNewSessions = new Map<string, string>();
  private readonly claimingOpenNewSessions = new Map<string, string>();
  private readonly pendingCommits = new Map<string, { change: Commit; order: number }>();
  private readonly pendingEnqueueCommits = new Map<Commit, { sessionId: string; accountScope: string | null | undefined }>();
  private readonly appliedCommitSeq = new Map<string, number>();
  private readonly lastNonTelemetryCommitSeqByDispatch = new Map<string, number>();
  private readonly telemetryHistoryByDispatch = new Map<string, Array<{
    seq: number;
    taskId: string;
    sessionId: string;
    update: ScopedTelemetryUpdate;
  }>>();
  private readonly telemetryByIdentityKey = new Map<string, IdentityTelemetryState>();
  private readonly appliedOrderById = new Map<string, number>();
  private readonly enqueueSeq = new Map<string, number>();
  private commitSeq = 0;
  private pendingOrderSeq = 0;
  private readonly queues = new Map<string, QueuedDispatchItem[]>();
  private seq = 0n;
  private readonly snapshots: SessionSnapshotReader;
  private readonly budget: TaskBudgetController | RoutingBudgetController | null;
  private readonly isEngineReady: ((engine: SchedulerEngineId) => boolean) | null;
  private readonly isComputerReady: ((computerId: string) => boolean) | null;
  private readonly ledger: Ledger | null;
  private readonly locale: DispatchReasonLocale;
  private readonly quotaPressureThreshold: number;
  private readonly codexRoutingPolicy: CodexRoutingPolicy;
  private readonly accountScope: string | null | undefined;
  private readonly sessionBonus: SessionBonusFn | null;
  private readonly preferencePort: LocalPreferenceReadPort | null;
  private readonly preferenceScope: Partial<PreferenceScopeKey> | null;
  private readonly now: () => number;

  constructor(options: {
    snapshots: SessionSnapshotReader; budget?: TaskBudgetController | RoutingBudgetController | null; isEngineReady?: (engine: SchedulerEngineId) => boolean;
    isComputerReady?: (computerId: string) => boolean; ledger?: Ledger | null; reasonLocale?: DispatchReasonLocale;
    quotaPressureThreshold?: number; codexRoutingPolicy?: CodexRoutingPolicy; accountScope?: string | null;
    sessionBonus?: SessionBonusFn | null;
    preferencePort?: LocalPreferenceReadPort | null; preferenceScope?: Partial<PreferenceScopeKey> | null;
    now?: () => number;
  }) {
    if (options.sessionBonus && options.preferencePort) {
      throw new Error("conflicting_preference_rankers: cannot attach both sessionBonus and preferencePort");
    }
    this.snapshots = options.snapshots; this.budget = options.budget ?? null;
    this.isEngineReady = options.isEngineReady ?? null; this.isComputerReady = options.isComputerReady ?? null;
    this.ledger = options.ledger ?? null; this.locale = options.reasonLocale ?? "en";
    this.quotaPressureThreshold = options.quotaPressureThreshold ?? DEFAULT_QUOTA_PRESSURE_PERCENT;
    this.codexRoutingPolicy = options.codexRoutingPolicy ?? "shadow";
    this.accountScope = options.accountScope;
    this.sessionBonus = options.sessionBonus ?? null;
    this.preferencePort = options.preferencePort ?? null;
    this.preferenceScope = options.preferenceScope ?? null;
    this.now = options.now ?? Date.now;
    this.syncFromLedger();
  }

  async dispatchStepDecisionV2(input: Omit<DispatchExecutionInputV2, "budget">): Promise<{
    status: DispatchStatus; receipt: DeliveryReceiptV2 | null;
  }> {
    const { decision: d, operationStore: store } = input;
    if (d.decisionKind === "clarify") return { status: "clarify", receipt: null };
    if (d.decisionKind === "refuse") {
      const status = d.refusal?.status ?? "target_unavailable";
      if (status === "budget_exceeded") {
        if (!this.budget || !("beginInitialDispatch" in this.budget)) throw new Error("Precondition: task budget required");
        this.budget.haltExceeded(d.taskId, d.operationId);
      }
      return { status: status === "contract_cancelled" ? "cancelled" : status, receipt: null };
    }
    if (!this.budget || !("beginInitialDispatch" in this.budget)) throw new Error("Precondition: task budget required");
    if (d.decisionKind === "enqueue") {
      const t = d.selectedTarget;
      if (!t?.sessionId) return { status: "target_unavailable", receipt: null };
      const executorId = randomUUID();
      const end = this.budget.beginInitialDispatch(d.taskId, d.operationId, d.dispatchId, executorId);
      if (!end) return { status: "target_unavailable", receipt: null };
      try {
        const attempt = await store.reserveAttempt(d, this.budget, executorId);
        if (attempt.outcome === "conflict_existing") {
          const receipt = attempt.existing;
          return { status: receipt.status === "confirmed" ? "dispatched" : receipt.status, receipt };
        }
        if (store.isOperationCancelled(d.operationId)) {
          this.budget.cancelBeforeReserve(d.taskId, d.operationId, d.dispatchId, executorId);
          return { status: "cancelled", receipt: null };
        }
        if (!store.bindExecutor?.(d, this.budget, executorId)) return { status: "target_unavailable", receipt: null };
        const check = await store.isAuthorizedAndActive(d.stepContract, d, input.hostAuth, this.budget, null, this.now());
        if (!check.ok || this.budget.readonlyView(d.taskId).halted) {
          await store.markOperationCancelled(d.operationId, d.stepContract.matterId, d.stepContract.matterRevision, this.now());
          return { status: check.ok ? "budget_exceeded" : check.cause === "approval_missing" ? "approval_required" : "cancelled", receipt: null };
        }
        const contentDigest = await prepareQueuedHandoff({ ...input, budget: this.budget });
        if (!contentDigest) {
          await store.markOperationCancelled(d.operationId, d.stepContract.matterId, d.stepContract.matterRevision, this.now());
          return { status: "target_unavailable", receipt: null };
        }
        if (typeof contentDigest !== "string") {
          const { stale } = contentDigest;
          const result = await store.commitAttemptResult(d.dispatchId, d.operationId, stale);
          return { status: "target_unavailable", receipt: result.committed ? stale : null };
        }
        const receipt = await store.enqueueAtomic(d, { ...t, sessionId: t.sessionId }, "local_session_queue", randomUUID(), contentDigest);
        return { status: receipt.status === "confirmed" ? "dispatched" : receipt.status, receipt };
      } finally { end(); }
    }
    const receipt = await executeDispatchV2({ ...input, budget: this.budget });
    const status = receipt.status === "confirmed" ? "dispatched" :
      receipt.status === "target_unavailable" && this.budget.readonlyView(d.taskId).halted ? "budget_exceeded" : receipt.status;
    return { status, receipt };
  }

  selectCandidates(req: Omit<DispatchRequest, "deliver">): DispatchCandidate[] {
    this.syncFromLedger();
    return this.rankCandidatesWithDetails(req).map(item => item.candidate);
  }

  private rankCandidatesWithDetails(req: Omit<DispatchRequest, "deliver">): ScoredCandidateEntry[] {
    if (req.promptTokens !== undefined) requireNonNegFinite(req.promptTokens, "promptTokens");
    if (req.expectedOutputTokens !== undefined) requireNonNegFinite(req.expectedOutputTokens, "expectedOutputTokens");
    if (req.accountScope !== undefined && req.accountScope !== this.accountScope) return [];
    if (this.codexRoutingPolicy === "fresh_new_only") return [];
    const rawWorkItem = req.workItemId?.trim() || undefined;
    const promptAnalysis = analyzePromptRelevance({
      prompt: req.prompt,
      workspaceDir: req.workspaceDir,
      targetFiles: req.targetFiles,
      workItemId: rawWorkItem,
    });
    const restrictEngine = req.engine && !req.allowEngineFallback ? req.engine : null;
    const requestedComputer = req.computerId?.trim() || null;
    const threshold = req.quotaPressureThreshold ?? this.quotaPressureThreshold;
    const pool = req.availableEngines ?? SCHEDULER_ENGINES;
    const avoidPressured = Boolean(req.allowEngineFallback) && this.hasUnpressuredAlternative(pool, req.availableEngines, threshold);

    const eligible: Array<{
      session: SessionCard;
      sameWorkspace: boolean;
      sameWorkItem: boolean;
      features: CandidateFeatureAnalysis;
    }> = [];
    let hasExactWorkOwner = false;
    for (const session of this.snapshots.list({ includeArchived: false })) {
      if (session.lifecycle === "archived") continue;
      if (isSyntheticSession({ sessionId: session.sessionId, workspaceDir: session.workspaceDir, humanMessage: session.lastHumanMessage })) continue;
      if (requestedComputer && session.computerId !== requestedComputer) continue;
      const sameWorkspace = workspaceDirsCompatible(session.workspaceDir, req.workspaceDir);
      if (!sameWorkspace) continue;
      const sameWorkItem = Boolean(rawWorkItem && session.workItemId?.trim() === rawWorkItem);
      if (sameWorkItem) hasExactWorkOwner = true;
      if (this.busyState(session) !== null) continue;
      if ((restrictEngine && session.engine !== restrictEngine) || this.unusableCause(session, req.availableEngines)) continue;
      if (avoidPressured && this.enginePressured(session.engine, threshold)) continue;
      if (session.contextTokens === 0 && !session.turnCount && !session.lastHumanMessage && !session.touchedFiles.length && !sameWorkItem) continue;
      if (this.codexRoutingPolicy === "legacy_last_session" && !sameWorkspace) continue;
      eligible.push({
        session,
        sameWorkspace,
        sameWorkItem,
        features: analyzeSessionFeatures({
          sessionId: session.sessionId,
          workspaceDir: session.workspaceDir,
          lastHumanMessage: session.lastHumanMessage,
          touchedFiles: session.touchedFiles,
          linkedPullRequests: session.linkedPullRequests,
          workItemId: session.workItemId,
          branch: session.gitContext?.branch ?? null,
          cacheState: session.cacheState,
          lifecycle: session.lifecycle,
          lastActivityAt: session.lastActivityAt,
        }),
      });
    }

    const workItemMatched = rawWorkItem ? eligible.filter(item => item.sameWorkItem) : [];
    const candidatePool = workItemMatched.length > 0
      ? workItemMatched
      : hasExactWorkOwner
        ? []
        : eligible;

    const eligibleWorkspaceCount = candidatePool.filter(item => item.sameWorkspace).length;
    const poolIdf = buildPoolIdf(candidatePool.map(item => item.features));
    const scored: ScoredCandidateEntry[] = [];

    for (const item of candidatePool) {
      const detail = this.codexRoutingPolicy === "legacy_last_session" ? {
        relevanceScore: 0, tieBreakerScore: 0, totalScore: 0, matchedFiles: [], matchedKeywords: [], matchedConcepts: [],
        sameWorkspace: true, sameWorkItem: item.sameWorkItem, eligibleViaContinuityOnly: true,
      } : scoreCandidateRelevance({
        session: {
          sessionId: item.session.sessionId,
          workspaceDir: item.session.workspaceDir,
          lastHumanMessage: item.session.lastHumanMessage,
          touchedFiles: item.session.touchedFiles,
          linkedPullRequests: item.session.linkedPullRequests,
          workItemId: item.session.workItemId,
          branch: item.session.gitContext?.branch ?? null,
          cacheState: item.session.cacheState,
          lifecycle: item.session.lifecycle,
          lastActivityAt: item.session.lastActivityAt,
        },
        features: item.features,
        promptAnalysis,
        poolIdf,
        sameWorkspace: item.sameWorkspace,
        sameWorkItem: item.sameWorkItem,
        eligibleWorkspaceCount,
      });
      if (!detail) continue;
      const action: DispatchAction = item.session.cacheState === "hot" ? "resume_hot" : "resume_cold";
      const estimate = estimateDispatchCost(action, item.session.contextTokens, req.prompt, req);
      const keywords = detail.matchedKeywords.length > 0 ? detail.matchedKeywords : detail.matchedConcepts;
      const bonus = this.sessionBonus && !req.targetSessionId && !req.forceNew
        ? this.sessionBonus(item.session).adjustment : 0;
      const adjustment = Number.isFinite(bonus) ? Math.max(-24, Math.min(24, bonus)) : 0;
      scored.push({
        candidate: {
          session: item.session,
          score: detail.totalScore + adjustment,
          matchedFiles: detail.matchedFiles,
          matchedKeywords: keywords,
          estimate,
        },
        detail,
        features: item.features,
      });
    }

    if (this.codexRoutingPolicy === "legacy_last_session") {
      return scored.sort((a, b) => b.candidate.session.lastActivityAt - a.candidate.session.lastActivityAt).slice(0, MAX_DISPATCH_CANDIDATES);
    }
    scored.sort((a, b) =>
      (b.candidate.score - b.detail.tieBreakerScore) - (a.candidate.score - a.detail.tieBreakerScore) ||
      b.detail.tieBreakerScore - a.detail.tieBreakerScore ||
      a.candidate.estimate.estimatedTokens - b.candidate.estimate.estimatedTokens ||
      b.candidate.session.lastActivityAt - a.candidate.session.lastActivityAt,
    );
    return scored.slice(0, MAX_DISPATCH_CANDIDATES);
  }

  private deactivatePreCommitReservation(ctx: DecisionContext): void {
    if (ctx.preCommitReservation) {
      ctx.preCommitReservation.active = false;
    }
    this.ledgerCoordinator()?.activePreCommitReservations.delete(this.scopedKey(ctx.dispatchId));
  }

  decide(rawReq: DispatchRequest): DispatchDecision {
    const deliver = rawReq.deliver;
    const req = this.snapshotRequest(rawReq);
    const gate = this.prepareDispatchCall(req);
    if (gate.kind === "settled") return gate.decision;
    const coord = this.ledgerCoordinator();
    const scopedDispatchKey = this.scopedKey(gate.dispatchId);
    let lockedSessionId: string | null = null;
    try {
      const planned = this.planDecision(req, gate.dispatchId, gate.preCommitLedgerPos, gate.preCommitReservation, sid => {
        this.deliveringSessions.set(sid, gate.dispatchId);
        coord?.deliveringScopedSessions.set(this.scopedKey(sid), gate.dispatchId);
        lockedSessionId = sid;
      });
      if (planned.kind === "settled") return planned.decision;
      return this.deliverImmediate(planned.ctx, planned.selectedSession, planned.engine, planned.action, planned.estimate, planned.success, planned.computerId, deliver);
    } finally {
      if (lockedSessionId) {
        if (this.deliveringSessions.get(lockedSessionId) === gate.dispatchId) {
          this.deliveringSessions.delete(lockedSessionId);
        }
        const scopedSessionKey = this.scopedKey(lockedSessionId);
        if (coord?.deliveringScopedSessions.get(scopedSessionKey) === gate.dispatchId) {
          coord.deliveringScopedSessions.delete(scopedSessionKey);
        }
      }
      this.inFlightIds.delete(gate.dispatchId);
      coord?.inFlightScopedIds.delete(scopedDispatchKey);
      gate.preCommitReservation.active = false;
      coord?.activePreCommitReservations.delete(scopedDispatchKey);
    }
  }

  /** Async counterpart to `decide` for real bridges and CLI runners whose delivery confirmation takes time. */
  async decideAsync(rawReq: AsyncDispatchRequest): Promise<DispatchDecision> {
    const deliver = rawReq.deliver;
    const req = this.snapshotRequest(rawReq);
    const gate = this.prepareDispatchCall(req);
    if (gate.kind === "settled") return gate.decision;
    const coord = this.ledgerCoordinator();
    const scopedDispatchKey = this.scopedKey(gate.dispatchId);
    let lockedSessionId: string | null = null;
    try {
      const planned = this.planDecision(req, gate.dispatchId, gate.preCommitLedgerPos, gate.preCommitReservation, sid => {
        this.deliveringSessions.set(sid, gate.dispatchId);
        coord?.deliveringScopedSessions.set(this.scopedKey(sid), gate.dispatchId);
        lockedSessionId = sid;
      });
      if (planned.kind === "settled") return planned.decision;
      return await this.deliverImmediateAsync(planned.ctx, planned.selectedSession, planned.engine, planned.action, planned.estimate, planned.success, planned.computerId, deliver);
    } finally {
      if (lockedSessionId) {
        if (this.deliveringSessions.get(lockedSessionId) === gate.dispatchId) {
          this.deliveringSessions.delete(lockedSessionId);
        }
        const scopedSessionKey = this.scopedKey(lockedSessionId);
        if (coord?.deliveringScopedSessions.get(scopedSessionKey) === gate.dispatchId) {
          coord.deliveringScopedSessions.delete(scopedSessionKey);
        }
      }
      this.inFlightIds.delete(gate.dispatchId);
      coord?.inFlightScopedIds.delete(scopedDispatchKey);
      gate.preCommitReservation.active = false;
      coord?.activePreCommitReservations.delete(scopedDispatchKey);
    }
  }

  private prepareDispatchCall(
    req: Omit<DispatchRequest, "deliver">,
  ): { kind: "settled"; decision: DispatchDecision } | { kind: "acquired"; dispatchId: string; preCommitLedgerPos: number; preCommitReservation: ActivePreCommitReservation } {
    if (req.promptTokens !== undefined) requireNonNegFinite(req.promptTokens, "promptTokens");
    if (req.expectedOutputTokens !== undefined) requireNonNegFinite(req.expectedOutputTokens, "expectedOutputTokens");
    if (req.accountScope !== undefined && req.accountScope !== this.accountScope) {
      return { kind: "settled", decision: this.makeAccountMismatchDecision(req) };
    }
    this.syncFromLedger();
    const allEntries = this.ledger?.all() ?? [];
    const preCommitLedgerPos = allEntries.length;
    const lastEntry = preCommitLedgerPos > 0 ? (allEntries[preCommitLedgerPos - 1] as { seq?: unknown } | undefined) : undefined;
    const startSeq = typeof lastEntry?.seq === "number" && Number.isFinite(lastEntry.seq) ? lastEntry.seq : 0;
    const { id: dispatchId, existing } = this.resolveDispatchId(req.dispatchId);
    const coord = this.ledgerCoordinator();
    const scopedDispatchKey = this.scopedKey(dispatchId);
    if (this.inFlightIds.has(dispatchId) || coord?.inFlightScopedIds.has(scopedDispatchKey) || this.hasDeferredTentativeForDispatch(dispatchId)) {
      return { kind: "settled", decision: this.makeInFlightUncertainDecision(dispatchId, req) };
    }
    if (existing) {
      return {
        kind: "settled",
        decision: {
          status: existing.status, admission: existing.admission,
          selectedSession: existing.selectedSessionId ? (this.snapshots.get(existing.selectedSessionId) ?? null) : null,
          engine: existing.engine, action: existing.action, candidates: [],
          decoratedPrompt: `${existing.provenanceBanner}\n\n${req.prompt}`, reason: existing.reason, record: existing,
        },
      };
    }
    this.inFlightIds.add(dispatchId);
    coord?.inFlightScopedIds.add(scopedDispatchKey);
    coord?.reservedIds.add(dispatchId);
    const preCommitReservation: ActivePreCommitReservation = {
      accountScope: this.accountScope,
      dispatchId,
      taskId: req.taskId,
      startLedgerPos: preCommitLedgerPos,
      startSeq,
      ...(req.targetSessionId ? { resolvedTarget: { kind: "session", sessionId: req.targetSessionId } } : {}),
      active: true,
    };
    coord?.activePreCommitReservations.set(scopedDispatchKey, preCommitReservation);
    return { kind: "acquired", dispatchId, preCommitLedgerPos, preCommitReservation };
  }

  private makeAccountMismatchDecision(req: Omit<DispatchRequest, "deliver">): DispatchDecision {
    const engine: SchedulerEngineId = req.engine ?? "cc";
    const sessionId = req.targetSessionId ?? null;
    const target: DispatchTarget = { sessionId, engine };
    const computerId = req.computerId?.trim() || null;
    const action: DispatchAction = sessionId ? "resume_cold" : "open_new";
    const dispatchId = req.dispatchId?.trim() || "dsp_scope_conflict";
    const provenanceBanner = requestBanner(req, { dispatchId, taskId: req.taskId, engine, action, sessionId });
    const decoratedPrompt = `${provenanceBanner}\n\n${req.prompt}`;
    const reason = formatDispatchReason({ code: "delivery_uncertain", target, cause: "unconfirmed", detail: "request accountScope conflicts with engine accountScope" }, this.locale);
    const record: DispatchRecord = Object.freeze({
      dispatchId, taskId: req.taskId, createdAt: this.now(), snapshotDigest: "", candidates: Object.freeze([]),
      requestedSessionId: req.targetSessionId ?? null, requestedEngine: req.engine ?? null,
      selectedSessionId: sessionId, computerId, engine, action, admission: "none", status: "delivery_uncertain",
      reasonCode: "delivery_uncertain", reason, estimatedTokens: 0, estimate: null, actualTokens: null,
      actualBillingTokens: null, estimateRelativeError: null, shadowAdvice: null, outcome: null, provenanceBanner,
    });
    return { status: "delivery_uncertain", admission: "none", selectedSession: null, engine, action, candidates: [], decoratedPrompt, reason, record };
  }

  private makeInFlightUncertainDecision(dispatchId: string, req: Omit<DispatchRequest, "deliver">): DispatchDecision {
    const explicit = req.targetSessionId ? this.snapshots.get(req.targetSessionId) : undefined;
    const engine: SchedulerEngineId = explicit?.engine ?? req.engine ?? "cc";
    const sessionId = explicit?.sessionId ?? req.targetSessionId ?? null;
    const target: DispatchTarget = { sessionId, engine };
    const computerId = explicit?.computerId ?? (req.computerId?.trim() || null);
    const action: DispatchAction = sessionId ? (explicit?.cacheState === "hot" ? "resume_hot" : "resume_cold") : "open_new";
    const provenanceBanner = requestBanner(req, { dispatchId, taskId: req.taskId, engine, action, sessionId });
    const decoratedPrompt = `${provenanceBanner}\n\n${req.prompt}`;
    const reason = formatDispatchReason({ code: "delivery_uncertain", target, cause: "in_progress" }, this.locale);
    const record: DispatchRecord = Object.freeze({
      dispatchId, taskId: req.taskId, createdAt: this.now(), snapshotDigest: "", candidates: Object.freeze([]),
      requestedSessionId: req.targetSessionId ?? null, requestedEngine: req.engine ?? null,
      selectedSessionId: sessionId, computerId, engine, action, admission: "none", status: "delivery_uncertain",
      reasonCode: "delivery_uncertain", reason, estimatedTokens: 0, estimate: null, actualTokens: null,
      actualBillingTokens: null, estimateRelativeError: null, shadowAdvice: null, outcome: null, provenanceBanner,
    });
    return { status: "delivery_uncertain", admission: "none", selectedSession: null, engine, action, candidates: [], decoratedPrompt, reason, record };
  }

  private snapshotRequest(rawReq: DispatchRequest | AsyncDispatchRequest): Omit<DispatchRequest, "deliver"> {
    const { deliver: _deliver, targetFiles, availableEngines, contextHandoff, workItemId, ...rest } = rawReq;
    if (rest.provenanceV2) {
      rest.provenanceV2 = Object.freeze({ ...rest.provenanceV2 });
      const label = rest.provenanceV2.label?.trim();
      rest.prompt = stripProvenanceBanners(rest.prompt, label ? [label] : []).strippedText;
    }
    const cleanWorkItemId = workItemId?.trim() || undefined;
    return Object.freeze({
      ...rest,
      ...(cleanWorkItemId !== undefined ? { workItemId: cleanWorkItemId } : {}),
      ...(targetFiles !== undefined ? { targetFiles: Object.freeze([...targetFiles]) } : {}),
      ...(availableEngines !== undefined ? { availableEngines: Object.freeze([...availableEngines]) } : {}),
      ...(contextHandoff !== undefined ? { contextHandoff: Object.freeze({ ...contextHandoff }) } : {}),
    });
  }

  private planDecision(
    req: Omit<DispatchRequest, "deliver">, dispatchId: string, preCommitLedgerPos: number,
    preCommitReservation: ActivePreCommitReservation, lockSession?: (sessionId: string) => void,
  ): PlannedDispatch {
    this.syncFromLedger();
    const existing = this.currentRecord(dispatchId);
    if (existing) {
      return {
        kind: "settled",
        decision: {
          status: existing.status, admission: existing.admission,
          selectedSession: existing.selectedSessionId ? (this.snapshots.get(existing.selectedSessionId) ?? null) : null,
          engine: existing.engine, action: existing.action, candidates: [],
          decoratedPrompt: `${existing.provenanceBanner}\n\n${req.prompt}`, reason: existing.reason, record: existing,
        },
      };
    }
    const snapshotDigest = computeSnapshotDigest(this.snapshots.list({ includeArchived: false }));
    const ranked = this.rankCandidatesWithDetails(req);
    const baseCandidates = ranked.map(item => item.candidate);
    const decisionAt = this.now();
    const { candidates, preferenceTrace } = this.applyOptionalPreferencePort(req, snapshotDigest, baseCandidates, decisionAt);
    const bySession = new Map(ranked.map(item => [item.candidate.session, item]));
    const scoredCandidates = candidates.map(candidate => ({ ...bySession.get(candidate.session)!, candidate }));
    const ctx: DecisionContext = {
      dispatchId, req, snapshotDigest, candidates, decisionAt,
      ...(preferenceTrace !== undefined ? { preferenceTrace } : {}),
      preCommitLedgerPos,
      preCommitReservation,
      attemptState: { hasOwnInitialCommit: false },
    };

    if (req.targetSessionId) {
      const explicit = this.snapshots.get(req.targetSessionId);
      const requestedComputer = req.computerId?.trim() || null;
      if (explicit && requestedComputer && req.engine &&
          (requestedComputer !== explicit.computerId || explicit.engine !== req.engine)) throw Error("unauthorized_target");
      const cause: UnavailableCause | null = !explicit ? "missing"
        : isSyntheticSession({ sessionId: explicit.sessionId, workspaceDir: explicit.workspaceDir, humanMessage: explicit.lastHumanMessage }) ? "missing"
        : explicit.lifecycle === "archived" ? "archived"
        : requestedComputer && explicit.computerId !== requestedComputer ? "computer"
        : !workspaceDirsCompatible(explicit.workspaceDir, req.workspaceDir) ? "workspace"
        : req.engine && !req.allowEngineFallback && explicit.engine !== req.engine ? "engine_mismatch"
        : this.unusableCause(explicit, req.availableEngines);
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
      return this.planAdmitSession(ctx, explicit!, estimateDispatchCost(action, explicit!.contextTokens, req.prompt, req), { kind: "explicit" }, lockSession);
    }

    if (req.engine && !req.allowEngineFallback && this.engineUnusable(req.engine, req.availableEngines)) {
      const target = { sessionId: null, engine: req.engine };
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, req.computerId?.trim() || null, "open_new", "none", "target_unavailable", null,
          { code: "target_unavailable", target, cause: this.engineUnusable(target.engine, req.availableEngines) ?? "engine" }),
      };
    }

    const top1 = scoredCandidates[0];
    const top2 = scoredCandidates[1];
    const isTie = Boolean(
      top1 && top2 && (
        this.codexRoutingPolicy === "legacy_last_session"
          ? top1.candidate.session.lastActivityAt === top2.candidate.session.lastActivityAt
          : hasAmbiguousRelevanceTie(
              {
                session: { ...top1.candidate.session, branch: top1.candidate.session.gitContext?.branch ?? null },
                relevanceScore: top1.detail.relevanceScore,
                features: top1.features,
              },
              {
                session: { ...top2.candidate.session, branch: top2.candidate.session.gitContext?.branch ?? null },
                relevanceScore: top2.detail.relevanceScore,
                features: top2.features,
              },
            )
      ),
    );
    if (isTie && top1 && top2) {
      const target = { sessionId: null, engine: top1.candidate.session.engine };
      const clarifyComputer = req.computerId?.trim() || top1.candidate.session.computerId;
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, clarifyComputer, "open_new", "none", "clarify", null, {
          code: "clarify",
          target,
          sessionIds: scoredCandidates.slice(0, 2).map(item => item.candidate.session.sessionId),
        }),
      };
    }

    const best = req.forceNew ? undefined : candidates[0];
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
        return this.planAdmitSession(ctx, best.session, best.estimate, evidence, lockSession);
      }
    }
    const rawWorkItem = req.workItemId?.trim() || undefined;
    if (!best && rawWorkItem && this.codexRoutingPolicy !== "fresh_new_only") {
      const requestedComputer = req.computerId?.trim() || null;
      const restrictEngine = req.engine && !req.allowEngineFallback ? req.engine : null;
      const workOwners = this.snapshots.list({ includeArchived: false }).filter(session =>
        session.lifecycle !== "archived"
        && !isSyntheticSession({ sessionId: session.sessionId, workspaceDir: session.workspaceDir, humanMessage: session.lastHumanMessage })
        && (!requestedComputer || session.computerId === requestedComputer)
        && workspaceDirsCompatible(session.workspaceDir, req.workspaceDir)
        && session.workItemId?.trim() === rawWorkItem,
      );
      if (workOwners.length > 0) {
        const usableBusyOwners = workOwners
          .filter(s => (!restrictEngine || s.engine === restrictEngine) && !this.unusableCause(s, req.availableEngines) && this.busyState(s) !== null)
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt);
        if (usableBusyOwners.length > 0) {
          if (usableBusyOwners.length >= 2 && usableBusyOwners[0].lastActivityAt === usableBusyOwners[1].lastActivityAt) {
            const target = { sessionId: null, engine: usableBusyOwners[0].engine };
            const clarifyComputer = req.computerId?.trim() || usableBusyOwners[0].computerId;
            return {
              kind: "settled",
              decision: this.finalize(ctx, target, clarifyComputer, "open_new", "none", "clarify", null, {
                code: "clarify",
                target,
                sessionIds: usableBusyOwners.slice(0, 2).map(s => s.sessionId),
              }),
            };
          }
          const owner = usableBusyOwners[0];
          const action: DispatchAction = owner.cacheState === "hot" ? "resume_hot" : "resume_cold";
          return this.planAdmitSession(ctx, owner, estimateDispatchCost(action, owner.contextTokens, req.prompt, req), { kind: "work_item" }, lockSession);
        }
        const pressuredIdleOwner = req.allowEngineFallback
          ? workOwners.some(s => (!restrictEngine || s.engine === restrictEngine) && !this.unusableCause(s, req.availableEngines) && this.busyState(s) === null)
          : false;
        if (!pressuredIdleOwner && !req.allowEngineFallback) {
          const blockedOwner = [...workOwners].sort((a, b) => b.lastActivityAt - a.lastActivityAt)[0];
          const cause: UnavailableCause = restrictEngine && blockedOwner.engine !== restrictEngine
            ? "engine_mismatch"
            : (this.unusableCause(blockedOwner, req.availableEngines) ?? "engine");
          const target = { sessionId: blockedOwner.sessionId, engine: blockedOwner.engine };
          return {
            kind: "settled",
            decision: this.finalize(ctx, target, blockedOwner.computerId, "resume_cold", "none", "target_unavailable", null,
              { code: "target_unavailable", target, cause }),
          };
        }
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
          { code: "target_unavailable", target, cause: pool.some(e => this.engineUnusable(e, pool) === "quota_exhausted") ? "quota_exhausted" : "no_engine" }),
      };
    }
    const target = { sessionId: null, engine: chosenEngine };
    if (ctxWithOverride.preCommitReservation) {
      ctxWithOverride.preCommitReservation.resolvedTarget = { kind: "open_new" };
    }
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
      computerId: newComputer,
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

  private isScopedQueueSessionSettled(
    meta: ScopedLifecycleMeta | undefined,
    sKey: string,
    sqKey: string,
    sessId: string,
    scope: string | null | undefined,
    did: string,
    taskId: string,
  ): boolean {
    if (!this.legacySettledDispatchedKeys.has(sKey) && !meta?.confirmedDispatched) return false;
    if (sqKey && this.legacySettledQueueKeys.has(sqKey)) return true;
    const isUnsettledOwnedSibling = Boolean(
      sqKey
      && this.legacyQueueOwners.has(sqKey)
      && meta?.settledSessionOrigins?.length
      && meta.settledSessionOrigins.every(
        se => se.sessionId !== sessId
          && this.legacyQueueOwners.has(legacyScopedQueueKey(scope, did, taskId, se.sessionId)),
      ),
    );
    return !isUnsettledOwnedSibling;
  }

  private registerLegacyQueueOwner(
    scope: string | null | undefined,
    did: string,
    taskId: string,
    sessId: string,
  ): string {
    const sqKey = legacyScopedQueueKey(scope, did, taskId, sessId);
    this.legacyQueueOwners.set(sqKey, scope);
    if (sessId) {
      const sKey = legacyScopedTaskKey(scope, did, taskId);
      let sessSet = this.legacyQueueSessionsByTaskKey.get(sKey);
      if (!sessSet) {
        sessSet = new Set<string>();
        this.legacyQueueSessionsByTaskKey.set(sKey, sessSet);
      }
      sessSet.add(sessId);
    }
    return sqKey;
  }

  private recordConfirmedSessionWinner(
    scope: string | null | undefined,
    record: DispatchRecord,
    sessionId: string,
    seq = 0,
  ): void {
    if (record.status !== "dispatched" || !sessionId) return;
    const sqKey = legacyScopedQueueKey(scope, record.dispatchId, record.taskId, sessionId);
    const list = this.confirmedWinnersByQueueKey.get(sqKey) ?? [];
    const recOrig = extractRecordOrigin(record);
    const idx = list.findIndex(e => {
      const existOrig = extractRecordOrigin(e.record);
      return sameRecordOrigin(existOrig, recOrig)
        || canPreserveDirectAttemptTelemetry(existOrig, recOrig, sessionId, sessionId);
    });
    if (idx >= 0) {
      if (seq >= list[idx]!.seq) {
        list[idx] = { record, seq };
      }
    } else {
      list.push({ record, seq });
    }
    this.confirmedWinnersByQueueKey.set(sqKey, list);
  }

  private syncConfirmedSessionWinnerTelemetry(
    scope: string | null | undefined,
    updated: DispatchRecord,
    seq = 0,
  ): void {
    const sessId = updated.selectedSessionId ?? "";
    if (!sessId || updated.status !== "dispatched") return;
    const sqKey = legacyScopedQueueKey(scope, updated.dispatchId, updated.taskId, sessId);
    const list = this.confirmedWinnersByQueueKey.get(sqKey);
    if (!list || list.length === 0) return;
    const updOrig = extractRecordOrigin(updated);
    const idx = list.findIndex(e => {
      const existOrig = extractRecordOrigin(e.record);
      return sameRecordOrigin(existOrig, updOrig)
        || canPreserveDirectAttemptTelemetry(existOrig, updOrig, sessId, sessId);
    });
    if (idx >= 0 && seq >= list[idx]!.seq) {
      list[idx] = { record: updated, seq };
    }
  }

  private recordSessionSettledOutcome(
    scope: string | null | undefined,
    record: DispatchRecord,
    sessionId: string,
    seq = 0,
  ): void {
    if (!sessionId || record.status === "queued" || record.status === "dispatched") return;
    const sqKey = legacyScopedQueueKey(scope, record.dispatchId, record.taskId, sessionId);
    const list = this.sessionSettledOutcomeByQueueKey.get(sqKey) ?? [];
    const recOrig = extractRecordOrigin(record);
    const idx = list.findIndex(e => sameRecordOrigin(extractRecordOrigin(e.record), recOrig));
    if (idx >= 0) {
      const existingStatus = list[idx]!.record.status;
      const incomingIsUncertain = record.status === "delivery_uncertain";
      const existingIsFinalNonUncertain = existingStatus !== "queued" && existingStatus !== "dispatched" && existingStatus !== "delivery_uncertain";
      if (existingIsFinalNonUncertain && incomingIsUncertain) {
        return;
      }
      if ((!existingIsFinalNonUncertain && !incomingIsUncertain) || seq >= list[idx]!.seq) {
        list[idx] = { record, seq };
      }
    } else {
      list.push({ record, seq });
    }
    this.sessionSettledOutcomeByQueueKey.set(sqKey, list);
  }

  private findPriorSessionIdentityTelemetryState(
    dispatchId: string,
    taskId: string,
    sessId: string,
    rawOrigin: RecordOriginIdentity,
    incomingRecord: Partial<DispatchRecord>,
    explicitPriorKey?: string | null,
    scope: string | null | undefined = this.accountScope,
  ): { key: string; state: IdentityTelemetryState } | undefined {
    const rawKey = recordIdentityKey(dispatchId, taskId, sessId, rawOrigin);
    const collected: Array<{ key: string; state: IdentityTelemetryState }> = [];
    const seenKeys = new Set<string>();
    const addCandidate = (k: string, st: IdentityTelemetryState | undefined) => {
      if (!st || seenKeys.has(k)) return;
      seenKeys.add(k);
      collected.push({ key: k, state: st });
    };
    addCandidate(rawKey, this.telemetryByIdentityKey.get(rawKey));
    if (explicitPriorKey) {
      addCandidate(explicitPriorKey, this.telemetryByIdentityKey.get(explicitPriorKey));
    }
    const tracker = ENGINE_LEGACY_TRACKERS.get(this);
    const meta = tracker?.sKeyMeta.get(legacyScopedTaskKey(scope, dispatchId, taskId));
    const matchedQueueOrigins: RecordOriginIdentity[] = [];
    if (meta && sessId) {
      for (const qc of meta.queuedCanonicalOrigins ?? []) {
        if (qc.sessionId !== sessId) continue;
        if (recordOriginMatches(qc.canonicalOrigin, incomingRecord, false)) matchedQueueOrigins.push(qc.canonicalOrigin);
        if (recordOriginMatches(qc.rawOrigin, incomingRecord, false)) matchedQueueOrigins.push(qc.rawOrigin);
      }
      for (const snap of meta.historicalSnapshots ?? []) {
        if (snap.sessionId && snap.sessionId !== sessId) continue;
        if (recordOriginMatches(snap.origin, incomingRecord, false)) matchedQueueOrigins.push(snap.origin);
      }
      for (const link of meta.linkedSettledOrigins ?? []) {
        if (link.sessionId && link.sessionId !== sessId) continue;
        if (recordOriginMatches(link.fromOrigin, incomingRecord, false)) {
          const linkedKey = recordIdentityKey(dispatchId, taskId, sessId, link.toOrigin);
          addCandidate(linkedKey, this.telemetryByIdentityKey.get(linkedKey));
        }
      }
      for (const se of meta.settledSessionOrigins ?? []) {
        if (se.sessionId !== sessId || se.status !== "dispatched") continue;
        const matchesSettledOrig = recordOriginMatches(se.origin, incomingRecord, true)
          || matchedQueueOrigins.some(qOrig => canPreserveDirectAttemptTelemetry(qOrig, se.origin, sessId, sessId));
        if (matchesSettledOrig) {
          const seKey = recordIdentityKey(dispatchId, taskId, sessId, se.origin);
          addCandidate(seKey, this.telemetryByIdentityKey.get(seKey));
        }
      }
    }
    if (sessId) {
      const sqKey = legacyScopedQueueKey(scope, dispatchId, taskId, sessId);
      const winners = this.confirmedWinnersByQueueKey.get(sqKey);
      if (winners && winners.length > 0) {
        for (const entry of winners) {
          if (entry.record.status !== "dispatched") continue;
          const candOrig = extractRecordOrigin(entry.record);
          const matchedWinner = recordOriginMatches(candOrig, incomingRecord, true)
            || matchedQueueOrigins.some(qOrig => recordOriginMatches(qOrig, entry.record, true))
            || Boolean(meta?.linkedSettledOrigins?.some(
              link => (!link.sessionId || link.sessionId === sessId)
                && recordOriginMatches(link.fromOrigin, incomingRecord, false)
                && recordOriginMatches(link.toOrigin, entry.record, false),
            ));
          if (!matchedWinner) continue;
          const candKey = recordIdentityKey(dispatchId, entry.record.taskId, sessId, candOrig);
          addCandidate(candKey, this.telemetryByIdentityKey.get(candKey));
        }
      }
    }
    if (collected.length === 0) return undefined;
    let best = collected[0]!;
    const unionActuals = new Set<number>();
    const unionBilling = new Set<number>();
    const unionOutcomes: DispatchOutcomeRecord[] = [];
    const addOutcome = (o: DispatchOutcomeRecord) => {
      if (!unionOutcomes.some(existing => outcomeSemanticsEqual(existing, o))) {
        unionOutcomes.push(o);
      }
    };
    for (const c of collected) {
      if (c.state.seq > best.state.seq || (c.state.seq === best.state.seq && c.key !== rawKey && best.key === rawKey)) {
        best = c;
      }
      for (const a of c.state.supersededActuals) unionActuals.add(a);
      for (const b of c.state.supersededBilling) unionBilling.add(b);
      for (const o of c.state.supersededOutcomes) addOutcome(o);
    }
    if (collected.length === 1) {
      return best;
    }
    return {
      key: best.key,
      state: {
        record: best.state.record,
        seq: best.state.seq,
        supersededActuals: unionActuals,
        supersededBilling: unionBilling,
        supersededOutcomes: unionOutcomes,
      },
    };
  }

  private recordConfirmedDispatchSessionRecord(
    scope: string | null | undefined,
    record: DispatchRecord,
    sessionId: string,
  ): void {
    if (record.status !== "dispatched" || !sessionId) return;
    const key = JSON.stringify([scopeCacheKey(scope), record.dispatchId, sessionId]);
    const list = this.confirmedRecordsByDispatchSession.get(key) ?? [];
    if (!list.includes(record)) {
      list.push(record);
      this.confirmedRecordsByDispatchSession.set(key, list);
    }
  }

  private hasConflictingSessionDispatchedRecord(
    scope: string | null | undefined,
    dispatchId: string,
    sessionId: string,
    matchesAttempt: (rec: DispatchRecord) => boolean,
  ): boolean {
    if (!sessionId) return false;
    const key = JSON.stringify([scopeCacheKey(scope), dispatchId, sessionId]);
    const list = this.confirmedRecordsByDispatchSession.get(key);
    return Boolean(list?.some(rec => rec.status === "dispatched" && !matchesAttempt(rec)));
  }

  private isSeparateSettledSiblingSessionQueue(
    item: { dispatchId?: string; taskId?: string; sessionId?: string; accountScope?: string | null },
    cand: DispatchRecord | undefined,
  ): boolean {
    if (!cand || cand.status !== "dispatched") return false;
    if (typeof item.dispatchId !== "string" || typeof item.taskId !== "string" || typeof item.sessionId !== "string") return false;
    if (cand.taskId !== item.taskId) return false;
    const candSess = cand.selectedSessionId ?? "";
    if (!candSess || candSess === item.sessionId) return false;
    const candSqKey = legacyScopedQueueKey(item.accountScope, item.dispatchId, item.taskId, candSess);
    const ownSqKey = legacyScopedQueueKey(item.accountScope, item.dispatchId, item.taskId, item.sessionId);
    return this.legacyQueueOwners.has(candSqKey) && this.legacyQueueOwners.has(ownSqKey);
  }

  private matchesSettledQueueRecord(
    meta: ScopedLifecycleMeta | undefined,
    sessId: string,
    settledOrig: RecordOriginIdentity,
    itemRecord: Partial<DispatchRecord> | undefined,
  ): boolean {
    if (!itemRecord) return true;
    if (recordOriginMatches(settledOrig, itemRecord, true)) return true;
    if (!meta || !sessId) return false;
    const rawRecOrig = extractRecordOrigin(itemRecord);
    const canonMatch = meta.queuedCanonicalOrigins?.find(
      qc => qc.sessionId === sessId
        && (sameRecordOrigin(qc.rawOrigin, rawRecOrig) || sameRecordOrigin(qc.canonicalOrigin, rawRecOrig)),
    );
    return Boolean(canonMatch && recordOriginMatches(settledOrig, {
      ...itemRecord,
      computerId: canonMatch.canonicalOrigin.computerId ?? null,
      estimate: {
        action: itemRecord.action ?? "resume_cold",
        estimatedTokens: itemRecord.estimatedTokens ?? 0,
        contextReadTokens: 0,
        promptTokens: canonMatch.canonicalOrigin.promptTokens ?? 0,
        expectedOutputTokens: canonMatch.canonicalOrigin.expectedOutputTokens ?? DEFAULT_OUTPUT_TOKENS,
      },
    }, true));
  }

  private isQueueEntrySettledOrBlocked(item: {
    dispatchId?: string;
    taskId?: string;
    sessionId?: string;
    accountScope?: string | null;
    record?: Partial<DispatchRecord>;
  }): boolean {
    if (typeof item.dispatchId !== "string" || typeof item.taskId !== "string") return false;
    const sessId = typeof item.sessionId === "string"
      ? item.sessionId
      : (typeof item.record?.selectedSessionId === "string" ? item.record.selectedSessionId : "");
    const sKey = legacyScopedTaskKey(item.accountScope, item.dispatchId, item.taskId);
    const sqKey = sessId ? legacyScopedQueueKey(item.accountScope, item.dispatchId, item.taskId, sessId) : "";
    if (this.hasUnresolvedDeliveryConflict(item.dispatchId, item.taskId, sessId || undefined)) return true;
    if (this.ambiguousLegacyTaskKeys.has(sKey)) return true;
    const meta = ENGINE_LEGACY_TRACKERS.get(this)?.sKeyMeta.get(sKey);
    if (sqKey && this.legacySettledQueueKeys.has(sqKey)) {
      if (!meta?.settledSessionOrigins?.length) return true;
      if (meta.settledSessionOrigins.some(se => se.sessionId === sessId && this.matchesSettledQueueRecord(meta, sessId, se.origin, item.record))) {
        return true;
      }
    }
    const candLiveHead = this.currentRecord(item.dispatchId);
    if (candLiveHead?.status === "dispatched" && !this.isSeparateSettledSiblingSessionQueue({ ...item, sessionId: sessId }, candLiveHead)) {
      return true;
    }
    if (meta?.confirmedDispatched || this.legacySettledDispatchedKeys.has(sKey)) {
      if (sessId && meta?.settledSessionOrigins?.some(se => se.sessionId === sessId && this.matchesSettledQueueRecord(meta, sessId, se.origin, item.record))) {
        return true;
      }
      const otherOwnQueueSettledOnly = Boolean(
        sqKey
        && this.legacyQueueOwners.has(sqKey)
        && meta?.settledSessionOrigins?.length
        && meta.settledSessionOrigins.every(
          se => se.sessionId !== sessId
            && this.legacyQueueOwners.has(legacyScopedQueueKey(item.accountScope, item.dispatchId!, item.taskId!, se.sessionId)),
        ),
      );
      if (!otherOwnQueueSettledOnly) return true;
    }
    return false;
  }

  private isQueueItemAccessible(item: { dispatchId?: string; taskId?: string; sessionId?: string; accountScope?: string | null; record?: Partial<DispatchRecord> }): boolean {
    if (this.quarantinedQueueItems.has(item)) return false;
    if (typeof item.dispatchId === "string" && typeof item.taskId === "string") {
      const sKey = legacyScopedTaskKey(item.accountScope, item.dispatchId, item.taskId);
      const sessId = typeof item.sessionId === "string"
        ? item.sessionId
        : (typeof item.record?.selectedSessionId === "string" ? item.record.selectedSessionId : "");
      const sqKey = sessId ? legacyScopedQueueKey(item.accountScope, item.dispatchId, item.taskId, sessId) : "";
      const tracker = ENGINE_LEGACY_TRACKERS.get(this);
      if (this.ledgerCoordinator()?.quarantinedConflictQueues.has(sKey)) return false;
      if (tracker?.ambiguousMultiAccountQueueKeys.has(sKey)) return false;
      if (sqKey && tracker?.ambiguousMultiAccountQueueSessionKeys.has(sqKey)) return false;
      if (sqKey && this.quarantinedLegacyQueueKeys.has(sqKey)) return false;
      if (this.legacyQueuedItems.has(item)) {
        if (this.quarantinedLegacyQueueObjects.has(item)) return false;
        if (this.quarantinedLegacyScopedKeys.has(sKey)) return false;
        if (sqKey && this.quarantinedLegacyQueueKeys.has(sqKey)) return false;
      }
      if (this.isQueueEntrySettledOrBlocked(item)) return false;
    } else if (this.legacyQueuedItems.has(item) && this.quarantinedLegacyQueueObjects.has(item)) {
      return false;
    }
    return item.accountScope === this.accountScope;
  }

  private quarantineQueueItem(sessionId: string, targetItem: QueuedDispatchItem): void {
    this.quarantinedQueueItems.add(targetItem);
    this.quarantinedLegacyQueueObjects.add(targetItem);
    const list = this.queues.get(sessionId);
    if (!list) return;
    const next = list.filter(entry => entry !== targetItem);
    if (next.length > 0) this.queues.set(sessionId, next);
    else this.queues.delete(sessionId);
  }

  queuedForSession(sessionId: string): readonly QueuedDispatchItem[] {
    this.syncFromLedger();
    return (this.queues.get(sessionId) ?? []).filter(item => this.isQueueItemAccessible(item));
  }

  drainNextIfIdle(sessionId: string, deliver?: DispatchRequest["deliver"]): { item: QueuedDispatchItem; status: DispatchStatus; record: DispatchRecord } | null {
    this.syncFromLedger();
    if (this.hasDeferredTentativeForSession(sessionId)) return null;
    const list = this.queues.get(sessionId);
    if (!list || list.length === 0) return null;
    if (this.isSessionDelivering(sessionId)) return null;
    if (this.hasPendingEnqueueForSession(sessionId)) return null;
    const card = this.snapshots.get(sessionId);
    if (card && this.busyState(card, true) !== null) return null;
    const drainTracker = ENGINE_LEGACY_TRACKERS.get(this);
    const safeNonNegInt = (val: unknown): number | undefined =>
      typeof val === "number" && Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
    let item: QueuedDispatchItem | undefined;
    let lockedRecord!: DispatchRecord;
    let lockedComputerId: string | null = null;
    let lockedCanonicalPT = 0;
    let lockedCanonicalOT = DEFAULT_OUTPUT_TOKENS;
    let currentScopedKey = "";
    let matchesQueueAttempt!: (candidate: Partial<DispatchRecord>) => boolean;
    let preRegisteredOrigins: RecordOriginIdentity[] = [];
    let markPreDequeued!: () => void;
    let current!: DispatchRecord;
    for (const candidateItem of [...list]) {
      if (!this.isQueueItemAccessible(candidateItem)) continue;
      if (candidateItem.accountScope !== this.accountScope) return null;
      const candScopedKey = legacyScopedTaskKey(this.accountScope, candidateItem.dispatchId, candidateItem.taskId);
      const candMeta = drainTracker?.sKeyMeta.get(candScopedKey);
      const rec = candidateItem.record;
      const invalidIdentity = Boolean(
        !rec
        || rec.dispatchId !== candidateItem.dispatchId
        || rec.taskId !== candidateItem.taskId
        || (rec.selectedSessionId ?? "") !== sessionId
        || (rec.engine !== undefined && rec.engine !== candidateItem.engine)
        || (rec.computerId !== undefined && rec.computerId !== null && candidateItem.computerId !== undefined && rec.computerId !== candidateItem.computerId),
      );
      const conflictedOrSettled = Boolean(
        invalidIdentity
        || this.isQueueEntrySettledOrBlocked(candidateItem),
      );
      if (conflictedOrSettled) {
        this.quarantineQueueItem(sessionId, candidateItem);
        continue;
      }
      const candLiveHead = this.currentRecord(candidateItem.dispatchId);
      const candOwnWinners = this.confirmedWinnersByQueueKey.get(
        legacyScopedQueueKey(candidateItem.accountScope, candidateItem.dispatchId, candidateItem.taskId, sessionId),
      );
      if (
        (candLiveHead?.status === "dispatched" && !this.isSeparateSettledSiblingSessionQueue(candidateItem, candLiveHead))
        || candOwnWinners?.some(w =>
          w.record.status === "dispatched"
          && w.record.taskId === candidateItem.taskId
          && (w.record.selectedSessionId ?? "") === sessionId
          && w.record.engine === candidateItem.engine
          && (w.record.computerId ?? null) === (candidateItem.computerId !== undefined ? candidateItem.computerId : (rec.computerId ?? null))
          && recordOriginMatches(extractRecordOrigin(w.record), rec, true),
        )
      ) {
        // Already settled by original or conflicting task on this dispatchId: isolate queued entry so subsequent items are not blocked.
        this.quarantineQueueItem(sessionId, candidateItem);
        continue;
      }
      if (this.hasDeferredTentativeForDispatch(candidateItem.dispatchId) || this.isDispatchInFlight(candidateItem.dispatchId) || this.pendingCommits.has(candidateItem.dispatchId)) {
        return null;
      }
      const effLockedComputerId = candidateItem.computerId !== undefined ? candidateItem.computerId : rec.computerId;
      const normPromptTokens = candidateItem.promptTokens !== undefined ? safeNonNegInt(candidateItem.promptTokens) : undefined;
      const normOutTokens = candidateItem.expectedOutputTokens !== undefined ? safeNonNegInt(candidateItem.expectedOutputTokens) : undefined;
      const normRecordPT = rec.estimate?.promptTokens !== undefined ? safeNonNegInt(rec.estimate.promptTokens) : undefined;
      const normRecordOT = rec.estimate?.expectedOutputTokens !== undefined ? safeNonNegInt(rec.estimate.expectedOutputTokens) : undefined;
      const safePromptLen = typeof candidateItem.prompt === "string" ? candidateItem.prompt.length : 0;
      const canonicalPT = normPromptTokens ?? normRecordPT ?? Math.max(1, Math.ceil(safePromptLen / 4));
      const canonicalOT = normOutTokens ?? normRecordOT ?? DEFAULT_OUTPUT_TOKENS;
      let hasPreDequeued = false;
      const candMatcher = (cand: Partial<DispatchRecord>): boolean => {
        if (cand.taskId !== candidateItem.taskId || (cand.selectedSessionId ?? "") !== sessionId) return false;
        if (cand.snapshotDigest !== undefined && rec.snapshotDigest !== undefined && cand.snapshotDigest !== rec.snapshotDigest) return false;
        if ((cand.requestedSessionId ?? null) !== (rec.requestedSessionId ?? null)) return false;
        if ((cand.requestedEngine ?? null) !== (rec.requestedEngine ?? null)) return false;
        if (cand.engine !== undefined && cand.engine !== candidateItem.engine) return false;
        if (rec.createdAt !== undefined && cand.createdAt !== undefined && cand.createdAt < rec.createdAt) return false;
        if (hasPreDequeued || (rec.computerId !== undefined && rec.computerId !== null)) {
          if ((cand.computerId ?? null) !== (effLockedComputerId ?? null)) return false;
        } else if (cand.computerId != null && cand.computerId !== effLockedComputerId) {
          return false;
        }
        if (cand.estimate != null) {
          if (safeNonNegInt(cand.estimate.promptTokens) !== canonicalPT || safeNonNegInt(cand.estimate.expectedOutputTokens) !== canonicalOT) return false;
        } else if (hasPreDequeued || rec.estimate != null) {
          return false;
        }
        return true;
      };
      item = candidateItem;
      lockedRecord = rec;
      lockedComputerId = effLockedComputerId;
      lockedCanonicalPT = canonicalPT;
      lockedCanonicalOT = canonicalOT;
      currentScopedKey = candScopedKey;
      matchesQueueAttempt = candMatcher;
      const rawRecOrigin = extractRecordOrigin(rec);
      const canonicalRecOrigin: RecordOriginIdentity = {
        ...rawRecOrigin,
        computerId: effLockedComputerId ?? null,
        promptTokens: canonicalPT,
        expectedOutputTokens: canonicalOT,
      };
      const canonEntries = candMeta?.queuedCanonicalOrigins ?? [];
      preRegisteredOrigins = [canonicalRecOrigin];
      for (const entry of canonEntries) {
        if (entry.sessionId === sessionId) {
          appendUniqueOrigin(preRegisteredOrigins, entry.canonicalOrigin);
        }
      }
      for (const extraOrig of [...(candMeta?.origin ? [candMeta.origin] : []), ...(candMeta?.alternateOrigins ?? [])]) {
        if (
          !sameRecordOrigin(extraOrig, rawRecOrigin)
          && !canonEntries.some(q => sameRecordOrigin(q.rawOrigin, extraOrig))
          && !(candMeta?.historicalSnapshots?.some(s => sameRecordOrigin(s.origin, extraOrig))
            && !candMeta.historicalSnapshots.some(s => s.sessionId === sessionId && sameRecordOrigin(s.origin, extraOrig)))
          && extraOrig.promptTokens !== undefined
          && extraOrig.expectedOutputTokens !== undefined
        ) {
          appendUniqueOrigin(preRegisteredOrigins, extraOrig);
        }
      }
      markPreDequeued = () => { hasPreDequeued = true; };
      current = (candLiveHead && candMatcher(candLiveHead))
        ? candLiveHead
        : (this.findMatchingIdentityTelemetryRecord(candidateItem.dispatchId, candidateItem.taskId, sessionId, candMatcher) ?? rec);
      break;
    }
    if (!item) return null;
    const lockedSessionWorkspaceDir = item.sessionWorkspaceDir;
    const lockedAccountScope = item.accountScope;
    const target = { sessionId, engine: item.engine };
    let nextAction: DispatchAction = current.action;
    let nextEstimate: DispatchCostEstimate | null = current.estimate;
    let nextBanner = current.provenanceBanner;
    let nextPrompt = item.decoratedPrompt;
    let nextShadow: CodexShadowAdvice | null = current.shadowAdvice;
    const effectivePromptTokens = item.promptTokens !== undefined ? item.promptTokens : lockedRecord.estimate?.promptTokens;
    const effectiveOutputTokens = item.expectedOutputTokens !== undefined ? item.expectedOutputTokens : lockedRecord.estimate?.expectedOutputTokens;
    const refreshDrainTarget = (live: SessionCard) => {
      if (typeof item.prompt !== "string" || !item.prompt.trim()) {
        throw new TypeError("queued dispatch item prompt must be a non-empty string");
      }
      nextAction = live.cacheState === "hot" ? "resume_hot" : "resume_cold";
      nextEstimate = estimateDispatchCost(nextAction, live.contextTokens, item.prompt, {
        ...(effectivePromptTokens !== undefined ? { promptTokens: effectivePromptTokens } : {}),
        ...(effectiveOutputTokens !== undefined ? { expectedOutputTokens: effectiveOutputTokens } : {}),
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
      nextBanner = item.record.provenanceBanner.includes("｜matter=") ? item.record.provenanceBanner : formatProvenanceBanner({ dispatchId: item.dispatchId, taskId: item.taskId, engine: item.engine, action: nextAction, sessionId });
      nextPrompt = `${nextBanner}\n\n${item.prompt}`;
    };
    const checkDrainAvailability = (live: SessionCard | undefined): UnavailableCause | null => lockedAccountScope !== this.accountScope ? "missing"
      : !live ? "missing"
      : isSyntheticSession({ sessionId: live.sessionId, workspaceDir: live.workspaceDir, humanMessage: live.lastHumanMessage }) ? "missing"
      : live.lifecycle === "archived" ? "archived"
      : item.targetRef && (live.accountScope ?? null) !== item.targetRef.accountScope ? "missing"
      : live.engine !== item.engine ? "engine_mismatch"
      : lockedComputerId !== null && live.computerId !== lockedComputerId ? "missing"
      : !lockedSessionWorkspaceDir || !lockedSessionWorkspaceDir.trim()
        || normalizeWorkspacePath(live.workspaceDir) !== normalizeWorkspacePath(lockedSessionWorkspaceDir) ? "workspace"
      : item.lockedWorkItemId && live.workItemId?.trim() !== item.lockedWorkItemId ? "work_item"
      : null;
    let dequeued = false;
    let abortedBeforeDequeue = false;
    const currentScopedQueueKey = legacyScopedQueueKey(lockedAccountScope, item.dispatchId, item.taskId, sessionId);
    const hasUnresolvedConflict = (): boolean => {
      const tracker = ENGINE_LEGACY_TRACKERS.get(this);
      const meta = tracker?.sKeyMeta.get(currentScopedKey);
      return Boolean(
        tracker?.ambiguousMultiAccountQueueKeys.has(currentScopedKey)
        || tracker?.ambiguousMultiAccountQueueSessionKeys.has(currentScopedQueueKey)
        || this.quarantinedLegacyQueueKeys.has(currentScopedQueueKey)
        || meta?.quarantineOnQueueFallback
        || meta?.quarantineOnQueueFallbackSessions?.has(sessionId),
      );
    };
    const confirmedResult = (
      confirmed: DispatchRecord,
    ): { item: QueuedDispatchItem; status: DispatchStatus; record: DispatchRecord } => {
      dequeued = true;
      return {
        item: Object.freeze({ ...item, record: confirmed }),
        status: confirmed.status,
        record: confirmed,
      };
    };
    const isOwnDispatchedWinner = (rec: DispatchRecord): boolean => {
      if (rec.status !== "dispatched") return false;
      if (rec.taskId !== item.taskId || (rec.selectedSessionId ?? "") !== sessionId) return false;
      if (rec.engine !== item.engine || (rec.computerId ?? null) !== (lockedComputerId ?? null)) return false;
      if (matchesQueueAttempt(rec)) return true;
      return preRegisteredOrigins.some(orig => recordOriginMatches(orig, rec, false));
    };
    const findOwnConfirmedWinner = (): DispatchRecord | undefined => {
      const globalCur = this.currentRecord(item.dispatchId);
      if (globalCur && isOwnDispatchedWinner(globalCur)) return globalCur;
      if (globalCur?.status === "dispatched" && !this.isSeparateSettledSiblingSessionQueue(item, globalCur)) {
        return undefined;
      }
      const ownWinners = this.confirmedWinnersByQueueKey.get(
        legacyScopedQueueKey(lockedAccountScope, item.dispatchId, item.taskId, sessionId),
      );
      if (!ownWinners) return undefined;
      for (let idx = ownWinners.length - 1; idx >= 0; idx--) {
        const cand = ownWinners[idx]!.record;
        if (isOwnDispatchedWinner(cand)) return cand;
      }
      return undefined;
    };
    const hasConflictingDispatched = (): boolean => {
      const globalCur = this.currentRecord(item.dispatchId);
      if (globalCur?.status === "dispatched" && !this.isSeparateSettledSiblingSessionQueue(item, globalCur)) {
        return true;
      }
      return this.hasConflictingSessionDispatchedRecord(lockedAccountScope, item.dispatchId, sessionId, isOwnDispatchedWinner);
    };
    const findMatchingLiveQueued = (mustReEnqueue: boolean, expectedDecoratedPrompt: string): QueuedDispatchItem | undefined => {
      if (!mustReEnqueue) return undefined;
      const list = this.queues.get(sessionId);
      if (!list) return undefined;
      for (const entry of list) {
        if (!this.isQueueItemAccessible(entry)) continue;
        if (entry.accountScope !== lockedAccountScope || entry.dispatchId !== item.dispatchId) continue;
        if (entry.taskId !== item.taskId || entry.sessionId !== sessionId || entry.engine !== item.engine) continue;
        if ((entry.computerId ?? null) !== (lockedComputerId ?? null)) continue;
        if ((entry.sessionWorkspaceDir ?? null) !== (lockedSessionWorkspaceDir ?? null)) continue;
        if ((entry.lockedWorkItemId ?? null) !== (item.lockedWorkItemId ?? null)) continue;
        if ((entry.operationId ?? null) !== (item.operationId ?? null)) continue;
        if ((entry.expectedFollowupSteps ?? null) !== (item.expectedFollowupSteps ?? null)) continue;
        if (entry.enqueuedAt !== item.enqueuedAt) continue;
        if (entry.prompt !== item.prompt || entry.decoratedPrompt !== expectedDecoratedPrompt) continue;
        const entryEngList = entry.availableEngines ?? null;
        const itemEngList = item.availableEngines ?? null;
        if ((entryEngList === null) !== (itemEngList === null)) continue;
        if (entryEngList && itemEngList && (entryEngList.length !== itemEngList.length || entryEngList.some((e, idx) => e !== itemEngList[idx]))) {
          continue;
        }
        const eh = entry.contextHandoff;
        const ih = item.contextHandoff;
        if ((eh === undefined) !== (ih === undefined)) continue;
        if (
          eh
          && ih
          && (
            eh.reliability !== ih.reliability
            || eh.briefSource !== ih.briefSource
            || eh.briefGenerationCostTokens !== ih.briefGenerationCostTokens
            || eh.isSelfLocating !== ih.isSelfLocating
          )
        ) {
          continue;
        }
        const entryPromptTokensInvalid = entry.promptTokens !== undefined && safeNonNegInt(entry.promptTokens) === undefined;
        const entryExpectedOutInvalid = entry.expectedOutputTokens !== undefined && safeNonNegInt(entry.expectedOutputTokens) === undefined;
        const recPromptTokensInvalid = entry.record?.estimate?.promptTokens !== undefined
          && safeNonNegInt(entry.record.estimate.promptTokens) === undefined;
        const recExpectedOutInvalid = entry.record?.estimate?.expectedOutputTokens !== undefined
          && safeNonNegInt(entry.record.estimate.expectedOutputTokens) === undefined;
        if (entryPromptTokensInvalid || entryExpectedOutInvalid || recPromptTokensInvalid || recExpectedOutInvalid) {
          continue;
        }
        const entryPromptLen = typeof entry.prompt === "string" ? entry.prompt.length : 0;
        const entryPT = (entry.promptTokens !== undefined ? safeNonNegInt(entry.promptTokens) : undefined)
          ?? (entry.record?.estimate?.promptTokens !== undefined ? safeNonNegInt(entry.record.estimate.promptTokens) : undefined)
          ?? Math.max(1, Math.ceil(entryPromptLen / 4));
        const entryOT = (entry.expectedOutputTokens !== undefined ? safeNonNegInt(entry.expectedOutputTokens) : undefined)
          ?? (entry.record?.estimate?.expectedOutputTokens !== undefined ? safeNonNegInt(entry.record.estimate.expectedOutputTokens) : undefined)
          ?? DEFAULT_OUTPUT_TOKENS;
        if (entryPT !== lockedCanonicalPT || entryOT !== lockedCanonicalOT) continue;
        if (!matchesQueueAttempt(entry.record)) continue;
        return entry;
      }
      return undefined;
    };
    const buildIsolatedConcurrentResult = (
      currentStatus: DispatchStatus,
      currentReasonInput: DispatchReasonInput,
      baseOverride?: DispatchRecord,
    ): { item: QueuedDispatchItem; status: DispatchStatus; record: DispatchRecord } => {
      this.quarantineQueueItem(sessionId, item);
      dequeued = true;
      const resolvedBase = baseOverride
        ?? this.findMatchingIdentityTelemetryRecord(item.dispatchId, item.taskId, sessionId, matchesQueueAttempt)
        ?? (matchesQueueAttempt(current) ? current : lockedRecord);
      const estTokensIso = nextEstimate?.estimatedTokens ?? resolvedBase.estimatedTokens;
      const actualIso = resolvedBase.actualTokens ?? null;
      const relErrIso = actualIso !== null && actualIso > 0
        ? (estTokensIso - actualIso) / actualIso
        : (resolvedBase.estimateRelativeError ?? null);
      const isolatedStatus: DispatchStatus = currentStatus === "dispatched" || currentStatus === "queued"
        ? "delivery_uncertain"
        : currentStatus;
      const isolatedReasonInput: DispatchReasonInput = currentStatus === "dispatched" || currentStatus === "queued"
        ? { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL }
        : currentReasonInput;
      const isolatedRecord: DispatchRecord = Object.freeze({
        ...resolvedBase,
        action: nextAction,
        estimate: nextEstimate,
        estimatedTokens: estTokensIso,
        actualTokens: actualIso,
        actualBillingTokens: resolvedBase.actualBillingTokens ?? null,
        estimateRelativeError: relErrIso,
        shadowAdvice: nextShadow,
        outcome: resolvedBase.outcome ?? null,
        provenanceBanner: nextBanner,
        computerId: lockedComputerId,
        status: isolatedStatus,
        admission: "none",
        reasonCode: isolatedReasonInput.code, ...(isolatedReasonInput.code === "target_unavailable" && { unavailableCause: isolatedReasonInput.cause }),
        reason: formatDispatchReason(isolatedReasonInput, this.locale),
      });
      return {
        item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record: isolatedRecord }),
        status: isolatedRecord.status,
        record: isolatedRecord,
      };
    };
    const hasValidOrNewerHold = (hold: NonNullable<Commit["hold"]>): boolean => {
      const existingSig = this.resolveActiveHold(hold.sessionId);
      return existingSig === hold.signature || (existingSig !== undefined && isHoldSignatureNewerThan(existingSig, hold.signature));
    };
    const persistConflictHoldIfNeeded = (hold: NonNullable<Commit["hold"]>, recordForHold: DispatchRecord, commitAt: number): void => {
      if (hasValidOrNewerHold(hold)) return;
      this.commit({
        ...(this.accountScope === undefined ? { accountScopeUnscoped: true as const } : { accountScope: this.accountScope }),
        record: Object.freeze({ ...recordForHold }),
        hold,
        conflictHoldOnly: true,
      }, commitAt);
      this.syncFromLedger();
    };
    const confirmOwnWinnerEnsuringHold = (
      winner: DispatchRecord,
      hold?: Commit["hold"],
      existingCommitAt?: number,
      fallbackStatus: DispatchStatus = "dispatched",
      fallbackReason: DispatchReasonInput = { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL },
    ): { item: QueuedDispatchItem; status: DispatchStatus; record: DispatchRecord } => {
      if (hold && !hasValidOrNewerHold(hold)) {
        const holdAt = existingCommitAt ?? this.resolveCommitTimestamp();
        if (existingCommitAt === undefined) {
          this.syncFromLedger();
        }
        const beforeHold = findOwnConfirmedWinner() ?? this.currentRecord(item.dispatchId) ?? winner;
        if (!isOwnDispatchedWinner(beforeHold)) {
          const isolated = buildIsolatedConcurrentResult(fallbackStatus, fallbackReason);
          persistConflictHoldIfNeeded(hold, isolated.record, holdAt);
          if (!hasValidOrNewerHold(hold)) {
            persistConflictHoldIfNeeded(hold, isolated.record, this.resolveCommitTimestamp());
          }
          return isolated;
        }
        persistConflictHoldIfNeeded(hold, beforeHold, holdAt);
        if (!hasValidOrNewerHold(hold)) {
          const isolated = buildIsolatedConcurrentResult(fallbackStatus, fallbackReason);
          persistConflictHoldIfNeeded(hold, isolated.record, this.resolveCommitTimestamp());
          const postRepair = findOwnConfirmedWinner() ?? this.currentRecord(item.dispatchId) ?? beforeHold;
          return isOwnDispatchedWinner(postRepair) ? confirmedResult(postRepair) : isolated;
        }
        const afterHold = findOwnConfirmedWinner() ?? this.currentRecord(item.dispatchId) ?? beforeHold;
        if (!isOwnDispatchedWinner(afterHold)) {
          return buildIsolatedConcurrentResult(fallbackStatus, fallbackReason);
        }
        return confirmedResult(afterHold);
      }
      return confirmedResult(winner);
    };
    const settle = (
      status: DispatchStatus, admission: DispatchAdmission, reasonInput: DispatchReasonInput, hold?: Commit["hold"], reEnqueue = false,
    ) => {
      const commitAt = this.resolveCommitTimestamp();
      this.syncFromLedger();
      const ownPriorWinner = findOwnConfirmedWinner();
      if (ownPriorWinner) {
        // Concurrent/re-entrant alternate confirmed delivery first: preserve winning record & ensure valid hold without overwriting.
        return confirmOwnWinnerEnsuringHold(ownPriorWinner, hold, commitAt, status, reasonInput);
      }
      const rawCurrent = this.currentRecord(item.dispatchId);
      const matchedLive = rawCurrent && matchesQueueAttempt(rawCurrent) ? rawCurrent : undefined;
      const base = matchedLive
        ?? this.findMatchingIdentityTelemetryRecord(item.dispatchId, item.taskId, sessionId, matchesQueueAttempt)
        ?? (matchesQueueAttempt(current) ? current : lockedRecord);
      const estTokens = nextEstimate?.estimatedTokens ?? base.estimatedTokens;
      const actualTokens = base.actualTokens ?? null;
      const estimateRelativeError = actualTokens !== null && actualTokens > 0
        ? (estTokens - actualTokens) / actualTokens
        : (base.estimateRelativeError ?? null);
      if (hasConflictingDispatched()) {
        // Conflicting foreign/unattributed task already owns dispatched status on dispatchId/session: isolate queued attempt and persist hold (if delivered) without clobbering.
        const isolated = buildIsolatedConcurrentResult(status, reasonInput, base);
        if (hold) {
          persistConflictHoldIfNeeded(hold, isolated.record, commitAt);
        }
        return isolated;
      }
      if (!dequeued && !reEnqueue && hasUnresolvedConflict()) {
        abortedBeforeDequeue = true;
        return {
          item: Object.freeze({ ...item, record: base }),
          status: base.status,
          record: base,
        };
      }
      const record: DispatchRecord = Object.freeze({
        ...base, action: nextAction, estimate: nextEstimate, estimatedTokens: estTokens,
        actualTokens,
        actualBillingTokens: base.actualBillingTokens ?? null,
        estimateRelativeError,
        shadowAdvice: nextShadow,
        outcome: base.outcome ?? null,
        provenanceBanner: nextBanner, computerId: lockedComputerId,
        status, admission, reasonCode: reasonInput.code, ...(reasonInput.code === "target_unavailable" && { unavailableCause: reasonInput.cause }), reason: formatDispatchReason(reasonInput, this.locale),
      });
      const enqueueItem = reEnqueue
        ? Object.freeze({ ...item, decoratedPrompt: nextPrompt, record })
        : undefined;
      this.commit({
        ...(this.accountScope === undefined ? { accountScopeUnscoped: true as const } : { accountScope: this.accountScope }),
        record,
        ...(enqueueItem ? { enqueue: enqueueItem } : dequeued ? {} : { dequeue: { sessionId, dispatchId: item.dispatchId } }),
        ...(hold ? { hold } : {}),
      }, commitAt);
      if (!reEnqueue) {
        dequeued = true;
        if (status === "delivery_uncertain") markPreDequeued();
      } else {
        dequeued = false;
      }
      this.syncFromLedger();
      const ownWinnerAfterCommit = findOwnConfirmedWinner();
      if (ownWinnerAfterCommit) {
        return confirmOwnWinnerEnsuringHold(ownWinnerAfterCommit, hold, commitAt, status, reasonInput);
      }
      const latestRecord = this.records.get(item.dispatchId) ?? record;
      const isAuthoritativeTerminalOrUncertain = (s: DispatchStatus): boolean => s !== "queued" && s !== "dispatched";
      const isImmutableFinalNonUncertain = (s: DispatchStatus): boolean =>
        s !== "queued" && s !== "dispatched" && s !== "delivery_uncertain";
      const findAuthoritativeSessionOutcome = (): DispatchRecord | undefined => {
        const entries = this.sessionSettledOutcomeByQueueKey.get(currentScopedQueueKey);
        if (!entries) return undefined;
        let bestRec: DispatchRecord | undefined;
        let bestSeq = -Infinity;
        let bestFinal = false;
        for (const entry of entries) {
          const rec = entry.record;
          if (
            rec.taskId === item.taskId
            && (rec.selectedSessionId ?? "") === sessionId
            && matchesQueueAttempt(rec)
            && isAuthoritativeTerminalOrUncertain(rec.status)
          ) {
            const isFinal = isImmutableFinalNonUncertain(rec.status);
            if ((!bestRec) || (isFinal && !bestFinal) || (isFinal === bestFinal && entry.seq >= bestSeq)) {
              bestSeq = entry.seq;
              bestRec = rec;
              bestFinal = isFinal;
            }
          }
        }
        return bestRec;
      };
      const trackedSessionOutcome = findAuthoritativeSessionOutcome();
      const authoritativeNonDispatchedRecord = (
        latestRecord.taskId === item.taskId
        && (latestRecord.selectedSessionId ?? "") === sessionId
        && matchesQueueAttempt(latestRecord)
        && isAuthoritativeTerminalOrUncertain(latestRecord.status)
      )
        ? (isImmutableFinalNonUncertain(latestRecord.status) ? latestRecord : (trackedSessionOutcome ?? latestRecord))
        : trackedSessionOutcome;
      if (latestRecord.status === "dispatched") {
        if (this.isSeparateSettledSiblingSessionQueue(item, latestRecord) && !hasConflictingDispatched()) {
          if (record.status === "dispatched") {
            return { item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record }), status: record.status, record };
          }
          if (reEnqueue && record.status === "queued") {
            const liveQueued = findMatchingLiveQueued(true, nextPrompt);
            if (liveQueued) {
              return { item: liveQueued, status: liveQueued.record.status, record: liveQueued.record };
            }
            if (authoritativeNonDispatchedRecord) {
              return {
                item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record: authoritativeNonDispatchedRecord }),
                status: authoritativeNonDispatchedRecord.status,
                record: authoritativeNonDispatchedRecord,
              };
            }
          }
          if (!reEnqueue && authoritativeNonDispatchedRecord) {
            return {
              item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record: authoritativeNonDispatchedRecord }),
              status: authoritativeNonDispatchedRecord.status,
              record: authoritativeNonDispatchedRecord,
            };
          }
        }
        // Re-entrant foreign dispatched record won during commit(): preserve ledger/records winner, ensure hold if delivered, and return isolated record instead.
        const isolated = buildIsolatedConcurrentResult(status, reasonInput, record);
        if (hold) {
          persistConflictHoldIfNeeded(hold, isolated.record, commitAt);
        }
        return isolated;
      }
      if (reEnqueue && (record.status === "queued" || record.admission === "enqueue")) {
        if (hasConflictingDispatched()) {
          return buildIsolatedConcurrentResult(status, reasonInput, record);
        }
        const liveQueued = findMatchingLiveQueued(true, nextPrompt);
        if (!liveQueued) {
          if (authoritativeNonDispatchedRecord) {
            return {
              item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record: authoritativeNonDispatchedRecord }),
              status: authoritativeNonDispatchedRecord.status,
              record: authoritativeNonDispatchedRecord,
            };
          }
          return buildIsolatedConcurrentResult(status, reasonInput, record);
        }
        return { item: liveQueued, status: liveQueued.record.status, record: liveQueued.record };
      }
      const returnRecord = authoritativeNonDispatchedRecord
        ?? (latestRecord.taskId === item.taskId && (latestRecord.selectedSessionId ?? "") === sessionId && matchesQueueAttempt(latestRecord)
          ? latestRecord
          : record);
      return { item: Object.freeze({ ...item, decoratedPrompt: nextPrompt, record: returnRecord }), status: returnRecord.status, record: returnRecord };
    };
    const verifyDrainStage = (expectedSig: string | null, allowReEnqueue: boolean): { settled: ReturnType<typeof settle> | null; live?: SessionCard } => {
      let prevDigest: string | null = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        this.syncFromLedger();
        const ownStageWinner = findOwnConfirmedWinner();
        if (ownStageWinner) {
          return { settled: confirmedResult(ownStageWinner) };
        }
        if (hasConflictingDispatched()) {
          this.quarantineQueueItem(sessionId, item);
          dequeued = true;
          return { settled: null };
        }
        if (!dequeued) {
          const stillActive = (this.queues.get(sessionId) ?? []).some(entry => this.isQueueItemAccessible(entry) && entry.dispatchId === item.dispatchId);
          if (!stillActive) return { settled: null };
        }
        const eSnap0 = this.readSnapshotEpoch();
        const eBudg0 = this.readBudgetEpoch();
        if (eSnap0 === null || (this.budget && eBudg0 === null)) {
          return {
            settled: settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "unconfirmed", detail: "unversioned snapshot reader or budget controller cannot guarantee pre-deliver isolation" }),
          };
        }
        const fresh = this.snapshots.get(sessionId);
        const availCause = checkDrainAvailability(fresh);
        if (availCause || !fresh) {
          return { settled: settle("target_unavailable", "none", { code: "target_unavailable", target, cause: availCause ?? "missing" }) };
        }
        if (expectedSig !== null && (
          fresh.lifecycle === "working" || fresh.lifecycle === "waiting_user"
          || this.resolveActiveHold(sessionId, fresh) !== undefined || this.hasDeferredTentativeForSession(sessionId) || activitySignature(fresh) !== expectedSig
        )) {
          refreshDrainTarget(fresh);
          if (!allowReEnqueue) return { settled: null };
          const busy: "working" | "waiting_user" | "pending" =
            fresh.lifecycle === "working" || fresh.lifecycle === "waiting_user" ? fresh.lifecycle : "pending";
          return { settled: settle("queued", "enqueue", { code: "queued", target, busy, tokens: nextEstimate!.estimatedTokens }, undefined, true) };
        }
        refreshDrainTarget(fresh);
        const preSnap = this.sessionAdmissionDigest(fresh);
        const preBq = this.captureBudgetAndQuotaSnapshot(item.taskId, item.engine);
        const preTv = this.budget && typeof this.budget.taskView === "function" ? this.budget.taskView(item.taskId) : null;
        if (preTv && (preTv.halted || preTv.remainingTokens < nextEstimate!.estimatedTokens)) {
          return {
            settled: settle("budget_exceeded", "none",
              { code: "budget_exceeded", target, taskId: item.taskId, maxTokens: preTv.maxTokens, usedTokens: preTv.totalTokens, tokens: nextEstimate!.estimatedTokens }),
          };
        }

        const gate = this.budget?.canDispatch(item.taskId, nextEstimate!.estimatedTokens);
        if (gate && !gate.allowed) {
          return {
            settled: settle("budget_exceeded", "none",
              { code: "budget_exceeded", target, taskId: item.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: nextEstimate!.estimatedTokens }),
          };
        }
        const engCause = this.unusableCause({ ...fresh, engine: item.engine }, item.availableEngines);
        if (engCause) {
          return { settled: settle("target_unavailable", "none", { code: "target_unavailable", target, cause: engCause }) };
        }
        if (this.isEngineReady && !this.isEngineReady(item.engine)) {
          return { settled: settle("target_unavailable", "none", { code: "target_unavailable", target, cause: "engine" }) };
        }

        const readPostDrainSnap = (): { settled?: ReturnType<typeof settle> | null; postFresh?: SessionCard; postSnap?: string } => {
          const postFresh = this.snapshots.get(sessionId);
          const postAvailCause = checkDrainAvailability(postFresh);
          if (postAvailCause || !postFresh) {
            return { settled: settle("target_unavailable", "none", { code: "target_unavailable", target, cause: postAvailCause ?? "missing" }) };
          }
          if (expectedSig !== null && (
            postFresh.lifecycle === "working" || postFresh.lifecycle === "waiting_user"
            || this.holds.has(sessionId) || this.hasDeferredTentativeForSession(sessionId) || activitySignature(postFresh) !== expectedSig
          )) {
            refreshDrainTarget(postFresh);
            if (!allowReEnqueue) return { settled: null };
            const busy: "working" | "waiting_user" | "pending" =
              postFresh.lifecycle === "working" || postFresh.lifecycle === "waiting_user" ? postFresh.lifecycle : "pending";
            return { settled: settle("queued", "enqueue", { code: "queued", target, busy, tokens: nextEstimate!.estimatedTokens }, undefined, true) };
          }
          refreshDrainTarget(postFresh);
          return { postFresh, postSnap: this.sessionAdmissionDigest(postFresh) };
        };
        const readPostDrainBudget = (): { settled?: ReturnType<typeof settle>; postBq?: string } => {
          const postBq = this.captureBudgetAndQuotaSnapshot(item.taskId, item.engine);
          const tv = this.budget && typeof this.budget.taskView === "function" ? this.budget.taskView(item.taskId) : null;
          if (tv && (tv.halted || tv.remainingTokens < nextEstimate!.estimatedTokens)) {
            return {
              settled: settle("budget_exceeded", "none",
                { code: "budget_exceeded", target, taskId: item.taskId, maxTokens: tv.maxTokens, usedTokens: tv.totalTokens, tokens: nextEstimate!.estimatedTokens }),
            };
          }
          return { postBq };
        };

        const postBudgRes = readPostDrainBudget();
        if (postBudgRes.settled) return { settled: postBudgRes.settled };
        const postSnapRes = readPostDrainSnap();
        if ("settled" in postSnapRes) return { settled: postSnapRes.settled ?? null };

        const eSnap1 = this.readSnapshotEpoch();
        const eBudg1 = this.readBudgetEpoch();
        const snapStable = eSnap1 !== null && eSnap1 === eSnap0;
        const budgStable = this.budget ? (eBudg1 !== null && eBudg1 === eBudg0) : true;
        const preDigest = `${preSnap}::${preBq}`;
        const postDigest = `${postSnapRes.postSnap!}::${postBudgRes.postBq!}`;
        if (snapStable && budgStable && postDigest === preDigest && prevDigest !== null && postDigest === prevDigest) {
          return { settled: null, live: postSnapRes.postFresh! };
        }
        prevDigest = postDigest;
      }
      return {
        settled: settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "unconfirmed", detail: "session or quota state mutated concurrently before delivery" }),
      };
    };

    // Establish in-flight and session delivery protection before external readiness/budget hooks run.
    const coord = this.ledgerCoordinator();
    const scopedDispatchKey = this.scopedKey(item.dispatchId);
    const scopedSessionKey = this.scopedKey(sessionId);
    this.inFlightIds.add(item.dispatchId);
    coord?.inFlightScopedIds.add(scopedDispatchKey);
    this.deliveringSessions.set(sessionId, item.dispatchId);
    coord?.deliveringScopedSessions.set(scopedSessionKey, item.dispatchId);
    try {
      this.syncFromLedger();
      const verifiedHead = this.queues.get(sessionId)?.find(entry => this.isQueueItemAccessible(entry));
      if (!verifiedHead || verifiedHead.dispatchId !== item.dispatchId) return null;
      const latestCard = this.snapshots.get(sessionId);
      let prepCause: UnavailableCause | null = null;
      let prepGate: ReturnType<TaskBudgetController["canDispatch"]> | undefined;
      let prepDone = false;
      let prepError: unknown;
      try {
        prepCause = checkDrainAvailability(latestCard) ?? this.unusableCause({ ...latestCard!, engine: item.engine }, item.availableEngines);
        if (!prepCause) {
          refreshDrainTarget(latestCard!);
          prepGate = this.budget?.canDispatch(item.taskId, nextEstimate!.estimatedTokens);
        }
        prepDone = true;
      } catch (err) {
        prepError = err;
      }
      if (!prepDone) {
        const msg = prepError instanceof Error ? prepError.message : String(prepError);
        return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "drain_error", ...(msg ? { detail: msg } : {}) });
      }
      if (prepCause) return settle("target_unavailable", "none", { code: "target_unavailable", target, cause: prepCause });
      const initialLive = latestCard!;
      if (prepGate && !prepGate.allowed) {
        return settle("budget_exceeded", "none",
          { code: "budget_exceeded", target, taskId: item.taskId, maxTokens: prepGate.maxTokens, usedTokens: prepGate.usedTokens, tokens: nextEstimate!.estimatedTokens });
      }
      if (deliver) {
        this.syncFromLedger();
        const currentHead = this.queues.get(sessionId)?.find(entry => this.isQueueItemAccessible(entry));
        if (!currentHead || currentHead.dispatchId !== item.dispatchId) return null;
        const expectedSig = activitySignature(initialLive);
        const beforeStage = verifyDrainStage(expectedSig, false);
        if (beforeStage.settled) return beforeStage.settled;
        if (!beforeStage.live) return null;

        const preExistingIds = new Set(this.snapshots.list({ includeArchived: true }).map(s => s.sessionId));
        const uncertain = settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "in_progress" });
        if (uncertain.status === "dispatched") return uncertain;
        if (abortedBeforeDequeue) return null;
        const afterStage = verifyDrainStage(expectedSig, true);
        if (afterStage.settled) return afterStage.settled;
        if (!afterStage.live) return null;
        this.syncFromLedger();
        const ownWinnerBeforeDeliver = findOwnConfirmedWinner();
        if (ownWinnerBeforeDeliver) return confirmedResult(ownWinnerBeforeDeliver);
        const latestBeforeDeliver = this.currentRecord(item.dispatchId);
        if (hasConflictingDispatched()) {
          this.quarantineQueueItem(sessionId, item);
          dequeued = true;
          return null;
        }
        const resolvePreDeliverConflictRecord = (fallbackRec: DispatchRecord): DispatchRecord => {
          const entries = this.sessionSettledOutcomeByQueueKey.get(currentScopedQueueKey);
          let bestOutcome: DispatchRecord | undefined;
          let bestSeq = -Infinity;
          let bestFinal = false;
          if (entries) {
            for (const entry of entries) {
              const r = entry.record;
              if (
                r.taskId === item.taskId
                && (r.selectedSessionId ?? "") === sessionId
                && matchesQueueAttempt(r)
                && r.status !== "queued"
                && r.status !== "dispatched"
              ) {
                const isFinal = r.status !== "delivery_uncertain";
                if (!bestOutcome || (isFinal && !bestFinal) || (isFinal === bestFinal && entry.seq >= bestSeq)) {
                  bestSeq = entry.seq;
                  bestOutcome = r;
                  bestFinal = isFinal;
                }
              }
            }
          }
          const cur = this.currentRecord(item.dispatchId);
          if (cur && cur.taskId === item.taskId && (cur.selectedSessionId ?? "") === sessionId && matchesQueueAttempt(cur) && cur.status !== "queued") {
            if (cur.status !== "dispatched" || isOwnDispatchedWinner(cur)) {
              if (cur.status !== "delivery_uncertain" || !bestFinal) return cur;
            }
          }
          if (bestOutcome) return bestOutcome;
          if (fallbackRec.taskId === item.taskId && (fallbackRec.selectedSessionId ?? "") === sessionId && matchesQueueAttempt(fallbackRec) && fallbackRec.status !== "dispatched") {
            return fallbackRec;
          }
          return buildIsolatedConcurrentResult(
            "delivery_uncertain",
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL },
          ).record;
        };
        if (hasUnresolvedConflict()) {
          // An alternate identity already triggered an ambiguous multi-account delivery or queue isolation before deliver() ran:
          // abort external delivery and return the verified session outcome or current attempt's delivery_uncertain record.
          const uncertainRecord = resolvePreDeliverConflictRecord(uncertain.record);
          dequeued = true;
          return {
            item: Object.freeze({ ...item, record: uncertainRecord }),
            status: uncertainRecord.status,
            record: uncertainRecord,
          };
        }
        if (this.hasDeferredTentativeForSession(sessionId) || this.hasDeferredTentativeForDispatch(item.dispatchId)) {
          const freshHeld = this.snapshots.get(sessionId);
          if (freshHeld) {
            refreshDrainTarget(freshHeld);
          }
          if (this.hasDeferredTentativeForSession(sessionId)) {
            return settle("queued", "enqueue", { code: "queued", target, busy: "pending", tokens: nextEstimate!.estimatedTokens }, undefined, true);
          }
          const uncertainRecord = resolvePreDeliverConflictRecord(uncertain.record);
          dequeued = true;
          return {
            item: Object.freeze({ ...item, record: uncertainRecord }),
            status: uncertainRecord.status,
            record: uncertainRecord,
          };
        }
        const freshBeforeDeliver = afterStage.live;

        let res: DeliveryOutcome;
        try {
          res = deliver({
            dispatchId: item.dispatchId, taskId: item.taskId, sessionId, computerId: lockedComputerId,
            engine: item.engine, action: nextAction, decoratedPrompt: nextPrompt,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
        }
        this.syncFromLedger();
        const settledDuringDeliver = findOwnConfirmedWinner();
        if (settledDuringDeliver) {
          let validHold: Commit["hold"] | undefined;
          if (res.status === "delivered") {
            const receipt = this.verifyDeliveryReceipt(res, target, preExistingIds, {
              dispatchId: item.dispatchId,
              operationId: item.operationId,
              accountScope: item.accountScope,
              computerId: lockedComputerId,
              fromQueue: true,
            });
            if (!receipt.issue) {
              validHold = { sessionId, signature: expectedSig };
            }
          }
          return confirmOwnWinnerEnsuringHold(settledDuringDeliver, validHold);
        }
        if (res.status === "delivery_uncertain") return settle(res.status, "none", { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
        if (res.status !== "delivered") return settle(res.status, "none", { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
        const receipt = this.verifyDeliveryReceipt(res, target, preExistingIds, {
          dispatchId: item.dispatchId,
          operationId: item.operationId,
          accountScope: item.accountScope,
          computerId: lockedComputerId,
          fromQueue: true,
        });
        if (receipt.issue) return settle("delivery_uncertain", "none", { code: "delivery_uncertain", target, cause: "unconfirmed", detail: receipt.issue });
        return settle("dispatched", "dispatch_now", { code: "drained", target, cache: freshBeforeDeliver!.cacheState, tokens: nextEstimate!.estimatedTokens },
          { sessionId, signature: expectedSig });
      }
      return settle("dispatched", "dispatch_now", { code: "drained", target, cache: initialLive.cacheState, tokens: nextEstimate!.estimatedTokens },
        { sessionId, signature: activitySignature(initialLive) });
    } finally {
      this.inFlightIds.delete(item.dispatchId);
      coord?.inFlightScopedIds.delete(scopedDispatchKey);
      if (this.deliveringSessions.get(sessionId) === item.dispatchId) {
        this.deliveringSessions.delete(sessionId);
      }
      if (coord?.deliveringScopedSessions.get(scopedSessionKey) === item.dispatchId) {
        coord.deliveringScopedSessions.delete(scopedSessionKey);
      }
    }
  }

  private resolveTelemetryTarget(
    dispatchId: string,
    initial: DispatchRecord,
    initialIdKey: string,
    latest: DispatchRecord | undefined,
  ): { target: DispatchRecord; targetIdKey: string; matchesWinner: boolean } {
    const initialSess = initial.selectedSessionId ?? "";
    if (latest) {
      const revokedEntries = this.findRevokedTelemetryEntries(initial);
      const linkedSettlementOrigins = this.findLinkedSettlementOrigins(initial);
      const { matchesExact, matchedRevokedRestored } = this.matchesWinnerOrRestoredIdentity(
        latest,
        initial,
        initialSess,
        { isModernScoped: true, revokedEntries, linkedSettlementOrigins },
      );
      if (matchesExact || matchedRevokedRestored) {
        const targetIdKey = recordIdentityKey(
          dispatchId,
          latest.taskId,
          latest.selectedSessionId ?? "",
          extractRecordOrigin(latest),
        );
        return { target: latest, targetIdKey, matchesWinner: true };
      }
    }
    const prior = this.telemetryByIdentityKey.get(initialIdKey)?.record ?? initial;
    return { target: prior, targetIdKey: initialIdKey, matchesWinner: false };
  }

  private resolvePostCommitTelemetryReturn(
    dispatchId: string,
    updated: DispatchRecord,
    fallbackIdKey: string,
    wasWinnerMatched: boolean,
  ): DispatchRecord {
    const winner = this.records.get(dispatchId);
    if (winner && (wasWinnerMatched || winner.taskId === updated.taskId)) {
      const updSess = updated.selectedSessionId ?? "";
      const { matchesExact, matchedRevokedRestored } = this.matchesWinnerOrRestoredIdentity(
        winner,
        updated,
        updSess,
        {
          isModernScoped: true,
          revokedEntries: this.findRevokedTelemetryEntries(updated),
          linkedSettlementOrigins: this.findLinkedSettlementOrigins(updated),
        },
      );
      if (matchesExact || matchedRevokedRestored) {
        return winner;
      }
    }
    return this.telemetryByIdentityKey.get(fallbackIdKey)?.record ?? updated;
  }

  reconcileTokens(dispatchId: string, actual: Usage | number): DispatchRecord | undefined {
    this.syncFromLedger();
    const initial = this.currentRecord(dispatchId);
    if (!initial) return undefined;
    const initialIdKey = recordIdentityKey(
      dispatchId,
      initial.taskId,
      initial.selectedSessionId ?? "",
      extractRecordOrigin(initial),
    );
    const isNumericActual = typeof actual === "number";
    const actualTokens = isNumericActual ? requireNonNegFinite(actual, "actualTokens") : validateUsageTokens(actual);
    const codexBillingFromActual = isNumericActual ? null : computeCodexBillingTokens(actual);
    const commitAt = this.resolveCommitTimestamp();
    this.syncFromLedger();
    const resolved = this.resolveTelemetryTarget(dispatchId, initial, initialIdKey, this.currentRecord(dispatchId));
    const target = resolved.target;
    const actualBillingTokens = isNumericActual
      ? target.actualBillingTokens
      : (target.engine === "codex" ? codexBillingFromActual : null);
    const estimateRelativeError = actualTokens > 0 ? (target.estimatedTokens - actualTokens) / actualTokens : null;
    const outcome = target.outcome
      ? Object.freeze({ ...target.outcome, totalTokensWithRework: actualTokens + target.outcome.reworkTokens })
      : null;
    const updated: DispatchRecord = Object.freeze({ ...target, actualTokens, actualBillingTokens, estimateRelativeError, outcome });
    this.commit({
      ...(this.accountScope === undefined ? { accountScopeUnscoped: true as const } : { accountScope: this.accountScope }),
      record: updated,
      telemetryOnly: true,
      telemetryUpdate: {
        hasActual: true,
        hasBillingActual: !isNumericActual,
        actualTokens,
        actualBillingTokens,
        estimateRelativeError,
        hasOutcome: false,
      },
    }, commitAt);
    this.syncFromLedger();
    return this.resolvePostCommitTelemetryReturn(dispatchId, updated, resolved.targetIdKey, resolved.matchesWinner);
  }

  /**
   * Records post-run acceptance and rework telemetry (plus optional token usage) durably on the dispatch record,
   * enabling shadow-mode evaluation of accepted-task cost without altering routing.
   */
  recordOutcome(dispatchId: string, input: DispatchOutcomeInput): DispatchRecord | undefined {
    this.syncFromLedger();
    const initial = this.currentRecord(dispatchId);
    if (!initial) return undefined;
    const initialIdKey = recordIdentityKey(
      dispatchId,
      initial.taskId,
      initial.selectedSessionId ?? "",
      extractRecordOrigin(initial),
    );
    const rawAccepted = input.accepted;
    const rawReworkTokens = input.reworkTokens;
    const rawReworkRequired = input.reworkRequired;
    const rawReworkReason = input.reworkReason;
    const rawActual = input.actual;
    const reworkTokens = rawReworkTokens !== undefined ? requireNonNegFinite(rawReworkTokens, "reworkTokens") : 0;
    const reworkRequired = rawReworkRequired ?? (!rawAccepted || reworkTokens > 0);
    const reworkReason = typeof rawReworkReason === "string" && rawReworkReason.trim() ? rawReworkReason.trim() : null;
    const isNumericActual = typeof rawActual === "number";
    const parsedActualTokens = rawActual !== undefined
      ? (isNumericActual ? requireNonNegFinite(rawActual, "actualTokens") : validateUsageTokens(rawActual))
      : undefined;
    const codexBillingFromActual = rawActual !== undefined && !isNumericActual ? computeCodexBillingTokens(rawActual) : null;
    const rawRecordedAt = this.now();
    const commitAt = Number.isFinite(rawRecordedAt) ? rawRecordedAt : Date.now();
    this.syncFromLedger();
    const resolved = this.resolveTelemetryTarget(dispatchId, initial, initialIdKey, this.currentRecord(dispatchId));
    const target = resolved.target;
    let actualTokens = target.actualTokens;
    let actualBillingTokens = target.actualBillingTokens;
    let estimateRelativeError = target.estimateRelativeError;
    const hasActual = rawActual !== undefined && parsedActualTokens !== undefined;
    if (hasActual) {
      actualTokens = parsedActualTokens;
      actualBillingTokens = isNumericActual
        ? target.actualBillingTokens
        : (target.engine === "codex" ? codexBillingFromActual : null);
      estimateRelativeError = actualTokens > 0 ? (target.estimatedTokens - actualTokens) / actualTokens : null;
    }
    const outcome: DispatchOutcomeRecord = Object.freeze({
      accepted: Boolean(rawAccepted),
      reworkRequired,
      reworkTokens,
      totalTokensWithRework: actualTokens !== null ? actualTokens + reworkTokens : null,
      reworkReason,
      recordedAt: rawRecordedAt,
    });
    const updated: DispatchRecord = Object.freeze({ ...target, actualTokens, actualBillingTokens, estimateRelativeError, outcome });
    this.commit({
      ...(this.accountScope === undefined ? { accountScopeUnscoped: true as const } : { accountScope: this.accountScope }),
      record: updated,
      telemetryOnly: true,
      telemetryUpdate: {
        hasActual,
        hasBillingActual: hasActual && !isNumericActual,
        ...(hasActual ? { actualTokens, actualBillingTokens, estimateRelativeError } : {}),
        hasOutcome: true,
        outcome,
      },
    }, commitAt);
    this.syncFromLedger();
    return this.resolvePostCommitTelemetryReturn(dispatchId, updated, resolved.targetIdKey, resolved.matchesWinner);
  }

  summarizeCodexShadow(): CodexShadowSummary { return summarizeCodexShadowRecords(this.listRecords()); }

  getRecord(dispatchId: string): DispatchRecord | undefined {
    this.syncFromLedger();
    return this.records.get(dispatchId);
  }
  listRecords(): DispatchRecord[] {
    this.syncFromLedger();
    return [...this.records.values()];
  }
  listRecordsForTask(taskId: string): DispatchRecord[] { return this.listRecords().filter(r => r.taskId === taskId); }

  private findLedgerSeqForRecord(recordObj: object): number | undefined {
    if (!this.ledger) return undefined;
    const recs = this.ledger.all() as readonly Record<string, unknown>[];
    for (let idx = recs.length - 1; idx >= 0; idx--) {
      const ev = recs[idx];
      if (!ev || ev.type !== DISPATCH_LEDGER_EVENT) continue;
      if (ev.record === recordObj) {
        return typeof ev.seq === "number" && Number.isFinite(ev.seq) ? ev.seq : undefined;
      }
    }
    return undefined;
  }

  private currentRecord(dispatchId: string): DispatchRecord | undefined {
    const pending = this.pendingCommits.get(dispatchId);
    const appliedOrder = this.appliedOrderById.get(dispatchId) ?? 0;
    if (pending && !pending.change.conflictHoldOnly && !this.appliedOwnRecords.has(pending.change.record) && pending.order >= appliedOrder) {
      const pendingLedgerSeq = this.findLedgerSeqForRecord(pending.change.record as unknown as object);
      const appliedLedgerSeq = this.appliedCommitSeq.get(dispatchId) ?? 0;
      if (pendingLedgerSeq === undefined || pendingLedgerSeq > appliedLedgerSeq) {
        return pending.change.record;
      }
    }
    return this.records.get(dispatchId);
  }

  private scopedKey(value: string, scope: string | null | undefined = this.accountScope): string {
    return JSON.stringify([scopeCacheKey(scope), value]);
  }

  private ledgerCoordinator(): LedgerDispatchCoordinator | null {
    if (!this.ledger) return null;
    let coord = LEDGER_COORDINATORS.get(this.ledger);
    if (!coord) {
      coord = {
        reservedIds: new Set<string>(),
        inFlightScopedIds: new Set<string>(),
        deliveringScopedSessions: new Map<string, string>(),
        pendingEnqueueScopedSessions: new Map<Commit, { scopeKey: string; sessionId: string }>(),
        claimingOpenNewSessions: new Map<string, string>(),
        confirmedOpenNewSessions: new Map<string, string>(),
        activePreCommitReservations: new Map<string, ActivePreCommitReservation>(),
        conflictedLegacyDirectCommits: new WeakSet<object>(),
        quarantinedConflictQueues: new Map<string, {
          dispatchId: string;
          taskId: string;
          sessionId?: string;
          scopedTaskKey: string;
          accountScope?: string | null;
          uncertainRecord?: DispatchRecord;
        }>(),
      };
      LEDGER_COORDINATORS.set(this.ledger, coord);
    }
    return coord;
  }

  private reconcileCoordinatorQuarantines(coord: LedgerDispatchCoordinator | null): void {
    if (!coord || coord.quarantinedConflictQueues.size === 0) return;
    const tracker = getLegacyTracker(this);
    for (const q of coord.quarantinedConflictQueues.values()) {
      this.isolateScopedKeys([q.scopedTaskKey], tracker, true);
      this.quarantineLegacyQueueEntries(q);
      if (q.uncertainRecord && q.accountScope === this.accountScope) {
        const cur = this.records.get(q.dispatchId);
        if (!cur || cur.status === "queued") {
          this.records.set(q.dispatchId, q.uncertainRecord);
        }
      }
    }
  }

  private hasDeferredTentativeForDispatch(dispatchId: string): boolean {
    return this.deferredTentativeSyncs.some(d => d.entry.record?.dispatchId === dispatchId);
  }

  private hasDeferredTentativeForSession(sessionId: string): boolean {
    return this.deferredTentativeSyncs.some(d =>
      d.entry.record?.selectedSessionId === sessionId
      || d.entry.hold?.sessionId === sessionId
      || d.entry.enqueue?.sessionId === sessionId
      || d.entry.dequeue?.sessionId === sessionId,
    );
  }

  private findUnresolvedReservationsForEntry(
    raw: Commit,
    rawPos: number,
    entrySeq: number | undefined,
    coord: LedgerDispatchCoordinator | null,
  ): ActivePreCommitReservation[] {
    if (!coord || coord.activePreCommitReservations.size === 0) return [];
    const did = typeof raw.record?.dispatchId === "string" ? raw.record.dispatchId : "";
    const taskId = typeof raw.record?.taskId === "string" ? raw.record.taskId : "";
    if (!did) return [];
    const rawAny = raw as Record<string, unknown>;
    const explicitModern = "accountScope" in rawAny || (raw.accountScopeUnscoped === true && this.accountScope !== undefined);
    const hasExistingDeferred = this.deferredTentativeSyncs.some(
      d => d.entry.record?.dispatchId === did && d.entry.record?.taskId === taskId,
    );
    const deqSid = raw.dequeue && typeof raw.dequeue.sessionId === "string" ? raw.dequeue.sessionId : "";
    const explicitAttrDequeue = Boolean(
      deqSid
      && (
        this.legacyQueueOwners.get(legacyScopedQueueKey(this.accountScope, did, taskId, deqSid)) === this.accountScope
        || (this.queues.get(deqSid) ?? []).some(q => q.dispatchId === did && q.taskId === taskId && q.accountScope === this.accountScope)
      ),
    );
    if (explicitAttrDequeue && !hasExistingDeferred) return [];
    if (explicitModern && !hasExistingDeferred) return [];
    const isDeliveryOrTel = raw.record?.status === "dispatched"
      || raw.record?.admission === "dispatch_now"
      || raw.record?.status === "delivery_uncertain"
      || raw.record?.actualTokens != null
      || raw.record?.outcome != null;
    if (!isDeliveryOrTel && !hasExistingDeferred) return [];
    const matching: ActivePreCommitReservation[] = [];
    for (const resv of coord.activePreCommitReservations.values()) {
      if (!resv.active || resv.resolvedTarget !== undefined) continue;
      if (resv.dispatchId !== did || resv.taskId !== taskId) continue;
      if (resv.accountScope === this.accountScope) continue;
      const afterStart = rawPos >= resv.startLedgerPos || (entrySeq !== undefined && entrySeq > resv.startSeq);
      if (!afterStart) continue;
      matching.push(resv);
    }
    if (matching.length === 0 && hasExistingDeferred) {
      const prior = this.deferredTentativeSyncs.find(
        d => d.entry.record?.dispatchId === did && d.entry.record?.taskId === taskId,
      );
      if (prior) return [...prior.resvs];
    }
    return matching;
  }

  private drainDeferredTentativeSyncs(): void {
    if (this.deferredTentativeSyncs.length === 0) return;
    let progressed = true;
    while (progressed) {
      progressed = false;
      const blockedTasks = new Set<string>();
      for (let idx = 0; idx < this.deferredTentativeSyncs.length; idx++) {
        const item = this.deferredTentativeSyncs[idx]!;
        const tKey = legacyTaskKey(item.entry.record?.dispatchId ?? "", item.entry.record?.taskId ?? "");
        const ready = !blockedTasks.has(tKey) && item.resvs.every(r => !r.active || r.resolvedTarget !== undefined);
        if (!ready) {
          blockedTasks.add(tKey);
          continue;
        }
        this.deferredTentativeSyncs.splice(idx, 1);
        this.commitClassifications.delete(item.entry as object);
        this.replay(item.entry, item.entrySeq);
        progressed = true;
        break;
      }
    }
  }

  private syncFromLedger(stopBeforeRecordObj?: object): void {
    const coord = this.ledgerCoordinator();
    this.reconcileCoordinatorQuarantines(coord);
    this.drainDeferredTentativeSyncs();
    const entries = this.ledger?.all() ?? [];
    while (this.ledgerScanPos < entries.length) {
      const rawPos = this.ledgerScanPos;
      const entry = entries[this.ledgerScanPos] as Record<string, unknown> | undefined;
      if (stopBeforeRecordObj && entry && entry.type === DISPATCH_LEDGER_EVENT && entry.record === stopBeforeRecordObj) {
        break;
      }
      this.ledgerScanPos++;
      if (!entry || entry.type !== DISPATCH_LEDGER_EVENT) continue;
      const raw = entry as unknown as Commit;
      const did = typeof raw?.record?.dispatchId === "string" ? raw.record.dispatchId : "";
      if (did) coord?.reservedIds.add(did);
      const recObj = raw?.record as object | undefined;
      if (recObj && (raw.conflictHoldOnly ? this.appliedHoldOnlyRecords.has(recObj) : this.appliedOwnRecords.has(recObj))) {
        continue;
      }
      const entrySeq = typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : undefined;
      const pendingEntry = recObj && this.pendingOwnRecords.has(recObj)
        ? this.pendingCommitByRecord.get(recObj)
        : undefined;
      if (pendingEntry) {
        // Apply our own persisted commit in exact ledger order when re-entered from a subscriber before commit() returns.
        this.apply(pendingEntry.change, entrySeq, pendingEntry.order, false);
        continue;
      }
      if (recObj && this.pendingOwnRecords.has(recObj)) {
        continue;
      }
      const tentativeResvs = this.findUnresolvedReservationsForEntry(raw, rawPos, entrySeq, coord);
      if (tentativeResvs.length > 0) {
        this.deferredTentativeSyncs.push({ entry: raw, rawPos, entrySeq, resvs: tentativeResvs });
        continue;
      }
      this.replay(raw, entrySeq);
    }
    this.reconcileCoordinatorQuarantines(coord);
  }

  private resolveDispatchId(requested?: string): { id: string; existing?: DispatchRecord } {
    const coord = this.ledgerCoordinator();
    if (requested !== undefined) {
      const id = requested.trim();
      if (!id) throw new RangeError("dispatchId must be non-empty");
      return { id, existing: this.currentRecord(id) };
    }
    let id = "";
    do {
      this.seq += 1n;
      id = `dsp_${this.seq}`;
    } while (
      this.records.has(id)
      || this.foreignDispatchIds.has(id)
      || this.inFlightIds.has(id)
      || this.pendingCommits.has(id)
      || Boolean(coord?.reservedIds.has(id))
    );
    coord?.reservedIds.add(id);
    return { id };
  }

  private planAdmitSession(
    ctx: DecisionContext, session: SessionCard, estimate: DispatchCostEstimate, evidence: DispatchEvidence,
    lockSession?: (sessionId: string) => void,
  ): PlannedDispatch {
    const { req } = ctx, action = estimate.action;
    const target = { sessionId: session.sessionId, engine: session.engine };
    if (ctx.preCommitReservation) {
      ctx.preCommitReservation.resolvedTarget = { kind: "session", sessionId: session.sessionId };
    }
    const gate = this.budget?.canDispatch(req.taskId, estimate.estimatedTokens);
    if (gate && !gate.allowed) {
      return {
        kind: "settled",
        decision: this.finalize(ctx, target, session.computerId, action, "none", "budget_exceeded", estimate,
          { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: estimate.estimatedTokens }),
      };
    }
    const busy = this.busyState(session);
    if (busy) {
      return { kind: "settled", decision: this.enqueueSession(ctx, session, estimate, busy) };
    }
    // Acquire session delivery lock before reading external quota utilization hook.
    lockSession?.(session.sessionId);
    const substitutedFrom = req.engine && req.engine !== session.engine ? req.engine : undefined;
    const substitutedQuotaPercent = substitutedFrom ? (this.budget?.quotaUtilizationPercent(substitutedFrom) ?? undefined) : undefined;
    return {
      kind: "deliver",
      ctx,
      selectedSession: session,
      engine: session.engine,
      action,
      computerId: session.computerId,
      estimate,
      success: {
        code: "resume", target, evidence, cache: session.cacheState, tokens: estimate.estimatedTokens,
        ...(substitutedFrom ? { substitutedFrom } : {}),
        ...(substitutedQuotaPercent !== undefined ? { substitutedQuotaPercent } : {}),
      },
    };
  }

  private enqueueSession(
    ctx: DecisionContext, session: SessionCard, estimate: DispatchCostEstimate, busy: "working" | "waiting_user" | "pending",
  ): DispatchDecision {
    const { req } = ctx;
    const rawWorkItem = req.workItemId?.trim() || undefined;
    const lockedWorkItemId = !req.targetSessionId && rawWorkItem && session.workItemId?.trim() === rawWorkItem
      ? rawWorkItem
      : undefined;
    const target = { sessionId: session.sessionId, engine: session.engine };
    const action: DispatchAction = session.cacheState === "hot" ? "resume_hot" : "resume_cold";
    if (ctx.preCommitReservation) {
      ctx.preCommitReservation.resolvedTarget = { kind: "session", sessionId: session.sessionId };
    }
    const preConflict = this.findPreCommitLegacyConflict(ctx, target, session.computerId);
    if (preConflict) {
      return this.settlePreCommitConflict(ctx, target, session.computerId, action, estimate, preConflict);
    }
    return this.finalize(ctx, target, session.computerId, action, "enqueue", "queued", estimate,
      { code: "queued", target, busy, tokens: estimate.estimatedTokens }, record => Object.freeze({
        dispatchId: ctx.dispatchId,
        ...(req.operationId !== undefined ? { operationId: req.operationId } : {}),
        ...(this.accountScope !== undefined ? { accountScope: this.accountScope } : {}),
        computerId: session.computerId,
        targetRef: Object.freeze({ accountScope: session.accountScope ?? null, computerId: session.computerId, engine: session.engine, sessionId: session.sessionId }),
        sessionWorkspaceDir: session.workspaceDir,
        ...(lockedWorkItemId !== undefined ? { lockedWorkItemId } : {}),
        ...(req.availableEngines !== undefined ? { availableEngines: req.availableEngines } : {}),
        taskId: req.taskId, sessionId: session.sessionId, engine: session.engine,
        prompt: req.prompt, decoratedPrompt: `${record.provenanceBanner}\n\n${req.prompt}`, enqueuedAt: record.createdAt, record,
        ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
        ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
        ...(req.expectedFollowupSteps !== undefined ? { expectedFollowupSteps: req.expectedFollowupSteps } : {}),
        ...(req.contextHandoff !== undefined ? { contextHandoff: req.contextHandoff } : {}),
      }));
  }

  private sessionAdmissionDigest(card: SessionCard | undefined): string {
    if (!card) return "missing";
    return `${card.lifecycle}|${card.engine}|${card.computerId}|${normalizeWorkspacePath(card.workspaceDir)}|${card.workItemId?.trim() ?? ""}|${card.cacheState}|${card.contextTokens}|${activitySignature(card)}|${this.resolveActiveHold(card.sessionId, card) !== undefined}|${this.hasDeferredTentativeForSession(card.sessionId)}`;
  }

  private readSnapshotEpoch(): number | null {
    return readSnapshotStateEpoch(this.snapshots);
  }

  private readBudgetEpoch(): number | null {
    const b = this.budget as { stateEpoch?: () => number } | undefined;
    return b && typeof b.stateEpoch === "function" ? b.stateEpoch() : null;
  }

  private captureBudgetAndQuotaSnapshot(taskId: string, engine: SchedulerEngineId): string {
    if (!this.budget) return "";
    const tv = typeof this.budget.taskView === "function" ? this.budget.taskView(taskId) : null;
    const qs = typeof this.budget.quotaState === "function" ? this.budget.quotaState(engine) : null;
    const qWins = qs?.lastValidQuota?.windows.map(w => `${w.id}:${w.usedPercent}:${w.resetsAt}`).join(",") ?? "";
    const tvStr = tv ? `${tv.maxTokens}|${tv.totalTokens}|${tv.remainingTokens}|${tv.halted}` : "";
    const qsStr = qs ? `${qs.status ?? ""}|${qs.stale}|${qs.capturedAt ?? ""}|${qs.observedAt ?? ""}|${qWins}` : "";
    return `${tvStr}::${qsStr}`;
  }

  private captureOpenNewListDigest(preExistingIds?: Set<string>): { digest: string; added: boolean } {
    if (!preExistingIds) return { digest: "", added: false };
    const list = this.snapshots.list({ includeArchived: true });
    let added = false;
    const ids: string[] = [];
    for (const s of list) {
      ids.push(s.sessionId);
      if (!preExistingIds.has(s.sessionId)) {
        preExistingIds.add(s.sessionId);
        added = true;
      }
    }
    ids.sort();
    return { digest: `${preExistingIds.size}:${ids.join("\0")}`, added };
  }

  private verifyPreDeliverStage(
    dctx: DecisionContext, selectedSession: SessionCard | null, engine: SchedulerEngineId,
    action: DispatchAction, estimate: DispatchCostEstimate, success: DispatchReasonInput, computerId: string | null,
    preExistingIds?: Set<string>,
  ):
    | { kind: "settled"; decision: DispatchDecision }
    | { kind: "ok"; action: DispatchAction; estimate: DispatchCostEstimate; success: DispatchReasonInput } {
    const { req } = dctx;
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    let prevDigest: string | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      this.syncFromLedger();
      const loopConfirmed = this.records.get(dctx.dispatchId);
      if (loopConfirmed) {
        if (loopConfirmed.status === "dispatched") {
          if (this.isOwnDirectAttempt(dctx, target, computerId, estimate, loopConfirmed)) {
            return { kind: "settled", decision: this.confirmedDecisionFromRecord(dctx, loopConfirmed) };
          }
          return {
            kind: "settled",
            decision: this.buildIsolatedDecision(dctx, target, computerId, action, "delivery_uncertain", estimate,
              { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL }),
          };
        }
        if (!this.matchesDirectAttemptIdentity(dctx, target, computerId, estimate, loopConfirmed)) {
          return {
            kind: "settled",
            decision: this.buildIsolatedDecision(dctx, target, computerId, action, "delivery_uncertain", estimate,
              { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL }),
          };
        }
      }
      if (this.hasUnresolvedDeliveryConflict(dctx.dispatchId, req.taskId, selectedSession?.sessionId ?? target.sessionId ?? undefined)) {
        const conflictRec = loopConfirmed ?? this.currentRecord(dctx.dispatchId);
        if (conflictRec && this.matchesDirectAttemptIdentity(dctx, target, computerId, estimate, conflictRec)) {
          return { kind: "settled", decision: this.confirmedDecisionFromRecord(dctx, conflictRec) };
        }
      }
      const preConflictLoop = this.findPreCommitLegacyConflict(dctx, target, computerId);
      if (preConflictLoop) {
        return { kind: "settled", decision: this.settlePreCommitConflict(dctx, target, computerId, action, estimate, preConflictLoop) };
      }
      const eSnap0 = this.readSnapshotEpoch();
      const eBudg0 = this.readBudgetEpoch();
      if (eSnap0 === null || (this.budget && eBudg0 === null)) {
        return {
          kind: "settled",
          decision: this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate,
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: "unversioned snapshot reader or budget controller cannot guarantee pre-deliver isolation" }),
        };
      }
      let liveAction = action;
      let liveEstimate = estimate;
      let liveSuccess = success;
      let liveFresh: SessionCard | undefined;
      const preList = !selectedSession ? this.captureOpenNewListDigest(preExistingIds) : { digest: "", added: false };
      const rawWorkItem = req.workItemId?.trim() || undefined;
      const lockedWorkItemId = selectedSession && !req.targetSessionId && rawWorkItem && selectedSession.workItemId?.trim() === rawWorkItem
        ? rawWorkItem
        : undefined;
      if (selectedSession) {
        const fresh = this.snapshots.get(selectedSession.sessionId);
        const cause: UnavailableCause | null = !fresh ? "missing"
          : isSyntheticSession({ sessionId: fresh.sessionId, workspaceDir: fresh.workspaceDir, humanMessage: fresh.lastHumanMessage }) ? "missing"
          : fresh.lifecycle === "archived" ? "archived"
          : fresh.engine !== engine ? "engine_mismatch"
          : fresh.computerId !== selectedSession.computerId ? "computer"
          : normalizeWorkspacePath(fresh.workspaceDir) !== normalizeWorkspacePath(selectedSession.workspaceDir) ? "workspace"
          : lockedWorkItemId && fresh.workItemId?.trim() !== lockedWorkItemId ? "work_item"
          : null;
        if (cause || !fresh) {
          return {
            kind: "settled",
            decision: this.finalize(dctx, target, computerId, liveAction, "none", "target_unavailable", null,
              { code: "target_unavailable", target, cause: cause ?? "missing" }),
          };
        }
        if (fresh.lifecycle === "working" || fresh.lifecycle === "waiting_user" || this.resolveActiveHold(fresh.sessionId, fresh) !== undefined || this.hasDeferredTentativeForSession(fresh.sessionId)) {
          this.syncFromLedger();
          const busyConfirmed = this.records.get(dctx.dispatchId);
          if (busyConfirmed) {
            if (busyConfirmed.status === "dispatched") {
              if (this.isOwnDirectAttempt(dctx, target, computerId, estimate, busyConfirmed)) {
                return { kind: "settled", decision: this.confirmedDecisionFromRecord(dctx, busyConfirmed) };
              }
              return {
                kind: "settled",
                decision: this.buildIsolatedDecision(dctx, target, computerId, action, "delivery_uncertain", estimate,
                  { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL }),
              };
            }
            if (!this.matchesDirectAttemptIdentity(dctx, target, computerId, estimate, busyConfirmed)) {
              return {
                kind: "settled",
                decision: this.buildIsolatedDecision(dctx, target, computerId, action, "delivery_uncertain", estimate,
                  { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL }),
              };
            }
          }
          if (this.hasUnresolvedDeliveryConflict(dctx.dispatchId, req.taskId, selectedSession?.sessionId ?? target.sessionId ?? undefined)) {
            const conflictRec = busyConfirmed ?? this.currentRecord(dctx.dispatchId);
            if (conflictRec && this.matchesDirectAttemptIdentity(dctx, target, computerId, estimate, conflictRec)) {
              return { kind: "settled", decision: this.confirmedDecisionFromRecord(dctx, conflictRec) };
            }
          }
          liveAction = fresh.cacheState === "hot" ? "resume_hot" : "resume_cold";
          liveEstimate = estimateDispatchCost(liveAction, fresh.contextTokens, req.prompt, {
            ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
            ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
          });
          const preBusyGate = this.budget?.canDispatch(req.taskId, liveEstimate.estimatedTokens);
          if (preBusyGate && !preBusyGate.allowed) {
            return {
              kind: "settled",
              decision: this.finalize(dctx, target, computerId, liveAction, "none", "budget_exceeded", liveEstimate,
                { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: preBusyGate.maxTokens, usedTokens: preBusyGate.usedTokens, tokens: liveEstimate.estimatedTokens }),
            };
          }
          const busy: "working" | "waiting_user" | "pending" =
            fresh.lifecycle === "working" || fresh.lifecycle === "waiting_user" ? fresh.lifecycle : "pending";
          return { kind: "settled", decision: this.enqueueSession(dctx, fresh, liveEstimate, busy) };
        }
        if (activitySignature(fresh) !== activitySignature(selectedSession)) {
          return {
            kind: "settled",
            decision: this.finalize(dctx, target, computerId, liveAction, "none", "delivery_uncertain", liveEstimate,
              { code: "delivery_uncertain", target, cause: "unconfirmed", detail: "session state changed before delivery" }),
          };
        }
        liveFresh = fresh;
        liveAction = fresh.cacheState === "hot" ? "resume_hot" : "resume_cold";
        liveEstimate = estimateDispatchCost(liveAction, fresh.contextTokens, req.prompt, {
          ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
          ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
        });
        if (liveSuccess.code === "resume") {
          liveSuccess = { ...liveSuccess, cache: fresh.cacheState, tokens: liveEstimate.estimatedTokens };
        }
      }
      const preSnap = selectedSession ? this.sessionAdmissionDigest(liveFresh) : "";
      const preBq = this.captureBudgetAndQuotaSnapshot(req.taskId, engine);
      const preTv = this.budget && typeof this.budget.taskView === "function" ? this.budget.taskView(req.taskId) : null;
      if (preTv && (preTv.halted || preTv.remainingTokens < liveEstimate.estimatedTokens)) {
        return {
          kind: "settled",
          decision: this.finalize(dctx, target, computerId, liveAction, "none", "budget_exceeded", liveEstimate,
            { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: preTv.maxTokens, usedTokens: preTv.totalTokens, tokens: liveEstimate.estimatedTokens }),
        };
      }

      const gate = this.budget?.canDispatch(req.taskId, liveEstimate.estimatedTokens);
      if (gate && !gate.allowed) {
        return {
          kind: "settled",
          decision: this.finalize(dctx, target, computerId, liveAction, "none", "budget_exceeded", liveEstimate,
            { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: gate.maxTokens, usedTokens: gate.usedTokens, tokens: liveEstimate.estimatedTokens }),
        };
      }
      if (this.engineUnusable(engine, req.availableEngines)) {
        return {
          kind: "settled",
          decision: this.finalize(dctx, target, computerId, liveAction, "none", "target_unavailable", null,
            { code: "target_unavailable", target, cause: this.engineUnusable(target.engine, req.availableEngines) ?? "engine" }),
        };
      }
      if (computerId && this.isComputerReady && !this.isComputerReady(computerId)) {
        return {
          kind: "settled",
          decision: this.finalize(dctx, target, computerId, liveAction, "none", "target_unavailable", null,
            { code: "target_unavailable", target, cause: "computer" }),
        };
      }
      if (this.isEngineReady && !this.isEngineReady(engine)) {
        return {
          kind: "settled",
          decision: this.finalize(dctx, target, computerId, liveAction, "none", "target_unavailable", null,
            { code: "target_unavailable", target, cause: this.engineUnusable(target.engine, req.availableEngines) ?? "engine" }),
        };
      }

      const readPostSnapAndList = ():
        | { kind: "settled"; decision: DispatchDecision }
        | { kind: "ok"; postSnap: string; postList: { digest: string; added: boolean } } => {
        this.syncFromLedger();
        let postSnap = "";
        if (selectedSession) {
          const postFresh = this.snapshots.get(selectedSession.sessionId);
          const postCause: UnavailableCause | null = !postFresh ? "missing"
            : isSyntheticSession({ sessionId: postFresh.sessionId, workspaceDir: postFresh.workspaceDir, humanMessage: postFresh.lastHumanMessage }) ? "missing"
            : postFresh.lifecycle === "archived" ? "archived"
            : postFresh.engine !== engine ? "engine_mismatch"
            : postFresh.computerId !== selectedSession.computerId ? "computer"
            : normalizeWorkspacePath(postFresh.workspaceDir) !== normalizeWorkspacePath(selectedSession.workspaceDir) ? "workspace"
            : lockedWorkItemId && postFresh.workItemId?.trim() !== lockedWorkItemId ? "work_item"
            : null;
          if (postCause || !postFresh) {
            return {
              kind: "settled",
              decision: this.finalize(dctx, target, computerId, liveAction, "none", "target_unavailable", null,
                { code: "target_unavailable", target, cause: postCause ?? "missing" }),
            };
          }
          postSnap = this.sessionAdmissionDigest(postFresh);
        }
        const postList = !selectedSession ? this.captureOpenNewListDigest(preExistingIds) : { digest: "", added: false };
        return { kind: "ok", postSnap, postList };
      };
      const readPostBudget = ():
        | { kind: "settled"; decision: DispatchDecision }
        | { kind: "ok"; postBq: string } => {
        const postBq = this.captureBudgetAndQuotaSnapshot(req.taskId, engine);
        const tv = this.budget && typeof this.budget.taskView === "function" ? this.budget.taskView(req.taskId) : null;
        if (tv && (tv.halted || tv.remainingTokens < liveEstimate.estimatedTokens)) {
          return {
            kind: "settled",
            decision: this.finalize(dctx, target, computerId, liveAction, "none", "budget_exceeded", liveEstimate,
              { code: "budget_exceeded", target, taskId: req.taskId, maxTokens: tv.maxTokens, usedTokens: tv.totalTokens, tokens: liveEstimate.estimatedTokens }),
          };
        }
        return { kind: "ok", postBq };
      };

      const postBudgRes = readPostBudget();
      if (postBudgRes.kind === "settled") return postBudgRes;
      const postSnapRes = readPostSnapAndList();
      if (postSnapRes.kind === "settled") return postSnapRes;

      const eSnap1 = this.readSnapshotEpoch();
      const eBudg1 = this.readBudgetEpoch();
      const snapStable = eSnap1 !== null && eSnap1 === eSnap0;
      const budgStable = this.budget ? (eBudg1 !== null && eBudg1 === eBudg0) : true;
      const preDigest = `${preSnap}::${preBq}::${preList.digest}`;
      const postDigest = `${postSnapRes.postSnap}::${postBudgRes.postBq}::${postSnapRes.postList.digest}`;
      if (snapStable && budgStable && !preList.added && !postSnapRes.postList.added && postDigest === preDigest && prevDigest !== null && postDigest === prevDigest) {
        this.syncFromLedger();
        const postConflict = this.findPreCommitLegacyConflict(dctx, target, computerId);
        if (postConflict) {
          return { kind: "settled", decision: this.settlePreCommitConflict(dctx, target, computerId, liveAction, liveEstimate, postConflict) };
        }
        return { kind: "ok", action: liveAction, estimate: liveEstimate, success: liveSuccess };
      }
      prevDigest = postDigest;
    }
    return {
      kind: "settled",
      decision: this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate,
        { code: "delivery_uncertain", target, cause: "unconfirmed", detail: "session or quota state mutated concurrently before delivery" }),
    };
  }

  private recordUnattributedDirectSession(tracker: EngineLegacyTracker, tKey: string, sessId: string): void {
    let directSessions = tracker.unattributedDirectDispatchedSessionsByTask.get(tKey);
    if (!directSessions) {
      directSessions = new Set<string>();
      tracker.unattributedDirectDispatchedSessionsByTask.set(tKey, directSessions);
    }
    directSessions.add(sessId);
  }

  private isResolvedSameAccountQueueAttempt(
    entries: readonly unknown[],
    idx: number,
    ev: Record<string, unknown>,
    rec: Partial<DispatchRecord>,
    cls: LegacyCommitClassification,
    ctx: DecisionContext,
    target: DispatchTarget,
  ): boolean {
    if (IGNORED_LEGACY_CLASSIFICATIONS.has(cls) || INFERRED_DIRECT_CLASSIFICATIONS.has(cls)) {
      return false;
    }
    if (cls.scope !== this.accountScope || rec.status !== "delivery_uncertain") {
      return false;
    }
    const deq = ev.dequeue as { sessionId?: unknown; dispatchId?: unknown } | undefined;
    if (!deq || typeof deq.sessionId !== "string") {
      return false;
    }
    if (target.sessionId !== null && deq.sessionId !== target.sessionId) {
      return false;
    }
    const evOrigin = extractRecordOrigin(rec);
    for (let j = idx + 1; j < entries.length; j++) {
      const later = entries[j] as Record<string, unknown> | undefined;
      if (!later || later.type !== DISPATCH_LEDGER_EVENT) continue;
      const laterRec = later.record as Partial<DispatchRecord> | undefined;
      if (!laterRec || laterRec.dispatchId !== ctx.dispatchId || laterRec.taskId !== ctx.req.taskId) continue;
      const laterCls = this.commitClassifications.get(later) ?? this.classifyLedgerCommit(later as Partial<Commit>);
      if (IGNORED_LEGACY_CLASSIFICATIONS.has(laterCls) || laterCls.scope !== this.accountScope) continue;
      const laterEnq = later.enqueue as { sessionId?: unknown } | undefined;
      const settledBackToQueue = Boolean(laterEnq && laterEnq.sessionId === deq.sessionId && laterRec.status === "queued");
      const settledNonSend = (laterRec.selectedSessionId ?? deq.sessionId) === deq.sessionId
        && (laterRec.status === "target_unavailable" || laterRec.status === "budget_exceeded" || laterRec.status === "cancelled");
      if (!settledBackToQueue && !settledNonSend) continue;
      const laterOrigin = extractRecordOrigin(laterRec);
      if (sameImmutableOrigin(evOrigin, laterOrigin) || settledBackToQueue) {
        return true;
      }
    }
    return false;
  }

  private findPreCommitLegacyConflict(
    ctx: DecisionContext,
    target: DispatchTarget,
    computerId: string | null,
  ): {
    existing: DispatchRecord | null;
    unattributed: Array<{
      record: Partial<DispatchRecord>;
      event: object;
      extraEvents: object[];
      origin: RecordOriginIdentity;
      sessionId: string | null;
      eventSeq?: number;
    }>;
  } | null {
    if (ctx.attemptState?.hasOwnInitialCommit) return null;
    const existingCur = this.currentRecord(ctx.dispatchId) ?? null;
    if (existingCur?.status === "dispatched") {
      return { existing: existingCur, unattributed: [] };
    }
    const existingSeq = this.appliedCommitSeq.get(ctx.dispatchId);
    const unattributed: Array<{
      record: Partial<DispatchRecord>;
      event: object;
      extraEvents: object[];
      origin: RecordOriginIdentity;
      sessionId: string | null;
      eventSeq?: number;
    }> = [];
    if (this.ledger && ctx.preCommitLedgerPos !== undefined) {
      const entries = this.ledger.all();
      for (let i = ctx.preCommitLedgerPos; i < entries.length; i++) {
        const ev = entries[i] as Record<string, unknown> | undefined;
        if (!ev || ev.type !== DISPATCH_LEDGER_EVENT) continue;
        if (existingCur && (ev.record === existingCur || (typeof ev.seq === "number" && existingSeq !== undefined && ev.seq === existingSeq))) {
          continue;
        }
        // Exclude explicit-account commits and modern unscoped partitions.
        if ("accountScope" in ev) continue;
        if (ev.accountScopeUnscoped === true && this.accountScope !== undefined) continue;
        const enq = ev.enqueue as { accountScope?: string | null } | undefined;
        if (enq && "accountScope" in enq && enq.accountScope !== undefined && enq.accountScope !== this.accountScope) {
          continue;
        }
        const rec = ev.record as Partial<DispatchRecord> | undefined;
        if (!rec || rec.dispatchId !== ctx.dispatchId || rec.taskId !== ctx.req.taskId) continue;
        const isDeliveryEvidence = rec.status === "dispatched"
          || rec.admission === "dispatch_now"
          || rec.status === "delivery_uncertain";
        if (!isDeliveryEvidence) continue;
        const sessionMatch = target.sessionId !== null
          ? rec.selectedSessionId === target.sessionId
          : (rec.selectedSessionId === null || rec.action === "open_new");
        if (!sessionMatch) continue;
        if (rec.engine && rec.engine !== target.engine) continue;
        if (computerId && rec.computerId != null && rec.computerId !== computerId) continue;
        const cls = this.commitClassifications.get(ev) ?? this.classifyLedgerCommit(ev as Partial<Commit>);
        if (!IGNORED_LEGACY_CLASSIFICATIONS.has(cls)) {
          if ((cls.isModern && cls.scope !== this.accountScope)
            || (cls.scope !== undefined && cls.scope !== this.accountScope && !INFERRED_DIRECT_CLASSIFICATIONS.has(cls))) {
            continue;
          }
          if (this.isResolvedSameAccountQueueAttempt(entries, i, ev, rec, cls, ctx, target)) {
            continue;
          }
        }
        const curOrigin = extractRecordOrigin(rec);
        const curSessionId = typeof rec.selectedSessionId === "string"
          ? rec.selectedSessionId
          : target.sessionId;
        const matchedEntry = unattributed.find(
          entry => (entry.sessionId ?? "") === (curSessionId ?? "") && sameRecordOrigin(entry.origin, curOrigin),
        );
        if (matchedEntry) {
          matchedEntry.extraEvents.push(ev);
        } else {
          const seqRaw = (ev as { seq?: unknown }).seq;
          const eventSeq = typeof seqRaw === "number" && Number.isFinite(seqRaw) ? seqRaw : undefined;
          unattributed.push({
            record: rec,
            event: ev,
            extraEvents: [],
            origin: curOrigin,
            sessionId: curSessionId ?? null,
            ...(eventSeq !== undefined ? { eventSeq } : {}),
          });
        }
      }
    }
    if (!existingCur && unattributed.length === 0) return null;
    return { existing: existingCur, unattributed };
  }

  private markPreCommitConflict(
    dctx: DecisionContext,
    target: DispatchTarget,
    conflicts: ReadonlyArray<{
      record: Partial<DispatchRecord>;
      event: object;
      extraEvents?: readonly object[];
    }>,
  ): void {
    const tracker = getLegacyTracker(this);
    const tKey = legacyTaskKey(dctx.dispatchId, dctx.req.taskId);
    const sKey = legacyScopedTaskKey(this.accountScope, dctx.dispatchId, dctx.req.taskId);
    const meta = this.ensureScopedMeta(tKey, sKey, this.accountScope, dctx.dispatchId, dctx.req.taskId);
    meta.quarantineOnQueueFallback = true;
    const coord = this.ledgerCoordinator();
    for (const conflict of conflicts) {
      const conflictOrigin = extractRecordOrigin(conflict.record);
      const conflictSid = typeof conflict.record.selectedSessionId === "string"
        ? conflict.record.selectedSessionId
        : (target.sessionId ?? undefined);
      appendAmbiguousOrigin(tracker, tKey, conflictOrigin, conflictSid, tracker.ambiguousUnattributedEntries);
      appendMetaAmbiguousOrigin(meta, conflictOrigin, conflictSid || undefined);
      if (coord && conflict.event) {
        coord.conflictedLegacyDirectCommits.add(conflict.event);
      }
      if (coord && conflict.extraEvents) {
        for (const extraEv of conflict.extraEvents) {
          coord.conflictedLegacyDirectCommits.add(extraEv);
        }
      }
    }
  }

  private buildPreCommitConflictMeta(
    ctx: DecisionContext,
    target: DispatchTarget,
    unattributed: ReadonlyArray<{
      record: Partial<DispatchRecord>;
      event: object;
      extraEvents?: readonly object[];
      origin: RecordOriginIdentity;
      sessionId: string | null;
      eventSeq?: number;
    }>,
    quarantineQueue: boolean,
  ): CommitPreCommitConflictMeta {
    const primary = unattributed[0]!;
    const sKey = legacyScopedTaskKey(this.accountScope, ctx.dispatchId, ctx.req.taskId);
    const eventSessionId = primary.sessionId ?? target.sessionId ?? null;
    const windowStartPos = ctx.preCommitReservation?.startLedgerPos ?? ctx.preCommitLedgerPos;
    const windowStartSeq = ctx.preCommitReservation?.startSeq;
    return {
      ...(primary.eventSeq !== undefined ? { eventSeq: primary.eventSeq } : {}),
      ...(windowStartPos !== undefined ? { windowStartPos } : {}),
      ...(windowStartSeq !== undefined ? { windowStartSeq } : {}),
      sessionId: eventSessionId,
      origin: primary.origin,
      scopedTaskKey: sKey,
      ...(quarantineQueue ? { quarantineQueue: true } : {}),
      conflicts: unattributed.map(c => ({
        ...(c.eventSeq !== undefined ? { eventSeq: c.eventSeq } : {}),
        sessionId: c.sessionId,
        origin: c.origin,
      })),
    };
  }

  private settlePreCommitConflict(
    dctx: DecisionContext,
    target: DispatchTarget,
    computerId: string | null,
    action: DispatchAction,
    estimate: DispatchCostEstimate,
    preConflict: {
      existing: DispatchRecord | null;
      unattributed: ReadonlyArray<{
        record: Partial<DispatchRecord>;
        event: object;
        extraEvents?: readonly object[];
        origin: RecordOriginIdentity;
        sessionId: string | null;
        eventSeq?: number;
      }>;
    },
  ): DispatchDecision {
    if (preConflict.unattributed.length === 0 && preConflict.existing) {
      // Unambiguous external record stops this outer attempt without poisoning identity or overwriting ledger state.
      if (dctx.attemptState) {
        dctx.attemptState.hasOwnInitialCommit = true;
        dctx.attemptState.externalConflictAbort = true;
      }
      this.deactivatePreCommitReservation(dctx);
      if (this.matchesDirectAttemptIdentity(dctx, target, computerId, estimate, preConflict.existing)) {
        if (
          (preConflict.existing.status === "queued" || preConflict.existing.admission === "enqueue")
          && !this.findAccessibleOwnQueuedItem(dctx, target, computerId, estimate)
        ) {
          return this.buildIsolatedDecision(
            dctx,
            target,
            computerId,
            action,
            "delivery_uncertain",
            estimate,
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL },
          );
        }
        return this.confirmedDecisionFromRecord(dctx, preConflict.existing);
      }
      return this.buildIsolatedDecision(
        dctx,
        target,
        computerId,
        action,
        "delivery_uncertain",
        estimate,
        { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL },
      );
    }
    return this.finalize(dctx, target, computerId, action, "none", "delivery_uncertain", estimate, {
      code: "delivery_uncertain",
      target,
      cause: "unconfirmed",
      detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL,
    });
  }

  private deliverImmediate(
    ctx: DecisionContext, selectedSession: SessionCard | null, engine: SchedulerEngineId, action: DispatchAction,
    estimate: DispatchCostEstimate, success: DispatchReasonInput, plannedComputerId: string | null, deliver?: DispatchRequest["deliver"],
  ): DispatchDecision {
    const dctx: DecisionContext = selectedSession ? { ...ctx, preDispatchSession: selectedSession } : ctx;
    const { req, dispatchId } = dctx, computerId = selectedSession ? selectedSession.computerId : plannedComputerId;
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    if (dctx.preCommitReservation) {
      dctx.preCommitReservation.resolvedTarget = target.sessionId !== null
        ? { kind: "session", sessionId: target.sessionId }
        : { kind: "open_new" };
    }
    this.syncFromLedger();
    const preCommitConflict = this.findPreCommitLegacyConflict(dctx, target, computerId);
    if (preCommitConflict) {
      return this.settlePreCommitConflict(dctx, target, computerId, action, estimate, preCommitConflict);
    }
    const expectedIdentity = Object.freeze({
      dispatchId,
      operationId: req.operationId,
      accountScope: this.accountScope,
      computerId,
    });
    let confirmedSession: Commit["confirmedSession"] | undefined;
    if (deliver) {
      const preExistingIds = new Set(this.snapshots.list({ includeArchived: true }).map(s => s.sessionId));
      const preStage = this.verifyPreDeliverStage(dctx, selectedSession, engine, action, estimate, success, computerId, preExistingIds);
      if (preStage.kind === "settled") return preStage.decision;
      const uncertainDecision = this.finalize(dctx, target, computerId, preStage.action, "none", "delivery_uncertain", preStage.estimate, { code: "delivery_uncertain", target, cause: "in_progress" });
      if (uncertainDecision.status === "dispatched") return uncertainDecision;
      if (dctx.attemptState?.externalConflictAbort || uncertainDecision.status !== "delivery_uncertain") {
        return uncertainDecision;
      }
      if (this.hasUnresolvedDeliveryConflict(dispatchId, req.taskId, selectedSession?.sessionId ?? target.sessionId ?? undefined)) {
        const conflictRec = this.records.get(dispatchId);
        if (conflictRec && this.matchesDirectAttemptIdentity(dctx, target, computerId, preStage.estimate, conflictRec)) {
          return this.confirmedDecisionFromRecord(dctx, conflictRec);
        }
        return this.confirmedDecisionFromRecord(dctx, uncertainDecision.record);
      }
      const postStage = this.verifyPreDeliverStage(dctx, selectedSession, engine, preStage.action, preStage.estimate, preStage.success, computerId, preExistingIds);
      if (postStage.kind === "settled") return postStage.decision;
      this.syncFromLedger();
      const latestBeforeDeliver = this.records.get(dispatchId);
      if (latestBeforeDeliver) {
        if (latestBeforeDeliver.status === "dispatched") {
          if (this.isOwnDirectAttempt(dctx, target, computerId, postStage.estimate, latestBeforeDeliver)) {
            return this.confirmedDecisionFromRecord(dctx, latestBeforeDeliver);
          }
          return this.buildIsolatedDecision(dctx, target, computerId, postStage.action, "delivery_uncertain", postStage.estimate,
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL });
        }
        if (!this.matchesDirectAttemptIdentity(dctx, target, computerId, postStage.estimate, latestBeforeDeliver)) {
          return this.buildIsolatedDecision(dctx, target, computerId, postStage.action, "delivery_uncertain", postStage.estimate,
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL });
        }
      }
      if (this.hasUnresolvedDeliveryConflict(dispatchId, req.taskId, selectedSession?.sessionId ?? target.sessionId ?? undefined)) {
        return this.confirmedDecisionFromRecord(dctx, latestBeforeDeliver ?? uncertainDecision.record);
      }
      if (selectedSession && this.hasDeferredTentativeForSession(selectedSession.sessionId)) {
        const busyLive = this.snapshots.get(selectedSession.sessionId) ?? selectedSession;
        const busyAction: DispatchAction = busyLive.cacheState === "hot" ? "resume_hot" : "resume_cold";
        const busyEst = estimateDispatchCost(busyAction, busyLive.contextTokens, req.prompt, {
          ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
          ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
        });
        return this.enqueueSession(dctx, busyLive, busyEst, "pending");
      }
      const postPrompt = `${requestBanner(req, { dispatchId, taskId: req.taskId, engine, action: postStage.action, sessionId: target.sessionId })}\n\n${req.prompt}`;
      let res: DeliveryOutcome;
      try {
        res = deliver({ dispatchId, taskId: req.taskId, sessionId: target.sessionId, computerId, engine, action: postStage.action, decoratedPrompt: postPrompt });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.finalize(dctx, target, computerId, postStage.action, "none", "delivery_uncertain", postStage.estimate, { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
      }
      if (res.status === "delivery_uncertain") {
        return this.finalize(dctx, target, computerId, postStage.action, "none", res.status, postStage.estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
      }
      if (res.status !== "delivered") {
        return this.finalize(dctx, target, computerId, postStage.action, "none", res.status, postStage.estimate, { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
      }
      this.syncFromLedger();
      const receipt = this.verifyDeliveryReceipt(res, target, preExistingIds, expectedIdentity);
      if (receipt.issue) {
        return this.finalize(dctx, target, computerId, postStage.action, "none", "delivery_uncertain", postStage.estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", detail: receipt.issue });
      }
      const hold = selectedSession ? { sessionId: selectedSession.sessionId, signature: activitySignature(selectedSession) } : undefined;
      if (receipt.claimKey) {
        confirmedSession = { key: receipt.claimKey, dispatchId };
        this.claimingOpenNewSessions.set(receipt.claimKey, dispatchId);
        this.ledgerCoordinator()?.claimingOpenNewSessions.set(receipt.claimKey, dispatchId);
        try {
          return this.finalize(dctx, target, computerId, postStage.action, "dispatch_now", "dispatched", postStage.estimate, postStage.success, undefined, hold, confirmedSession);
        } finally {
          if (this.claimingOpenNewSessions.get(receipt.claimKey) === dispatchId) {
            this.claimingOpenNewSessions.delete(receipt.claimKey);
          }
          const coord = this.ledgerCoordinator();
          if (coord?.claimingOpenNewSessions.get(receipt.claimKey) === dispatchId) {
            coord.claimingOpenNewSessions.delete(receipt.claimKey);
          }
        }
      }
      return this.finalize(dctx, target, computerId, postStage.action, "dispatch_now", "dispatched", postStage.estimate, postStage.success, undefined, hold, confirmedSession);
    }
    const hold = selectedSession ? { sessionId: selectedSession.sessionId, signature: activitySignature(selectedSession) } : undefined;
    return this.finalize(dctx, target, computerId, action, "dispatch_now", "dispatched", estimate, success, undefined, hold, confirmedSession);
  }

  private async deliverImmediateAsync(
    ctx: DecisionContext, selectedSession: SessionCard | null, engine: SchedulerEngineId, action: DispatchAction,
    estimate: DispatchCostEstimate, success: DispatchReasonInput, plannedComputerId: string | null, deliver?: AsyncDeliveryFn,
  ): Promise<DispatchDecision> {
    const dctx: DecisionContext = selectedSession ? { ...ctx, preDispatchSession: selectedSession } : ctx;
    const { req, dispatchId } = dctx, computerId = selectedSession ? selectedSession.computerId : plannedComputerId;
    const target = { sessionId: selectedSession?.sessionId ?? null, engine };
    if (dctx.preCommitReservation) {
      dctx.preCommitReservation.resolvedTarget = target.sessionId !== null
        ? { kind: "session", sessionId: target.sessionId }
        : { kind: "open_new" };
    }
    this.syncFromLedger();
    const preCommitConflict = this.findPreCommitLegacyConflict(dctx, target, computerId);
    if (preCommitConflict) {
      return this.settlePreCommitConflict(dctx, target, computerId, action, estimate, preCommitConflict);
    }
    const expectedIdentity = Object.freeze({
      dispatchId,
      operationId: req.operationId,
      accountScope: this.accountScope,
      computerId,
    });
    let confirmedSession: Commit["confirmedSession"] | undefined;
    if (deliver) {
      const preExistingIds = new Set(this.snapshots.list({ includeArchived: true }).map(s => s.sessionId));
      const preStage = this.verifyPreDeliverStage(dctx, selectedSession, engine, action, estimate, success, computerId, preExistingIds);
      if (preStage.kind === "settled") return preStage.decision;
      const uncertainDecision = this.finalize(dctx, target, computerId, preStage.action, "none", "delivery_uncertain", preStage.estimate, { code: "delivery_uncertain", target, cause: "in_progress" });
      if (uncertainDecision.status === "dispatched") return uncertainDecision;
      if (dctx.attemptState?.externalConflictAbort || uncertainDecision.status !== "delivery_uncertain") {
        return uncertainDecision;
      }
      if (this.hasUnresolvedDeliveryConflict(dispatchId, req.taskId, selectedSession?.sessionId ?? target.sessionId ?? undefined)) {
        const conflictRec = this.records.get(dispatchId);
        if (conflictRec && this.matchesDirectAttemptIdentity(dctx, target, computerId, preStage.estimate, conflictRec)) {
          return this.confirmedDecisionFromRecord(dctx, conflictRec);
        }
        return this.confirmedDecisionFromRecord(dctx, uncertainDecision.record);
      }
      const postStage = this.verifyPreDeliverStage(dctx, selectedSession, engine, preStage.action, preStage.estimate, preStage.success, computerId, preExistingIds);
      if (postStage.kind === "settled") return postStage.decision;
      this.syncFromLedger();
      const latestBeforeDeliver = this.records.get(dispatchId);
      if (latestBeforeDeliver) {
        if (latestBeforeDeliver.status === "dispatched") {
          if (this.isOwnDirectAttempt(dctx, target, computerId, postStage.estimate, latestBeforeDeliver)) {
            return this.confirmedDecisionFromRecord(dctx, latestBeforeDeliver);
          }
          return this.buildIsolatedDecision(dctx, target, computerId, postStage.action, "delivery_uncertain", postStage.estimate,
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL });
        }
        if (!this.matchesDirectAttemptIdentity(dctx, target, computerId, postStage.estimate, latestBeforeDeliver)) {
          return this.buildIsolatedDecision(dctx, target, computerId, postStage.action, "delivery_uncertain", postStage.estimate,
            { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL });
        }
      }
      if (this.hasUnresolvedDeliveryConflict(dispatchId, req.taskId, selectedSession?.sessionId ?? target.sessionId ?? undefined)) {
        return this.confirmedDecisionFromRecord(dctx, latestBeforeDeliver ?? uncertainDecision.record);
      }
      if (selectedSession && this.hasDeferredTentativeForSession(selectedSession.sessionId)) {
        const busyLive = this.snapshots.get(selectedSession.sessionId) ?? selectedSession;
        const busyAction: DispatchAction = busyLive.cacheState === "hot" ? "resume_hot" : "resume_cold";
        const busyEst = estimateDispatchCost(busyAction, busyLive.contextTokens, req.prompt, {
          ...(req.promptTokens !== undefined ? { promptTokens: req.promptTokens } : {}),
          ...(req.expectedOutputTokens !== undefined ? { expectedOutputTokens: req.expectedOutputTokens } : {}),
        });
        return this.enqueueSession(dctx, busyLive, busyEst, "pending");
      }
      const postPrompt = `${requestBanner(req, { dispatchId, taskId: req.taskId, engine, action: postStage.action, sessionId: target.sessionId })}\n\n${req.prompt}`;
      let res: DeliveryOutcome;
      try {
        res = await deliver({ dispatchId, taskId: req.taskId, sessionId: target.sessionId, computerId, engine, action: postStage.action, decoratedPrompt: postPrompt });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return this.finalize(dctx, target, computerId, postStage.action, "none", "delivery_uncertain", postStage.estimate, { code: "delivery_uncertain", target, cause: "threw", ...(msg ? { detail: msg } : {}) });
      }
      if (res.status === "delivery_uncertain") {
        return this.finalize(dctx, target, computerId, postStage.action, "none", res.status, postStage.estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", ...(res.detail ? { detail: res.detail } : {}) });
      }
      if (res.status !== "delivered") {
        return this.finalize(dctx, target, computerId, postStage.action, "none", res.status, postStage.estimate, { code: "target_unavailable", target, cause: "transport", ...(res.detail ? { detail: res.detail } : {}) });
      }
      this.syncFromLedger();
      const receipt = this.verifyDeliveryReceipt(res, target, preExistingIds, expectedIdentity);
      if (receipt.issue) {
        return this.finalize(dctx, target, computerId, postStage.action, "none", "delivery_uncertain", postStage.estimate, { code: "delivery_uncertain", target, cause: "unconfirmed", detail: receipt.issue });
      }
      const hold = selectedSession ? { sessionId: selectedSession.sessionId, signature: activitySignature(selectedSession) } : undefined;
      if (receipt.claimKey) {
        confirmedSession = { key: receipt.claimKey, dispatchId };
        this.claimingOpenNewSessions.set(receipt.claimKey, dispatchId);
        this.ledgerCoordinator()?.claimingOpenNewSessions.set(receipt.claimKey, dispatchId);
        try {
          return this.finalize(dctx, target, computerId, postStage.action, "dispatch_now", "dispatched", postStage.estimate, postStage.success, undefined, hold, confirmedSession);
        } finally {
          if (this.claimingOpenNewSessions.get(receipt.claimKey) === dispatchId) {
            this.claimingOpenNewSessions.delete(receipt.claimKey);
          }
          const coord = this.ledgerCoordinator();
          if (coord?.claimingOpenNewSessions.get(receipt.claimKey) === dispatchId) {
            coord.claimingOpenNewSessions.delete(receipt.claimKey);
          }
        }
      }
      return this.finalize(dctx, target, computerId, postStage.action, "dispatch_now", "dispatched", postStage.estimate, postStage.success, undefined, hold, confirmedSession);
    }
    const hold = selectedSession ? { sessionId: selectedSession.sessionId, signature: activitySignature(selectedSession) } : undefined;
    return this.finalize(dctx, target, computerId, action, "dispatch_now", "dispatched", estimate, success, undefined, hold, confirmedSession);
  }

  private matchesDirectAttemptIdentity(
    ctx: DecisionContext,
    target: DispatchTarget,
    computerId: string | null,
    estimate: DispatchCostEstimate | null,
    candidate: DispatchRecord | undefined,
  ): candidate is DispatchRecord {
    if (!candidate) return false;
    if (candidate.taskId !== ctx.req.taskId || (candidate.selectedSessionId ?? "") !== (target.sessionId ?? "")) return false;
    if (candidate.engine !== target.engine || (candidate.computerId ?? null) !== (computerId ?? null)) return false;
    if ((estimate != null) !== (candidate.estimate != null)) return false;
    const directOrigin: RecordOriginIdentity = {
      createdAt: ctx.decisionAt,
      snapshotDigest: ctx.snapshotDigest,
      requestedSessionId: ctx.req.targetSessionId ?? null,
      requestedEngine: ctx.req.engine ?? null,
      engine: target.engine,
      computerId,
      promptTokens: estimate?.promptTokens,
      expectedOutputTokens: estimate?.expectedOutputTokens,
    };
    return recordOriginMatches(directOrigin, candidate, true);
  }

  private isOwnDirectAttempt(
    ctx: DecisionContext,
    target: DispatchTarget,
    computerId: string | null,
    estimate: DispatchCostEstimate | null,
    candidate: DispatchRecord | undefined,
  ): candidate is DispatchRecord {
    return candidate?.status === "dispatched"
      && this.matchesDirectAttemptIdentity(ctx, target, computerId, estimate, candidate);
  }

  private findAccessibleOwnQueuedItem(
    ctx: DecisionContext,
    target: DispatchTarget,
    computerId: string | null,
    estimate: DispatchCostEstimate | null,
    ownRecord?: DispatchRecord,
  ): QueuedDispatchItem | undefined {
    if (!target.sessionId) return undefined;
    const { dispatchId, req } = ctx;
    return (this.queues.get(target.sessionId) ?? []).find(q => {
      if (!this.isQueueItemAccessible(q)) return false;
      if (ownRecord && q.record === ownRecord) return true;
      if (q.dispatchId !== dispatchId || q.taskId !== req.taskId || q.accountScope !== this.accountScope) return false;
      if (q.sessionId !== target.sessionId || q.engine !== target.engine || (q.computerId ?? null) !== (computerId ?? null)) return false;
      if (q.prompt !== req.prompt) return false;
      if (estimate !== null) {
        const qNormPT = q.promptTokens !== undefined ? Math.round(q.promptTokens) : q.record.estimate?.promptTokens;
        const qNormOT = q.expectedOutputTokens !== undefined ? Math.round(q.expectedOutputTokens) : q.record.estimate?.expectedOutputTokens;
        if (qNormPT !== estimate.promptTokens || qNormOT !== estimate.expectedOutputTokens) return false;
      }
      return this.matchesDirectAttemptIdentity(ctx, target, computerId, estimate, q.record);
    });
  }

  private buildIsolatedDecision(
    ctx: DecisionContext,
    target: DispatchTarget,
    computerId: string | null,
    action: DispatchAction,
    baseStatus: DispatchStatus,
    estimate: DispatchCostEstimate | null,
    reasonInput: DispatchReasonInput,
    opts?: {
      baseRecord?: DispatchRecord;
      createdAt?: number;
      commitAt?: number;
      selectedSession?: SessionCard | null;
      shadowAdvice?: CodexShadowAdvice | null;
      commitSideEffects?: (recordForCommit: DispatchRecord, ts: number) => void;
    },
  ): DispatchDecision {
    if (ctx.attemptState) {
      ctx.attemptState.externalConflictAbort = true;
      ctx.attemptState.hasOwnInitialCommit = true;
    }
    this.deactivatePreCommitReservation(ctx);
    const { dispatchId, req, snapshotDigest, candidates } = ctx;
    const hasPresetTimes = opts?.createdAt !== undefined && opts?.commitAt !== undefined;
    const rawNow = hasPresetTimes ? opts!.createdAt! : this.now();
    const createdAt = opts?.createdAt ?? rawNow;
    const commitAt = opts?.commitAt ?? (Number.isFinite(rawNow) ? rawNow : Date.now());
    const provenanceBanner = requestBanner(req, { dispatchId, taskId: req.taskId, engine: target.engine, action, sessionId: target.sessionId });
    const decoratedPrompt = `${provenanceBanner}\n\n${req.prompt}`;
    const selectedSession = opts && "selectedSession" in opts
      ? (opts.selectedSession ?? null)
      : (target.sessionId && baseStatus !== "target_unavailable" ? (this.snapshots.get(target.sessionId) ?? null) : null);
    const shadowSession = baseStatus !== "target_unavailable" ? (ctx.preDispatchSession ?? selectedSession) : null;
    const shadowAdvice: CodexShadowAdvice | null = opts?.shadowAdvice !== undefined
      ? opts.shadowAdvice
      : ctx.activeShadowOverride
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
    const isoStatus: DispatchStatus = (baseStatus === "dispatched" || baseStatus === "queued") ? "delivery_uncertain" : baseStatus;
    const isoReasonInput: DispatchReasonInput = (baseStatus === "dispatched" || baseStatus === "queued")
      ? { code: "delivery_uncertain", target, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL }
      : reasonInput;
    const isoReason = formatDispatchReason(isoReasonInput, this.locale);
    const estTokensIso = estimate?.estimatedTokens ?? 0;
    const tel = opts?.baseRecord ?? this.resolveFinalizedPriorTelemetry(dispatchId, undefined, {
      dispatchId,
      taskId: req.taskId,
      createdAt,
      snapshotDigest,
      requestedSessionId: req.targetSessionId ?? null,
      requestedEngine: req.engine ?? null,
      selectedSessionId: target.sessionId,
      computerId,
      engine: target.engine,
      estimate,
    });
    const actualIso = tel?.actualTokens ?? null;
    const relErrIso = actualIso !== null && actualIso > 0
      ? (estTokensIso - actualIso) / actualIso
      : (tel?.estimateRelativeError ?? null);
    const isoRecord: DispatchRecord = Object.freeze({
      dispatchId,
      taskId: req.taskId,
      createdAt,
      snapshotDigest,
      candidates: Object.freeze(candidates.map(snapshotCandidate)),
      requestedSessionId: req.targetSessionId ?? null,
      requestedEngine: req.engine ?? null,
      selectedSessionId: target.sessionId,
      computerId,
      engine: target.engine,
      action,
      admission: "none",
      status: isoStatus,
      reasonCode: isoReasonInput.code, ...(isoReasonInput.code === "target_unavailable" && { unavailableCause: isoReasonInput.cause }),
      reason: isoReason,
      estimatedTokens: estTokensIso,
      estimate,
      actualTokens: actualIso,
      actualBillingTokens: tel?.actualBillingTokens ?? null,
      estimateRelativeError: relErrIso,
      shadowAdvice,
      outcome: tel?.outcome ?? null,
      provenanceBanner,
    });
    if (opts?.commitSideEffects) {
      opts.commitSideEffects(isoRecord, commitAt);
    }
    return { status: isoRecord.status, admission: "none", selectedSession, engine: target.engine, action, candidates, decoratedPrompt, reason: isoReason, record: isoRecord };
  }

  private finalize(
    ctx: DecisionContext, target: DispatchTarget, computerId: string | null, action: DispatchAction, admission: DispatchAdmission,
    status: DispatchStatus, estimate: DispatchCostEstimate | null, reasonInput: DispatchReasonInput,
    toQueueItem?: (record: DispatchRecord) => QueuedDispatchItem, hold?: Commit["hold"],
    confirmedSession?: Commit["confirmedSession"],
  ): DispatchDecision {
    const { dispatchId, req, snapshotDigest, candidates } = ctx;
    const createdAt = this.now();
    const commitAt = Number.isFinite(createdAt) ? createdAt : Date.now();
    this.syncFromLedger();
    const provenanceBanner = requestBanner(req, { dispatchId, taskId: req.taskId, engine: target.engine, action, sessionId: target.sessionId });
    const decoratedPrompt = `${provenanceBanner}\n\n${req.prompt}`;
    const reason = formatDispatchReason(reasonInput, this.locale);
    const selectedSession = target.sessionId && status !== "target_unavailable" ? (this.snapshots.get(target.sessionId) ?? null) : null;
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
    if (ctx.preCommitReservation && !ctx.preCommitReservation.resolvedTarget) {
      ctx.preCommitReservation.resolvedTarget = target.sessionId !== null
        ? { kind: "session", sessionId: target.sessionId }
        : { kind: "open_new" };
    }
    this.syncFromLedger();
    const isOwnDirectWinner = (candidate: DispatchRecord | undefined): candidate is DispatchRecord =>
      this.isOwnDirectAttempt(ctx, target, computerId, estimate, candidate);
    let effAdmission = admission;
    let effStatus = status;
    let effReasonInput = reasonInput;
    let effReason = reason;
    let effToQueueItem = toQueueItem;
    let effHold = hold;
    let effConfirmedSession = confirmedSession;
    const commitDirectConflictSideEffects = (recordForCommit: DispatchRecord, ts: number): void => {
      const needHold = Boolean(effHold && !directHoldSatisfied(effHold));
      const needClaim = Boolean(effConfirmedSession && !directClaimSatisfied(effConfirmedSession));
      if (!needHold && !needClaim) return;
      this.commit({
        ...(this.accountScope === undefined ? { accountScopeUnscoped: true as const } : { accountScope: this.accountScope }),
        record: Object.freeze({ ...recordForCommit }),
        ...(needHold && effHold ? { hold: effHold } : {}),
        ...(needClaim && effConfirmedSession ? { confirmedSession: effConfirmedSession } : {}),
        conflictHoldOnly: true,
      }, ts);
      this.syncFromLedger();
    };
    const directHoldSatisfied = (h: Commit["hold"]): boolean => {
      if (!h) return true;
      const sig = this.resolveActiveHold(h.sessionId, selectedSession ?? undefined);
      return sig === h.signature || (sig !== undefined && isHoldSignatureNewerThan(sig, h.signature));
    };
    const directClaimSatisfied = (c: Commit["confirmedSession"]): boolean => {
      if (!c) return true;
      return Boolean(
        this.confirmedOpenNewSessions.has(c.key)
        || this.ledgerCoordinator()?.confirmedOpenNewSessions.has(c.key),
      );
    };
    const buildIsolatedDirectDecision = (baseRecord?: DispatchRecord): DispatchDecision =>
      this.buildIsolatedDecision(ctx, target, computerId, action, effStatus, estimate, effReasonInput, {
        ...(baseRecord ? { baseRecord } : {}),
        createdAt,
        commitAt,
        selectedSession,
        shadowAdvice,
        ...(effStatus === "dispatched" ? { commitSideEffects: commitDirectConflictSideEffects } : {}),
      });
    const prior = this.currentRecord(dispatchId);
    if (prior?.status === "dispatched") {
      if (isOwnDirectWinner(prior)) {
        commitDirectConflictSideEffects(prior, commitAt);
        const afterBackfill = this.currentRecord(dispatchId) ?? prior;
        if (!isOwnDirectWinner(afterBackfill)) {
          return buildIsolatedDirectDecision();
        }
        this.deactivatePreCommitReservation(ctx);
        return this.confirmedDecisionFromRecord(ctx, afterBackfill);
      }
      // Foreign/unattributed task already owns dispatched status on dispatchId: persist verified hold/claim separately without returning foreign record.
      return buildIsolatedDirectDecision();
    }
    let preCommitConflictMeta: CommitPreCommitConflictMeta | undefined;
    if (!ctx.attemptState?.hasOwnInitialCommit) {
      const preConflict = this.findPreCommitLegacyConflict(ctx, target, computerId);
      if (preConflict && preConflict.unattributed.length === 0 && preConflict.existing) {
        if (ctx.attemptState) {
          ctx.attemptState.hasOwnInitialCommit = true;
          ctx.attemptState.externalConflictAbort = true;
        }
        this.deactivatePreCommitReservation(ctx);
        if (this.matchesDirectAttemptIdentity(ctx, target, computerId, estimate, preConflict.existing)) {
          if (
            (preConflict.existing.status === "queued" || preConflict.existing.admission === "enqueue")
            && !this.findAccessibleOwnQueuedItem(ctx, target, computerId, estimate)
          ) {
            return buildIsolatedDirectDecision();
          }
          return this.confirmedDecisionFromRecord(ctx, preConflict.existing);
        }
        return buildIsolatedDirectDecision();
      }
      if (preConflict && preConflict.unattributed.length > 0) {
        this.markPreCommitConflict(ctx, target, preConflict.unattributed);
        preCommitConflictMeta = this.buildPreCommitConflictMeta(
          ctx,
          target,
          preConflict.unattributed,
          preConflict.existing?.status === "queued",
        );
        if (ctx.attemptState) {
          ctx.attemptState.externalConflictAbort = true;
        }
        effAdmission = "none";
        effStatus = "delivery_uncertain";
        effReasonInput = {
          code: "delivery_uncertain",
          target,
          cause: "unconfirmed",
          detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL,
        };
        effReason = formatDispatchReason(effReasonInput, this.locale);
        effToQueueItem = undefined;
        effHold = undefined;
        effConfirmedSession = undefined;
      }
    }
    if (ctx.attemptState) ctx.attemptState.hasOwnInitialCommit = true;
    this.deactivatePreCommitReservation(ctx);
    const candidateIdentity: Partial<DispatchRecord> = {
      dispatchId,
      taskId: req.taskId,
      createdAt,
      snapshotDigest,
      requestedSessionId: req.targetSessionId ?? null,
      requestedEngine: req.engine ?? null,
      selectedSessionId: target.sessionId,
      computerId,
      engine: target.engine,
      estimate,
    };
    const priorTelemetry = this.resolveFinalizedPriorTelemetry(dispatchId, prior, candidateIdentity);
    const estTokens = estimate?.estimatedTokens ?? 0;
    const actualTokens = priorTelemetry?.actualTokens ?? null;
    const estimateRelativeError = actualTokens !== null && actualTokens > 0
      ? (estTokens - actualTokens) / actualTokens
      : (priorTelemetry?.estimateRelativeError ?? null);
    const effBanner = requestBanner(req, { dispatchId, taskId: req.taskId, engine: target.engine, action, sessionId: target.sessionId });
    const record: DispatchRecord = Object.freeze({
      dispatchId, taskId: req.taskId, createdAt, snapshotDigest, candidates: Object.freeze(candidates.map(snapshotCandidate)),
      requestedSessionId: req.targetSessionId ?? null, requestedEngine: req.engine ?? null,
      selectedSessionId: target.sessionId, computerId, engine: target.engine, action, admission: effAdmission, status: effStatus, reasonCode: effReasonInput.code, ...(effReasonInput.code === "target_unavailable" && { unavailableCause: effReasonInput.cause }), reason: effReason,
      estimatedTokens: estTokens, estimate, actualTokens, actualBillingTokens: priorTelemetry?.actualBillingTokens ?? null,
      estimateRelativeError, shadowAdvice, outcome: priorTelemetry?.outcome ?? null, provenanceBanner: effBanner,
      ...(ctx.preferenceTrace !== undefined ? { preferenceTrace: ctx.preferenceTrace } : {}),
    });
    this.commit({
      ...(this.accountScope === undefined ? { accountScopeUnscoped: true as const } : { accountScope: this.accountScope }),
      record,
      ...(effToQueueItem ? { enqueue: effToQueueItem(record) } : {}),
      ...(effHold ? { hold: effHold } : {}),
      ...(effConfirmedSession ? { confirmedSession: effConfirmedSession } : {}),
      ...(preCommitConflictMeta ? { preCommitConflict: preCommitConflictMeta } : {}),
    }, commitAt);
    this.syncFromLedger();
    const latestRecord = this.records.get(dispatchId) ?? record;
    const ownAppliedRecord = this.ownCommittedRecord.get(record);
    const isOwnConfirmedTelemetryUpdate = Boolean(
      ownAppliedRecord
      && ownAppliedRecord.status === "dispatched"
      && latestRecord.status === "dispatched"
      && latestRecord.taskId === ownAppliedRecord.taskId
      && (latestRecord.selectedSessionId ?? "") === (ownAppliedRecord.selectedSessionId ?? "")
      && sameRecordOrigin(extractRecordOrigin(ownAppliedRecord), extractRecordOrigin(latestRecord)),
    );
    const matchesOwnPostCommitRecord = latestRecord === record
      || isOwnConfirmedTelemetryUpdate
      || (
        this.matchesDirectAttemptIdentity(ctx, target, computerId, estimate, latestRecord)
        && (latestRecord.status === effStatus || latestRecord.status === "dispatched")
      );
    const liveOwnQueuedItem = (effStatus === "queued" || latestRecord.status === "queued" || effAdmission === "enqueue" || latestRecord.admission === "enqueue")
      ? this.findAccessibleOwnQueuedItem(ctx, target, computerId, estimate, record)
      : undefined;
    if (!matchesOwnPostCommitRecord) {
      if (effAdmission === "enqueue" && liveOwnQueuedItem) {
        const qSess = liveOwnQueuedItem.record.selectedSessionId
          ? (
            liveOwnQueuedItem.record.selectedSessionId === target.sessionId
              ? selectedSession
              : (this.snapshots.get(liveOwnQueuedItem.record.selectedSessionId) ?? selectedSession)
          )
          : selectedSession;
        return {
          status: liveOwnQueuedItem.record.status,
          admission: liveOwnQueuedItem.record.admission,
          selectedSession: qSess,
          engine: liveOwnQueuedItem.record.engine,
          action: liveOwnQueuedItem.record.action,
          candidates,
          decoratedPrompt: liveOwnQueuedItem.decoratedPrompt,
          reason: liveOwnQueuedItem.record.reason,
          record: liveOwnQueuedItem.record,
        };
      }
      return buildIsolatedDirectDecision(record);
    }
    if ((latestRecord.status === "queued" || latestRecord.admission === "enqueue") && !liveOwnQueuedItem) {
      return buildIsolatedDirectDecision(record);
    }
    if (latestRecord !== record && !isOwnConfirmedTelemetryUpdate && latestRecord.status === "dispatched") {
      if (isOwnDirectWinner(latestRecord)) {
        commitDirectConflictSideEffects(latestRecord, this.resolveCommitTimestamp());
        const afterBackfill = this.currentRecord(dispatchId) ?? latestRecord;
        if (isOwnDirectWinner(afterBackfill)) {
          return this.confirmedDecisionFromRecord(ctx, afterBackfill);
        }
        return buildIsolatedDirectDecision(record);
      }
      // Re-entrant foreign dispatched record won during commit(): preserve ledger winner & ensure verified hold/claim while isolating return decision.
      return buildIsolatedDirectDecision(record);
    }
    const finalAdmission = latestRecord === record ? effAdmission : latestRecord.admission;
    const finalReason = latestRecord === record ? effReason : latestRecord.reason;
    const finalBanner = latestRecord.provenanceBanner || effBanner;
    const finalPrompt = latestRecord === record ? decoratedPrompt : `${finalBanner}\n\n${req.prompt}`;
    return { status: latestRecord.status, admission: finalAdmission, selectedSession, engine: latestRecord.engine, action: latestRecord.action, candidates, decoratedPrompt: finalPrompt, reason: finalReason, record: latestRecord };
  }

  private matchesAttemptIdentity(
    candidate: Partial<DispatchRecord>,
    baseline: Partial<DispatchRecord>,
    sessionId: string,
    locked?: {
      computerId?: string | null;
      engine?: SchedulerEngineId;
      promptTokens?: number;
      expectedOutputTokens?: number;
      clockDirection?: "forward" | "prior";
    },
  ): boolean {
    if (candidate.taskId !== baseline.taskId || (candidate.selectedSessionId ?? "") !== sessionId) return false;
    if (locked?.engine !== undefined && candidate.engine !== undefined && candidate.engine !== locked.engine) return false;
    const expectedComputerId = locked && "computerId" in locked ? locked.computerId : baseline.computerId;
    if (expectedComputerId !== undefined && (candidate.computerId ?? null) !== (expectedComputerId ?? null)) return false;
    const expectedPromptTokens = locked?.promptTokens ?? baseline.estimate?.promptTokens;
    if (expectedPromptTokens !== undefined && candidate.estimate?.promptTokens !== expectedPromptTokens) return false;
    const expectedOutTokens = locked?.expectedOutputTokens ?? baseline.estimate?.expectedOutputTokens;
    if (expectedOutTokens !== undefined && candidate.estimate?.expectedOutputTokens !== expectedOutTokens) return false;
    const baseOrigin = extractRecordOrigin(baseline);
    const candOrigin = extractRecordOrigin(candidate);
    return locked?.clockDirection === "forward"
      ? canPreserveDirectAttemptTelemetry(baseOrigin, candOrigin, sessionId, sessionId)
      : canPreserveDirectAttemptTelemetry(candOrigin, baseOrigin, sessionId, sessionId);
  }

  private findMatchingIdentityTelemetryRecord(
    dispatchId: string,
    taskId: string,
    sessionId: string,
    predicate: (candidate: Partial<DispatchRecord>) => boolean,
  ): DispatchRecord | undefined {
    const prefix = JSON.stringify([dispatchId, taskId, sessionId]).slice(0, -1) + ",";
    let best: IdentityTelemetryState | undefined;
    for (const [key, state] of this.telemetryByIdentityKey) {
      if (!key.startsWith(prefix)) continue;
      if (!predicate(state.record)) continue;
      if (!best || state.seq >= best.seq) {
        best = state;
      }
    }
    return best?.record;
  }

  private resolveFinalizedPriorTelemetry(
    dispatchId: string,
    prior: DispatchRecord | undefined,
    incoming: Partial<DispatchRecord>,
  ): Partial<DispatchRecord> | undefined {
    const sessId = incoming.selectedSessionId ?? "";
    const incomingOrigin = extractRecordOrigin(incoming);
    const linked = this.findLinkedSettlementOrigins(incoming);
    const matchesAttempt = (candidate: Partial<DispatchRecord>): boolean => {
      if (this.matchesAttemptIdentity(candidate, incoming, sessId, { clockDirection: "prior" })) {
        return true;
      }
      if (candidate.taskId !== incoming.taskId || (candidate.selectedSessionId ?? "") !== sessId) return false;
      return linked.some(
        link => (!link.sessionId || link.sessionId === sessId)
          && recordOriginMatches(link.toOrigin, candidate, false)
          && (sameRecordOrigin(link.fromOrigin, incomingOrigin) || canPreserveDirectAttemptTelemetry(link.fromOrigin, incomingOrigin, sessId, sessId)),
      );
    };
    if (prior && matchesAttempt(prior)) {
      return prior;
    }
    const exactKey = recordIdentityKey(dispatchId, incoming.taskId ?? "", sessId, incomingOrigin);
    const exactState = this.telemetryByIdentityKey.get(exactKey);
    if (exactState) return exactState.record;
    return this.findMatchingIdentityTelemetryRecord(dispatchId, incoming.taskId ?? "", sessId, matchesAttempt);
  }

  private resolveCommitTimestamp(): number {
    const rawCommitAt = this.now();
    return Number.isFinite(rawCommitAt) ? rawCommitAt : Date.now();
  }

  private hasUnresolvedDeliveryConflict(dispatchId: string, taskId: string, sessId?: string): boolean {
    const tracker = ENGINE_LEGACY_TRACKERS.get(this);
    const sKey = legacyScopedTaskKey(this.accountScope, dispatchId, taskId);
    const sqKey = sessId ? legacyScopedQueueKey(this.accountScope, dispatchId, taskId, sessId) : "";
    const meta = tracker?.sKeyMeta.get(sKey);
    return Boolean(
      tracker?.ambiguousMultiAccountQueueKeys.has(sKey)
      || (sqKey && tracker?.ambiguousMultiAccountQueueSessionKeys.has(sqKey))
      || (sqKey && this.quarantinedLegacyQueueKeys.has(sqKey))
      || meta?.quarantineOnQueueFallback
      || (sessId && meta?.quarantineOnQueueFallbackSessions?.has(sessId)),
    );
  }

  private confirmedDecisionFromRecord(ctx: DecisionContext, record: DispatchRecord): DispatchDecision {
    const selectedSession = record.selectedSessionId ? (this.snapshots.get(record.selectedSessionId) ?? null) : null;
    const banner = record.provenanceBanner || formatProvenanceBanner({
      dispatchId: record.dispatchId,
      taskId: record.taskId,
      engine: record.engine,
      action: record.action,
      sessionId: record.selectedSessionId,
    });
    return {
      status: record.status,
      admission: record.admission,
      selectedSession,
      engine: record.engine,
      action: record.action,
      candidates: ctx.candidates,
      decoratedPrompt: `${banner}\n\n${ctx.req.prompt}`,
      reason: record.reason,
      record,
    };
  }

  private sessionQueueEntries(meta: ScopedLifecycleMeta, sessId: string): {
    canonEntries: Array<{ sessionId: string; rawOrigin: RecordOriginIdentity; canonicalOrigin: RecordOriginIdentity }>;
    extraSessionOrigins: Array<{ sessionId: string; origin: RecordOriginIdentity }>;
    primaryCanonIdx: number;
    primaryExtraIdx: number;
  } {
    const canonEntries = (meta.queuedCanonicalOrigins ?? []).filter(qc => qc.sessionId === sessId);
    const extraSessionOrigins = (meta.queueOriginSessions ?? []).filter(e =>
      e.sessionId === sessId
      && !canonEntries.some(qc =>
        sameRecordOrigin(qc.rawOrigin, e.origin) || sameRecordOrigin(qc.canonicalOrigin, e.origin),
      ),
    );
    let primaryCanonIdx = -1;
    let primaryExtraIdx = -1;
    if (meta.origin) {
      primaryCanonIdx = canonEntries.findIndex(qc => sameRecordOrigin(qc.canonicalOrigin, meta.origin!));
      if (primaryCanonIdx < 0) {
        primaryCanonIdx = canonEntries.findIndex(qc => sameRecordOrigin(qc.rawOrigin, meta.origin!));
      }
      if (primaryCanonIdx < 0) {
        primaryExtraIdx = extraSessionOrigins.findIndex(e => sameRecordOrigin(e.origin, meta.origin!));
      }
    }
    if (primaryCanonIdx < 0 && primaryExtraIdx < 0) {
      if (canonEntries.length > 0) primaryCanonIdx = 0;
      else if (extraSessionOrigins.length > 0) primaryExtraIdx = 0;
    }
    return { canonEntries, extraSessionOrigins, primaryCanonIdx, primaryExtraIdx };
  }

  private getSessionPrimaryQueueOrigin(meta: ScopedLifecycleMeta, sessId: string): RecordOriginIdentity | undefined {
    const { canonEntries, extraSessionOrigins, primaryCanonIdx, primaryExtraIdx } = this.sessionQueueEntries(meta, sessId);
    if (primaryCanonIdx >= 0) return canonEntries[primaryCanonIdx]?.canonicalOrigin;
    if (primaryExtraIdx >= 0) return extraSessionOrigins[primaryExtraIdx]?.origin;
    return undefined;
  }

  private matchSessionQueueOrigins(
    meta: ScopedLifecycleMeta,
    sessId: string,
    record: Partial<DispatchRecord> | undefined,
    allowClockAdvance: boolean,
    mode: "canonical_only" | "raw_only",
  ): { matchedPrimary: boolean; matchedAlternate: boolean } {
    const { canonEntries, extraSessionOrigins, primaryCanonIdx, primaryExtraIdx } = this.sessionQueueEntries(meta, sessId);
    let matchedPrimary = false;
    let matchedAlternate = false;

    for (let i = 0; i < canonEntries.length; i++) {
      const qc = canonEntries[i]!;
      const isPrimary = i === primaryCanonIdx;
      const clockAdvance = isPrimary && allowClockAdvance;
      const hit = mode === "canonical_only"
        ? recordOriginMatches(qc.canonicalOrigin, record, clockAdvance)
        : (!sameRecordOrigin(qc.rawOrigin, qc.canonicalOrigin) && recordOriginMatches(qc.rawOrigin, record, clockAdvance));
      if (hit) {
        if (isPrimary) matchedPrimary = true;
        else matchedAlternate = true;
      }
    }

    if (mode === "canonical_only") {
      for (let i = 0; i < extraSessionOrigins.length; i++) {
        const extra = extraSessionOrigins[i]!;
        const isPrimary = i === primaryExtraIdx;
        const clockAdvance = isPrimary && allowClockAdvance;
        if (recordOriginMatches(extra.origin, record, clockAdvance)) {
          if (isPrimary) matchedPrimary = true;
          else matchedAlternate = true;
        }
      }
    }

    return { matchedPrimary, matchedAlternate };
  }

  private ensureScopedMeta(
    tKey: string,
    sKey: string,
    scope: string | null | undefined,
    did: string,
    taskId: string,
  ): ScopedLifecycleMeta {
    const tracker = getLegacyTracker(this);
    let set = tracker.taskScopeEntries.get(tKey);
    if (!set) {
      set = new Set();
      tracker.taskScopeEntries.set(tKey, set);
    }
    set.add(sKey);
    if (did) {
      let didSet = tracker.dispatchScopeEntries.get(did);
      if (!didSet) {
        didSet = new Set();
        tracker.dispatchScopeEntries.set(did, didSet);
      }
      didSet.add(sKey);
    }
    let meta = tracker.sKeyMeta.get(sKey);
    if (!meta) {
      meta = {
        scope, did, taskId, everQueued: false, inFlightDirect: false, directSettled: false,
        confirmedDispatched: false, quarantineOnQueueFallback: false, alternateOrigins: [],
        rejectedSessionOrigins: [], ambiguousOrigins: [], ambiguousSessionOrigins: [], originStates: [],
      };
      tracker.sKeyMeta.set(sKey, meta);
    }
    return meta;
  }

  private isTaskQueueActive(sKey: string, tracker: EngineLegacyTracker): boolean {
    return (this.legacyActiveQueueKeys.has(sKey) || tracker.modernActiveQueueKeys.has(sKey))
      && !this.legacySettledDispatchedKeys.has(sKey);
  }

  private hasDistinctOtherSessions(meta: ScopedLifecycleMeta | undefined, sKey: string, sessId: string): boolean {
    if (!sessId) return false;
    const queued = this.legacyQueueSessionsByTaskKey.get(sKey);
    if (queued && [...queued].some(s => s !== sessId)) return true;
    if (meta?.settledSessionOrigins?.some(se => se.sessionId !== sessId)) return true;
    if (meta?.settledRecord?.selectedSessionId && meta.settledRecord.selectedSessionId !== sessId) return true;
    return false;
  }

  private isSessionAttemptConfirmedDispatched(
    meta: ScopedLifecycleMeta | undefined,
    sKey: string,
    sessId: string,
  ): boolean {
    if (!meta || (!meta.confirmedDispatched && !this.legacySettledDispatchedKeys.has(sKey))) return false;
    if (!sessId) return true;
    const sqKey = legacyScopedQueueKey(meta.scope, meta.did, meta.taskId, sessId);
    if (this.legacySettledQueueKeys.has(sqKey)) {
      return Boolean(
        meta.settledSessionOrigins?.some(se => se.sessionId === sessId && se.status === "dispatched")
        || (!meta.settledSessionOrigins?.length && meta.settledRecord?.selectedSessionId === sessId && isDispatchedRecord(meta.settledRecord)),
      );
    }
    if (this.legacyQueueOwners.has(sqKey)) {
      return Boolean(meta.settledSessionOrigins?.some(se => se.sessionId === sessId && se.status === "dispatched"));
    }
    if (meta.settledSessionOrigins?.some(se => se.sessionId === sessId && se.status === "dispatched")) {
      return true;
    }
    if (meta.settledRecord?.selectedSessionId && meta.settledRecord.selectedSessionId !== sessId) {
      return false;
    }
    return meta.confirmedDispatched;
  }

  private isSessionQueueActive(
    sKey: string,
    sessId: string,
    tracker: EngineLegacyTracker,
    meta?: ScopedLifecycleMeta,
  ): boolean {
    if (!sessId) return this.isTaskQueueActive(sKey, tracker);
    const resolvedMeta = meta ?? tracker.sKeyMeta.get(sKey);
    const sqKey = resolvedMeta ? legacyScopedQueueKey(resolvedMeta.scope, resolvedMeta.did, resolvedMeta.taskId, sessId) : "";
    if (!sqKey) return this.isTaskQueueActive(sKey, tracker);
    const active = this.legacyActiveQueueSessionKeys.has(sqKey) || tracker.modernActiveQueueSessionKeys.has(sqKey);
    if (!active) return false;
    return !this.isScopedQueueSessionSettled(
      resolvedMeta,
      sKey,
      sqKey,
      sessId,
      resolvedMeta?.scope,
      resolvedMeta?.did ?? "",
      resolvedMeta?.taskId ?? "",
    );
  }

  private markQueueSessionInactive(sKey: string, sqKey: string, tracker: EngineLegacyTracker): void {
    if (sqKey) {
      this.legacyActiveQueueSessionKeys.delete(sqKey);
      tracker.modernActiveQueueSessionKeys.delete(sqKey);
    }
    const meta = tracker.sKeyMeta.get(sKey);
    const sessions = this.legacyQueueSessionsByTaskKey.get(sKey);
    const hasRemainingActive = Boolean(
      sessions
      && meta
      && [...sessions].some(sess => {
        const otherSqKey = legacyScopedQueueKey(meta.scope, meta.did, meta.taskId, sess);
        return this.legacyActiveQueueSessionKeys.has(otherSqKey)
          || tracker.modernActiveQueueSessionKeys.has(otherSqKey);
      }),
    );
    if (!hasRemainingActive) {
      this.legacyActiveQueueKeys.delete(sKey);
      tracker.modernActiveQueueKeys.delete(sKey);
    }
  }

  private markQuarantineOnQueueFallback(meta: ScopedLifecycleMeta, sessId?: string): void {
    if (sessId) {
      meta.quarantineOnQueueFallbackSessions ??= new Set();
      meta.quarantineOnQueueFallbackSessions.add(sessId);
    } else {
      meta.quarantineOnQueueFallback = true;
    }
  }

  private matchingActiveUnattributedKeys(
    tracker: EngineLegacyTracker,
    allKeys: readonly string[],
    did: string,
    taskId: string,
    sessId: string,
    record: Partial<DispatchRecord> | undefined,
    conflictOrigin: RecordOriginIdentity,
    allowSessionMatchOnUnattributed = false,
  ): string[] {
    const out: string[] = [];
    for (const sKey of allKeys) {
      const meta = tracker.sKeyMeta.get(sKey);
      if (!meta) continue;
      const sqKey = legacyScopedQueueKey(meta.scope, did, taskId, sessId);
      const owner = this.legacyTaskOwners.get(sKey);
      const matchesSession = !sessId
        || this.legacyQueueOwners.has(sqKey)
        || owner?.sessionId === sessId
        || meta.rejectedSessionOrigins.some(rej => rej.sessionId === sessId);
      const matchesOrigin = (allowSessionMatchOnUnattributed && sessId !== "" && matchesSession)
        || !meta.origin
        || recordOriginMatches(meta.origin, record)
        || meta.alternateOrigins.some(alt => recordOriginMatches(alt, record))
        || meta.rejectedSessionOrigins.some(rej =>
          (!sessId || rej.sessionId === sessId)
          && (
            recordOriginMatches(rej.canonicalOrigin ?? rej.origin, record)
            || (!isDispatchedRecord(record) && rej.canonicalOrigin !== undefined && recordOriginMatches(rej.origin, record))
          ),
        );
      if (!matchesSession || !matchesOrigin) continue;
      const sessConfirmed = this.isSessionAttemptConfirmedDispatched(meta, sKey, sessId);
      if (!sessConfirmed && meta.originStates.some(e => e.state === "in_progress")) {
        this.markQuarantineOnQueueFallback(meta, sessId || undefined);
      }
      if (this.isSessionQueueActive(sKey, sessId, tracker, meta) && !hasOtherClearInProgressOrigin(meta, conflictOrigin, sessId || undefined) && !sessConfirmed) {
        out.push(sKey);
      }
    }
    return out;
  }

  private isolateScopedKeys(
    sKeys: readonly string[],
    tracker: EngineLegacyTracker,
    markMultiAccountQueue = false,
    targetSessionId?: string,
  ): string[] {
    for (const sKey of sKeys) {
      const meta = tracker.sKeyMeta.get(sKey);
      const sqKey = targetSessionId && meta
        ? legacyScopedQueueKey(meta.scope, meta.did, meta.taskId, targetSessionId)
        : "";
      const isolateSessionOnly = Boolean(sqKey);
      if (sqKey) {
        this.markQueueSessionInactive(sKey, sqKey, tracker);
        if (markMultiAccountQueue) {
          tracker.ambiguousMultiAccountQueueSessionKeys.add(sqKey);
        } else {
          this.quarantinedLegacyQueueKeys.add(sqKey);
        }
      }
      if (!isolateSessionOnly) {
        if (!markMultiAccountQueue) {
          this.ambiguousLegacyTaskKeys.add(sKey);
        }
        this.legacyActiveQueueKeys.delete(sKey);
        if (markMultiAccountQueue) {
          tracker.modernActiveQueueKeys.delete(sKey);
          tracker.ambiguousMultiAccountQueueKeys.add(sKey);
        }
      }
    }
    return [...sKeys];
  }

  private buildSessionAwareQuarantineRes(
    quarantinedKeys: readonly string[],
    tracker: EngineLegacyTracker,
    did: string,
    taskId: string,
    sessId: string,
    defaultQuarantineByDispatchSession: LegacyCommitClassification["quarantineByDispatchSession"],
    extraCrossTargets: readonly CrossTaskQuarantineTarget[] = [],
  ): {
    quarantineScopedTaskKey: string | null;
    quarantineByDispatchSession: LegacyCommitClassification["quarantineByDispatchSession"];
    extraScopedTaskKeys: string[];
    extraCrossTargets: CrossTaskQuarantineTarget[];
  } {
    const taskLevelKeys: string[] = [];
    const sessionCrossTargets: CrossTaskQuarantineTarget[] = [...extraCrossTargets];
    for (const sKey of quarantinedKeys) {
      const meta = tracker.sKeyMeta.get(sKey);
      const sqKey = sessId && meta ? legacyScopedQueueKey(meta.scope, did, taskId, sessId) : "";
      const isolateSessionOnly = Boolean(sqKey);
      if (isolateSessionOnly) {
        sessionCrossTargets.push({
          dispatchId: did,
          taskId,
          sessionId: sessId,
          scopedTaskKey: sKey,
          scopedQueueKey: sqKey,
          sessionScopedOnly: true,
        });
      } else {
        taskLevelKeys.push(sKey);
      }
    }
    let primaryByDispatchSession = defaultQuarantineByDispatchSession;
    let remainingCrossTargets = sessionCrossTargets;
    if (!primaryByDispatchSession && remainingCrossTargets.length > 0) {
      primaryByDispatchSession = remainingCrossTargets[0]!;
      remainingCrossTargets = remainingCrossTargets.slice(1);
    }
    return {
      quarantineScopedTaskKey: taskLevelKeys[0] ?? null,
      quarantineByDispatchSession: primaryByDispatchSession,
      extraScopedTaskKeys: taskLevelKeys.slice(1),
      extraCrossTargets: remainingCrossTargets,
    };
  }

  private findLegacyQueueKeysForDispatchSession(
    tracker: EngineLegacyTracker,
    did: string,
    sessId: string,
    excludeTaskId?: string,
  ): string[] {
    if (!did || !sessId) return [];
    const entries = tracker.dispatchScopeEntries.get(did);
    if (!entries || entries.size === 0) return [];
    const out: string[] = [];
    for (const otherKey of entries) {
      const otherMeta = tracker.sKeyMeta.get(otherKey);
      if (!otherMeta) continue;
      if (excludeTaskId !== undefined && otherMeta.taskId === excludeTaskId) continue;
      if (this.isSessionAttemptConfirmedDispatched(otherMeta, otherKey, sessId)) continue;
      const otherOwner = this.legacyTaskOwners.get(otherKey);
      const otherSqKey = legacyScopedQueueKey(otherMeta.scope, did, otherMeta.taskId, sessId);
      if (tracker.modernActiveQueueSessionKeys.has(otherSqKey)) continue;
      if (!this.legacyActiveQueueSessionKeys.has(otherSqKey) && !tracker.legacyEverQueuedKeys.has(otherKey)) continue;
      if (this.legacyQueueOwners.has(otherSqKey) || otherOwner?.sessionId === sessId) {
        out.push(otherKey);
      }
    }
    return out;
  }

  private isolateMismatchedCrossTaskDequeue(
    tracker: EngineLegacyTracker,
    did: string,
    taskId: string,
    sessId: string,
    record: Partial<DispatchRecord> | undefined,
    otherLegacyKeys: readonly string[],
  ): CrossTaskQuarantineTarget[] {
    const conflictOrigin = extractRecordOrigin(record);
    const tKey = legacyTaskKey(did, taskId);
    appendAmbiguousOrigin(tracker, tKey, conflictOrigin, sessId, tracker.mismatchedDequeueEntries);
    const targets: CrossTaskQuarantineTarget[] = [];
    for (const otherKey of otherLegacyKeys) {
      const otherMeta = tracker.sKeyMeta.get(otherKey);
      if (!otherMeta) continue;
      const otherSqKey = legacyScopedQueueKey(otherMeta.scope, did, otherMeta.taskId, sessId);
      const sessionScopedOnly = this.hasDistinctOtherSessions(otherMeta, otherKey, sessId)
        || this.legacySettledDispatchedKeys.has(otherKey)
        || otherMeta.confirmedDispatched;
      this.markQueueSessionInactive(otherKey, otherSqKey, tracker);
      if (sessionScopedOnly) {
        this.quarantinedLegacyQueueKeys.add(otherSqKey);
      } else {
        this.ambiguousLegacyTaskKeys.add(otherKey);
        this.quarantinedLegacyScopedKeys.add(otherKey);
        this.legacyActiveQueueKeys.delete(otherKey);
      }
      if (!this.isSessionAttemptConfirmedDispatched(otherMeta, otherKey, sessId) && otherMeta.originStates.some(e => e.state === "in_progress")) {
        // Block pre-dequeued external delivery and modern queue fallback re-enqueue for conflicting legacy items.
        this.markQuarantineOnQueueFallback(otherMeta, sessId || undefined);
      }
      const otherTKey = legacyTaskKey(did, otherMeta.taskId);
      if (otherMeta.origin) {
        appendAmbiguousOrigin(tracker, otherTKey, otherMeta.origin, sessId, tracker.mismatchedDequeueEntries);
      }
      for (const alt of otherMeta.alternateOrigins) {
        appendAmbiguousOrigin(tracker, otherTKey, alt, sessId, tracker.mismatchedDequeueEntries);
      }
      appendAmbiguousOrigin(tracker, otherTKey, conflictOrigin, sessId, tracker.mismatchedDequeueEntries);
      targets.push({
        dispatchId: did,
        taskId: otherMeta.taskId,
        sessionId: sessId,
        scopedTaskKey: otherKey,
        ...(sessionScopedOnly ? { scopedQueueKey: otherSqKey, sessionScopedOnly: true } : {}),
      });
    }
    return targets;
  }

  private ledgerPositionAndSeq(raw: Partial<Commit>): { pos: number; seq: number | undefined } {
    const allEntries = this.ledger?.all();
    const pos = allEntries
      ? allEntries.findIndex(e => e === (raw as unknown) || (raw.record !== undefined && (e as { record?: unknown }).record === raw.record))
      : -1;
    const matchedEv = pos >= 0 && allEntries ? (allEntries[pos] as { seq?: unknown } | undefined) : undefined;
    const rawSeqVal = (raw as { seq?: unknown }).seq ?? matchedEv?.seq;
    const seq = typeof rawSeqVal === "number" && Number.isFinite(rawSeqVal) ? rawSeqVal : undefined;
    return { pos, seq };
  }

  private syncModernCommitLifecycle(
    raw: Partial<Commit>,
    commitScope: string | null | undefined,
  ): {
    revokedInferredEntries?: readonly RevokedInferredRecordEntry[];
    revokedInferredTelemetryList?: readonly Partial<DispatchRecord>[];
    revokedBillingBaselines?: readonly Partial<DispatchRecord>[];
    preserveSettledRecord?: boolean;
    mergeTelemetryIntoExisting?: boolean;
    mergeNullTelemetryOnSettled?: boolean;
    filterSupersededOnSettled?: boolean;
    preservePriorTelemetryOnSettlement?: boolean;
    settlementOriginOverride?: RecordOriginIdentity;
    isLegacyPureTelemetry?: boolean;
  } | undefined {
    const did = typeof raw.record?.dispatchId === "string" ? raw.record.dispatchId : "";
    if (!did) return undefined;
    const taskId = typeof raw.record?.taskId === "string" ? raw.record.taskId : "";
    const tKey = legacyTaskKey(did, taskId);
    const sKey = legacyScopedTaskKey(commitScope, did, taskId);
    if (this.ambiguousLegacyTaskKeys.has(sKey)) return undefined;
    const tracker = getLegacyTracker(this);
    const meta = this.ensureScopedMeta(tKey, sKey, commitScope, did, taskId);
    const { pos: rawIdx, seq: rawSeq } = this.ledgerPositionAndSeq(raw);
    const isUnheldNonLifecycle = !raw.enqueue && !raw.dequeue && !raw.hold && !raw.confirmedSession && !raw.preCommitConflict;
    const matchedRevokedEntries = isUnheldNonLifecycle && meta.revokedInferredRecords
      ? meta.revokedInferredRecords
          .filter(r => recordOriginMatches(r.origin, raw.record, false) && isPureTelemetryCommit(r.record, raw.record))
      : [];
    if (matchedRevokedEntries.length > 0) {
      const matchedRevokedList = matchedRevokedEntries.map(r => r.record);
      if (!raw.telemetryOnly) {
        return { revokedInferredEntries: matchedRevokedEntries, revokedInferredTelemetryList: matchedRevokedList };
      }
      return { revokedInferredEntries: matchedRevokedEntries, revokedBillingBaselines: matchedRevokedList };
    }
    const isInferredEcho = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && meta.inferredSettledRecord
      && isPureTelemetryCommit(meta.inferredSettledRecord, raw.record),
    );
    const isExplicitSettledTelemetry = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && meta.confirmedDispatched
      && !meta.inferredSettledRecord
      && meta.settledRecord
      && isPureTelemetryCommit(meta.settledRecord, raw.record),
    );
    const isTelemetryOnLegacy = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && !meta.isModernPartition
      && meta.confirmedDispatched
      && !meta.inferredSettledRecord,
    );
    const isTelemetryOnLegacyQueued = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && !meta.isModernPartition
      && meta.everQueued
      && !meta.confirmedDispatched
      && raw.record?.status === "queued"
      && raw.record?.admission === "enqueue"
      && (!meta.origin || recordOriginMatches(meta.origin, raw.record, false))
      && (!meta.queuedRecord || isPureTelemetryCommit(meta.queuedRecord, raw.record)),
    );
    const preDeqSessId = typeof raw.record?.selectedSessionId === "string"
      ? raw.record.selectedSessionId
      : (this.legacyTaskOwners.get(sKey)?.sessionId ?? "");
    const preDeqSqKey = preDeqSessId ? legacyScopedQueueKey(commitScope, did, taskId, preDeqSessId) : "";
    const isSettledLegacyPreDequeuedTelemetry = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && meta.everQueued
      && (this.legacySettledDispatchedKeys.has(sKey) || meta.confirmedDispatched)
      && preDeqSqKey !== ""
      && this.legacyDequeuedQueueKeys.has(preDeqSqKey)
      && !isDispatchedRecord(raw.record)
      && !isTerminalLegacyRecord(raw.record)
      && raw.record?.status === "delivery_uncertain"
      && raw.record?.admission === "none"
      && (!meta.origin || recordOriginMatches(meta.origin, raw.record, false))
      && (!meta.preDequeuedRecord || isPureTelemetryCommit(meta.preDequeuedRecord, raw.record)),
    );
    if (isSettledLegacyPreDequeuedTelemetry) {
      return { preserveSettledRecord: true, mergeNullTelemetryOnSettled: true, isLegacyPureTelemetry: true };
    }
    const rawSessForHist = typeof raw.record?.selectedSessionId === "string" ? raw.record.selectedSessionId : "";
    const matchesHistoricalSnapshot = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && meta.historicalSnapshots?.some(
        snap => (!snap.sessionId || !rawSessForHist || snap.sessionId === rawSessForHist)
          && recordOriginMatches(snap.origin, raw.record, false)
          && isPureTelemetryCommit(snap.record, raw.record),
      ),
    );
    if (matchesHistoricalSnapshot) {
      const alreadySettled = this.legacySettledDispatchedKeys.has(sKey) || meta.confirmedDispatched;
      const incomingNonTerminal = !isDispatchedRecord(raw.record) && !isTerminalLegacyRecord(raw.record);
      const settledHistOrigin = findSettledSessionOriginForCommit(meta, rawSessForHist, raw.record);
      const histRawOrigin = extractRecordOrigin(raw.record);
      const histOwnerSess = this.legacyTaskOwners.get(sKey)?.sessionId;
      const histNeedOverride = Boolean(
        alreadySettled
        && settledHistOrigin
        && !sameRecordOrigin(settledHistOrigin, histRawOrigin)
        && (
          canPreserveDirectAttemptTelemetry(settledHistOrigin, histRawOrigin, rawSessForHist, histOwnerSess)
          || isKnownSessionAttemptOriginAlias(meta, rawSessForHist, raw.record, settledHistOrigin)
        ),
      );
      if (histNeedOverride && settledHistOrigin) {
        appendRepeatedSettledOriginLink(meta, histRawOrigin, settledHistOrigin, rawSessForHist);
      }
      return {
        isLegacyPureTelemetry: true,
        mergeTelemetryIntoExisting: true,
        ...(histNeedOverride ? { settlementOriginOverride: settledHistOrigin } : {}),
        ...(alreadySettled
          ? incomingNonTerminal
            ? (raw.record?.status === "queued"
                ? { filterSupersededOnSettled: true }
                : { preserveSettledRecord: true, mergeNullTelemetryOnSettled: true })
            : (meta.confirmedDispatched && !isDispatchedRecord(raw.record)
                ? { preserveSettledRecord: true }
                : { filterSupersededOnSettled: true })
          : raw.record?.status === "queued" && preDeqSqKey !== "" && this.legacyDequeuedQueueKeys.has(preDeqSqKey)
            ? { preserveSettledRecord: true, mergeNullTelemetryOnSettled: true }
            : {}),
      };
    }
    if (
      !raw.enqueue
      && !raw.dequeue
      && raw.record?.status === "queued"
      && meta.everQueued
      && (
        (preDeqSqKey !== "" && this.legacyDequeuedQueueKeys.has(preDeqSqKey))
        || meta.confirmedDispatched
        || this.legacySettledDispatchedKeys.has(sKey)
        || !tracker.modernActiveQueueKeys.has(sKey)
      )
    ) {
      return { preserveSettledRecord: true, mergeNullTelemetryOnSettled: true, isLegacyPureTelemetry: true };
    }
    if (isExplicitSettledTelemetry) {
      const settledOrigin = findSettledSessionOriginForCommit(meta, rawSessForHist, raw.record);
      const explicitRawOrigin = extractRecordOrigin(raw.record);
      const explicitOwnerSess = this.legacyTaskOwners.get(sKey)?.sessionId;
      if (
        settledOrigin
        && (
          canPreserveDirectAttemptTelemetry(settledOrigin, explicitRawOrigin, rawSessForHist, explicitOwnerSess)
          || isKnownSessionAttemptOriginAlias(meta, rawSessForHist, raw.record, settledOrigin)
        )
      ) {
        appendHistoricalSnapshot(meta, rawSessForHist, raw.record);
        appendRepeatedSettledOriginLink(meta, explicitRawOrigin, settledOrigin, rawSessForHist);
        return {
          isLegacyPureTelemetry: true,
          mergeTelemetryIntoExisting: true,
          filterSupersededOnSettled: true,
          ...(!sameRecordOrigin(settledOrigin, explicitRawOrigin) ? { settlementOriginOverride: settledOrigin } : {}),
        };
      }
    }
    const isPreDeqInProgress = Boolean(
      !this.legacySettledDispatchedKeys.has(sKey)
      && meta.originStates.some(e => e.state === "in_progress" && recordOriginMatches(e.origin, raw.record, false)),
    );
    const isTelemetryOnLegacyPreDequeued = Boolean(
      !raw.telemetryOnly
      && isUnheldNonLifecycle
      && !meta.isModernPartition
      && meta.everQueued
      && !meta.confirmedDispatched
      && isPreDeqInProgress
      && preDeqSqKey !== ""
      && this.legacyDequeuedQueueKeys.has(preDeqSqKey)
      && !isDispatchedRecord(raw.record)
      && !isTerminalLegacyRecord(raw.record)
      && (!meta.origin || recordOriginMatches(meta.origin, raw.record, false))
      && (!meta.preDequeuedRecord || isPureTelemetryCommit(meta.preDequeuedRecord, raw.record)),
    );
    if (isInferredEcho) {
      const inferredSettledOrigin = findSettledSessionOriginForCommit(meta, rawSessForHist, raw.record);
      const echoRawOrigin = extractRecordOrigin(raw.record);
      const echoOwnerSess = this.legacyTaskOwners.get(sKey)?.sessionId;
      if (
        meta.confirmedDispatched
        && inferredSettledOrigin
        && (
          canPreserveDirectAttemptTelemetry(inferredSettledOrigin, echoRawOrigin, rawSessForHist, echoOwnerSess)
          || isKnownSessionAttemptOriginAlias(meta, rawSessForHist, raw.record, inferredSettledOrigin)
        )
      ) {
        appendHistoricalSnapshot(meta, rawSessForHist, raw.record);
        appendRepeatedSettledOriginLink(meta, echoRawOrigin, inferredSettledOrigin, rawSessForHist);
        return {
          isLegacyPureTelemetry: true,
          mergeTelemetryIntoExisting: true,
          filterSupersededOnSettled: true,
          ...(!sameRecordOrigin(inferredSettledOrigin, echoRawOrigin) ? { settlementOriginOverride: inferredSettledOrigin } : {}),
        };
      }
    }
    if (raw.telemetryOnly || isInferredEcho || isExplicitSettledTelemetry || isTelemetryOnLegacy || isTelemetryOnLegacyQueued || isTelemetryOnLegacyPreDequeued) {
      return undefined;
    }
    const priorSettledRecordBeforeUpdate = meta.settledRecord ?? meta.inferredSettledRecord;
    const priorSettledOriginBeforeUpdate = priorSettledRecordBeforeUpdate
      ? extractRecordOrigin(priorSettledRecordBeforeUpdate)
      : meta.origin;
    const directSessForRepeat = typeof raw.record?.selectedSessionId === "string"
      ? raw.record.selectedSessionId
      : (this.legacyTaskOwners.get(sKey)?.sessionId ?? "");
    const directSqForRepeat = directSessForRepeat ? legacyScopedQueueKey(commitScope, did, taskId, directSessForRepeat) : "";
    const isRepeatConfirmedDirect = Boolean(
      isDispatchedRecord(raw.record)
      && meta.confirmedDispatched
      && !meta.inFlightDirect
      && priorSettledOriginBeforeUpdate
      && (
        !directSqForRepeat
        || !this.legacyQueueOwners.has(directSqForRepeat)
        || this.legacySettledQueueKeys.has(directSqForRepeat)
        || Boolean(meta.settledSessionOrigins?.some(se => se.sessionId === directSessForRepeat))
      )
      && canPreserveDirectAttemptTelemetry(
        priorSettledOriginBeforeUpdate,
        extractRecordOrigin(raw.record),
        directSessForRepeat,
        this.legacyTaskOwners.get(sKey)?.sessionId,
      ),
    );
    meta.isModernPartition = true;
    if (raw.enqueue && meta.enqueuedPos === undefined && rawIdx >= 0) {
      meta.enqueuedPos = rawIdx;
    }
    if (isDispatchedRecord(raw.record)) {
      if (rawSeq !== undefined && (meta.explicitDispatchedSeq === undefined || rawSeq > meta.explicitDispatchedSeq)) {
        meta.explicitDispatchedSeq = rawSeq;
      }
      if (!isRepeatConfirmedDirect && (meta.settledPos === undefined || meta.inferredSettledRecord !== undefined) && rawIdx >= 0) {
        meta.settledPos = rawIdx;
        meta.settledRecord = raw.record;
      }
      meta.inferredSettledRecord = undefined;
    }
    if (raw.preCommitConflict?.quarantineQueue) {
      const pcSess = raw.preCommitConflict.sessionId ?? undefined;
      this.markQuarantineOnQueueFallback(meta, pcSess);
      this.isolateScopedKeys([sKey], tracker, true, pcSess);
      if (pcSess) {
        this.quarantineLegacyQueueEntries({
          dispatchId: did,
          taskId,
          sessionId: pcSess,
          scopedTaskKey: sKey,
        });
      }
      return;
    }
    const prevOwner = this.legacyTaskOwners.get(sKey);
    if (raw.enqueue && typeof raw.enqueue.sessionId === "string") {
      const sessId = raw.enqueue.sessionId;
      const sqKey = legacyScopedQueueKey(commitScope, did, taskId, sessId);
      meta.everQueued = true;
      meta.inFlightDirect = false;
      meta.directSettled = false;
      const incomingOrigin = extractRecordOrigin(raw.record);
      if (!meta.origin) {
        meta.origin = incomingOrigin;
      } else if (!recordOriginMatches(meta.origin, raw.record)) {
        appendAlternateOrigin(meta, incomingOrigin);
      }
      setOriginDeliveryState(meta, incomingOrigin, "queued");
      if (this.isScopedQueueSessionSettled(meta, sKey, sqKey, sessId, commitScope, did, taskId)) {
        appendQueuedCanonicalOrigin(meta, sessId, raw.record, raw.enqueue);
        appendHistoricalSnapshot(meta, sessId, raw.record, raw.enqueue);
        this.markQueueSessionInactive(sKey, sqKey, tracker);
        this.legacyDequeuedQueueKeys.add(sqKey);
        return;
      }
      if (meta.quarantineOnQueueFallback || meta.quarantineOnQueueFallbackSessions?.has(sessId)) {
        this.isolateScopedKeys([sKey], tracker, true, sessId);
        const sessionScopedOnly = this.hasDistinctOtherSessions(meta, sKey, sessId)
          || this.legacySettledDispatchedKeys.has(sKey)
          || meta.confirmedDispatched;
        this.quarantineLegacyQueueEntries({
          dispatchId: did,
          taskId,
          sessionId: sessId,
          scopedTaskKey: sKey,
          ...(sessionScopedOnly ? { scopedQueueKey: sqKey, sessionScopedOnly: true } : {}),
        });
        return;
      }
      appendQueuedCanonicalOrigin(meta, sessId, raw.record, raw.enqueue);
      this.legacyTaskOwners.set(sKey, { scope: commitScope, sessionId: sessId });
      this.registerLegacyQueueOwner(commitScope, did, taskId, sessId);
      if (!meta.queuedRecord) meta.queuedRecord = raw.record;
      appendHistoricalSnapshot(meta, sessId, raw.record, raw.enqueue);
      if (!tracker.ambiguousMultiAccountQueueKeys.has(sKey) && !tracker.ambiguousMultiAccountQueueSessionKeys.has(sqKey)) {
        tracker.modernActiveQueueKeys.add(sKey);
        if (sqKey) tracker.modernActiveQueueSessionKeys.add(sqKey);
        if (!this.quarantinedLegacyScopedKeys.has(sKey) && !this.quarantinedLegacyQueueKeys.has(sqKey)) {
          this.legacyDequeuedQueueKeys.delete(sqKey);
          this.legacyActiveQueueKeys.add(sKey);
          if (sqKey) this.legacyActiveQueueSessionKeys.add(sqKey);
        }
      }
      return;
    }
    if (raw.dequeue && typeof raw.dequeue.sessionId === "string") {
      const sessId = raw.dequeue.sessionId;
      const sqKey = legacyScopedQueueKey(commitScope, did, taskId, sessId);
      const rawOrigin = extractRecordOrigin(raw.record);
      const wasSessionSettled = this.isScopedQueueSessionSettled(meta, sKey, sqKey, sessId, commitScope, did, taskId);
      const wasSessionConfirmed = Boolean(wasSessionSettled && meta.confirmedDispatched);
      const priorSessSettledOrigin = wasSessionConfirmed ? findSettledSessionOriginForCommit(meta, sessId, raw.record) : undefined;
      meta.everQueued = true;
      meta.inFlightDirect = false;
      meta.directSettled = false;
      if (!meta.origin) meta.origin = rawOrigin;
      appendQueueOriginSession(meta, sessId, rawOrigin);
      this.legacyTaskOwners.set(sKey, { scope: commitScope, sessionId: sessId });
      this.registerLegacyQueueOwner(commitScope, did, taskId, sessId);
      this.legacyDequeuedQueueKeys.add(sqKey);
      this.markQueueSessionInactive(sKey, sqKey, tracker);
      if (isDispatchedRecord(raw.record)) {
        meta.confirmedDispatched = true;
        if (!meta.settledRecord) meta.settledRecord = raw.record;
        setOriginDeliveryState(meta, rawOrigin, "dispatched");
        this.legacySettledDispatchedKeys.add(sKey);
        this.legacySettledQueueKeys.add(sqKey);
        appendSettledSessionOrigin(meta, sessId, "dispatched", rawOrigin);
        linkQueuedAliasesToSettledOrigin(meta, sessId, rawOrigin);
        if (wasSessionConfirmed && priorSessSettledOrigin) {
          appendRepeatedSettledOriginLink(meta, rawOrigin, priorSessSettledOrigin, sessId);
          appendHistoricalSnapshot(meta, sessId, raw.record);
          return {
            mergeTelemetryIntoExisting: true,
            filterSupersededOnSettled: true,
            ...(!sameRecordOrigin(priorSessSettledOrigin, rawOrigin) ? { settlementOriginOverride: priorSessSettledOrigin } : {}),
          };
        }
      } else if (isTerminalLegacyRecord(raw.record)) {
        if (!meta.settledRecord) meta.settledRecord = raw.record;
        setOriginDeliveryState(meta, rawOrigin, "failed");
        this.legacySettledDispatchedKeys.add(sKey);
        this.legacySettledQueueKeys.add(sqKey);
        appendSettledSessionOrigin(meta, sessId, raw.record?.status ?? "target_unavailable", rawOrigin);
      } else {
        if (wasSessionSettled) {
          return { preserveSettledRecord: true };
        }
        if (!meta.preDequeuedRecord) meta.preDequeuedRecord = raw.record;
        setOriginDeliveryState(meta, rawOrigin, "in_progress");
      }
      appendHistoricalSnapshot(meta, sessId, raw.record);
      return;
    }
    if (!meta.everQueued && raw.record?.status === "delivery_uncertain") {
      const sessId = typeof raw.record?.selectedSessionId === "string" ? raw.record.selectedSessionId : "";
      const rawOrigin = extractRecordOrigin(raw.record);
      const prevDirectOrigin = meta.inFlightDirect ? meta.origin : undefined;
      const validCont = isValidDirectContinuation(prevDirectOrigin, rawOrigin, sessId, prevOwner?.sessionId);
      const canPreserveDirect = canPreserveDirectAttemptTelemetry(prevDirectOrigin, rawOrigin, sessId, prevOwner?.sessionId);
      meta.inFlightDirect = true;
      meta.origin = rawOrigin;
      if (prevDirectOrigin) {
        if (validCont) {
          appendLinkedSettledOrigin(meta, prevDirectOrigin, rawOrigin, sessId, prevOwner?.sessionId);
          if (meta.revokedInferredRecords) {
            for (const rev of meta.revokedInferredRecords) {
              if (rev.restoredOrigin && sameRecordOrigin(rev.restoredOrigin, prevDirectOrigin)) {
                rev.restoredOrigin = rawOrigin;
              }
            }
          }
        }
        advanceDirectOriginState(meta, prevDirectOrigin, rawOrigin, "in_progress");
      } else {
        setOriginDeliveryState(meta, rawOrigin, "in_progress");
      }
      this.legacyTaskOwners.set(sKey, { scope: commitScope, sessionId: sessId });
      appendHistoricalSnapshot(meta, sessId, raw.record);
      if (canPreserveDirect) {
        return { preservePriorTelemetryOnSettlement: true, settlementOriginOverride: prevDirectOrigin };
      }
      return;
    }
    const isDispatched = isDispatchedRecord(raw.record);
    const isClosedForKnownOwner = (prevOwner !== undefined || meta.inFlightDirect) && isTerminalLegacyRecord(raw.record);
    if (isDispatched || isClosedForKnownOwner) {
      const rawOrigin = extractRecordOrigin(raw.record);
      const sessId = typeof raw.record?.selectedSessionId === "string"
        ? raw.record.selectedSessionId
        : (prevOwner?.sessionId ?? "");
      const settledOrigin = isRepeatConfirmedDirect && priorSettledOriginBeforeUpdate
        ? priorSettledOriginBeforeUpdate
        : (priorSettledRecordBeforeUpdate ? extractRecordOrigin(priorSettledRecordBeforeUpdate) : meta.origin);
      const sessSqKey = sessId ? legacyScopedQueueKey(commitScope, did, taskId, sessId) : "";
      const sessAlreadySettledOrNonSibling = Boolean(
        meta.confirmedDispatched
        && (
          !sessSqKey
          || !this.legacyQueueOwners.has(sessSqKey)
          || this.legacySettledQueueKeys.has(sessSqKey)
          || (meta.settledSessionOrigins && meta.settledSessionOrigins.some(se => se.sessionId === sessId))
          || (priorSettledRecordBeforeUpdate !== undefined && (priorSettledRecordBeforeUpdate.selectedSessionId ?? "") === sessId)
        ),
      );
      const sessSettledOriginForRepeat = sessAlreadySettledOrNonSibling
        ? (findSettledSessionOriginForCommit(meta, sessId, raw.record) ?? settledOrigin)
        : settledOrigin;
      if (
        sessAlreadySettledOrNonSibling
        && !meta.inFlightDirect
        && isDispatched
        && sessSettledOriginForRepeat
        && (
          canPreserveDirectAttemptTelemetry(sessSettledOriginForRepeat, rawOrigin, sessId, prevOwner?.sessionId)
          || isKnownSessionAttemptOriginAlias(meta, sessId, raw.record, sessSettledOriginForRepeat)
        )
      ) {
        appendHistoricalSnapshot(meta, sessId, raw.record);
        appendRepeatedSettledOriginLink(meta, rawOrigin, sessSettledOriginForRepeat, sessId);
        return {
          mergeTelemetryIntoExisting: true,
          filterSupersededOnSettled: true,
          ...(!sameRecordOrigin(sessSettledOriginForRepeat, rawOrigin) ? { settlementOriginOverride: sessSettledOriginForRepeat } : {}),
        };
      }
      let resolvedPrevOrigin = meta.inFlightDirect ? meta.origin : undefined;
      if (meta.inFlightDirect && !canPreserveDirectAttemptTelemetry(resolvedPrevOrigin, rawOrigin, sessId, prevOwner?.sessionId) && meta.historicalSnapshots) {
        for (let idx = meta.historicalSnapshots.length - 1; idx >= 0; idx--) {
          const snap = meta.historicalSnapshots[idx]!;
          if (snap.record.status === "delivery_uncertain" && canPreserveDirectAttemptTelemetry(snap.origin, rawOrigin, sessId, snap.sessionId)) {
            resolvedPrevOrigin = snap.origin;
            break;
          }
        }
      }
      const prevDirectOrigin = resolvedPrevOrigin;
      const wasDirect = meta.inFlightDirect || !meta.everQueued;
      const validCont = isValidDirectContinuation(prevDirectOrigin, rawOrigin, sessId, prevOwner?.sessionId);
      const canPreserveDirect = canPreserveDirectAttemptTelemetry(prevDirectOrigin, rawOrigin, sessId, prevOwner?.sessionId);
      meta.inFlightDirect = false;
      if (!meta.confirmedDispatched || isDispatched) {
        if (!wasDirect && meta.origin && !sameRecordOrigin(meta.origin, rawOrigin)) {
          promoteAlternateOrigin(meta, rawOrigin);
        } else {
          meta.origin = rawOrigin;
        }
      }
      if (meta.revokedInferredRecords && validCont) {
        for (const rev of meta.revokedInferredRecords) {
          if (rev.restoredOrigin && sameRecordOrigin(rev.restoredOrigin, prevDirectOrigin)) {
            rev.restoredOrigin = rawOrigin;
          }
        }
      }
      if (validCont) {
        appendLinkedSettledOrigin(meta, prevDirectOrigin, rawOrigin, sessId, prevOwner?.sessionId);
      }
      this.legacyTaskOwners.set(sKey, { scope: commitScope, sessionId: sessId });
      if (sessId) {
        const sqKey = legacyScopedQueueKey(commitScope, did, taskId, sessId);
        appendQueueOriginSession(meta, sessId, rawOrigin);
        this.registerLegacyQueueOwner(commitScope, did, taskId, sessId);
        this.legacyDequeuedQueueKeys.add(sqKey);
        if (isDispatched || isTerminalLegacyRecord(raw.record)) {
          this.legacySettledQueueKeys.add(sqKey);
          appendSettledSessionOrigin(meta, sessId, raw.record?.status ?? "dispatched", rawOrigin);
        }
      }
      if (wasDirect) {
        meta.directSettled = true;
      }
      if (prevDirectOrigin) {
        advanceDirectOriginState(meta, prevDirectOrigin, rawOrigin, isDispatched ? "dispatched" : "failed");
      } else if (isDispatched) {
        meta.confirmedDispatched = true;
        setOriginDeliveryState(meta, rawOrigin, "dispatched");
      } else {
        setOriginDeliveryState(meta, rawOrigin, "failed");
      }
      if (isDispatched) {
        meta.confirmedDispatched = true;
      }
      if (isTerminalLegacyRecord(raw.record)) {
        meta.settledRecord = raw.record;
      }
      appendHistoricalSnapshot(meta, sessId, raw.record);
      this.legacyActiveQueueKeys.delete(sKey);
      tracker.modernActiveQueueKeys.delete(sKey);
      this.legacySettledDispatchedKeys.add(sKey);
      if (canPreserveDirect) {
        return { preservePriorTelemetryOnSettlement: true, settlementOriginOverride: prevDirectOrigin };
      }
      return;
    }
    if (isTerminalLegacyRecord(raw.record)) {
      const sessId = typeof raw.record?.selectedSessionId === "string"
        ? raw.record.selectedSessionId
        : (prevOwner?.sessionId ?? "");
      if (!meta.settledRecord) meta.settledRecord = raw.record;
      appendHistoricalSnapshot(meta, sessId, raw.record);
    }
  }

  private revokeMatchingInferredDirect(
    tracker: EngineLegacyTracker,
    tKey: string,
    enqScope: string | null | undefined,
    sessId: string,
  ): boolean {
    const list = tracker.inferredDirectHistoryByTask.get(tKey);
    if (!list || list.length === 0) return false;
    let found = false;
    const pushedBySKey = new Map<string, { entries: RevokedInferredRecordEntry[]; restoredOrigin: RecordOriginIdentity | undefined }>();
    for (let idx = list.length - 1; idx >= 0; idx--) {
      const inf = list[idx]!;
      if (inf.scope === enqScope) continue;
      if (inf.sessionId && sessId && inf.sessionId !== sessId) continue;
      found = true;
      list.splice(idx, 1);
      this.revokedHoldSources.add(inf.raw as object);
      const infMeta = tracker.sKeyMeta.get(inf.sKey);
      const hasLaterExplicitConfirmation = Boolean(
        infMeta?.explicitDispatchedSeq !== undefined
        && (inf.commitSeq === undefined || infMeta.explicitDispatchedSeq > inf.commitSeq),
      );
      let pushedBatch = pushedBySKey.get(inf.sKey);
      if (!pushedBatch) {
        pushedBatch = { entries: [], restoredOrigin: undefined };
        pushedBySKey.set(inf.sKey, pushedBatch);
      }
      if (infMeta) {
        if (!hasLaterExplicitConfirmation) {
          infMeta.inFlightDirect = inf.prevInFlightDirect;
          infMeta.directSettled = inf.prevDirectSettled;
          infMeta.confirmedDispatched = inf.prevConfirmedDispatched;
          infMeta.origin = inf.prevOrigin;
          infMeta.originStates = inf.prevOriginStates.map(entry => ({ ...entry }));
          infMeta.settledPos = inf.prevSettledPos;
          infMeta.settledRecord = inf.prevSettledRecord;
          infMeta.inferredSettledRecord = inf.prevInferredSettledRecord;
          if (inf.raw.record) {
            if (!infMeta.revokedInferredRecords) infMeta.revokedInferredRecords = [];
            const revEntry: RevokedInferredRecordEntry = { origin: inf.origin, record: inf.raw.record };
            infMeta.revokedInferredRecords.push(revEntry);
            pushedBatch.entries.push(revEntry);
          }
        }
        infMeta.quarantineOnQueueFallback = true;
        appendMetaAmbiguousOrigin(infMeta, inf.origin, inf.sessionId || undefined);
      }
      appendAmbiguousOrigin(tracker, tKey, inf.origin, inf.sessionId || undefined, tracker.ambiguousUnattributedEntries);
      appendAmbiguousOrigin(tracker, tKey, inf.origin, inf.sessionId || undefined, tracker.revokedDirectConflictOriginsByTask);
      this.recordUnattributedDirectSession(tracker, tKey, inf.sessionId);
      if (!hasLaterExplicitConfirmation && !inf.prevTaskSettled) {
        this.legacySettledDispatchedKeys.delete(inf.sKey);
      }
      if (inf.scope === this.accountScope) {
        if (!hasLaterExplicitConfirmation) {
          const curNonTeleSeq = this.lastNonTelemetryCommitSeqByDispatch.get(inf.dispatchId);
          const hasUnrevokedLaterInferred = list.some(
            other => other.sKey === inf.sKey
              && (!other.sessionId || !inf.sessionId || other.sessionId === inf.sessionId)
              && other.commitSeq !== undefined
              && inf.commitSeq !== undefined
              && other.commitSeq > inf.commitSeq,
          );
          const hasUnrevokedLaterNonTele = Boolean(
            inf.commitSeq !== undefined
            && curNonTeleSeq !== undefined
            && curNonTeleSeq > inf.commitSeq,
          );
          if (!hasUnrevokedLaterInferred && !hasUnrevokedLaterNonTele) {
            let restored = inf.prevRecord;
            let restoredSeq = inf.prevSeq;
            const teleEntries = this.telemetryHistoryByDispatch.get(inf.dispatchId);
            const baselinesForInf = infMeta?.revokedInferredRecords?.map(r => r.record);
            if (restored && teleEntries && teleEntries.length > 0) {
              const cutoffSeq = inf.commitSeq ?? -1;
              const restoredSess = restored.selectedSessionId ?? "";
              for (const entry of teleEntries) {
                if (entry.seq <= cutoffSeq) continue;
                if (entry.taskId !== inf.taskId || entry.sessionId !== restoredSess) continue;
                restored = applyScopedTelemetryUpdate(restored, entry.update, restored, baselinesForInf);
                if (restoredSeq === undefined || entry.seq > restoredSeq) {
                  restoredSeq = entry.seq;
                }
              }
            }
            if (restored) {
              this.records.set(inf.dispatchId, restored);
              pushedBatch.restoredOrigin = extractRecordOrigin(restored);
            } else {
              this.records.delete(inf.dispatchId);
              pushedBatch.restoredOrigin = undefined;
            }
            if (restoredSeq !== undefined) {
              this.appliedCommitSeq.set(inf.dispatchId, restoredSeq);
            } else {
              this.appliedCommitSeq.delete(inf.dispatchId);
            }
            if (inf.prevNonTelemetrySeq !== undefined) {
              this.lastNonTelemetryCommitSeqByDispatch.set(inf.dispatchId, inf.prevNonTelemetrySeq);
            } else {
              this.lastNonTelemetryCommitSeqByDispatch.delete(inf.dispatchId);
            }
            const infOrigin = inf.raw.record ? extractRecordOrigin(inf.raw.record) : inf.origin;
            const infSess = inf.sessionId || (typeof inf.raw.record?.selectedSessionId === "string" ? inf.raw.record.selectedSessionId : "");
            const infIdKey = recordIdentityKey(inf.dispatchId, inf.taskId, infSess, infOrigin);
            if (restored) {
              const prevState = this.telemetryByIdentityKey.get(infIdKey);
              this.telemetryByIdentityKey.set(infIdKey, {
                record: restored,
                seq: restoredSeq ?? prevState?.seq ?? 0,
                supersededActuals: prevState?.supersededActuals ?? new Set(),
                supersededBilling: prevState?.supersededBilling ?? new Set(),
                supersededOutcomes: prevState?.supersededOutcomes ?? [],
              });
            } else {
              this.telemetryByIdentityKey.delete(infIdKey);
            }
          }
        }
        const holdTargetSid = inf.holdSessionId || inf.sessionId;
        if (!hasLaterExplicitConfirmation && holdTargetSid) {
          const curHold = this.holdMeta.get(holdTargetSid);
          const holdOwnedByInferred = curHold !== undefined
            && curHold.dispatchId === inf.dispatchId
            && curHold.sourceObj === (inf.raw as object);
          if (holdOwnedByInferred) {
            let prev = curHold.prev;
            while (prev && this.revokedHoldSources.has(prev.sourceObj)) {
              prev = prev.prev;
            }
            if (prev) {
              this.holds.set(holdTargetSid, prev.signature);
              this.holdMeta.set(holdTargetSid, prev);
            } else {
              this.holds.delete(holdTargetSid);
              this.holdMeta.delete(holdTargetSid);
              this.sameTimestampHoldCandidates.delete(holdTargetSid);
            }
          }
        }
      }
      const revokedCls: LegacyCommitClassification = {
        scope: undefined,
        isModern: false,
        quarantineScopedTaskKey: null,
        quarantineByDispatchSession: null,
      };
      IGNORED_LEGACY_CLASSIFICATIONS.add(revokedCls);
      this.commitClassifications.set(inf.raw as object, revokedCls);
    }
    for (const batch of pushedBySKey.values()) {
      for (const entry of batch.entries) {
        if (batch.restoredOrigin) entry.restoredOrigin = batch.restoredOrigin;
      }
    }
    if (list.length === 0) tracker.inferredDirectHistoryByTask.delete(tKey);
    return found;
  }

  private captureInferredDirectSnapshot(
    tracker: EngineLegacyTracker,
    tKey: string,
    sKey: string,
    meta: ScopedLifecycleMeta,
    raw: Partial<Commit>,
    did: string,
    taskId: string,
    sessId: string,
    rawOrigin: RecordOriginIdentity,
  ): void {
    let list = tracker.inferredDirectHistoryByTask.get(tKey);
    if (!list) {
      list = [];
      tracker.inferredDirectHistoryByTask.set(tKey, list);
    }
    const holdSid = (raw.hold?.sessionId ?? "") || sessId;
    const { seq: commitSeq } = this.ledgerPositionAndSeq(raw);
    const prevInferredSettledRecord = meta.inferredSettledRecord;
    if (isDispatchedRecord(raw.record)) {
      meta.inferredSettledRecord = raw.record;
    }
    list.push({
      raw,
      sKey,
      scope: meta.scope,
      dispatchId: did,
      taskId,
      sessionId: sessId || holdSid,
      origin: rawOrigin,
      commitSeq,
      prevRecord: this.records.get(did),
      prevSeq: this.appliedCommitSeq.get(did),
      prevNonTelemetrySeq: this.lastNonTelemetryCommitSeqByDispatch.get(did),
      prevSettledPos: meta.settledPos,
      prevSettledRecord: meta.settledRecord,
      prevInferredSettledRecord,
      prevInFlightDirect: meta.inFlightDirect,
      prevDirectSettled: meta.directSettled,
      prevConfirmedDispatched: meta.confirmedDispatched,
      prevOrigin: meta.origin,
      prevOriginStates: meta.originStates.map(entry => ({ ...entry })),
      prevTaskSettled: this.legacySettledDispatchedKeys.has(sKey),
      hadPrevHold: holdSid ? this.holds.has(holdSid) : false,
      prevHold: holdSid ? this.holds.get(holdSid) : undefined,
      holdSessionId: holdSid,
    });
  }

  private classifyLedgerCommit(raw: Partial<Commit>): LegacyCommitClassification {
    const cached = this.commitClassifications.get(raw as object);
    if (cached) return cached;
    let res: LegacyCommitClassification;
    const did = typeof raw.record?.dispatchId === "string" ? raw.record.dispatchId : "";
    const taskId = typeof raw.record?.taskId === "string" ? raw.record.taskId : "";
    const tKey = legacyTaskKey(did, taskId);
    const tracker = getLegacyTracker(this);
    if (raw.accountScopeUnscoped === true) {
      const revInfo = this.syncModernCommitLifecycle(raw, undefined);
      res = {
        scope: undefined,
        isModern: true,
        quarantineScopedTaskKey: null,
        quarantineByDispatchSession: null,
        ...(revInfo?.revokedInferredEntries ? { revokedInferredEntries: revInfo.revokedInferredEntries } : {}),
        ...(revInfo?.revokedInferredTelemetryList ? { revokedInferredTelemetryList: revInfo.revokedInferredTelemetryList } : {}),
        ...(revInfo?.revokedBillingBaselines ? { revokedBillingBaselines: revInfo.revokedBillingBaselines } : {}),
        ...(revInfo?.preserveSettledRecord ? { preserveSettledRecord: true } : {}),
        ...(revInfo?.mergeTelemetryIntoExisting ? { mergeTelemetryIntoExisting: true } : {}),
        ...(revInfo?.mergeNullTelemetryOnSettled ? { mergeNullTelemetryOnSettled: true } : {}),
        ...(revInfo?.filterSupersededOnSettled ? { filterSupersededOnSettled: true } : {}),
        ...(revInfo?.preservePriorTelemetryOnSettlement ? { preservePriorTelemetryOnSettlement: true } : {}),
        ...(revInfo?.settlementOriginOverride ? { settlementOriginOverride: revInfo.settlementOriginOverride } : {}),
        ...(revInfo?.isLegacyPureTelemetry ? { isLegacyPureTelemetry: true } : {}),
      };
    } else if ("accountScope" in raw) {
      const revInfo = this.syncModernCommitLifecycle(raw, raw.accountScope);
      res = {
        scope: raw.accountScope,
        isModern: true,
        quarantineScopedTaskKey: null,
        quarantineByDispatchSession: null,
        ...(revInfo?.revokedInferredEntries ? { revokedInferredEntries: revInfo.revokedInferredEntries } : {}),
        ...(revInfo?.revokedInferredTelemetryList ? { revokedInferredTelemetryList: revInfo.revokedInferredTelemetryList } : {}),
        ...(revInfo?.revokedBillingBaselines ? { revokedBillingBaselines: revInfo.revokedBillingBaselines } : {}),
        ...(revInfo?.preserveSettledRecord ? { preserveSettledRecord: true } : {}),
        ...(revInfo?.mergeTelemetryIntoExisting ? { mergeTelemetryIntoExisting: true } : {}),
        ...(revInfo?.mergeNullTelemetryOnSettled ? { mergeNullTelemetryOnSettled: true } : {}),
        ...(revInfo?.filterSupersededOnSettled ? { filterSupersededOnSettled: true } : {}),
        ...(revInfo?.preservePriorTelemetryOnSettlement ? { preservePriorTelemetryOnSettlement: true } : {}),
        ...(revInfo?.settlementOriginOverride ? { settlementOriginOverride: revInfo.settlementOriginOverride } : {}),
        ...(revInfo?.isLegacyPureTelemetry ? { isLegacyPureTelemetry: true } : {}),
      };
    } else if (raw.enqueue) {
      const hasExplicitEnqScope = "accountScope" in raw.enqueue && raw.enqueue.accountScope !== undefined;
      const enqScope = "accountScope" in raw.enqueue ? raw.enqueue.accountScope : undefined;
      const sessId = typeof raw.enqueue.sessionId === "string" ? raw.enqueue.sessionId : "";
      const sKey = legacyScopedTaskKey(enqScope, did, taskId);
      const sqKey = legacyScopedQueueKey(enqScope, did, taskId, sessId);
      const prevOwner = did ? this.legacyTaskOwners.get(sKey) : undefined;
      const prevMeta = did ? tracker.sKeyMeta.get(sKey) : undefined;
      const alreadySettled = Boolean(did && this.isScopedQueueSessionSettled(prevMeta, sKey, sqKey, sessId, enqScope, did, taskId));
      const alreadyDequeued = Boolean(did && sessId && this.legacyDequeuedQueueKeys.has(sqKey));
      const ownerConflict = prevOwner !== undefined && prevOwner.sessionId !== "" && prevOwner.sessionId !== sessId;
      const inFlightConflict = Boolean(prevMeta?.inFlightDirect);
      const enqOriginMismatch = Boolean(
        did
        && prevOwner !== undefined
        && !ownerConflict
        && !alreadySettled
        && prevMeta?.origin
        && !recordOriginMatches(prevMeta.origin, raw.record),
      );
      const existingKeys = did ? tracker.taskScopeEntries.get(tKey) : undefined;
      const unscopedForeignConflict = Boolean(
        did
        && !hasExplicitEnqScope
        && existingKeys
        && [...existingKeys].some(otherKey => otherKey !== sKey),
      );
      const enqAmbiguousOrigin = Boolean(
        did && prevMeta && isOriginAmbiguousForMeta(prevMeta, raw.record, sessId),
      );
      const enqMismatchedDequeue = Boolean(
        did && sessId && matchesAmbiguousRecords(tracker.mismatchedDequeueEntries.get(tKey), sessId, raw.record),
      );
      const revokedPriorInferred = did && sessId
        ? this.revokeMatchingInferredDirect(tracker, tKey, enqScope, sessId)
        : false;
      const priorUnattributedDirectSessionConflict = Boolean(
        revokedPriorInferred
        || (
          did && (
            tracker.unattributedDirectDispatchedSessionsByTask.get(tKey)?.has(sessId)
            || (
              existingKeys
              && [...existingKeys].some(otherKey => {
                if (otherKey === sKey) return false;
                const om = tracker.sKeyMeta.get(otherKey);
                const oo = this.legacyTaskOwners.get(otherKey);
                return Boolean(
                  om
                  && om.scope === undefined
                  && !om.isModernPartition
                  && (om.directSettled || om.confirmedDispatched)
                  && ((oo?.sessionId ?? "") === sessId),
                );
              })
            )
          )
        ),
      );
      if (
        !did
        || !sessId
        || this.ambiguousLegacyTaskKeys.has(sKey)
        || tracker.ambiguousUnattributedTasks.has(tKey)
        || ownerConflict
        || inFlightConflict
        || unscopedForeignConflict
        || enqAmbiguousOrigin
        || enqMismatchedDequeue
        || priorUnattributedDirectSessionConflict
      ) {
        const sameScopeConflict = Boolean(
          did
          && prevOwner !== undefined
          && prevOwner.scope === enqScope
          && !this.ambiguousLegacyTaskKeys.has(sKey)
          && !tracker.ambiguousUnattributedTasks.has(tKey)
          && !enqAmbiguousOrigin
          && (ownerConflict || inFlightConflict || tracker.modernActiveQueueKeys.has(sKey)),
        );
        if (did && sessId && (!prevMeta || prevMeta.scope === enqScope)) {
          const rejMeta = prevMeta ?? this.ensureScopedMeta(tKey, sKey, enqScope, did, taskId);
          appendRejectedSessionOrigin(
            rejMeta,
            extractRecordOrigin(raw.record),
            sessId,
            extractNormalizedQueueOrigin(raw.record, raw.enqueue),
          );
        }
        if (did) {
          if (sameScopeConflict) {
            if (!hasExplicitEnqScope && sessId) {
              appendAmbiguousOrigin(tracker, tKey, extractRecordOrigin(raw.record), sessId, tracker.ambiguousUnattributedEntries);
            }
            this.legacyActiveQueueKeys.delete(sKey);
          } else {
            this.isolateScopedKeys([sKey], tracker, enqAmbiguousOrigin);
            if (!hasExplicitEnqScope && sessId && !tracker.ambiguousUnattributedTasks.has(tKey)) {
              appendAmbiguousOrigin(tracker, tKey, extractRecordOrigin(raw.record), sessId, tracker.ambiguousUnattributedEntries);
            } else if (!hasExplicitEnqScope || tracker.ambiguousUnattributedTasks.has(tKey)) {
              tracker.ambiguousUnattributedTasks.add(tKey);
            }
          }
        }
        res = {
          scope: enqScope,
          isModern: false,
          quarantineScopedTaskKey: did ? sKey : null,
          quarantineByDispatchSession: null,
          ...(alreadySettled ? { preserveSettledRecord: true } : {}),
          ...(priorUnattributedDirectSessionConflict && did && !alreadySettled ? { recordUncertainOnQuarantine: true } : {}),
        };
        IGNORED_LEGACY_CLASSIFICATIONS.add(res);
      } else if (alreadySettled) {
        // Keep owner mapping intact for consistent post-settlement duplicate enqueues so subsequent telemetry attributes properly.
        if (prevMeta) {
          if (prevMeta.origin && !recordOriginMatches(prevMeta.origin, raw.record)) {
            appendAlternateOrigin(prevMeta, extractRecordOrigin(raw.record));
          }
          appendQueuedCanonicalOrigin(prevMeta, sessId, raw.record, raw.enqueue);
          appendHistoricalSnapshot(prevMeta, sessId, raw.record, raw.enqueue);
        }
        this.legacyActiveQueueKeys.delete(sKey);
        this.legacyDequeuedQueueKeys.add(sqKey);
        res = {
          scope: enqScope,
          isModern: false,
          quarantineScopedTaskKey: sKey,
          quarantineByDispatchSession: null,
          preserveSettledRecord: true,
        };
      } else if (enqOriginMismatch) {
        // Preserve conflicting duplicate origin so a winning instance's delivery can still settle safely and collide cleanly across accounts.
        if (prevMeta) {
          const altOrigin = extractRecordOrigin(raw.record);
          appendAlternateOrigin(prevMeta, altOrigin);
          appendQueuedCanonicalOrigin(prevMeta, sessId, raw.record, raw.enqueue);
          appendHistoricalSnapshot(prevMeta, sessId, raw.record, raw.enqueue);
          setOriginDeliveryState(prevMeta, altOrigin, "queued");
        }
        res = {
          scope: enqScope,
          isModern: false,
          quarantineScopedTaskKey: null,
          quarantineByDispatchSession: null,
          preserveSettledRecord: true,
        };
        IGNORED_LEGACY_CLASSIFICATIONS.add(res);
      } else if (alreadyDequeued) {
        if (prevMeta?.quarantineOnQueueFallback) {
          this.isolateScopedKeys([sKey], tracker, true);
          res = {
            scope: enqScope,
            isModern: false,
            quarantineScopedTaskKey: sKey,
            quarantineByDispatchSession: null,
          };
          IGNORED_LEGACY_CLASSIFICATIONS.add(res);
        } else {
          // Pre-delivery dequeue followed by legitimate re-enqueue when session became busy again before delivery ran.
          const meta = this.ensureScopedMeta(tKey, sKey, enqScope, did, taskId);
          const rawOrigin = extractRecordOrigin(raw.record);
          meta.everQueued = true;
          tracker.legacyEverQueuedKeys.add(sKey);
          if (!meta.origin) meta.origin = rawOrigin;
          appendQueuedCanonicalOrigin(meta, sessId, raw.record, raw.enqueue);
          appendHistoricalSnapshot(meta, sessId, raw.record, raw.enqueue);
          setOriginDeliveryState(meta, rawOrigin, "queued");
          this.legacyDequeuedQueueKeys.delete(sqKey);
          this.legacyActiveQueueKeys.add(sKey);
          if (sqKey) this.legacyActiveQueueSessionKeys.add(sqKey);
          res = { scope: enqScope, isModern: false, quarantineScopedTaskKey: null, quarantineByDispatchSession: null };
        }
      } else {
        const meta = this.ensureScopedMeta(tKey, sKey, enqScope, did, taskId);
        const rawOrigin = extractRecordOrigin(raw.record);
        meta.everQueued = true;
        if (meta.enqueuedPos === undefined) {
          const { pos: enqPos } = this.ledgerPositionAndSeq(raw);
          if (enqPos >= 0) meta.enqueuedPos = enqPos;
        }
        tracker.legacyEverQueuedKeys.add(sKey);
        if (!meta.origin) meta.origin = rawOrigin;
        if (!meta.queuedRecord) meta.queuedRecord = raw.record;
        appendQueuedCanonicalOrigin(meta, sessId, raw.record, raw.enqueue);
        appendHistoricalSnapshot(meta, sessId, raw.record, raw.enqueue);
        setOriginDeliveryState(meta, rawOrigin, "queued");
        this.legacyTaskOwners.set(sKey, { scope: enqScope, sessionId: sessId });
        this.registerLegacyQueueOwner(enqScope, did, taskId, sessId);
        this.legacyDequeuedQueueKeys.delete(sqKey);
        this.legacyActiveQueueKeys.add(sKey);
        if (sqKey) this.legacyActiveQueueSessionKeys.add(sqKey);
        res = { scope: enqScope, isModern: false, quarantineScopedTaskKey: null, quarantineByDispatchSession: null };
      }
    } else if (raw.dequeue && typeof raw.dequeue.sessionId === "string" && did) {
      const sessId = raw.dequeue.sessionId;
      const allKeys = [...(tracker.taskScopeEntries.get(tKey) ?? [])];
      const matchesHistoricalAmbiguity = matchesAmbiguousRecords(tracker.ambiguousOriginsByTask.get(tKey), sessId, raw.record);
      const matchesUnattributed = matchesAmbiguousRecords(tracker.ambiguousUnattributedEntries.get(tKey), sessId, raw.record);
      const matchesMismatchedDequeue = matchesAmbiguousRecords(tracker.mismatchedDequeueEntries.get(tKey), sessId, raw.record);
      const rawSessionCandidates = !tracker.ambiguousUnattributedTasks.has(tKey)
        ? allKeys
            .map(sKey => {
              const meta = tracker.sKeyMeta.get(sKey)!;
              const sqKey = legacyScopedQueueKey(meta?.scope, did, taskId, sessId);
              const ownsQueue = Boolean(meta?.everQueued && this.legacyQueueOwners.has(sqKey));
              const canonMatch = ownsQueue && meta
                ? this.matchSessionQueueOrigins(meta, sessId, raw.record, false, "canonical_only")
                : { matchedPrimary: false, matchedAlternate: false };
              const rawCompatMatch = ownsQueue && meta
                ? this.matchSessionQueueOrigins(meta, sessId, raw.record, false, "raw_only")
                : { matchedPrimary: false, matchedAlternate: false };
              const rejCanon = Boolean(meta?.rejectedSessionOrigins.some(
                rej => rej.sessionId === sessId && recordOriginMatches(rej.canonicalOrigin ?? rej.origin, raw.record),
              ));
              const rejRawCompat = Boolean(meta?.rejectedSessionOrigins.some(
                rej => rej.sessionId === sessId && rej.canonicalOrigin !== undefined && recordOriginMatches(rej.origin, raw.record),
              ));
              return { sKey, meta, sqKey, ownsQueue, canonMatch, rawCompatMatch, rejCanon, rejRawCompat };
            })
            .filter(c => c.ownsQueue || c.rejCanon || c.rejRawCompat)
        : [];
      const hasAnyCanonDeq = rawSessionCandidates.some(
        c => c.canonMatch.matchedPrimary || c.canonMatch.matchedAlternate || c.rejCanon,
      );
      const allowDeqRawCompat = !hasAnyCanonDeq
        && !isDispatchedRecord(raw.record)
        && raw.record?.status !== "delivery_uncertain"
        && raw.record?.admission !== "dispatch_now";
      const sessionCandidates = rawSessionCandidates.map(c => ({
        sKey: c.sKey,
        meta: c.meta,
        sqKey: c.sqKey,
        ownsQueue: c.ownsQueue,
        matchedPrimary: c.canonMatch.matchedPrimary || (allowDeqRawCompat && c.rawCompatMatch.matchedPrimary),
        matchedAlternate: c.canonMatch.matchedAlternate || (allowDeqRawCompat && c.rawCompatMatch.matchedAlternate),
        matchedRejected: c.rejCanon || (allowDeqRawCompat && c.rejRawCompat),
      }));
      const identityMatches = sessionCandidates.filter(c => c.matchedPrimary || c.matchedAlternate || c.matchedRejected);
      const activeIdentityMatches = identityMatches.filter(c => this.isSessionQueueActive(c.sKey, sessId, tracker, c.meta));
      const target = !matchesHistoricalAmbiguity
        && !matchesUnattributed
        && !matchesMismatchedDequeue
        && identityMatches.length === 1
        && (identityMatches[0]!.matchedPrimary || identityMatches[0]!.matchedAlternate)
        && !this.ambiguousLegacyTaskKeys.has(identityMatches[0]!.sKey)
        && !isOriginAmbiguousForMeta(identityMatches[0]!.meta, raw.record, sessId)
        ? identityMatches[0]!
        : null;
      if (target) {
        const rawOrigin = extractRecordOrigin(raw.record);
        const isSuccess = isDispatchedRecord(raw.record);
        const isTerminal = isTerminalLegacyRecord(raw.record);
        const wasSettled = this.isScopedQueueSessionSettled(target.meta, target.sKey, target.sqKey, sessId, target.meta.scope, did, taskId);
        const wasSessionConfirmed = Boolean(wasSettled && target.meta.confirmedDispatched);
        const protectConfirmed = wasSessionConfirmed && (!target.matchedPrimary || !isSuccess);
        const blockedByOtherInFlight = !isSuccess && hasOtherInProgressOrigin(target.meta, rawOrigin);
        if (protectConfirmed || blockedByOtherInFlight) {
          // Confirmed primary success or another in-flight attempt must never be downgraded or blocked by a late/alternate failure.
          setOriginDeliveryState(target.meta, rawOrigin, isTerminal ? "failed" : "in_progress");
          res = {
            scope: target.meta.scope,
            isModern: false,
            quarantineScopedTaskKey: null,
            quarantineByDispatchSession: null,
            preserveSettledRecord: true,
          };
          IGNORED_LEGACY_CLASSIFICATIONS.add(res);
        } else {
          if (!target.matchedPrimary && target.matchedAlternate) {
            // Retain original identity as historical ambiguity candidate when switching to a winning duplicate instance.
            promoteAlternateOrigin(target.meta, rawOrigin);
          }
          appendQueueOriginSession(target.meta, sessId, rawOrigin);
          setOriginDeliveryState(target.meta, rawOrigin, isSuccess ? "dispatched" : (isTerminal ? "failed" : "in_progress"));
          this.legacyDequeuedQueueKeys.add(target.sqKey);
          this.markQueueSessionInactive(target.sKey, target.sqKey, tracker);
          if (wasSettled && !isTerminal) {
            res = {
              scope: target.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              preserveSettledRecord: true,
            };
          } else {
            const wasConfirmedDispatched = wasSessionConfirmed;
            const priorSessSettledOrigin = wasConfirmedDispatched
              ? findSettledSessionOriginForCommit(target.meta, sessId, raw.record)
              : undefined;
            if (isSuccess) {
              target.meta.confirmedDispatched = true;
              if (target.meta.settledPos === undefined) {
                const { pos: sPos } = this.ledgerPositionAndSeq(raw);
                if (sPos >= 0) {
                  target.meta.settledPos = sPos;
                  target.meta.settledRecord = raw.record;
                }
              }
              this.legacySettledDispatchedKeys.add(target.sKey);
              this.legacySettledQueueKeys.add(target.sqKey);
              appendSettledSessionOrigin(target.meta, sessId, "dispatched", rawOrigin);
              linkQueuedAliasesToSettledOrigin(target.meta, sessId, rawOrigin);
              if (wasConfirmedDispatched && priorSessSettledOrigin && !sameRecordOrigin(priorSessSettledOrigin, rawOrigin)) {
                appendRepeatedSettledOriginLink(target.meta, rawOrigin, priorSessSettledOrigin, sessId);
              }
            } else if (isTerminal) {
              if (!target.meta.settledRecord) target.meta.settledRecord = raw.record;
              this.legacySettledDispatchedKeys.add(target.sKey);
              this.legacySettledQueueKeys.add(target.sqKey);
              appendSettledSessionOrigin(target.meta, sessId, raw.record?.status ?? "target_unavailable", rawOrigin);
            } else if (!target.meta.preDequeuedRecord) {
              target.meta.preDequeuedRecord = raw.record;
            }
            appendHistoricalSnapshot(target.meta, sessId, raw.record);
            res = {
              scope: target.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              ...(wasConfirmedDispatched
                ? {
                    mergeTelemetryIntoExisting: true,
                    filterSupersededOnSettled: true,
                    ...(isSuccess && priorSessSettledOrigin && !sameRecordOrigin(priorSessSettledOrigin, rawOrigin)
                      ? { settlementOriginOverride: priorSessSettledOrigin }
                      : {}),
                  }
                : { preservePriorTelemetryOnSettlement: true }),
            };
          }
        }
      } else if (sessionCandidates.length > 0 && identityMatches.length === 0 && !matchesHistoricalAmbiguity && !matchesUnattributed) {
        // Stale or foreign dequeue whose origin matches no known queued dispatch for (did, taskId, sessionId):
        // still isolate any conflicting legacy queues for (did, sessionId) under other taskIds while protecting modern queues.
        const otherTaskLegacyKeys = this.findLegacyQueueKeysForDispatchSession(tracker, did, sessId, taskId);
        const crossTargets = otherTaskLegacyKeys.length > 0
          ? this.isolateMismatchedCrossTaskDequeue(tracker, did, taskId, sessId, raw.record, otherTaskLegacyKeys)
          : [];
        res = {
          scope: undefined,
          isModern: false,
          quarantineScopedTaskKey: null,
          quarantineByDispatchSession: null,
        };
        if (crossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, crossTargets);
        IGNORED_LEGACY_CLASSIFICATIONS.add(res);
      } else {
        const markMultiAccount = identityMatches.length > 1 || matchesHistoricalAmbiguity;
        const conflictOrigin = extractRecordOrigin(raw.record);
        const isDeliveryAttempt = isDispatchedRecord(raw.record) || !isTerminalLegacyRecord(raw.record);
        const singleRejectedOnly = !markMultiAccount && !matchesUnattributed
          && identityMatches.length === 1 && identityMatches[0]!.matchedRejected
          && !identityMatches[0]!.matchedPrimary && !identityMatches[0]!.matchedAlternate;
        if (markMultiAccount) {
          appendAmbiguousOrigin(tracker, tKey, conflictOrigin, sessId);
          for (const cand of identityMatches) {
            appendMetaAmbiguousOrigin(cand.meta, conflictOrigin, sessId || undefined);
            if (isDeliveryAttempt && !this.isSessionAttemptConfirmedDispatched(cand.meta, cand.sKey, sessId) && cand.meta.originStates.some(e => e.state === "in_progress")) {
              this.markQuarantineOnQueueFallback(cand.meta, sessId || undefined);
            }
          }
        } else if (singleRejectedOnly && isDeliveryAttempt) {
          const rejCand = identityMatches[0]!;
          if (!this.isSessionAttemptConfirmedDispatched(rejCand.meta, rejCand.sKey, sessId) && rejCand.meta.originStates.some(e => e.state === "in_progress")) {
            this.markQuarantineOnQueueFallback(rejCand.meta, sessId || undefined);
          }
        }
        const activeConflicting = activeIdentityMatches.filter(
          c => !hasOtherClearInProgressOrigin(c.meta, conflictOrigin, sessId || undefined) && !this.isSessionAttemptConfirmedDispatched(c.meta, c.sKey, sessId),
        );
        const unattributedIsolation = !markMultiAccount && matchesUnattributed && isDeliveryAttempt
          ? this.matchingActiveUnattributedKeys(tracker, allKeys, did, taskId, sessId, raw.record, conflictOrigin, true)
          : [];
        const rejectedDeliveryIsolation = singleRejectedOnly && isDeliveryAttempt
          ? activeConflicting.map(c => c.sKey)
          : [];
        const foreignTaskSessionMismatch = !markMultiAccount && !matchesUnattributed && !singleRejectedOnly
          && sessionCandidates.length === 0 && allKeys.length > 0 && sessId !== "";
        const isolateAsMulti = markMultiAccount || unattributedIsolation.length > 0 || rejectedDeliveryIsolation.length > 0;
        const toIsolate = singleRejectedOnly
          ? rejectedDeliveryIsolation
          : markMultiAccount
            ? activeConflicting.map(c => c.sKey)
            : matchesUnattributed
              ? unattributedIsolation
              : foreignTaskSessionMismatch
                ? []
                : allKeys;
        const quarantined = this.isolateScopedKeys(toIsolate, tracker, isolateAsMulti, sessId || undefined);
        const otherTaskLegacyKeys = !markMultiAccount && !singleRejectedOnly && sessId !== ""
          ? this.findLegacyQueueKeysForDispatchSession(tracker, did, sessId, taskId)
          : [];
        const crossTargets = (foreignTaskSessionMismatch || otherTaskLegacyKeys.length > 0) && sessId !== ""
          ? this.isolateMismatchedCrossTaskDequeue(tracker, did, taskId, sessId, raw.record, otherTaskLegacyKeys)
          : [];
        if (foreignTaskSessionMismatch) {
          appendAmbiguousOrigin(tracker, tKey, conflictOrigin, sessId, tracker.ambiguousUnattributedEntries);
        } else if (!markMultiAccount && !singleRejectedOnly && !matchesUnattributed) {
          tracker.ambiguousUnattributedTasks.add(tKey);
        }
        const builtQ = this.buildSessionAwareQuarantineRes(
          quarantined,
          tracker,
          did,
          taskId,
          sessId,
          isolateAsMulti || singleRejectedOnly || matchesUnattributed ? null : { dispatchId: did, sessionId: sessId },
          crossTargets,
        );
        res = {
          scope: undefined,
          isModern: false,
          quarantineScopedTaskKey: builtQ.quarantineScopedTaskKey,
          quarantineByDispatchSession: builtQ.quarantineByDispatchSession,
        };
        if (builtQ.extraScopedTaskKeys.length > 0) EXTRA_QUARANTINE_SCOPED_KEYS.set(res, builtQ.extraScopedTaskKeys);
        if (builtQ.extraCrossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, builtQ.extraCrossTargets);
        IGNORED_LEGACY_CLASSIFICATIONS.add(res);
      }
    } else {
      const sessId = typeof raw.record?.selectedSessionId === "string" ? raw.record.selectedSessionId : "";
      const allKeys = did ? [...(tracker.taskScopeEntries.get(tKey) ?? [])] : [];
      const stillQueuedTelemetry = raw.record?.status === "queued" && raw.record?.admission === "enqueue";
      const matchesHistoricalAmbiguity = matchesAmbiguousRecords(tracker.ambiguousOriginsByTask.get(tKey), sessId, raw.record);
      const matchesUnattributed = did ? matchesAmbiguousRecords(tracker.ambiguousUnattributedEntries.get(tKey), sessId, raw.record) : false;
      const matchesMismatchedDequeue = did ? matchesAmbiguousRecords(tracker.mismatchedDequeueEntries.get(tKey), sessId, raw.record) : false;
      const rawCandidates = did && !tracker.ambiguousUnattributedTasks.has(tKey)
        ? allKeys
            .map(sKey => {
              const meta = tracker.sKeyMeta.get(sKey)!;
              const owner = this.legacyTaskOwners.get(sKey);
              const sqKey = legacyScopedQueueKey(meta.scope, did, taskId, sessId);
              const matchedPrimaryDirect = meta.inFlightDirect
                && (!owner?.sessionId || owner.sessionId === sessId || !sessId)
                && recordOriginMatches(meta.origin, raw.record, true);
              const allowSettledDirectAdvance = Boolean(
                meta.directSettled
                && !meta.inFlightDirect
                && isDispatchedRecord(raw.record)
                && !raw.enqueue
                && !raw.dequeue
                && meta.origin
                && canPreserveDirectAttemptTelemetry(meta.origin, extractRecordOrigin(raw.record), sessId, owner?.sessionId),
              );
              const matchedPrimarySettledDirect = meta.directSettled
                && !meta.inFlightDirect
                && (owner?.sessionId ?? "") === sessId
                && recordOriginMatches(meta.origin, raw.record, allowSettledDirectAdvance);
              const queueOwnerMatch = sessId !== "" && this.legacyQueueOwners.has(sqKey);
              const sessPrimaryOrigin = queueOwnerMatch ? this.getSessionPrimaryQueueOrigin(meta, sessId) : undefined;
              const allowSettledQueueAdvance = Boolean(
                this.isSessionAttemptConfirmedDispatched(meta, sKey, sessId)
                && !meta.directSettled
                && !meta.inFlightDirect
                && isDispatchedRecord(raw.record)
                && !raw.enqueue
                && !raw.dequeue
                && queueOwnerMatch
                && sessPrimaryOrigin
                && canPreserveDirectAttemptTelemetry(sessPrimaryOrigin, extractRecordOrigin(raw.record), sessId, sessId),
              );
              const canonQueueMatch = queueOwnerMatch
                ? this.matchSessionQueueOrigins(meta, sessId, raw.record, allowSettledQueueAdvance, "canonical_only")
                : { matchedPrimary: false, matchedAlternate: false };
              const rawCompatQueueMatch = queueOwnerMatch
                ? this.matchSessionQueueOrigins(meta, sessId, raw.record, allowSettledQueueAdvance, "raw_only")
                : { matchedPrimary: false, matchedAlternate: false };
              const rejCanon = sessId !== ""
                && meta.rejectedSessionOrigins.some(rej => rej.sessionId === sessId && recordOriginMatches(rej.canonicalOrigin ?? rej.origin, raw.record, false));
              const rejRawCompat = sessId !== ""
                && meta.rejectedSessionOrigins.some(rej => rej.sessionId === sessId && rej.canonicalOrigin !== undefined && recordOriginMatches(rej.origin, raw.record, false));
              return {
                sKey,
                meta,
                owner,
                sqKey,
                matchedPrimaryDirect,
                matchedPrimarySettledDirect,
                canonQueueMatch,
                rawCompatQueueMatch,
                rejCanon,
                rejRawCompat,
              };
            })
        : [];
      const hasAnyCanonCand = rawCandidates.some(
        c => c.matchedPrimaryDirect
          || c.matchedPrimarySettledDirect
          || c.canonQueueMatch.matchedPrimary
          || c.canonQueueMatch.matchedAlternate
          || c.rejCanon,
      );
      const allowCandRawCompat = stillQueuedTelemetry || (
        !hasAnyCanonCand
        && !isDispatchedRecord(raw.record)
        && raw.record?.status !== "delivery_uncertain"
        && raw.record?.admission !== "dispatch_now"
      );
      const candidates = rawCandidates
        .map(c => {
          const matchedPrimaryQueue = c.canonQueueMatch.matchedPrimary || (allowCandRawCompat && c.rawCompatQueueMatch.matchedPrimary);
          const matchedAlternate = c.canonQueueMatch.matchedAlternate || (allowCandRawCompat && c.rawCompatQueueMatch.matchedAlternate);
          const matchedRejected = c.rejCanon || (allowCandRawCompat && c.rejRawCompat);
          return {
            sKey: c.sKey,
            meta: c.meta,
            owner: c.owner,
            sqKey: c.sqKey,
            matchedPrimary: c.matchedPrimaryDirect || c.matchedPrimarySettledDirect || matchedPrimaryQueue,
            matchedAlternate,
            matchedRejected,
            inFlight: c.matchedPrimaryDirect,
          };
        })
        .filter(c => c.matchedPrimary || c.matchedAlternate || c.matchedRejected);
      const single = !matchesHistoricalAmbiguity && !matchesUnattributed && !matchesMismatchedDequeue && candidates.length === 1 ? candidates[0]! : null;
      const isDeliveryEvidenceTel = raw.record?.status === "dispatched"
        || raw.record?.admission === "dispatch_now"
        || raw.record?.status === "delivery_uncertain";
      const isConflictMatchingTel = isDeliveryEvidenceTel
        || raw.record?.actualTokens != null
        || raw.record?.outcome != null;
      const coordForClassify = this.ledgerCoordinator();
      const singleIsDirectInference = Boolean(single && (single.inFlight || !single.meta.everQueued));
      let hasCompetingDirectReservation = false;
      if (single && singleIsDirectInference && isConflictMatchingTel) {
        const allEntries = this.ledger?.all() ?? null;
        const { pos: rawPos, seq: rawSeq } = this.ledgerPositionAndSeq(raw);
        const rawOrigin = extractRecordOrigin(raw.record);
        if (coordForClassify?.conflictedLegacyDirectCommits.has(raw as object)) {
          hasCompetingDirectReservation = true;
        } else if (
          tracker.revokedDirectConflictOriginsByTask.get(tKey)?.some(
            rev => (!rev.sessionId || rev.sessionId === sessId) && sameImmutableOrigin(rev.origin, rawOrigin),
          )
        ) {
          hasCompetingDirectReservation = true;
        } else if (coordForClassify) {
          for (const resv of coordForClassify.activePreCommitReservations.values()) {
            if (!resv.active || resv.dispatchId !== did || resv.taskId !== taskId || resv.accountScope === single.meta.scope) {
              continue;
            }
            const afterStart = rawPos >= 0
              ? rawPos >= resv.startLedgerPos
              : (rawSeq !== undefined && rawSeq > resv.startSeq);
            if (!afterStart) continue;
            if (resv.resolvedTarget) {
              if (resv.resolvedTarget.kind === "session") {
                if (sessId !== resv.resolvedTarget.sessionId) continue;
              } else if (sessId !== "" && raw.record?.action !== "open_new") {
                continue;
              }
            }
            hasCompetingDirectReservation = true;
            break;
          }
        }
        if (!hasCompetingDirectReservation && allEntries && rawPos >= 0) {
          for (let idx = 0; idx < allEntries.length; idx++) {
            if (idx === rawPos) continue;
            const conflictEv = allEntries[idx] as (Partial<Commit> & { type?: string }) | undefined;
            if (!conflictEv || conflictEv.type !== DISPATCH_LEDGER_EVENT) continue;
            const conflictScope = conflictEv.accountScopeUnscoped === true
              ? undefined
              : ("accountScope" in conflictEv ? conflictEv.accountScope : undefined);
            if (conflictScope === single.meta.scope) continue;
            const pc = conflictEv.preCommitConflict;
            if (!pc) continue;
            if (conflictEv.record?.dispatchId !== did || conflictEv.record?.taskId !== taskId) continue;
            const inWindow = (pc.windowStartPos !== undefined && rawPos >= 0)
              ? rawPos >= pc.windowStartPos
              : (pc.windowStartSeq !== undefined && rawSeq !== undefined
                ? rawSeq > pc.windowStartSeq
                : (pc.eventSeq !== undefined && rawSeq !== undefined && rawSeq >= pc.eventSeq));
            const conflictItems = pc.conflicts && pc.conflicts.length > 0
              ? pc.conflicts
              : [{ eventSeq: pc.eventSeq, sessionId: pc.sessionId, origin: pc.origin }];
            for (const c of conflictItems) {
              if ((c.sessionId ?? "") !== sessId) continue;
              const exactEvent = c.eventSeq !== undefined && rawSeq !== undefined && c.eventSeq === rawSeq && sameRecordOrigin(c.origin, rawOrigin);
              if (exactEvent || (inWindow && sameImmutableOrigin(c.origin, rawOrigin))) {
                hasCompetingDirectReservation = true;
                break;
              }
            }
            if (hasCompetingDirectReservation) break;
          }
        }
      }
      const { pos: rawSettledPos } = this.ledgerPositionAndSeq(raw);
      const singleSettledPos = single ? (tracker.sKeyMeta.get(single.sKey)?.settledPos ?? -1) : -1;
      const competingPostSettledDirectAttempt = Boolean(
        single
        && !single.inFlight
        && single.meta.confirmedDispatched
        && isDispatchedRecord(raw.record)
        && !raw.enqueue
        && !raw.dequeue
        && rawSettledPos >= 0
        && singleSettledPos >= 0
        && allKeys.some(otherKey => {
          if (otherKey === single.sKey) return false;
          const otherMeta = tracker.sKeyMeta.get(otherKey);
          const otherOwner = this.legacyTaskOwners.get(otherKey);
          const otherSqKey = sessId && otherMeta ? legacyScopedQueueKey(otherMeta.scope, did, taskId, sessId) : "";
          const otherEnqPos = otherMeta?.enqueuedPos ?? -1;
          return Boolean(
            otherMeta
            && (otherSqKey ? this.legacyActiveQueueSessionKeys.has(otherSqKey) && !tracker.modernActiveQueueSessionKeys.has(otherSqKey) : (this.legacyActiveQueueKeys.has(otherKey) && !tracker.modernActiveQueueKeys.has(otherKey)))
            && !this.isSessionAttemptConfirmedDispatched(otherMeta, otherKey, sessId)
            && otherEnqPos >= 0
            && rawSettledPos > otherEnqPos
            && ((otherOwner?.sessionId ?? "") === sessId || (!otherOwner?.sessionId && raw.record?.action === "open_new")),
          );
        })
        && (
          Boolean(single.meta.isModernPartition)
          || Boolean(raw.hold)
          || !isPureTelemetryCommit(single.meta.settledRecord, raw.record)
        ),
      );
      const hasCompetingInFlightDirect = Boolean(
        single
        && isConflictMatchingTel
        && (
          hasCompetingDirectReservation
          || competingPostSettledDirectAttempt
          || (
            single.inFlight
            && allKeys.some(otherKey => {
              if (otherKey === single.sKey) return false;
              const otherMeta = tracker.sKeyMeta.get(otherKey);
              const otherOwner = this.legacyTaskOwners.get(otherKey);
              const otherSqKey = sessId && otherMeta ? legacyScopedQueueKey(otherMeta.scope, did, taskId, sessId) : "";
              const isUnsettledLegacyQueue = (otherSqKey ? (this.legacyActiveQueueSessionKeys.has(otherSqKey) && !tracker.modernActiveQueueSessionKeys.has(otherSqKey)) : (this.legacyActiveQueueKeys.has(otherKey) && !tracker.modernActiveQueueKeys.has(otherKey)))
                && !this.isSessionAttemptConfirmedDispatched(tracker.sKeyMeta.get(single.sKey), single.sKey, sessId);
              return Boolean(otherMeta
                && (
                  otherMeta.inFlightDirect
                  || otherMeta.originStates.some(e => e.state === "in_progress")
                  || isUnsettledLegacyQueue
                )
                && !this.isSessionAttemptConfirmedDispatched(otherMeta, otherKey, sessId)
                && ((otherOwner?.sessionId ?? "") === sessId || (!otherOwner?.sessionId && raw.record?.action === "open_new")));
            })
          )
        ),
      );
      const resolved = single
        && !hasCompetingInFlightDirect
        && (single.matchedPrimary || single.matchedAlternate)
        && !this.ambiguousLegacyTaskKeys.has(single.sKey)
        && !isOriginAmbiguousForMeta(single.meta, raw.record, sessId)
        ? single
        : null;

      if (resolved) {
        const rawOrigin = extractRecordOrigin(raw.record);
        const isSuccess = isDispatchedRecord(raw.record);
        const isTerminal = isTerminalLegacyRecord(raw.record);
        if (!resolved.matchedPrimary && resolved.matchedAlternate) {
          const blockedByConfirmedOrInFlight = this.isSessionAttemptConfirmedDispatched(resolved.meta, resolved.sKey, sessId)
            || stillQueuedTelemetry
            || (!isSuccess && hasOtherInProgressOrigin(resolved.meta, rawOrigin));
          if (blockedByConfirmedOrInFlight) {
            if (isTerminal || raw.record?.status === "delivery_uncertain") {
              setOriginDeliveryState(resolved.meta, rawOrigin, isSuccess ? "dispatched" : (isTerminal ? "failed" : "in_progress"));
            }
            // Stale queued telemetry or alternate failure/activity must not overwrite confirmed success or an in-flight primary attempt.
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              preserveSettledRecord: true,
            };
            IGNORED_LEGACY_CLASSIFICATIONS.add(res);
          } else {
            // Winning duplicate instance delivered directly without dequeue: retain prior identity and quarantine stale primary queue.
            promoteAlternateOrigin(resolved.meta, rawOrigin);
            appendQueueOriginSession(resolved.meta, sessId, rawOrigin);
            setOriginDeliveryState(resolved.meta, rawOrigin, isSuccess ? "dispatched" : (isTerminal ? "failed" : "in_progress"));
            this.markQueueSessionInactive(resolved.sKey, resolved.sqKey, tracker);
            this.legacyDequeuedQueueKeys.add(resolved.sqKey);
            if (isSuccess) {
              resolved.meta.confirmedDispatched = true;
              this.legacySettledDispatchedKeys.add(resolved.sKey);
              this.legacySettledQueueKeys.add(resolved.sqKey);
              appendSettledSessionOrigin(resolved.meta, sessId, "dispatched", rawOrigin);
            } else if (isTerminal) {
              this.legacySettledDispatchedKeys.add(resolved.sKey);
              this.legacySettledQueueKeys.add(resolved.sqKey);
              appendSettledSessionOrigin(resolved.meta, sessId, raw.record?.status ?? "target_unavailable", rawOrigin);
            }
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: resolved.sKey,
              quarantineByDispatchSession: null,
            };
          }
        } else {
          const currentAttemptOrigin = resolved.inFlight && resolved.meta.origin ? resolved.meta.origin : rawOrigin;
          const blockedByConfirmedOrInFlight = !stillQueuedTelemetry && (
            (this.isSessionAttemptConfirmedDispatched(resolved.meta, resolved.sKey, sessId) && !isSuccess)
            || (!isSuccess && hasOtherInProgressOrigin(resolved.meta, currentAttemptOrigin))
          );
          const isPreDequeuedInProgressTelemetry = Boolean(
            !raw.enqueue
            && !raw.dequeue
            && !raw.hold
            && resolved.meta.everQueued
            && !resolved.meta.confirmedDispatched
            && !this.legacySettledDispatchedKeys.has(resolved.sKey)
            && this.legacyDequeuedQueueKeys.has(resolved.sqKey)
            && !isDispatchedRecord(raw.record)
            && !isTerminal
            && raw.record?.status === "delivery_uncertain"
            && raw.record?.admission === "none"
            && resolved.meta.originStates.some(
              e => e.state === "in_progress" && recordOriginMatches(e.origin, raw.record, false),
            )
            && (!resolved.meta.preDequeuedRecord || isPureTelemetryCommit(resolved.meta.preDequeuedRecord, raw.record)),
          );
          const isSettledPreDequeuedPureTelemetry = Boolean(
            !raw.enqueue
            && !raw.dequeue
            && !raw.hold
            && resolved.meta.everQueued
            && (this.legacySettledDispatchedKeys.has(resolved.sKey) || resolved.meta.confirmedDispatched)
            && this.legacyDequeuedQueueKeys.has(resolved.sqKey)
            && !isDispatchedRecord(raw.record)
            && !isTerminal
            && raw.record?.status === "delivery_uncertain"
            && raw.record?.admission === "none"
            && recordOriginMatches(resolved.meta.origin, raw.record, false)
            && (!resolved.meta.preDequeuedRecord || isPureTelemetryCommit(resolved.meta.preDequeuedRecord, raw.record)),
          );
          const admissionBlocked = !isPreDequeuedInProgressTelemetry
            && !isSettledPreDequeuedPureTelemetry
            && raw.record?.admission === "none"
            && !resolved.meta.inFlightDirect
            && !((this.legacyDequeuedQueueKeys.has(resolved.sqKey) || resolved.meta.directSettled) && isTerminal);
          if (isSettledPreDequeuedPureTelemetry && !hasOtherInProgressOrigin(resolved.meta, currentAttemptOrigin)) {
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              preserveSettledRecord: true,
              mergeNullTelemetryOnSettled: true,
              isLegacyPureTelemetry: true,
            };
          } else if (blockedByConfirmedOrInFlight) {
            setOriginDeliveryState(resolved.meta, rawOrigin, isTerminal ? "failed" : "in_progress");
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              preserveSettledRecord: true,
            };
            IGNORED_LEGACY_CLASSIFICATIONS.add(res);
          } else if (isPreDequeuedInProgressTelemetry) {
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              mergeTelemetryIntoExisting: true,
              isLegacyPureTelemetry: true,
            };
          } else if (admissionBlocked) {
            this.isolateScopedKeys([resolved.sKey], tracker);
            tracker.ambiguousUnattributedTasks.add(tKey);
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: resolved.sKey,
              quarantineByDispatchSession: null,
            };
            IGNORED_LEGACY_CLASSIFICATIONS.add(res);
          } else if (resolved.meta.inFlightDirect) {
            if (isDeliveryEvidenceTel && !raw.enqueue && !raw.dequeue) {
              this.captureInferredDirectSnapshot(tracker, tKey, resolved.sKey, resolved.meta, raw, did, taskId, sessId, rawOrigin);
            }
            const prevDirectOrigin = resolved.meta.origin;
            const prevDirectOwnerSess = this.legacyTaskOwners.get(resolved.sKey)?.sessionId;
            const canPreserveLegacyDirect = canPreserveDirectAttemptTelemetry(prevDirectOrigin, rawOrigin, sessId, prevDirectOwnerSess);
            resolved.meta.origin = rawOrigin;
            appendLinkedSettledOrigin(resolved.meta, prevDirectOrigin, rawOrigin, sessId, prevDirectOwnerSess);
            advanceDirectOriginState(
              resolved.meta,
              prevDirectOrigin,
              rawOrigin,
              isSuccess ? "dispatched" : (isTerminal ? "failed" : "in_progress"),
            );
            this.legacyTaskOwners.set(resolved.sKey, { scope: resolved.meta.scope, sessionId: sessId });
            if (sessId) {
              appendQueueOriginSession(resolved.meta, sessId, rawOrigin);
              this.registerLegacyQueueOwner(resolved.meta.scope, did, taskId, sessId);
              this.legacyDequeuedQueueKeys.add(resolved.sqKey);
            }
            if (raw.record?.status !== "delivery_uncertain") {
              resolved.meta.inFlightDirect = false;
              if (isSuccess) {
                resolved.meta.directSettled = true;
                resolved.meta.confirmedDispatched = true;
                this.legacySettledDispatchedKeys.add(resolved.sKey);
                if (sessId) {
                  this.legacySettledQueueKeys.add(resolved.sqKey);
                  appendSettledSessionOrigin(resolved.meta, sessId, "dispatched", rawOrigin);
                }
                if (resolved.meta.settledPos === undefined) {
                  const { pos: sPos } = this.ledgerPositionAndSeq(raw);
                  if (sPos >= 0) {
                    resolved.meta.settledPos = sPos;
                    resolved.meta.settledRecord = raw.record;
                  }
                }
              } else if (isTerminal) {
                resolved.meta.directSettled = true;
                this.legacySettledDispatchedKeys.add(resolved.sKey);
                if (sessId) {
                  this.legacySettledQueueKeys.add(resolved.sqKey);
                  appendSettledSessionOrigin(resolved.meta, sessId, raw.record?.status ?? "target_unavailable", rawOrigin);
                }
              }
            }
            const preInFlightPureTelemetry = Boolean(
              raw.record?.status === "delivery_uncertain"
              && !raw.enqueue
              && !raw.dequeue
              && !raw.hold
              && prevDirectOrigin !== undefined
              && sameRecordOrigin(prevDirectOrigin, rawOrigin),
            );
            if (!preInFlightPureTelemetry) {
              appendHistoricalSnapshot(resolved.meta, sessId, raw.record);
            }
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              ...(preInFlightPureTelemetry
                ? { mergeTelemetryIntoExisting: true, isLegacyPureTelemetry: true }
                : { preservePriorTelemetryOnSettlement: true }),
              ...(canPreserveLegacyDirect ? { settlementOriginOverride: prevDirectOrigin } : {}),
            };
            INFERRED_DIRECT_CLASSIFICATIONS.add(res);
          } else if (stillQueuedTelemetry) {
            const settled = sessId
              ? this.legacySettledQueueKeys.has(resolved.sqKey)
              : (this.legacySettledDispatchedKeys.has(resolved.sKey) || resolved.meta.confirmedDispatched);
            const active = (sessId ? this.isSessionQueueActive(resolved.sKey, sessId, tracker, resolved.meta) : this.legacyActiveQueueKeys.has(resolved.sKey)) && !settled;
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: null,
              quarantineByDispatchSession: null,
              ...(settled
                ? { mergeTelemetryIntoExisting: true, filterSupersededOnSettled: true, isLegacyPureTelemetry: true }
                : active
                  ? { isLegacyPureTelemetry: true }
                  : { mergeTelemetryIntoExisting: true, isLegacyPureTelemetry: true }),
            };
          } else if (this.legacyDequeuedQueueKeys.has(resolved.sqKey) || resolved.meta.directSettled) {
            const wasAlreadySettled = this.isScopedQueueSessionSettled(
              resolved.meta, resolved.sKey, resolved.sqKey, sessId, resolved.meta.scope, did, taskId,
            );
            if (wasAlreadySettled && !isTerminal) {
              res = {
                scope: resolved.meta.scope,
                isModern: false,
                quarantineScopedTaskKey: null,
                quarantineByDispatchSession: null,
                preserveSettledRecord: true,
              };
            } else {
              if (!resolved.meta.everQueued && isConflictMatchingTel && !raw.enqueue && !raw.dequeue) {
                this.captureInferredDirectSnapshot(tracker, tKey, resolved.sKey, resolved.meta, raw, did, taskId, sessId, rawOrigin);
              }
              const settledLegacyOrigin = findSettledSessionOriginForCommit(resolved.meta, sessId, raw.record);
              const wasConfirmedDispatched = Boolean(resolved.meta.confirmedDispatched && wasAlreadySettled);
              setOriginDeliveryState(resolved.meta, rawOrigin, isSuccess ? "dispatched" : (isTerminal ? "failed" : "in_progress"));
              if (isSuccess) {
                resolved.meta.confirmedDispatched = true;
                this.legacySettledDispatchedKeys.add(resolved.sKey);
                if (sessId) {
                  this.legacySettledQueueKeys.add(resolved.sqKey);
                  appendSettledSessionOrigin(resolved.meta, sessId, "dispatched", rawOrigin);
                  linkQueuedAliasesToSettledOrigin(resolved.meta, sessId, rawOrigin);
                }
                if (resolved.meta.settledPos === undefined) {
                  const { pos: sPos } = this.ledgerPositionAndSeq(raw);
                  if (sPos >= 0) {
                    resolved.meta.settledPos = sPos;
                    resolved.meta.settledRecord = raw.record;
                  }
                }
              } else if (isTerminal) {
                if (!resolved.meta.settledRecord) resolved.meta.settledRecord = raw.record;
                this.legacySettledDispatchedKeys.add(resolved.sKey);
                if (sessId) {
                  this.legacySettledQueueKeys.add(resolved.sqKey);
                  appendSettledSessionOrigin(resolved.meta, sessId, raw.record?.status ?? "target_unavailable", rawOrigin);
                }
              }
              if (!wasConfirmedDispatched) {
                appendHistoricalSnapshot(resolved.meta, sessId, raw.record);
              } else if (settledLegacyOrigin && !sameRecordOrigin(settledLegacyOrigin, rawOrigin)) {
                appendHistoricalSnapshot(resolved.meta, sessId, raw.record);
                appendRepeatedSettledOriginLink(resolved.meta, rawOrigin, settledLegacyOrigin, sessId);
              }
              res = {
                scope: resolved.meta.scope,
                isModern: false,
                quarantineScopedTaskKey: null,
                quarantineByDispatchSession: null,
                ...(wasConfirmedDispatched
                  ? {
                      mergeTelemetryIntoExisting: true,
                      filterSupersededOnSettled: true,
                      isLegacyPureTelemetry: !raw.enqueue && !raw.dequeue && !raw.hold,
                      ...(settledLegacyOrigin && !sameRecordOrigin(settledLegacyOrigin, rawOrigin)
                        ? { settlementOriginOverride: settledLegacyOrigin }
                        : {}),
                    }
                  : { preservePriorTelemetryOnSettlement: true }),
              };
            }
            if (!resolved.meta.everQueued) INFERRED_DIRECT_CLASSIFICATIONS.add(res);
          } else {
            // Orphan non-queued update for a queued legacy item (no prior dequeue): settle and preserve consistent owner if dispatched.
            const sessSet = sessId ? this.legacyQueueSessionsByTaskKey.get(resolved.sKey) : undefined;
            const hasDistinctOtherSess = Boolean(
              isSuccess
              && sessId
              && sessSet
              && [...sessSet].some(otherSess => otherSess !== sessId),
            );
            this.markQueueSessionInactive(resolved.sKey, resolved.sqKey, tracker);
            this.legacyDequeuedQueueKeys.add(resolved.sqKey);
            if (isSuccess) {
              resolved.meta.confirmedDispatched = true;
              setOriginDeliveryState(resolved.meta, rawOrigin, "dispatched");
              this.legacySettledDispatchedKeys.add(resolved.sKey);
              if (sessId) {
                this.legacySettledQueueKeys.add(resolved.sqKey);
                appendSettledSessionOrigin(resolved.meta, sessId, "dispatched", rawOrigin);
                linkQueuedAliasesToSettledOrigin(resolved.meta, sessId, rawOrigin);
              }
            } else {
              setOriginDeliveryState(resolved.meta, rawOrigin, isTerminal ? "failed" : "in_progress");
              this.ambiguousLegacyTaskKeys.add(resolved.sKey);
            }
            res = {
              scope: resolved.meta.scope,
              isModern: false,
              quarantineScopedTaskKey: hasDistinctOtherSess ? null : resolved.sKey,
              quarantineByDispatchSession: hasDistinctOtherSess
                ? {
                    dispatchId: did,
                    taskId,
                    sessionId: sessId,
                    scopedTaskKey: resolved.sKey,
                    scopedQueueKey: resolved.sqKey,
                    sessionScopedOnly: true,
                  }
                : null,
            };
          }
        }
      } else if (!did || tracker.ambiguousUnattributedTasks.has(tKey) || matchesUnattributed || allKeys.length > 0) {
        const isDeliveryEvidence = raw.record?.status === "dispatched"
          || raw.record?.admission === "dispatch_now"
          || raw.record?.status === "delivery_uncertain";
        const hasSettledMatchingAccount = allKeys.some(k => {
          const m = tracker.sKeyMeta.get(k);
          if (!this.isSessionAttemptConfirmedDispatched(m, k, sessId)) return false;
          if (!m) return false;
          const owner = this.legacyTaskOwners.get(k);
          const sqKeySettled = sessId ? legacyScopedQueueKey(m.scope, did, taskId, sessId) : "";
          const ownsSettledSessQueue = Boolean(sessId && this.legacyQueueOwners.has(sqKeySettled));
          const sameSession = !sessId
            ? (!owner?.sessionId && raw.record?.action === "open_new")
            : ((m.settledRecord?.selectedSessionId ?? "") === sessId || (!ownsSettledSessQueue && (owner?.sessionId ?? "") === sessId));
          if (!sameSession) return false;
          const queueSessMatch = ownsSettledSessQueue
            ? this.matchSessionQueueOrigins(m, sessId, raw.record, false, "canonical_only")
            : { matchedPrimary: false, matchedAlternate: false };
          const originExact = queueSessMatch.matchedPrimary
            || queueSessMatch.matchedAlternate
            || recordOriginMatches(m.origin, raw.record, false)
            || m.alternateOrigins.some(alt => recordOriginMatches(alt, raw.record, false));
          if (!originExact) return false;
          if (!m.settledRecord) return true;
          return !raw.hold && !m.isModernPartition && isPureTelemetryCommit(m.settledRecord, raw.record);
        });
        const { pos: curRawPosChk } = this.ledgerPositionAndSeq(raw);
        const alternateDeliveryConflict = Boolean(
          did
          && !matchesHistoricalAmbiguity
          && !matchesUnattributed
          && candidates.length > 1
          && (
            candidates.some(c => c.matchedAlternate || c.matchedRejected)
            || candidates.filter(c => this.isSessionQueueActive(c.sKey, sessId, tracker, c.meta)).length > 1
          )
          && isDeliveryEvidence,
        );
        const unattributedDeliveryConflict = Boolean(
          did && !alternateDeliveryConflict && matchesUnattributed && isDeliveryEvidence,
        );
        const singleRejectedDeliveryConflict = Boolean(
          did
          && !alternateDeliveryConflict
          && !unattributedDeliveryConflict
          && !matchesHistoricalAmbiguity
          && !matchesUnattributed
          && candidates.length === 1
          && candidates[0]!.matchedRejected
          && !candidates[0]!.matchedPrimary
          && !candidates[0]!.matchedAlternate
          && isDeliveryEvidence,
        );
        const inFlightDirectTargets = did && isDeliveryEvidence
          ? allKeys
              .map(sKey => ({
                sKey,
                meta: tracker.sKeyMeta.get(sKey)!,
                owner: this.legacyTaskOwners.get(sKey),
                sqKey: sessId ? legacyScopedQueueKey(tracker.sKeyMeta.get(sKey)?.scope, did, taskId, sessId) : "",
              }))
              .filter(x => Boolean(x.meta
                && (
                  x.meta.inFlightDirect
                  || x.meta.originStates.some(e => e.state === "in_progress")
                  || (
                    (x.sqKey ? this.legacyActiveQueueSessionKeys.has(x.sqKey) && !tracker.modernActiveQueueSessionKeys.has(x.sqKey) : (this.legacyActiveQueueKeys.has(x.sKey) && !tracker.modernActiveQueueKeys.has(x.sKey)))
                    && (
                      !hasSettledMatchingAccount
                      || (
                        competingPostSettledDirectAttempt
                        && (x.meta.enqueuedPos ?? -1) >= 0
                        && curRawPosChk > (x.meta.enqueuedPos ?? -1)
                      )
                    )
                  )
                )
                && !this.isSessionAttemptConfirmedDispatched(x.meta, x.sKey, sessId)
                && ((x.owner?.sessionId ?? "") === sessId || (x.sqKey !== "" && this.legacyQueueOwners.has(x.sqKey)) || (!x.owner?.sessionId && raw.record?.action === "open_new"))))
          : [];
        const inFlightDirectConflict = Boolean(
          did
          && !alternateDeliveryConflict
          && !unattributedDeliveryConflict
          && !singleRejectedDeliveryConflict
          && inFlightDirectTargets.length > 0,
        );
        if (did && isDispatchedRecord(raw.record) && !raw.enqueue && !raw.dequeue && !hasSettledMatchingAccount) {
          this.recordUnattributedDirectSession(tracker, tKey, sessId);
        }
        if (alternateDeliveryConflict) {
          // A rejected or duplicate identity collided across accounts: record ambiguous origin and isolate pending conflicting queues.
          const conflictOrigin = extractRecordOrigin(raw.record);
          appendAmbiguousOrigin(tracker, tKey, conflictOrigin, sessId || undefined);
          for (const cand of candidates) {
            appendMetaAmbiguousOrigin(cand.meta, conflictOrigin, sessId || undefined);
            if (!this.isSessionAttemptConfirmedDispatched(cand.meta, cand.sKey, sessId) && cand.meta.originStates.some(e => e.state === "in_progress")) {
              this.markQuarantineOnQueueFallback(cand.meta, sessId || undefined);
            }
          }
          for (const x of inFlightDirectTargets) {
            appendMetaAmbiguousOrigin(x.meta, conflictOrigin, sessId || undefined);
            this.markQuarantineOnQueueFallback(x.meta, sessId || undefined);
          }
          const activeConflictKeys = candidates
            .filter(c => this.isSessionQueueActive(c.sKey, sessId, tracker, c.meta))
            .filter(c => !hasOtherClearInProgressOrigin(c.meta, conflictOrigin, sessId || undefined) && !this.isSessionAttemptConfirmedDispatched(c.meta, c.sKey, sessId))
            .map(c => c.sKey);
          const quarantined = this.isolateScopedKeys(activeConflictKeys, tracker, true, sessId || undefined);
          const builtQ = this.buildSessionAwareQuarantineRes(quarantined, tracker, did, taskId, sessId, null);
          res = {
            scope: undefined,
            isModern: false,
            quarantineScopedTaskKey: builtQ.quarantineScopedTaskKey,
            quarantineByDispatchSession: builtQ.quarantineByDispatchSession,
          };
          if (builtQ.extraScopedTaskKeys.length > 0) EXTRA_QUARANTINE_SCOPED_KEYS.set(res, builtQ.extraScopedTaskKeys);
          if (builtQ.extraCrossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, builtQ.extraCrossTargets);
        } else if (unattributedDeliveryConflict) {
          const conflictOrigin = extractRecordOrigin(raw.record);
          const conflictKeys = this.matchingActiveUnattributedKeys(tracker, allKeys, did, taskId, sessId, raw.record, conflictOrigin, true);
          for (const x of inFlightDirectTargets) {
            appendMetaAmbiguousOrigin(x.meta, conflictOrigin, sessId || undefined);
            this.markQuarantineOnQueueFallback(x.meta, sessId || undefined);
          }
          const preIsoUnattrLegacyKeys = new Set(conflictKeys.filter(k => {
            const kMeta = tracker.sKeyMeta.get(k);
            const kSqKey = sessId && kMeta ? legacyScopedQueueKey(kMeta.scope, did, taskId, sessId) : "";
            return kSqKey
              ? (this.legacyActiveQueueSessionKeys.has(kSqKey) && !tracker.modernActiveQueueSessionKeys.has(kSqKey))
              : (this.legacyActiveQueueKeys.has(k) && !tracker.modernActiveQueueKeys.has(k));
          }));
          const quarantined = this.isolateScopedKeys(conflictKeys, tracker, conflictKeys.length > 0, sessId || undefined);
          const legacyUnattrUncertain = quarantined.filter(k => preIsoUnattrLegacyKeys.has(k));
          const builtQ = this.buildSessionAwareQuarantineRes(quarantined, tracker, did, taskId, sessId, null);
          res = {
            scope: undefined,
            isModern: false,
            quarantineScopedTaskKey: builtQ.quarantineScopedTaskKey,
            quarantineByDispatchSession: builtQ.quarantineByDispatchSession,
            ...(legacyUnattrUncertain.length > 0 ? { uncertainReplayAccountScopeKeys: legacyUnattrUncertain } : {}),
          };
          if (builtQ.extraScopedTaskKeys.length > 0) EXTRA_QUARANTINE_SCOPED_KEYS.set(res, builtQ.extraScopedTaskKeys);
          if (builtQ.extraCrossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, builtQ.extraCrossTargets);
        } else if (singleRejectedDeliveryConflict) {
          const rejCand = candidates[0]!;
          const conflictOrigin = extractRecordOrigin(raw.record);
          if (!this.isSessionAttemptConfirmedDispatched(rejCand.meta, rejCand.sKey, sessId) && rejCand.meta.originStates.some(e => e.state === "in_progress")) {
            this.markQuarantineOnQueueFallback(rejCand.meta, sessId || undefined);
          }
          const toIso = this.isSessionQueueActive(rejCand.sKey, sessId, tracker, rejCand.meta)
            && !hasOtherClearInProgressOrigin(rejCand.meta, conflictOrigin, sessId || undefined)
            && !this.isSessionAttemptConfirmedDispatched(rejCand.meta, rejCand.sKey, sessId)
            ? [rejCand.sKey]
            : [];
          const quarantined = this.isolateScopedKeys(toIso, tracker, toIso.length > 0, sessId || undefined);
          const builtQ = this.buildSessionAwareQuarantineRes(quarantined, tracker, did, taskId, sessId, null);
          res = {
            scope: undefined,
            isModern: false,
            quarantineScopedTaskKey: builtQ.quarantineScopedTaskKey,
            quarantineByDispatchSession: builtQ.quarantineByDispatchSession,
          };
          if (builtQ.extraScopedTaskKeys.length > 0) EXTRA_QUARANTINE_SCOPED_KEYS.set(res, builtQ.extraScopedTaskKeys);
          if (builtQ.extraCrossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, builtQ.extraCrossTargets);
        } else if (inFlightDirectConflict) {
          // Real unattributable delivery evidence during an in-flight direct dispatch (e.g. differing snapshotDigest):
          // retain ambiguous evidence and block pending external deliver() without misattributing the receipt.
          const conflictOrigin = extractRecordOrigin(raw.record);
          appendAmbiguousOrigin(tracker, tKey, conflictOrigin, sessId || undefined, tracker.ambiguousUnattributedEntries);
          const conflictKeys: string[] = [];
          for (const x of inFlightDirectTargets) {
            appendMetaAmbiguousOrigin(x.meta, conflictOrigin, sessId || undefined);
            this.markQuarantineOnQueueFallback(x.meta, sessId || undefined);
            if (this.isSessionQueueActive(x.sKey, sessId, tracker, x.meta) && !hasOtherClearInProgressOrigin(x.meta, conflictOrigin, sessId || undefined)) {
              conflictKeys.push(x.sKey);
            }
          }
          for (const c of candidates) {
            appendMetaAmbiguousOrigin(c.meta, conflictOrigin, sessId || undefined);
            if (!this.isSessionAttemptConfirmedDispatched(c.meta, c.sKey, sessId) && c.meta.originStates.some(e => e.state === "in_progress")) {
              this.markQuarantineOnQueueFallback(c.meta, sessId || undefined);
            }
            if (this.isSessionQueueActive(c.sKey, sessId, tracker, c.meta) && !hasOtherClearInProgressOrigin(c.meta, conflictOrigin, sessId || undefined) && !this.isSessionAttemptConfirmedDispatched(c.meta, c.sKey, sessId)) {
              if (!conflictKeys.includes(c.sKey)) conflictKeys.push(c.sKey);
            }
          }
          const preIsoLegacyKeys = new Set(conflictKeys.filter(k => {
            const kMeta = tracker.sKeyMeta.get(k);
            const kSqKey = sessId && kMeta ? legacyScopedQueueKey(kMeta.scope, did, taskId, sessId) : "";
            return kSqKey
              ? (this.legacyActiveQueueSessionKeys.has(kSqKey) && !tracker.modernActiveQueueSessionKeys.has(kSqKey))
              : (this.legacyActiveQueueKeys.has(k) && !tracker.modernActiveQueueKeys.has(k));
          }));
          const quarantined = this.isolateScopedKeys(conflictKeys, tracker, conflictKeys.length > 0, sessId || undefined);
          const legacyQuarantinedForUncertain = quarantined.filter(k => preIsoLegacyKeys.has(k));
          const builtQ = this.buildSessionAwareQuarantineRes(quarantined, tracker, did, taskId, sessId, null);
          res = {
            scope: undefined,
            isModern: false,
            quarantineScopedTaskKey: builtQ.quarantineScopedTaskKey,
            quarantineByDispatchSession: builtQ.quarantineByDispatchSession,
            ...(legacyQuarantinedForUncertain.length > 0 ? { uncertainReplayAccountScopeKeys: legacyQuarantinedForUncertain } : {}),
          };
          if (builtQ.extraScopedTaskKeys.length > 0) EXTRA_QUARANTINE_SCOPED_KEYS.set(res, builtQ.extraScopedTaskKeys);
          if (builtQ.extraCrossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, builtQ.extraCrossTargets);
        } else {
          // Cold-replay recovery: if an unattributed direct delivery succeeded without dequeue on an unsettled legacy queue
          // and no matching account already settled that session+identity, isolate matching legacy queues even if preCommitConflict failed to persist.
          const conflictOrigin = extractRecordOrigin(raw.record);
          const directActiveQueueKeys = did && isDispatchedRecord(raw.record) && !raw.enqueue && !raw.dequeue && !hasSettledMatchingAccount
            ? allKeys.filter(sKey => {
                const m = tracker.sKeyMeta.get(sKey);
                const owner = this.legacyTaskOwners.get(sKey);
                const sqKey = sessId && m ? legacyScopedQueueKey(m.scope, did, taskId, sessId) : "";
                return Boolean(
                  m
                  && m.everQueued
                  && !this.isSessionAttemptConfirmedDispatched(m, sKey, sessId)
                  && (sqKey
                    ? (this.legacyActiveQueueSessionKeys.has(sqKey) && !tracker.modernActiveQueueSessionKeys.has(sqKey))
                    : (this.legacyActiveQueueKeys.has(sKey) && !tracker.modernActiveQueueKeys.has(sKey)))
                  && (!sessId || this.legacyQueueOwners.has(sqKey) || !owner?.sessionId || owner.sessionId === sessId)
                  && !hasOtherClearInProgressOrigin(m, conflictOrigin, sessId || undefined),
                );
              })
            : [];
          const quarantined = directActiveQueueKeys.length > 0
            ? this.isolateScopedKeys(directActiveQueueKeys, tracker, true, sessId || undefined)
            : [];
          const builtQ = this.buildSessionAwareQuarantineRes(quarantined, tracker, did, taskId, sessId, null);
          // Decouple unattributable or multi-account ambiguous telemetry from queue liveness: ignore telemetry without corrupting other accounts.
          res = {
            scope: undefined,
            isModern: false,
            quarantineScopedTaskKey: builtQ.quarantineScopedTaskKey,
            quarantineByDispatchSession: builtQ.quarantineByDispatchSession,
            ...(quarantined.length > 0 ? { uncertainReplayAccountScopeKeys: quarantined } : {}),
          };
          if (builtQ.extraScopedTaskKeys.length > 0) EXTRA_QUARANTINE_SCOPED_KEYS.set(res, builtQ.extraScopedTaskKeys);
          if (builtQ.extraCrossTargets.length > 0) EXTRA_CROSS_TASK_QUARANTINES.set(res, builtQ.extraCrossTargets);
        }
        IGNORED_LEGACY_CLASSIFICATIONS.add(res);
      } else if (raw.record?.status === "delivery_uncertain") {
        // First-seen legacy direct dispatch in progress: retain in-flight state until dispatched/terminal commit completes.
        const sKey = legacyScopedTaskKey(undefined, did, taskId);
        const meta = this.ensureScopedMeta(tKey, sKey, undefined, did, taskId);
        const rawOrigin = extractRecordOrigin(raw.record);
        meta.inFlightDirect = true;
        meta.origin = rawOrigin;
        setOriginDeliveryState(meta, rawOrigin, "in_progress");
        this.legacyTaskOwners.set(sKey, { scope: undefined, sessionId: sessId });
        res = { scope: undefined, isModern: false, quarantineScopedTaskKey: null, quarantineByDispatchSession: null };
      } else if (isDispatchedRecord(raw.record)) {
        const sKey = legacyScopedTaskKey(undefined, did, taskId);
        const meta = this.ensureScopedMeta(tKey, sKey, undefined, did, taskId);
        const rawOrigin = extractRecordOrigin(raw.record);
        meta.directSettled = true;
        meta.confirmedDispatched = true;
        meta.origin = rawOrigin;
        if (meta.settledPos === undefined) {
          const { pos: sPos } = this.ledgerPositionAndSeq(raw);
          if (sPos >= 0) {
            meta.settledPos = sPos;
            meta.settledRecord = raw.record;
          }
        }
        setOriginDeliveryState(meta, rawOrigin, "dispatched");
        this.legacyTaskOwners.set(sKey, { scope: undefined, sessionId: sessId });
        if (did && !raw.enqueue && !raw.dequeue) {
          this.recordUnattributedDirectSession(tracker, tKey, sessId);
        }
        if (sessId) {
          const sqKey = this.registerLegacyQueueOwner(undefined, did, taskId, sessId);
          appendQueueOriginSession(meta, sessId, rawOrigin);
          this.legacyDequeuedQueueKeys.add(sqKey);
          this.legacySettledQueueKeys.add(sqKey);
          appendSettledSessionOrigin(meta, sessId, "dispatched", rawOrigin);
        }
        this.legacySettledDispatchedKeys.add(sKey);
        res = { scope: undefined, isModern: false, quarantineScopedTaskKey: null, quarantineByDispatchSession: null };
      } else if (raw.record?.status === "queued" || raw.record?.admission === "enqueue") {
        tracker.ambiguousUnattributedTasks.add(tKey);
        res = { scope: undefined, isModern: false, quarantineScopedTaskKey: null, quarantineByDispatchSession: null };
        IGNORED_LEGACY_CLASSIFICATIONS.add(res);
      } else {
        tracker.ambiguousUnattributedTasks.add(tKey);
        res = { scope: undefined, isModern: false, quarantineScopedTaskKey: null, quarantineByDispatchSession: null };
      }
    }
    this.commitClassifications.set(raw as object, res);
    return res;
  }

  private quarantineLegacyQueueEntries(
    match: {
      dispatchId: string;
      taskId?: string;
      sessionId?: string;
      scopedTaskKey?: string | null;
      scopedQueueKey?: string | null;
      sessionScopedOnly?: boolean;
    },
  ): void {
    if (match.sessionScopedOnly && match.scopedQueueKey) {
      this.quarantinedLegacyQueueKeys.add(match.scopedQueueKey);
    } else if (match.scopedTaskKey) {
      this.quarantinedLegacyScopedKeys.add(match.scopedTaskKey);
    }
    const targetSessions = match.sessionId !== undefined ? [match.sessionId] : [...this.queues.keys()];
    for (const sid of targetSessions) {
      const list = this.queues.get(sid);
      if (!list) continue;
      const kept: QueuedDispatchItem[] = [];
      let changed = false;
      for (const entry of list) {
        const shouldRemove = this.legacyQueuedItems.has(entry)
          && entry.dispatchId === match.dispatchId
          && (match.taskId === undefined || entry.taskId === match.taskId)
          && (
            match.scopedTaskKey == null
            || (typeof entry.taskId === "string"
              && legacyScopedTaskKey(entry.accountScope, entry.dispatchId, entry.taskId) === match.scopedTaskKey)
          );
        if (shouldRemove) {
          this.quarantinedLegacyQueueObjects.add(entry);
          changed = true;
        } else {
          kept.push(entry);
        }
      }
      if (changed) {
        if (kept.length > 0) this.queues.set(sid, kept);
        else this.queues.delete(sid);
      }
    }
  }

  private commitAccountScope(raw: Partial<Commit>): string | null | undefined {
    // Pure scope inspection: commit() calls this before ledger persistence succeeds, so it must never mutate lifecycle state.
    if (raw.accountScopeUnscoped === true) return undefined;
    if ("accountScope" in raw) return raw.accountScope;
    if (raw.enqueue && "accountScope" in raw.enqueue) return raw.enqueue.accountScope;
    return undefined;
  }

  /** Writes the transition to the ledger (if any) before mutating memory, while holding non-reentrant reservations/claims across subscriber callbacks. */
  private commit(rawChange: Commit, commitAt = this.resolveCommitTimestamp()): void {
    let supersededTargetsWritten: HoldSupersededTarget[] | undefined;
    let change = rawChange;
    if (rawChange.hold) {
      const cleared = this.clearedHoldTargets.get(rawChange.hold.sessionId);
      if (cleared && cleared.length > 0) {
        const list = cleared.filter(t => t.signature !== rawChange.hold!.signature);
        if (list.length > 0) {
          supersededTargetsWritten = list;
          const sigList = [...new Set(list.map(t => t.signature))];
          const existingTargets = rawChange.hold.supersedesTargets ?? [];
          const mergedTargets: HoldSupersededTarget[] = [...existingTargets];
          for (const itemTarget of list) {
            if (!mergedTargets.some(m => holdTargetKey(m.signature, m.dispatchId, m.seq) === holdTargetKey(itemTarget.signature, itemTarget.dispatchId, itemTarget.seq))) {
              mergedTargets.push(itemTarget);
            }
          }
          change = {
            ...rawChange,
            hold: {
              ...rawChange.hold,
              supersedes: rawChange.hold.supersedes
                ? [...new Set([...rawChange.hold.supersedes, ...sigList])]
                : sigList,
              supersedesTargets: mergedTargets,
            },
          };
        }
      }
    }
    const claim = change.confirmedSession;
    const dispatchId = change.record.dispatchId;
    const coord = this.ledgerCoordinator();
    coord?.reservedIds.add(dispatchId);
    if (claim) {
      const existing = this.confirmedOpenNewSessions.get(claim.key)
        ?? this.claimingOpenNewSessions.get(claim.key)
        ?? coord?.confirmedOpenNewSessions.get(claim.key)
        ?? coord?.claimingOpenNewSessions.get(claim.key);
      if (existing && existing !== claim.dispatchId) {
        throw new Error(`duplicate open_new session claim ${claim.key}`);
      }
      this.claimingOpenNewSessions.set(claim.key, claim.dispatchId);
      coord?.claimingOpenNewSessions.set(claim.key, claim.dispatchId);
    }
    const localSeq = this.ledger ? undefined : ++this.commitSeq;
    const order = ++this.pendingOrderSeq;
    const prevPending = this.pendingCommits.get(dispatchId);
    if (change.enqueue) {
      const enqScope = this.commitAccountScope(change);
      this.pendingEnqueueCommits.set(change, { sessionId: change.enqueue.sessionId, accountScope: enqScope });
      coord?.pendingEnqueueScopedSessions.set(change, { scopeKey: scopeCacheKey(enqScope), sessionId: change.enqueue.sessionId });
    }
    const entry = { change, order };
    if (!change.conflictHoldOnly) {
      this.pendingCommits.set(dispatchId, entry);
    }
    this.pendingOwnRecords.add(change.record);
    this.pendingCommitByRecord.set(change.record, entry);
    const ledgerLenBefore = this.ledger ? this.ledger.all().length : 0;
    let persisted = false;
    let persistedSeq: number | undefined = localSeq;
    const findPersistedCommit = (): { seq?: number } | undefined => {
      if (!this.ledger) return undefined;
      const recs = this.ledger.all() as readonly Record<string, unknown>[];
      for (let idx = ledgerLenBefore; idx < recs.length; idx++) {
        const ev = recs[idx];
        if (!ev || ev.type !== DISPATCH_LEDGER_EVENT || ev.at !== commitAt) continue;
        if (ev.record === (change.record as unknown)) return ev as { seq?: number };
      }
      return undefined;
    };
    try {
      const appended = this.ledger?.append(DISPATCH_LEDGER_EVENT, change as unknown as Record<string, unknown>, commitAt);
      if (appended && typeof appended.seq === "number" && Number.isFinite(appended.seq)) {
        persistedSeq = appended.seq;
      }
      persisted = true;
    } catch (err) {
      const persistedEv = findPersistedCommit();
      persisted = Boolean(persistedEv);
      if (persistedEv) {
        if (typeof persistedEv.seq === "number" && Number.isFinite(persistedEv.seq)) {
          persistedSeq = persistedEv.seq;
        }
        // Ledger disk/record commit succeeded before a synchronous subscriber threw: catch up earlier seqs first, then promote memory.
        this.inCommitPostSync += 1;
        try {
          this.syncFromLedger(change.record);
          if (change.conflictHoldOnly ? !this.appliedHoldOnlyRecords.has(change.record) : !this.appliedOwnRecords.has(change.record)) {
            this.apply(change, persistedSeq, order);
          }
        } finally {
          this.inCommitPostSync -= 1;
        }
      } else {
        if (change.preCommitConflict?.quarantineQueue) {
          const pc = change.preCommitConflict;
          const tracker = getLegacyTracker(this);
          const qEntry = {
            dispatchId,
            taskId: change.record.taskId,
            ...(pc.sessionId ? { sessionId: pc.sessionId } : {}),
            scopedTaskKey: pc.scopedTaskKey,
            accountScope: this.accountScope,
            uncertainRecord: change.record,
          };
          coord?.quarantinedConflictQueues.set(pc.scopedTaskKey, qEntry);
          this.isolateScopedKeys([pc.scopedTaskKey], tracker, true);
          this.quarantineLegacyQueueEntries(qEntry);
          const cur = this.records.get(dispatchId);
          if (!cur || cur.status === "queued") {
            this.records.set(dispatchId, change.record);
          }
        }
        if (change.enqueue) {
          this.pendingEnqueueCommits.delete(change);
          coord?.pendingEnqueueScopedSessions.delete(change);
        }
      }
      throw err;
    } finally {
      this.pendingOwnRecords.delete(change.record);
      this.pendingCommitByRecord.delete(change.record);
      if (this.pendingCommits.get(dispatchId) === entry) {
        if (prevPending) this.pendingCommits.set(dispatchId, prevPending);
        else this.pendingCommits.delete(dispatchId);
      }
      if (claim) {
        if (this.claimingOpenNewSessions.get(claim.key) === claim.dispatchId) {
          this.claimingOpenNewSessions.delete(claim.key);
        }
        if (coord?.claimingOpenNewSessions.get(claim.key) === claim.dispatchId) {
          coord.claimingOpenNewSessions.delete(claim.key);
        }
      }
    }
    if (persisted && this.ledger) {
      this.inCommitPostSync += 1;
      try {
        this.syncFromLedger(change.record);
      } finally {
        this.inCommitPostSync -= 1;
      }
    }
    if ((persisted || !this.ledger) && (change.conflictHoldOnly ? !this.appliedHoldOnlyRecords.has(change.record) : !this.appliedOwnRecords.has(change.record))) {
      this.inCommitPostSync += 1;
      try {
        this.apply(change, persistedSeq, order);
      } finally {
        this.inCommitPostSync -= 1;
      }
    }
    if ((persisted || !this.ledger) && change.hold && supersededTargetsWritten) {
      const cleared = this.clearedHoldTargets.get(change.hold.sessionId);
      if (cleared) {
        const writtenKeys = new Set(supersededTargetsWritten.map(t => holdTargetKey(t.signature, t.dispatchId, t.seq)));
        const remaining = cleared.filter(t => !writtenKeys.has(holdTargetKey(t.signature, t.dispatchId, t.seq)));
        if (remaining.length === 0) this.clearedHoldTargets.delete(change.hold.sessionId);
        else this.clearedHoldTargets.set(change.hold.sessionId, remaining);
      }
    }
  }

  private findLinkedSettlementOrigins(record: Partial<DispatchRecord>): readonly LinkedSettledOriginEntry[] {
    const did = typeof record.dispatchId === "string" ? record.dispatchId : "";
    const taskId = typeof record.taskId === "string" ? record.taskId : "";
    if (!did) return [];
    const tracker = ENGINE_LEGACY_TRACKERS.get(this);
    const meta = tracker?.sKeyMeta.get(legacyScopedTaskKey(this.accountScope, did, taskId));
    return meta?.linkedSettledOrigins ?? [];
  }

  private findRevokedTelemetryEntries(record: Partial<DispatchRecord>): readonly RevokedInferredRecordEntry[] {
    const did = typeof record.dispatchId === "string" ? record.dispatchId : "";
    const taskId = typeof record.taskId === "string" ? record.taskId : "";
    if (!did) return [];
    const tracker = ENGINE_LEGACY_TRACKERS.get(this);
    const meta = tracker?.sKeyMeta.get(legacyScopedTaskKey(this.accountScope, did, taskId));
    if (!meta?.revokedInferredRecords) return [];
    return meta.revokedInferredRecords
      .filter(r => recordOriginMatches(r.origin, record, false) && isPureTelemetryCommit(r.record, record));
  }

  private matchesWinnerOrRestoredIdentity(
    existing: DispatchRecord | undefined,
    incoming: Partial<DispatchRecord>,
    incomingSess: string,
    opts: {
      allowClockAdvance?: boolean;
      isModernScoped?: boolean;
      revokedEntries?: readonly RevokedInferredRecordEntry[];
      linkedSettlementOrigins?: readonly LinkedSettledOriginEntry[];
    },
  ): { matchesExact: boolean; matchedRevokedRestored: boolean } {
    if (!existing) return { matchesExact: false, matchedRevokedRestored: false };
    const sameTaskAndSess = existing.taskId === incoming.taskId && (existing.selectedSessionId ?? "") === incomingSess;
    if (!sameTaskAndSess) return { matchesExact: false, matchedRevokedRestored: false };
    const matchesExact = recordOriginMatches(extractRecordOrigin(existing), incoming, Boolean(opts.allowClockAdvance));
    if (matchesExact) return { matchesExact: true, matchedRevokedRestored: false };
    const matchedLinkedSettlement = Boolean(
      opts.linkedSettlementOrigins
      && opts.linkedSettlementOrigins.some(
        link => (!link.sessionId || !incomingSess || link.sessionId === incomingSess)
          && recordOriginMatches(link.fromOrigin, incoming, false)
          && recordOriginMatches(link.toOrigin, existing, false),
      ),
    );
    if (matchedLinkedSettlement) return { matchesExact: true, matchedRevokedRestored: false };
    const matchedRevokedRestored = Boolean(
      opts.isModernScoped
      && opts.revokedEntries
      && opts.revokedEntries.some(
        entry => entry.restoredOrigin !== undefined && recordOriginMatches(entry.restoredOrigin, existing, false),
      ),
    );
    return { matchesExact: false, matchedRevokedRestored };
  }

  private updateIdentityTelemetryState(
    idKey: string,
    recordToStore: DispatchRecord,
    seq: number,
    isPureTelemetry: boolean,
    priorLookupKey?: string | null,
  ): void {
    let existingIdState = this.telemetryByIdentityKey.get(idKey);
    const inheritedPriorState = priorLookupKey && priorLookupKey !== idKey
      ? this.telemetryByIdentityKey.get(priorLookupKey)
      : undefined;
    const hasAnyTelemetry = recordToStore.actualTokens !== null
      || recordToStore.actualBillingTokens !== null
      || recordToStore.outcome !== null
      || isDispatchedRecord(recordToStore)
      || isTerminalLegacyRecord(recordToStore);
    if (!isPureTelemetry && !hasAnyTelemetry && !inheritedPriorState) return;
    if (!existingIdState) {
      existingIdState = {
        record: inheritedPriorState?.record ?? recordToStore,
        seq: inheritedPriorState ? Math.max(seq, inheritedPriorState.seq) : seq,
        supersededActuals: new Set(inheritedPriorState?.supersededActuals),
        supersededBilling: new Set(inheritedPriorState?.supersededBilling),
        supersededOutcomes: [...(inheritedPriorState?.supersededOutcomes ?? [])],
      };
      this.telemetryByIdentityKey.set(idKey, existingIdState);
      if (!inheritedPriorState) {
        return;
      }
    } else if (inheritedPriorState) {
      for (const a of inheritedPriorState.supersededActuals) existingIdState.supersededActuals.add(a);
      for (const b of inheritedPriorState.supersededBilling) existingIdState.supersededBilling.add(b);
      for (const o of inheritedPriorState.supersededOutcomes) {
        if (!existingIdState.supersededOutcomes.some(curO => outcomeSemanticsEqual(curO, o))) {
          existingIdState.supersededOutcomes.push(o);
        }
      }
    }
    if (isPureTelemetry) {
      if (recordToStore.actualTokens !== null) {
        existingIdState.supersededActuals.delete(recordToStore.actualTokens);
      }
      if (recordToStore.actualBillingTokens !== null) {
        existingIdState.supersededBilling.delete(recordToStore.actualBillingTokens);
      }
      if (recordToStore.outcome !== null) {
        existingIdState.supersededOutcomes = existingIdState.supersededOutcomes.filter(
          o => !outcomeSemanticsEqual(o, recordToStore.outcome),
        );
      }
    }
    if (existingIdState.record.actualTokens !== null && recordToStore.actualTokens !== existingIdState.record.actualTokens) {
      existingIdState.supersededActuals.add(existingIdState.record.actualTokens);
    }
    if (existingIdState.record.actualBillingTokens !== null && recordToStore.actualBillingTokens !== existingIdState.record.actualBillingTokens) {
      existingIdState.supersededBilling.add(existingIdState.record.actualBillingTokens);
    }
    if (existingIdState.record.outcome !== null && !outcomeSemanticsEqual(recordToStore.outcome, existingIdState.record.outcome)) {
      existingIdState.supersededOutcomes.push(existingIdState.record.outcome);
    }
    if (seq >= existingIdState.seq) {
      existingIdState.record = recordToStore;
      existingIdState.seq = seq;
    }
  }

  private applyNonWinnerTelemetry(
    rawRecord: Partial<DispatchRecord>,
    idKey: string,
    overrideIdKey: string | null,
    seq: number,
    opts: {
      isModernCommit: boolean;
      telemetryOnly?: boolean;
      telemetryUpdate?: ScopedTelemetryUpdate;
      revokedInferredTelemetryList?: readonly Partial<DispatchRecord>[];
      revokedBillingBaselines?: readonly Partial<DispatchRecord>[];
      mergeNullTelemetryOnSettled?: boolean;
      rawRecordObj?: object;
    },
  ): void {
    const rawOriginForNonWinner = extractRecordOrigin(rawRecord);
    const resolvedPrior = this.findPriorSessionIdentityTelemetryState(
      rawRecord.dispatchId ?? "",
      rawRecord.taskId ?? "",
      rawRecord.selectedSessionId ?? "",
      rawOriginForNonWinner,
      rawRecord,
      overrideIdKey,
      this.accountScope,
    );
    const priorIdState = resolvedPrior?.state;
    const effectiveOverrideKey = overrideIdKey ?? (resolvedPrior && resolvedPrior.key !== idKey ? resolvedPrior.key : null);
    const frozenRaw: DispatchRecord = Object.freeze({
      ...(rawRecord as DispatchRecord),
      actualBillingTokens: rawRecord.actualBillingTokens ?? null,
      shadowAdvice: rawRecord.shadowAdvice ?? null,
      outcome: rawRecord.outcome ?? null,
    });
    const targetForIdentity = priorIdState?.record ?? frozenRaw;
    let updatedIdentityRec = targetForIdentity;
    if (opts.revokedInferredTelemetryList && opts.revokedInferredTelemetryList.length > 0) {
      const revList = opts.revokedInferredTelemetryList;
      const keepActual = rawRecord.actualTokens !== undefined && !revList.some(rev => rawRecord.actualTokens === rev.actualTokens)
        ? rawRecord.actualTokens
        : targetForIdentity.actualTokens;
      const keepBilling = rawRecord.actualBillingTokens !== undefined && !revList.some(rev => rawRecord.actualBillingTokens === rev.actualBillingTokens)
        ? rawRecord.actualBillingTokens
        : targetForIdentity.actualBillingTokens;
      const keepOutcome = rawRecord.outcome && !revList.some(rev => outcomeSemanticsEqual(rawRecord.outcome, rev.outcome))
        ? rawRecord.outcome
        : targetForIdentity.outcome;
      updatedIdentityRec = applyRecordTelemetryFields(targetForIdentity, {
        actualTokens: keepActual,
        actualBillingTokens: keepBilling,
        outcome: keepOutcome,
      }, targetForIdentity);
    } else if (opts.isModernCommit && opts.telemetryOnly && opts.telemetryUpdate) {
      const normalizedTelUpdate = normalizeScopedTelemetryUpdate(
        opts.telemetryUpdate,
        targetForIdentity,
        opts.revokedBillingBaselines,
      );
      updatedIdentityRec = applyScopedTelemetryUpdate(
        targetForIdentity,
        normalizedTelUpdate,
        targetForIdentity,
        opts.revokedBillingBaselines,
      );
    } else if (opts.mergeNullTelemetryOnSettled) {
      updatedIdentityRec = mergeUnsetTelemetryRecord(targetForIdentity, rawRecord);
    } else {
      updatedIdentityRec = filterSupersededTelemetry(targetForIdentity, rawRecord, priorIdState);
    }
    this.updateIdentityTelemetryState(idKey, updatedIdentityRec, seq, true, effectiveOverrideKey);
    if (effectiveOverrideKey && effectiveOverrideKey !== idKey && updatedIdentityRec.status === "dispatched") {
      this.updateIdentityTelemetryState(effectiveOverrideKey, updatedIdentityRec, seq, true, null);
    }
    if (updatedIdentityRec.status === "dispatched" && updatedIdentityRec.selectedSessionId) {
      this.syncConfirmedSessionWinnerTelemetry(this.accountScope, updatedIdentityRec, seq);
    }
    if (opts.rawRecordObj) {
      this.appliedOwnRecords.add(opts.rawRecordObj);
    }
    this.appliedOwnRecords.add(rawRecord);
  }

  private resolveActiveHold(sessionId: string, cardOverride?: SessionCard): string | undefined {
    const primary = this.holds.get(sessionId);
    if (!primary) return undefined;
    if (!cardOverride) return primary;
    const liveSig = activitySignature(cardOverride);
    if (primary === liveSig) return primary;
    const bucket = this.sameTimestampHoldCandidates.get(sessionId);
    const liveParsed = parseActivitySignature(liveSig);
    const primaryMeta = this.holdMeta.get(sessionId);
    if (bucket && liveParsed && bucket.lastActivityAt === liveParsed.lastActivityAt) {
      let match: typeof bucket.entries[number] | undefined;
      for (const e of bucket.entries) {
        if (e.signature !== liveSig || this.revokedHoldSources.has(e.sourceObj)) continue;
        if (!match || (e.seq ?? e.order) >= (match.seq ?? match.order)) {
          match = e;
        }
      }
      if (match) {
        const promotedMeta: HoldMetaEntry = {
          dispatchId: match.dispatchId,
          signature: match.signature,
          ...(match.seq !== undefined ? { seq: match.seq } : {}),
          order: match.order,
          sourceObj: match.sourceObj,
          ...(primaryMeta && primaryMeta.sourceObj !== match.sourceObj ? { prev: primaryMeta } : {}),
        };
        this.holds.set(sessionId, match.signature);
        this.holdMeta.set(sessionId, promotedMeta);
        this.sameTimestampHoldCandidates.delete(sessionId);
        return match.signature;
      }
    }
    if (primary === liveSig) {
      this.sameTimestampHoldCandidates.delete(sessionId);
    }
    return primary;
  }

  private recordSessionHold(
    hold: NonNullable<Commit["hold"]>,
    dispatchId: string,
    seq?: number,
    sourceObj?: object,
  ): void {
    if (this.inCommitPostSync === 0) {
      const cleared = this.clearedHoldTargets.get(hold.sessionId);
      if (cleared) {
        const remaining = cleared.filter(
          t => !(t.signature === hold.signature && (!t.dispatchId || !dispatchId || t.dispatchId === dispatchId)),
        );
        if (remaining.length === 0) this.clearedHoldTargets.delete(hold.sessionId);
        else this.clearedHoldTargets.set(hold.sessionId, remaining);
      }
    }
    const prevSig = this.holds.get(hold.sessionId);
    const prevEntry = this.holdMeta.get(hold.sessionId);
    const incParsed = parseActivitySignature(hold.signature);
    const prevParsed = prevSig !== undefined ? parseActivitySignature(prevSig) : null;
    const needSameTsLiveSig = Boolean(
      this.inCommitPostSync === 0
      && incParsed
      && prevParsed
      && incParsed.lastActivityAt === prevParsed.lastActivityAt
      && prevSig !== undefined
      && prevSig !== hold.signature,
    );
    const liveCard = needSameTsLiveSig ? this.snapshots.get(hold.sessionId) : undefined;
    const liveSig = liveCard ? activitySignature(liveCard) : undefined;
    const src = sourceObj ?? hold;
    const order = ++this.holdOrderSeq;
    const recordSameTsCandidate = (
      sig: string,
      entrySeq: number | undefined,
      entryOrder: number,
      didVal: string,
      entrySrc: object,
    ) => {
      if (!incParsed) return;
      let bucket = this.sameTimestampHoldCandidates.get(hold.sessionId);
      if (!bucket || bucket.lastActivityAt !== incParsed.lastActivityAt) {
        bucket = { lastActivityAt: incParsed.lastActivityAt, entries: [] };
        this.sameTimestampHoldCandidates.set(hold.sessionId, bucket);
      }
      const existing = bucket.entries.find(e => e.signature === sig);
      if (existing) {
        if (entrySeq !== undefined) existing.seq = entrySeq;
        existing.order = entryOrder;
        existing.dispatchId = didVal;
        existing.sourceObj = entrySrc;
      } else {
        bucket.entries.push({
          signature: sig,
          ...(entrySeq !== undefined ? { seq: entrySeq } : {}),
          order: entryOrder,
          dispatchId: didVal,
          sourceObj: entrySrc,
        });
      }
    };
    if (incParsed && (!prevParsed || incParsed.lastActivityAt > prevParsed.lastActivityAt)) {
      this.sameTimestampHoldCandidates.delete(hold.sessionId);
      const existingSupBucket = this.supersededSameTsHolds.get(hold.sessionId);
      const supBucket = existingSupBucket && existingSupBucket.lastActivityAt === incParsed.lastActivityAt
        ? existingSupBucket
        : (!existingSupBucket || incParsed.lastActivityAt > existingSupBucket.lastActivityAt)
          ? {
              lastActivityAt: incParsed.lastActivityAt,
              signatures: new Set<string>(),
              targetKeys: new Set<string>(),
              consumedSupersedeTargets: new Set<string>(),
              supersededSignatureDispatches: new Set<string>(),
              boundLegacyClaims: new Map<string, string>(),
            }
          : existingSupBucket;
      if (supBucket && supBucket.lastActivityAt === incParsed.lastActivityAt) {
        for (const s of hold.supersedes ?? []) {
          if (s !== hold.signature) supBucket.signatures.add(s);
        }
        for (const t of hold.supersedesTargets ?? []) {
          const tk = holdTargetKey(t.signature, t.dispatchId, t.seq);
          supBucket.targetKeys.add(tk);
          supBucket.consumedSupersedeTargets.add(tk);
          if (t.dispatchId) supBucket.supersededSignatureDispatches.add(`${t.signature}|${t.dispatchId}`);
        }
        supBucket.signatures.delete(hold.signature);
        this.supersededSameTsHolds.set(hold.sessionId, supBucket);
      }
      recordSameTsCandidate(hold.signature, seq, order, dispatchId, src);
    } else if (incParsed && prevParsed && incParsed.lastActivityAt === prevParsed.lastActivityAt) {
      let supBucket = this.supersededSameTsHolds.get(hold.sessionId);
      if (!supBucket || supBucket.lastActivityAt < incParsed.lastActivityAt) {
        supBucket = {
          lastActivityAt: incParsed.lastActivityAt,
          signatures: new Set<string>(),
          targetKeys: new Set<string>(),
          consumedSupersedeTargets: new Set<string>(),
          supersededSignatureDispatches: new Set<string>(),
          boundLegacyClaims: new Map<string, string>(),
        };
        this.supersededSameTsHolds.set(hold.sessionId, supBucket);
      }
      const incTargetKey = holdTargetKey(hold.signature, dispatchId, seq);
      const incSigDispatchKey = dispatchId ? `${hold.signature}|${dispatchId}` : "";
      const hasBoundTargets = Array.isArray(hold.supersedesTargets) && hold.supersedesTargets.length > 0;
      const incomingSigDispatchSuperseded = Boolean(incSigDispatchKey && supBucket.supersededSignatureDispatches.has(incSigDispatchKey));
      const isSupersededIncoming = supBucket.targetKeys.has(incTargetKey)
        || supBucket.signatures.has(hold.signature)
        || incomingSigDispatchSuperseded;
      const prevTargetKey = prevSig !== undefined && prevEntry ? holdTargetKey(prevSig, prevEntry.dispatchId, prevEntry.seq) : "";
      const legacyClaimKey = `${dispatchId}|${hold.signature}|${prevSig ?? ""}`;
      const boundLegacyTarget = !hasBoundTargets ? supBucket.boundLegacyClaims.get(legacyClaimKey) : undefined;
      const legacyClaimAlreadyBoundElsewhere = Boolean(
        !hasBoundTargets
        && prevSig !== undefined
        && boundLegacyTarget !== undefined
        && (boundLegacyTarget !== prevTargetKey || supBucket.consumedSupersedeTargets.has(boundLegacyTarget)),
      );
      const staleSeqForLegacy = Boolean(
        !hasBoundTargets && seq !== undefined && prevEntry?.seq !== undefined && seq < prevEntry.seq,
      );
      const matchingBoundTargets = hasBoundTargets && prevSig !== undefined && prevSig !== hold.signature && prevEntry !== undefined
        ? hold.supersedesTargets!.filter(t => {
            if (t.signature !== prevSig || t.dispatchId !== prevEntry.dispatchId) return false;
            if (t.seq !== undefined && prevEntry.seq !== undefined && t.seq !== prevEntry.seq) return false;
            const boundKey = holdTargetKey(prevSig, prevEntry.dispatchId, t.seq ?? prevEntry.seq);
            return !supBucket!.consumedSupersedeTargets.has(boundKey) && !supBucket!.consumedSupersedeTargets.has(holdTargetKey(prevSig, prevEntry.dispatchId, prevEntry.seq));
          })
        : [];
      const supersedesPrev = prevSig !== undefined && prevSig !== hold.signature && (
        hasBoundTargets
          ? matchingBoundTargets.length > 0
          : Boolean(
              Array.isArray(hold.supersedes)
              && hold.supersedes.includes(prevSig)
              && !supBucket.targetKeys.has(incTargetKey)
              && !incomingSigDispatchSuperseded
              && !legacyClaimAlreadyBoundElsewhere
              && !staleSeqForLegacy
            )
      );
      if (supersedesPrev) {
        if (hasBoundTargets && prevEntry) {
          for (const t of matchingBoundTargets) {
            supBucket.consumedSupersedeTargets.add(holdTargetKey(prevSig!, prevEntry.dispatchId, t.seq ?? prevEntry.seq));
            supBucket.targetKeys.add(holdTargetKey(prevSig!, prevEntry.dispatchId, prevEntry.seq));
          }
          supBucket.consumedSupersedeTargets.add(holdTargetKey(prevSig!, prevEntry.dispatchId, prevEntry.seq));
        } else if (!hasBoundTargets && prevEntry) {
          supBucket.boundLegacyClaims.set(legacyClaimKey, prevTargetKey);
          supBucket.consumedSupersedeTargets.add(prevTargetKey);
        }
        if (Array.isArray(hold.supersedes)) {
          for (const s of hold.supersedes) {
            if (s !== hold.signature) supBucket.signatures.add(s);
          }
        }
        supBucket.signatures.delete(hold.signature);
        supBucket.targetKeys.delete(incTargetKey);
      } else if (
        !hasBoundTargets
        && Array.isArray(hold.supersedes)
        && hold.supersedes.length > 0
        && !isSupersededIncoming
        && !legacyClaimAlreadyBoundElsewhere
        && !staleSeqForLegacy
      ) {
        for (const s of hold.supersedes) {
          if (s !== hold.signature) supBucket.signatures.add(s);
        }
      }
      // Reject late non-matching holds that were explicitly superseded on the same timestamp when no matching live snapshot forces recovery.
      if (
        prevSig !== undefined
        && prevSig !== hold.signature
        && isSupersededIncoming
        && !supersedesPrev
        && liveSig !== hold.signature
      ) {
        return;
      }
      // Do not let a late non-matching same-timestamp signature overwrite or pollute a current live-matching hold
      // unless the incoming hold explicitly supersedes prevSig's active target.
      if (prevSig !== undefined && prevSig !== hold.signature && liveSig !== undefined && prevSig === liveSig && !supersedesPrev) {
        return;
      }
      const reconstructedLowerTurn = Boolean(
        prevSig !== undefined
        && prevSig !== hold.signature
        && incParsed.turnCount < prevParsed.turnCount
        && (supersedesPrev || (liveSig !== undefined && hold.signature === liveSig && prevSig !== liveSig && !hasBoundTargets)),
      );
      if (reconstructedLowerTurn || supersedesPrev) {
        if (supersedesPrev && prevSig !== undefined && prevSig !== hold.signature) {
          supBucket.signatures.add(prevSig);
          if (prevEntry) {
            supBucket.targetKeys.add(holdTargetKey(prevSig, prevEntry.dispatchId, prevEntry.seq));
            supBucket.consumedSupersedeTargets.add(holdTargetKey(prevSig, prevEntry.dispatchId, prevEntry.seq));
            if (prevEntry.dispatchId) supBucket.supersededSignatureDispatches.add(`${prevSig}|${prevEntry.dispatchId}`);
          }
        }
        const curBucket = this.sameTimestampHoldCandidates.get(hold.sessionId);
        if (supersedesPrev && curBucket && curBucket.lastActivityAt === incParsed.lastActivityAt) {
          for (const e of curBucket.entries) {
            if (e.signature !== hold.signature) {
              supBucket.signatures.add(e.signature);
              supBucket.targetKeys.add(holdTargetKey(e.signature, e.dispatchId, e.seq));
              supBucket.consumedSupersedeTargets.add(holdTargetKey(e.signature, e.dispatchId, e.seq));
              if (e.dispatchId) supBucket.supersededSignatureDispatches.add(`${e.signature}|${e.dispatchId}`);
            }
          }
        }
        this.sameTimestampHoldCandidates.delete(hold.sessionId);
        recordSameTsCandidate(hold.signature, seq, order, dispatchId, src);
      } else {
        if (prevEntry && prevSig !== undefined) {
          recordSameTsCandidate(prevSig, prevEntry.seq, prevEntry.order ?? 0, prevEntry.dispatchId, prevEntry.sourceObj);
        }
        recordSameTsCandidate(hold.signature, seq, order, dispatchId, src);
        if (prevSig !== undefined && prevSig !== hold.signature && isHoldSignatureOlderThan(hold.signature, prevSig)) {
          const isRebuiltSnapshotHold = Boolean(
            liveSig !== undefined
            && hold.signature === liveSig
            && prevSig !== liveSig
            && (seq === undefined || prevEntry?.seq === undefined || seq >= prevEntry.seq),
          );
          if (!isRebuiltSnapshotHold) {
            return;
          }
        }
      }
    } else if (prevSig !== undefined && prevSig !== hold.signature && isHoldSignatureOlderThan(hold.signature, prevSig)) {
      return;
    }
    const nextEntry: HoldMetaEntry = {
      dispatchId,
      signature: hold.signature,
      ...(seq !== undefined ? { seq } : {}),
      order,
      sourceObj: src,
      ...(prevEntry && prevEntry.sourceObj !== src ? { prev: prevEntry } : prevEntry?.prev ? { prev: prevEntry.prev } : {}),
    };
    this.holds.set(hold.sessionId, hold.signature);
    this.holdMeta.set(hold.sessionId, nextEntry);
  }

  private applyHoldOnlyConflict(change: Partial<Commit>, seq?: number, sourceObj?: object): void {
    const rec = change.record;
    const did = typeof rec?.dispatchId === "string" ? rec.dispatchId : "";
    const taskId = typeof rec?.taskId === "string" ? rec.taskId : "";
    const commitScope = this.commitAccountScope(change);
    if (commitScope !== this.accountScope) return;
    if (change.hold) {
      this.recordSessionHold(change.hold, did, seq, sourceObj);
    }
    if (change.confirmedSession) {
      const coord = this.ledgerCoordinator();
      if (!this.confirmedOpenNewSessions.has(change.confirmedSession.key)) {
        this.confirmedOpenNewSessions.set(change.confirmedSession.key, change.confirmedSession.dispatchId);
      }
      if (coord && !coord.confirmedOpenNewSessions.has(change.confirmedSession.key)) {
        coord.confirmedOpenNewSessions.set(change.confirmedSession.key, change.confirmedSession.dispatchId);
      }
    }
    if (did) {
      const targetSessions = change.hold?.sessionId ? [change.hold.sessionId] : [...this.queues.keys()];
      for (const sid of targetSessions) {
        const list = this.queues.get(sid);
        if (!list) continue;
        const kept: QueuedDispatchItem[] = [];
        for (const item of list) {
          if (item.dispatchId === did && (!taskId || item.taskId === taskId) && item.accountScope === commitScope) {
            this.quarantinedQueueItems.add(item);
            this.quarantinedLegacyQueueObjects.add(item);
          } else {
            kept.push(item);
          }
        }
        if (kept.length !== list.length) {
          if (kept.length > 0) this.queues.set(sid, kept);
          else this.queues.delete(sid);
        }
      }
    }
    if (rec && typeof rec === "object") {
      this.appliedHoldOnlyRecords.add(rec);
    }
    this.pendingEnqueueCommits.delete(change as Commit);
    this.ledgerCoordinator()?.pendingEnqueueScopedSessions.delete(change as Commit);
  }

  private apply(
    change: Commit,
    seq?: number,
    order?: number,
    fromReplay = false,
    rawSourceObj?: object,
    isModernCommit = !fromReplay,
    isLegacyPureTelemetry = false,
    priorIdentityLookupKey?: string | null,
  ): void {
    if (change.conflictHoldOnly) {
      this.applyHoldOnlyConflict(change, seq, rawSourceObj ?? (change as object));
      return;
    }
    const id = change.record.dispatchId;
    const existingBeforeApply = this.records.get(id);
    const liveScope = change.accountScopeUnscoped === true ? undefined : change.accountScope;
    const liveSyncInfo = !fromReplay ? this.syncModernCommitLifecycle(change, liveScope) : undefined;
    const prevSeq = this.appliedCommitSeq.get(id) ?? 0;
    const isUnheldNonLifecycle = !change.enqueue && !change.dequeue && !change.hold && !change.confirmedSession && !change.preCommitConflict;
    const revokedEntries = liveSyncInfo?.revokedInferredEntries ?? this.findRevokedTelemetryEntries(change.record);
    const revokedBaselines = liveSyncInfo?.revokedBillingBaselines
      ?? (revokedEntries.length > 0 ? revokedEntries.map(e => e.record) : []);
    const liveRevokedTelemetryList = liveSyncInfo?.revokedInferredTelemetryList;
    const effectiveLegacyPureTel = Boolean(isLegacyPureTelemetry || liveSyncInfo?.isLegacyPureTelemetry);
    const rawSess = change.dequeue?.sessionId ?? change.enqueue?.sessionId ?? change.record.selectedSessionId ?? "";
    const rawOrigin = extractRecordOrigin(change.record);
    const rawIdKey = recordIdentityKey(id, change.record.taskId, rawSess, rawOrigin);
    const isOwnModernScope = ("accountScope" in change || change.accountScopeUnscoped === true) && liveScope === this.accountScope;
    const linkedSettlementOrigins = this.findLinkedSettlementOrigins(change.record);
    const identityCheck = existingBeforeApply
      ? this.matchesWinnerOrRestoredIdentity(existingBeforeApply, change.record, rawSess, {
          allowClockAdvance: Boolean(liveSyncInfo?.settlementOriginOverride),
          isModernScoped: isOwnModernScope,
          revokedEntries,
          linkedSettlementOrigins,
        })
      : { matchesExact: true, matchedRevokedRestored: false };
    const existingMatchesWinnerIdentity = !existingBeforeApply || identityCheck.matchesExact || identityCheck.matchedRevokedRestored;
    const isPureTelemetry = Boolean(
      isModernCommit
      && isUnheldNonLifecycle
      && existingBeforeApply
      && existingMatchesWinnerIdentity
      && isPureTelemetryCommit(existingBeforeApply, change.record),
    );
    const effectivePriorLookupKey = priorIdentityLookupKey ?? (
      liveSyncInfo?.settlementOriginOverride
        ? recordIdentityKey(id, change.record.taskId, rawSess, liveSyncInfo.settlementOriginOverride)
        : null
    );
    const livePriorNonWinner = !fromReplay && isUnheldNonLifecycle && existingBeforeApply && !existingMatchesWinnerIdentity
      ? this.findPriorSessionIdentityTelemetryState(id, change.record.taskId, rawSess, rawOrigin, change.record, effectivePriorLookupKey, liveScope)
      : undefined;
    if (!fromReplay && isUnheldNonLifecycle && existingBeforeApply && !existingMatchesWinnerIdentity && (
      change.telemetryOnly
      || effectiveLegacyPureTel
      || liveSyncInfo?.mergeTelemetryIntoExisting
      || (liveRevokedTelemetryList?.length ?? 0) > 0
      || revokedBaselines.length > 0
      || (livePriorNonWinner?.state ?? this.telemetryByIdentityKey.get(rawIdKey))?.record.status === change.record.status
    )) {
      const effSeq = seq ?? this.appliedCommitSeq.get(id) ?? ++this.commitSeq;
      const nonWinnerOverrideKey = effectivePriorLookupKey
        ?? (livePriorNonWinner && livePriorNonWinner.key !== rawIdKey ? livePriorNonWinner.key : null);
      this.applyNonWinnerTelemetry(change.record, rawIdKey, nonWinnerOverrideKey, effSeq, {
        isModernCommit,
        telemetryOnly: change.telemetryOnly,
        telemetryUpdate: change.telemetryUpdate,
        revokedInferredTelemetryList: liveRevokedTelemetryList,
        revokedBillingBaselines: revokedBaselines,
        mergeNullTelemetryOnSettled: liveSyncInfo?.mergeNullTelemetryOnSettled,
        rawRecordObj: change.record,
      });
      this.pendingEnqueueCommits.delete(change);
      this.ledgerCoordinator()?.pendingEnqueueScopedSessions.delete(change);
      return;
    }
    let detectedTelemetryUpdate: ScopedTelemetryUpdate | undefined = change.telemetryUpdate
      ? normalizeScopedTelemetryUpdate(change.telemetryUpdate, existingBeforeApply, revokedBaselines)
      : undefined;
    if (!detectedTelemetryUpdate && isPureTelemetry && existingBeforeApply) {
      const actualChanged = change.record.actualTokens !== existingBeforeApply.actualTokens;
      const billingChanged = change.record.actualBillingTokens !== existingBeforeApply.actualBillingTokens;
      const outcomeChanged = !outcomeSemanticsEqual(change.record.outcome, existingBeforeApply.outcome);
      if (actualChanged || billingChanged || outcomeChanged) {
        detectedTelemetryUpdate = {
          hasActual: actualChanged,
          hasBillingActual: billingChanged,
          ...(actualChanged ? {
            actualTokens: change.record.actualTokens,
            estimateRelativeError: change.record.estimateRelativeError,
          } : {}),
          ...(billingChanged ? {
            actualBillingTokens: change.record.actualBillingTokens,
          } : {}),
          hasOutcome: outcomeChanged,
          ...(outcomeChanged ? { outcome: change.record.outcome } : {}),
        };
      }
    }
    const isTelemetryApply = Boolean(change.telemetryOnly || change.telemetryUpdate || isPureTelemetry || effectiveLegacyPureTel);
    let recordToApply = change.record;
    if (existingBeforeApply && identityCheck.matchedRevokedRestored && !change.telemetryOnly && liveRevokedTelemetryList && liveRevokedTelemetryList.length > 0) {
      const revList = liveRevokedTelemetryList;
      const keepActual = change.record.actualTokens !== undefined && !revList.some(rev => change.record.actualTokens === rev.actualTokens)
        ? change.record.actualTokens
        : existingBeforeApply.actualTokens;
      const keepBilling = change.record.actualBillingTokens !== undefined && !revList.some(rev => change.record.actualBillingTokens === rev.actualBillingTokens)
        ? change.record.actualBillingTokens
        : existingBeforeApply.actualBillingTokens;
      const keepOutcome = change.record.outcome && !revList.some(rev => outcomeSemanticsEqual(change.record.outcome, rev.outcome))
        ? change.record.outcome
        : existingBeforeApply.outcome;
      recordToApply = applyRecordTelemetryFields(existingBeforeApply, {
        actualTokens: keepActual,
        actualBillingTokens: keepBilling,
        outcome: keepOutcome,
      }, existingBeforeApply);
    }
    const resolvedEffectivePriorLookupKey = effectivePriorLookupKey;
    if (!(existingBeforeApply && identityCheck.matchedRevokedRestored && !change.telemetryOnly && liveRevokedTelemetryList && liveRevokedTelemetryList.length > 0)) {
      if (existingBeforeApply && change.telemetryOnly && detectedTelemetryUpdate) {
        recordToApply = applyScopedTelemetryUpdate(existingBeforeApply, detectedTelemetryUpdate, existingBeforeApply, revokedBaselines);
      } else if (
        existingBeforeApply
        && (
          liveSyncInfo?.filterSupersededOnSettled
          || (!fromReplay && isUnheldNonLifecycle && isPureTelemetry && existingBeforeApply.status === "dispatched")
        )
      ) {
        const livePrior = this.findPriorSessionIdentityTelemetryState(id, change.record.taskId, rawSess, rawOrigin, change.record, resolvedEffectivePriorLookupKey, liveScope);
        recordToApply = filterSupersededTelemetry(existingBeforeApply, change.record, livePrior?.state);
      } else if (!fromReplay && liveSyncInfo?.preservePriorTelemetryOnSettlement && !liveSyncInfo?.preserveSettledRecord) {
        const livePrior = this.findPriorSessionIdentityTelemetryState(id, change.record.taskId, rawSess, rawOrigin, change.record, resolvedEffectivePriorLookupKey, liveScope);
        recordToApply = resolveSettlementPriorTelemetry(
          recordToApply,
          change.record,
          livePrior?.state,
          existingMatchesWinnerIdentity ? existingBeforeApply : undefined,
        );
      }
    }
    const incomingTaskMeta = getLegacyTracker(this).sKeyMeta.get(legacyScopedTaskKey(liveScope, id, change.record.taskId));
    const incomingWasQueuedOrInFlight = Boolean(
      change.dequeue
      || change.enqueue
      || isPriorQueuedOrInFlightAttempt(incomingTaskMeta, change.record, rawSess),
    );
    const existingWinnerProtected = Boolean(
      existingBeforeApply
      && existingBeforeApply.status === "dispatched"
      && !existingMatchesWinnerIdentity
      && (
        !isDispatchedRecord(change.record)
        || incomingWasQueuedOrInFlight
        || Boolean(liveSyncInfo?.preserveSettledRecord)
        || this.telemetryByIdentityKey.has(rawIdKey)
        || Boolean(resolvedEffectivePriorLookupKey && this.telemetryByIdentityKey.has(resolvedEffectivePriorLookupKey))
        || (
          typeof change.record.createdAt === "number"
          && typeof existingBeforeApply.createdAt === "number"
          && change.record.createdAt < existingBeforeApply.createdAt
        )
      ),
    );
    const existingDispatchedNoDowngrade = Boolean(
      existingBeforeApply
      && existingBeforeApply.status === "dispatched"
      && !identityCheck.matchedRevokedRestored
      && !change.telemetryOnly
      && !effectiveLegacyPureTel
      && !liveSyncInfo?.filterSupersededOnSettled
      && !isPureTelemetry
      && !isDispatchedRecord(change.record),
    );
    const existingImmutableTerminal = Boolean(
      existingBeforeApply
      && (isTerminalLegacyRecord(existingBeforeApply)
        || existingBeforeApply.status === "clarify"
        || existingBeforeApply.status === "approval_required"),
    );
    const sameTaskAndSessForDowngrade = Boolean(
      existingBeforeApply
      && existingBeforeApply.taskId === change.record.taskId
      && ((existingBeforeApply.selectedSessionId ?? "") === rawSess || rawSess === ""),
    );
    const existingTerminalNoUncertainDowngrade = Boolean(
      existingImmutableTerminal
      && sameTaskAndSessForDowngrade
      && change.record.status === "delivery_uncertain"
      && !identityCheck.matchedRevokedRestored
      && !change.telemetryOnly
      && !effectiveLegacyPureTel
      && !isPureTelemetry,
    );
    const skipClobberingWinner = Boolean(
      existingWinnerProtected
      || existingDispatchedNoDowngrade
      || existingTerminalNoUncertainDowngrade
      || (!fromReplay && change.telemetryOnly && existingBeforeApply && !existingMatchesWinnerIdentity),
    );
    if (order !== undefined && !skipClobberingWinner) {
      const prevOrder = this.appliedOrderById.get(id) ?? 0;
      if (order > prevOrder) this.appliedOrderById.set(id, order);
    }
    if (!skipClobberingWinner && (seq === undefined || seq >= prevSeq)) {
      this.records.set(id, recordToApply);
      if (!fromReplay) {
        this.ownCommittedRecord.set(change.record, recordToApply);
      }
      if (seq !== undefined) {
        this.appliedCommitSeq.set(id, seq);
        if (!isTelemetryApply) {
          this.lastNonTelemetryCommitSeqByDispatch.set(id, seq);
        }
      }
    }
    const winnerScopeMatch = liveScope === this.accountScope;
    const winnerSqKey = rawSess ? legacyScopedQueueKey(liveScope, id, recordToApply.taskId, rawSess) : "";
    const isSiblingSettledWinner = Boolean(
      existingBeforeApply
      && existingBeforeApply.status === "dispatched"
      && winnerSqKey
      && this.legacyQueueOwners.has(winnerSqKey)
      && this.isSeparateSettledSiblingSessionQueue({
        dispatchId: id,
        taskId: recordToApply.taskId,
        sessionId: rawSess,
        accountScope: liveScope,
      }, existingBeforeApply),
    );
    let recordForSiblingState = recordToApply;
    let siblingPriorKey: string | null = null;
    if (winnerScopeMatch && !change.preCommitConflict && rawSess && isSiblingSettledWinner) {
      const resolvedSib = this.findPriorSessionIdentityTelemetryState(
        id,
        change.record.taskId,
        rawSess,
        rawOrigin,
        change.record,
        effectivePriorLookupKey,
        liveScope,
      );
      const matchingSiblingWinner = this.confirmedWinnersByQueueKey.get(winnerSqKey)
        ?.filter(e => recordOriginMatches(extractRecordOrigin(e.record), change.record, true))
        .sort((a, b) => b.seq - a.seq)[0];
      const sibStateSeq = resolvedSib?.state.seq ?? -Infinity;
      const winSeq = matchingSiblingWinner?.seq ?? -Infinity;
      const priorConfirmedSibling = (
        resolvedSib?.state.record.status === "dispatched" && sibStateSeq >= winSeq
          ? resolvedSib.state.record
          : matchingSiblingWinner?.record
      ) ?? (resolvedSib?.state.record.status === "dispatched" ? resolvedSib.state.record : undefined);
      siblingPriorKey = resolvedSib?.key
        ?? (priorConfirmedSibling
          ? recordIdentityKey(id, priorConfirmedSibling.taskId, rawSess, extractRecordOrigin(priorConfirmedSibling))
          : null);
      const priorSibIdState = resolvedSib?.state
        ?? (siblingPriorKey ? this.telemetryByIdentityKey.get(siblingPriorKey) : undefined);
      if (priorConfirmedSibling && recordToApply.status === "dispatched") {
        recordForSiblingState = priorSibIdState
          ? filterSupersededTelemetry(priorConfirmedSibling, change.record, priorSibIdState)
          : mergeTelemetryRecord(priorConfirmedSibling, change.record);
      } else if (priorSibIdState && recordToApply.status === "dispatched") {
        recordForSiblingState = resolveSettlementPriorTelemetry(recordToApply, change.record, priorSibIdState);
      }
    }
    const resolvedPriorLookupKey = siblingPriorKey ?? effectivePriorLookupKey;
    if (!change.preCommitConflict && (!(skipClobberingWinner && !isTelemetryApply) || (winnerScopeMatch && isSiblingSettledWinner))) {
      const effSess = change.enqueue?.sessionId ?? change.dequeue?.sessionId ?? recordForSiblingState.selectedSessionId ?? "";
      const idKey = recordIdentityKey(id, recordForSiblingState.taskId, effSess, extractRecordOrigin(recordForSiblingState));
      const effSeq = seq ?? this.appliedCommitSeq.get(id) ?? 0;
      this.updateIdentityTelemetryState(idKey, recordForSiblingState, effSeq, isTelemetryApply, resolvedPriorLookupKey);
      if (rawIdKey !== idKey && recordForSiblingState.status === "dispatched") {
        this.updateIdentityTelemetryState(rawIdKey, recordForSiblingState, effSeq, isTelemetryApply, resolvedPriorLookupKey ?? idKey);
      }
    }
    if (winnerScopeMatch && !change.preCommitConflict && !change.telemetryOnly && rawSess && recordToApply.status === "dispatched") {
      this.recordConfirmedDispatchSessionRecord(liveScope, recordToApply, rawSess);
    }
    if (winnerScopeMatch && !change.preCommitConflict && !change.telemetryOnly && rawSess && recordToApply.status !== "queued" && recordToApply.status !== "dispatched") {
      const effOutcomeSeq = seq ?? this.appliedCommitSeq.get(id) ?? ++this.commitSeq;
      this.recordSessionSettledOutcome(liveScope, recordToApply, rawSess, effOutcomeSeq);
    }
    if (winnerScopeMatch && !change.preCommitConflict && rawSess && recordForSiblingState.status === "dispatched") {
      const effWinnerSeq = seq ?? this.appliedCommitSeq.get(id) ?? 0;
      if (isTelemetryApply) {
        this.syncConfirmedSessionWinnerTelemetry(liveScope, recordForSiblingState, effWinnerSeq);
      } else if (!skipClobberingWinner || isSiblingSettledWinner) {
        this.recordConfirmedSessionWinner(liveScope, recordForSiblingState, rawSess, effWinnerSeq);
      }
    }
    if (detectedTelemetryUpdate && seq !== undefined && !skipClobberingWinner) {
      let teleList = this.telemetryHistoryByDispatch.get(id);
      if (!teleList) {
        teleList = [];
        this.telemetryHistoryByDispatch.set(id, teleList);
      }
      teleList.push({
        seq,
        taskId: recordToApply.taskId,
        sessionId: recordToApply.selectedSessionId ?? "",
        update: detectedTelemetryUpdate,
      });
    }
    this.appliedOwnRecords.add(change.record);
    if (recordToApply !== change.record) {
      this.appliedOwnRecords.add(recordToApply);
    }
    this.pendingEnqueueCommits.delete(change);
    const coord = this.ledgerCoordinator();
    coord?.pendingEnqueueScopedSessions.delete(change);
    if (change.enqueue) {
      const enqScope = change.accountScopeUnscoped === true ? undefined : change.accountScope;
      const enqKey = legacyScopedTaskKey(enqScope, id, change.record.taskId);
      const isLegacyEnq = this.legacyQueuedItems.has(change.enqueue);
      const enqTracker = ENGINE_LEGACY_TRACKERS.get(this);
      const enqMeta = enqTracker?.sKeyMeta.get(enqKey);
      const enqSqKey = legacyScopedQueueKey(enqScope, id, change.record.taskId, change.enqueue.sessionId);
      const enqSettled = this.isScopedQueueSessionSettled(enqMeta, enqKey, enqSqKey, change.enqueue.sessionId, enqScope, id, change.record.taskId);
      const allowSiblingReEnqueue = Boolean(
        this.legacyQueueOwners.has(enqSqKey)
        && !enqSettled
        && (
          !existingBeforeApply
          || existingBeforeApply.status !== "dispatched"
          || this.isSeparateSettledSiblingSessionQueue(change.enqueue, existingBeforeApply)
        ),
      );
      const enqBlocked = Boolean(
        enqTracker?.ambiguousMultiAccountQueueKeys.has(enqKey)
        || enqTracker?.ambiguousMultiAccountQueueSessionKeys.has(enqSqKey)
        || this.quarantinedLegacyQueueKeys.has(enqSqKey)
        || enqMeta?.quarantineOnQueueFallback
        || enqMeta?.quarantineOnQueueFallbackSessions?.has(change.enqueue.sessionId)
        || enqSettled
        || (isLegacyEnq && (this.quarantinedLegacyScopedKeys.has(enqKey) || this.quarantinedLegacyQueueKeys.has(enqSqKey)))
        || (!allowSiblingReEnqueue && (
          existingWinnerProtected
          || existingDispatchedNoDowngrade
          || existingTerminalNoUncertainDowngrade
          || (existingBeforeApply && existingBeforeApply.status === "dispatched" && !existingMatchesWinnerIdentity)
        )),
      );
      if (enqBlocked) {
        this.quarantinedQueueItems.add(change.enqueue);
        const sessionScopedOnly = Boolean(enqSqKey);
        this.quarantineLegacyQueueEntries({
          dispatchId: id,
          taskId: change.record.taskId,
          sessionId: change.enqueue.sessionId,
          scopedTaskKey: enqKey,
          ...(sessionScopedOnly ? { scopedQueueKey: enqSqKey, sessionScopedOnly: true } : {}),
        });
      } else {
        const enqOrderKey = enqueueOrderKey(change.enqueue.accountScope, change.enqueue.sessionId, change.enqueue.dispatchId);
        if (seq !== undefined && !this.enqueueSeq.has(enqOrderKey)) {
          this.enqueueSeq.set(enqOrderKey, seq);
        }
        const list = this.queues.get(change.enqueue.sessionId) ?? [];
        if (!list.some(i => i.dispatchId === change.enqueue!.dispatchId)) {
          list.push(change.enqueue);
          list.sort((a, b) => {
            const seqA = this.enqueueSeq.get(enqueueOrderKey(a.accountScope, a.sessionId, a.dispatchId)) ?? Number.MAX_SAFE_INTEGER;
            const seqB = this.enqueueSeq.get(enqueueOrderKey(b.accountScope, b.sessionId, b.dispatchId)) ?? Number.MAX_SAFE_INTEGER;
            return seqA !== seqB ? seqA - seqB : a.enqueuedAt - b.enqueuedAt;
          });
        }
        this.queues.set(change.enqueue.sessionId, list);
      }
    }
    if (change.dequeue) {
      const list = this.queues.get(change.dequeue.sessionId)?.filter(i => i.dispatchId !== change.dequeue!.dispatchId) ?? [];
      if (list.length) this.queues.set(change.dequeue.sessionId, list); else this.queues.delete(change.dequeue.sessionId);
    }
    if (!change.enqueue && (isTerminalLegacyRecord(change.record) || change.preCommitConflict?.quarantineQueue)) {
      const commitScope = change.accountScopeUnscoped === true ? undefined : change.accountScope;
      const sKey = legacyScopedTaskKey(commitScope, id, change.record.taskId);
      const sessId = change.record.selectedSessionId ?? undefined;
      this.quarantineLegacyQueueEntries({
        dispatchId: id,
        taskId: change.record.taskId,
        ...(sessId ? { sessionId: sessId } : {}),
        scopedTaskKey: sKey,
        ...(!change.preCommitConflict?.quarantineQueue && sessId
          ? {
              scopedQueueKey: legacyScopedQueueKey(commitScope, id, change.record.taskId, sessId),
              sessionScopedOnly: true,
            }
          : {}),
      });
      const hasOwnSessionQueue = Boolean(
        sessId
        && (
          this.queues.get(sessId)?.some(item => item.dispatchId === id && item.taskId === change.record.taskId && item.accountScope === commitScope)
          || this.legacyQueueOwners.has(legacyScopedQueueKey(commitScope, id, change.record.taskId, sessId))
        ),
      );
      for (const sid of sessId && (!isDispatchedRecord(change.record) || hasOwnSessionQueue) ? [sessId] : [...this.queues.keys()]) {
        const existingList = this.queues.get(sid);
        if (!existingList) continue;
        const filtered: QueuedDispatchItem[] = [];
        for (const item of existingList) {
          const sameScopeDispatch = item.dispatchId === id && item.accountScope === commitScope;
          const removeSameTask = sameScopeDispatch && item.taskId === change.record.taskId;
          const isolateForeignDispatched = sameScopeDispatch && isDispatchedRecord(change.record) && item.taskId !== change.record.taskId;
          if (isolateForeignDispatched) {
            this.quarantinedQueueItems.add(item);
            this.quarantinedLegacyQueueObjects.add(item);
          }
          if (!removeSameTask && !isolateForeignDispatched) {
            filtered.push(item);
          }
        }
        if (filtered.length !== existingList.length) {
          if (filtered.length > 0) this.queues.set(sid, filtered);
          else this.queues.delete(sid);
        }
      }
    }
    const existingHoldSig = change.hold ? this.holds.get(change.hold.sessionId) : undefined;
    const existingHoldParsed = existingHoldSig ? parseActivitySignature(existingHoldSig) : null;
    const incHoldParsed = change.hold ? parseActivitySignature(change.hold.signature) : null;
    const sameTsHoldCandidate = Boolean(
      existingHoldParsed
      && incHoldParsed
      && existingHoldParsed.lastActivityAt === incHoldParsed.lastActivityAt,
    );
    if (
      change.hold
      && (
        (!existingWinnerProtected && !existingDispatchedNoDowngrade)
        || (
          isDispatchedRecord(change.record)
          && (existingHoldSig === undefined || sameTsHoldCandidate || isHoldSignatureNewerThan(change.hold.signature, existingHoldSig))
        )
      )
    ) {
      this.recordSessionHold(change.hold, id, seq, rawSourceObj ?? (change as object));
    }
    if (change.confirmedSession && (isDispatchedRecord(change.record) || (!existingWinnerProtected && !existingDispatchedNoDowngrade))) {
      if (!this.confirmedOpenNewSessions.has(change.confirmedSession.key)) {
        this.confirmedOpenNewSessions.set(change.confirmedSession.key, change.confirmedSession.dispatchId);
      }
      if (coord && !coord.confirmedOpenNewSessions.has(change.confirmedSession.key)) {
        coord.confirmedOpenNewSessions.set(change.confirmedSession.key, change.confirmedSession.dispatchId);
      }
    }
  }

  private replay(raw: Commit, ledgerSeq?: number): void {
    const r = raw?.record as Record<string, unknown> | undefined;
    if (!r || typeof r.dispatchId !== "string" || typeof r.taskId !== "string" || typeof r.status !== "string") return;
    if (raw.conflictHoldOnly) {
      this.applyHoldOnlyConflict(raw, ledgerSeq, raw as object);
      return;
    }
    const classification = this.classifyLedgerCommit(raw);
    if (classification.quarantineScopedTaskKey) {
      this.quarantineLegacyQueueEntries({
        dispatchId: r.dispatchId,
        taskId: r.taskId,
        scopedTaskKey: classification.quarantineScopedTaskKey,
      });
    }
    const extraQuarantineKeys = EXTRA_QUARANTINE_SCOPED_KEYS.get(classification);
    if (extraQuarantineKeys) {
      for (const scopedTaskKey of extraQuarantineKeys) {
        this.quarantineLegacyQueueEntries({
          dispatchId: r.dispatchId,
          taskId: r.taskId,
          scopedTaskKey,
        });
      }
    }
    const extraCrossTaskQuarantines = EXTRA_CROSS_TASK_QUARANTINES.get(classification);
    if (extraCrossTaskQuarantines) {
      for (const target of extraCrossTaskQuarantines) {
        this.quarantineLegacyQueueEntries(target);
      }
    }
    if (classification.quarantineByDispatchSession) {
      this.quarantineLegacyQueueEntries(classification.quarantineByDispatchSession);
    }
    const ownScopedTaskKey = legacyScopedTaskKey(this.accountScope, r.dispatchId, r.taskId);
    const shouldMarkOwnUncertain = Boolean(
      (classification.recordUncertainOnQuarantine && classification.scope === this.accountScope)
      || classification.uncertainReplayAccountScopeKeys?.includes(ownScopedTaskKey),
    );
    if (shouldMarkOwnUncertain) {
      const existingCur = this.records.get(r.dispatchId);
      if (!existingCur || existingCur.status === "queued") {
        const rec = r as unknown as Partial<DispatchRecord>;
        const targetSessionId = typeof rec.selectedSessionId === "string"
          ? rec.selectedSessionId
          : (typeof raw.enqueue?.sessionId === "string" ? raw.enqueue.sessionId : null);
        const engine: SchedulerEngineId = typeof rec.engine === "string" && isSchedulerEngine(rec.engine) ? rec.engine : "cc";
        const baseForUncertain: Partial<DispatchRecord> = existingCur ?? rec;
        const blockedReason = formatDispatchReason(
          { code: "delivery_uncertain", target: { sessionId: targetSessionId, engine }, cause: "unconfirmed", detail: CONCURRENT_UNATTRIBUTED_DELIVERY_DETAIL },
          this.locale,
        );
        this.records.set(r.dispatchId, Object.freeze({
          dispatchId: r.dispatchId,
          taskId: r.taskId,
          createdAt: typeof baseForUncertain.createdAt === "number" ? baseForUncertain.createdAt : Date.now(),
          snapshotDigest: typeof baseForUncertain.snapshotDigest === "string" ? baseForUncertain.snapshotDigest : "",
          candidates: Array.isArray(baseForUncertain.candidates) ? baseForUncertain.candidates : Object.freeze([]),
          requestedSessionId: baseForUncertain.requestedSessionId ?? null,
          requestedEngine: baseForUncertain.requestedEngine ?? null,
          selectedSessionId: baseForUncertain.selectedSessionId ?? targetSessionId,
          computerId: baseForUncertain.computerId ?? null,
          engine: baseForUncertain.engine ?? engine,
          action: baseForUncertain.action ?? (targetSessionId ? "resume_cold" : "open_new"),
          admission: "none",
          status: "delivery_uncertain",
          reasonCode: "delivery_uncertain",
          reason: blockedReason,
          estimatedTokens: typeof baseForUncertain.estimatedTokens === "number" ? baseForUncertain.estimatedTokens : 0,
          estimate: baseForUncertain.estimate ?? null,
          actualTokens: null,
          actualBillingTokens: null,
          estimateRelativeError: null,
          shadowAdvice: baseForUncertain.shadowAdvice ?? null,
          outcome: baseForUncertain.outcome ?? null,
          provenanceBanner: typeof baseForUncertain.provenanceBanner === "string" ? baseForUncertain.provenanceBanner : "",
        }));
      }
      const ownSessionQuarantine = [
        classification.quarantineByDispatchSession,
        ...(extraCrossTaskQuarantines ?? []),
      ].find(t => t && t.scopedTaskKey === ownScopedTaskKey && t.sessionScopedOnly && t.scopedQueueKey);
      if (ownSessionQuarantine?.scopedQueueKey) {
        this.quarantinedLegacyQueueKeys.add(ownSessionQuarantine.scopedQueueKey);
      } else {
        this.quarantinedLegacyScopedKeys.add(ownScopedTaskKey);
      }
      return;
    }
    if (IGNORED_LEGACY_CLASSIFICATIONS.has(classification)) {
      this.foreignDispatchIds.add(r.dispatchId);
      return;
    }
    if (classification.scope !== this.accountScope) {
      this.foreignDispatchIds.add(r.dispatchId);
      return;
    }
    const commitScope = classification.scope;
    const rec = r as unknown as Partial<DispatchRecord>;
    let record = Object.freeze({
      ...(rec as DispatchRecord),
      actualBillingTokens: rec.actualBillingTokens ?? null,
      shadowAdvice: rec.shadowAdvice ?? null,
      outcome: rec.outcome ?? null,
    });
    const existingRecord = this.records.get(r.dispatchId);
    const seq = ledgerSeq ?? ++this.commitSeq;
    const sessForId = raw.dequeue?.sessionId ?? raw.enqueue?.sessionId ?? rec.selectedSessionId ?? "";
    const rawOriginForId = extractRecordOrigin(rec);
    const idKey = recordIdentityKey(r.dispatchId, r.taskId, sessForId, rawOriginForId);
    const explicitOverrideIdKey = classification.settlementOriginOverride
      ? recordIdentityKey(r.dispatchId, r.taskId, sessForId, classification.settlementOriginOverride)
      : null;
    const resolvedReplayPrior = this.findPriorSessionIdentityTelemetryState(
      r.dispatchId,
      r.taskId,
      sessForId,
      rawOriginForId,
      rec,
      explicitOverrideIdKey,
      commitScope,
    );
    const overrideIdKey = explicitOverrideIdKey ?? (resolvedReplayPrior && resolvedReplayPrior.key !== idKey ? resolvedReplayPrior.key : null);
    const priorIdState = resolvedReplayPrior?.state;
    const idMatch = existingRecord
      ? this.matchesWinnerOrRestoredIdentity(existingRecord, rec, sessForId, {
          allowClockAdvance: Boolean(classification.settlementOriginOverride),
          isModernScoped: classification.isModern && classification.scope === this.accountScope,
          revokedEntries: classification.revokedInferredEntries,
          linkedSettlementOrigins: this.findLinkedSettlementOrigins(rec),
        })
      : { matchesExact: false, matchedRevokedRestored: false };
    const existingMatchesId = idMatch.matchesExact || idMatch.matchedRevokedRestored;
    if (
      classification.preserveSettledRecord
      && existingRecord
      && existingMatchesId
      && (isTerminalLegacyRecord(existingRecord) || existingRecord.status === "delivery_uncertain")
    ) {
      if (classification.mergeNullTelemetryOnSettled) {
        const mergedSettled = mergeUnsetTelemetryRecord(existingRecord, rec);
        if (mergedSettled !== existingRecord) {
          this.records.set(r.dispatchId, mergedSettled);
          this.updateIdentityTelemetryState(idKey, mergedSettled, seq, true, overrideIdKey);
        }
      }
      if (rec && typeof rec === "object") {
        this.appliedOwnRecords.add(rec);
      }
      return;
    }
    const isLateTelemetryForNonWinner = Boolean(
      existingRecord
      && !existingMatchesId
      && !raw.enqueue
      && !raw.dequeue
      && !raw.hold
      && !raw.confirmedSession
      && !raw.preCommitConflict
      && (
        raw.telemetryOnly
        || classification.mergeTelemetryIntoExisting
        || classification.isLegacyPureTelemetry
        || (classification.revokedInferredTelemetryList?.length ?? 0) > 0
        || (classification.revokedBillingBaselines?.length ?? 0) > 0
        || (priorIdState !== undefined && priorIdState.record.status === rec.status)
      ),
    );
    if (isLateTelemetryForNonWinner) {
      this.applyNonWinnerTelemetry(rec, idKey, overrideIdKey, seq, {
        isModernCommit: classification.isModern,
        telemetryOnly: raw.telemetryOnly,
        telemetryUpdate: raw.telemetryUpdate,
        revokedInferredTelemetryList: classification.revokedInferredTelemetryList,
        revokedBillingBaselines: classification.revokedBillingBaselines,
        mergeNullTelemetryOnSettled: classification.mergeNullTelemetryOnSettled,
        rawRecordObj: rec && typeof rec === "object" ? rec : undefined,
      });
      return;
    }
    const shouldMergeTelemetry = Boolean(existingMatchesId && (
      classification.mergeTelemetryIntoExisting
      || (
        classification.isModern
        && !raw.enqueue
        && !raw.dequeue
        && existingRecord !== undefined
        && existingRecord.status === "dispatched"
        && (r.status === "dispatched" || r.status === "queued")
      )
    ));
    let normalizedTelUpdate = raw.telemetryUpdate;
    if (classification.revokedInferredTelemetryList && classification.revokedInferredTelemetryList.length > 0 && existingRecord) {
      const revList = classification.revokedInferredTelemetryList;
      const keepActual = rec.actualTokens !== undefined && !revList.some(rev => rec.actualTokens === rev.actualTokens)
        ? rec.actualTokens
        : existingRecord.actualTokens;
      const keepBilling = rec.actualBillingTokens !== undefined && !revList.some(rev => rec.actualBillingTokens === rev.actualBillingTokens)
        ? rec.actualBillingTokens
        : existingRecord.actualBillingTokens;
      const keepOutcome = rec.outcome && !revList.some(rev => outcomeSemanticsEqual(rec.outcome, rev.outcome))
        ? rec.outcome
        : existingRecord.outcome;
      record = applyRecordTelemetryFields(existingRecord, {
        actualTokens: keepActual,
        actualBillingTokens: keepBilling,
        outcome: keepOutcome,
      }, existingRecord);
    } else if (classification.isModern && raw.telemetryOnly && raw.telemetryUpdate && existingRecord) {
      normalizedTelUpdate = normalizeScopedTelemetryUpdate(raw.telemetryUpdate, existingRecord, classification.revokedBillingBaselines);
      record = applyScopedTelemetryUpdate(existingRecord, normalizedTelUpdate, existingRecord, classification.revokedBillingBaselines);
    } else if (shouldMergeTelemetry && existingRecord) {
      if (classification.filterSupersededOnSettled && priorIdState) {
        record = filterSupersededTelemetry(existingRecord, rec, priorIdState);
      } else {
        record = mergeTelemetryRecord(existingRecord, rec);
      }
    } else if (classification.preservePriorTelemetryOnSettlement && !classification.preserveSettledRecord) {
      record = resolveSettlementPriorTelemetry(
        record,
        rec,
        priorIdState,
        existingMatchesId ? existingRecord : undefined,
      );
    }
    const scopedLegacyKey = legacyScopedTaskKey(commitScope, r.dispatchId, r.taskId);
    const enqueueBlocked = !classification.isModern
      && Boolean(classification.quarantineScopedTaskKey || this.quarantinedLegacyScopedKeys.has(scopedLegacyKey));
    const enqueue = !enqueueBlocked && raw.enqueue && typeof raw.enqueue.sessionId === "string"
      ? Object.freeze({ ...raw.enqueue, record })
      : undefined;
    if (enqueue && !classification.isModern) {
      this.legacyQueuedItems.add(enqueue);
    }
    const confirmedSession =
      raw.confirmedSession && typeof raw.confirmedSession.key === "string" && typeof raw.confirmedSession.dispatchId === "string"
        ? raw.confirmedSession
        : undefined;
    this.apply({
      ...(commitScope !== undefined ? { accountScope: commitScope } : { accountScopeUnscoped: true as const }),
      record,
      ...(enqueue ? { enqueue } : {}),
      ...(raw.dequeue ? { dequeue: raw.dequeue } : {}),
      ...(raw.hold ? { hold: raw.hold } : {}),
      ...(confirmedSession ? { confirmedSession } : {}),
      ...(raw.preCommitConflict ? { preCommitConflict: raw.preCommitConflict } : {}),
      ...(raw.telemetryOnly ? { telemetryOnly: true as const } : {}),
      ...(normalizedTelUpdate ? { telemetryUpdate: normalizedTelUpdate } : {}),
    }, seq, undefined, true, raw as object, classification.isModern, Boolean(classification.isLegacyPureTelemetry), overrideIdKey);
  }

  private isDispatchInFlight(dispatchId: string): boolean {
    if (this.inFlightIds.has(dispatchId)) return true;
    return Boolean(this.ledgerCoordinator()?.inFlightScopedIds.has(this.scopedKey(dispatchId)));
  }

  private isSessionDelivering(sessionId: string): boolean {
    if (this.deliveringSessions.has(sessionId)) return true;
    return Boolean(this.ledgerCoordinator()?.deliveringScopedSessions.has(this.scopedKey(sessionId)));
  }

  private hasPendingEnqueueForSession(sessionId: string): boolean {
    for (const pending of this.pendingEnqueueCommits.values()) {
      if (pending.sessionId === sessionId && pending.accountScope === this.accountScope) return true;
    }
    const coord = this.ledgerCoordinator();
    if (coord) {
      const sk = scopeCacheKey(this.accountScope);
      for (const pending of coord.pendingEnqueueScopedSessions.values()) {
        if (pending.sessionId === sessionId && pending.scopeKey === sk) return true;
      }
    }
    return false;
  }

  private hasPendingOrQueuedForSession(sessionId: string): boolean {
    if (this.hasDeferredTentativeForSession(sessionId)) return true;
    if ((this.queues.get(sessionId) ?? []).some(entry => this.isQueueItemAccessible(entry))) return true;
    return this.hasPendingEnqueueForSession(sessionId);
  }

  private busyState(card: SessionCard, ignoreQueue = false): "working" | "waiting_user" | "pending" | null {
    if (card.lifecycle === "working" || card.lifecycle === "waiting_user") return card.lifecycle;
    if (this.isSessionDelivering(card.sessionId)) return "pending";
    if (!ignoreQueue && this.hasPendingOrQueuedForSession(card.sessionId)) return "pending";
    const held = this.resolveActiveHold(card.sessionId, card);
    if (held === undefined) return null;
    if (held !== activitySignature(card)) {
      const heldMeta = this.holdMeta.get(card.sessionId);
      const targets = this.clearedHoldTargets.get(card.sessionId) ?? [];
      const addClearedTarget = (t: HoldSupersededTarget) => {
        const key = holdTargetKey(t.signature, t.dispatchId, t.seq);
        if (!targets.some(existing => holdTargetKey(existing.signature, existing.dispatchId, existing.seq) === key)) {
          targets.push(t);
        }
      };
      addClearedTarget({
        signature: held,
        dispatchId: heldMeta?.dispatchId ?? "",
        ...(heldMeta?.seq !== undefined ? { seq: heldMeta.seq } : {}),
      });
      const bucket = this.sameTimestampHoldCandidates.get(card.sessionId);
      if (bucket) {
        for (const e of bucket.entries) {
          addClearedTarget({
            signature: e.signature,
            dispatchId: e.dispatchId,
            ...(e.seq !== undefined ? { seq: e.seq } : {}),
          });
        }
      }
      this.clearedHoldTargets.set(card.sessionId, targets);
      this.holds.delete(card.sessionId);
      this.holdMeta.delete(card.sessionId);
      this.sameTimestampHoldCandidates.delete(card.sessionId);
      return null;
    }
    return "pending";
  }

  private unusableCause(card: SessionCard, available?: readonly SchedulerEngineId[]): UnavailableCause | null {
    const cause = this.engineUnusable(card.engine, available);
    if (cause) return cause;
    return this.isComputerReady && !this.isComputerReady(card.computerId) ? "computer" : null;
  }

  private engineUnusable(engine: SchedulerEngineId, available?: readonly SchedulerEngineId[]): UnavailableCause | null {
    if (available && !available.includes(engine)) return "unsupported_engine";
    if (this.isEngineReady && !this.isEngineReady(engine)) return "engine";
    return this.budget && !this.budget.hasAvailableQuota(engine) ? "quota_exhausted" : null;
  }


  private enginePressured(engine: SchedulerEngineId, threshold: number): boolean {
    return this.budget ? this.budget.isQuotaPressured(engine, threshold) : false;
  }

  /**
   * Verifies target identity coherence on structured delivery receipts; silent computerId/engine swaps on unconfigured
   * legacy non-queued dispatches remain audited downstream by Red Line 3 per DeliveryOutcome contract.
   */
  private verifyDeliveryReceipt(
    res: Extract<DeliveryOutcome, { status: "delivered" }>,
    target: DispatchTarget,
    preExistingIds: ReadonlySet<string>,
    ctxMeta?: { dispatchId: string; operationId?: string; accountScope?: string | null; computerId: string | null; fromQueue?: boolean },
  ): { issue: string; claimKey?: never } | { issue: null; claimKey: string | null } {
    const resRec = res as Record<string, unknown>;
    const hasV2Ack = V2_ACK_EXCLUSIVE_KEYS.some(k => k in resRec);
    const legacySession = typeof res.sessionId === "string" ? res.sessionId.trim() : "";
    let resolvedSession = legacySession;
    const expectedComputer = ctxMeta?.computerId?.trim() ?? "";
    const hasComputerField = "computerId" in resRec && res.computerId !== undefined;
    const legacyComputer = typeof res.computerId === "string" ? res.computerId.trim() : "";
    let ackAccountScope: string | null = ctxMeta?.accountScope ?? null;
    let ackComputer = expectedComputer;
    let ackEngine = target.engine;
    if (hasV2Ack) {
      if (!ctxMeta || ctxMeta.accountScope === undefined || !ctxMeta.operationId || !ctxMeta.operationId.trim() || !expectedComputer) {
        return { issue: "missing expected dispatch accountScope, operationId, or computerId identity" };
      }
      const ack = resRec as unknown as RawBridgeDeliveryAck;
      const checked = verifyBridgeDeliveryIdentity({
        ack,
        expectedAccountScope: ctxMeta.accountScope,
        expectedOperationId: ctxMeta.operationId,
        expectedDispatchId: ctxMeta.dispatchId,
        expectedTarget: {
          computerId: expectedComputer,
          engine: target.engine,
          sessionId: target.sessionId,
        },
      });
      if (!checked.verified) {
        return { issue: `delivery acknowledgement identity mismatch (${checked.diffs.join(",")})` };
      }
      const nativeSession = typeof ack.nativeSessionId === "string" ? ack.nativeSessionId.trim() : "";
      if (legacySession && nativeSession && legacySession !== nativeSession) {
        return { issue: `delivery acknowledgement conflicting sessions ${legacySession} vs ${nativeSession}` };
      }
      resolvedSession = nativeSession || legacySession;
      ackAccountScope = ack.nativeAccountScope ?? null;
      ackComputer = typeof ack.nativeComputerId === "string" ? ack.nativeComputerId.trim() : expectedComputer;
      ackEngine = ack.nativeEngine ?? target.engine;
      if (hasComputerField && (!legacyComputer || legacyComputer !== ackComputer)) {
        return { issue: `delivery acknowledgement conflicting computers ${legacyComputer || "(empty)"} vs ${ackComputer}` };
      }
      if ("engine" in resRec && resRec.engine !== undefined && resRec.engine !== ackEngine) {
        return { issue: `delivery acknowledgement conflicting engines ${String(resRec.engine)} vs ${ackEngine}` };
      }
    } else {
      const hasReceiptMeta =
        "sessionId" in resRec || "deliveryId" in resRec || "computerId" in resRec || "engine" in resRec;
      if (hasReceiptMeta && !resolvedSession) {
        return { issue: "delivery acknowledgement omitted target sessionId" };
      }
      const strictHostCheck = Boolean(
        ctxMeta?.fromQueue
        || ctxMeta?.accountScope !== undefined
        || (ctxMeta?.operationId !== undefined && ctxMeta.operationId.trim().length > 0),
      );
      if (strictHostCheck && expectedComputer && hasComputerField && (!legacyComputer || legacyComputer !== expectedComputer)) {
        return { issue: `delivery acknowledgement named computer ${legacyComputer || "(empty)"} instead of ${expectedComputer}` };
      }
      if (strictHostCheck && "engine" in resRec && resRec.engine !== undefined && resRec.engine !== target.engine) {
        return { issue: `delivery acknowledgement named engine ${String(resRec.engine || "(empty)")} instead of ${target.engine}` };
      }
      if (legacyComputer) {
        ackComputer = legacyComputer;
      }
      if (typeof res.engine === "string" && isSchedulerEngine(res.engine.trim())) {
        ackEngine = res.engine.trim() as SchedulerEngineId;
      }
    }
    let claimKey: string | null = null;
    if (resolvedSession) {
      if (target.sessionId && resolvedSession !== target.sessionId) {
        return { issue: `delivery acknowledgement named session ${resolvedSession} instead of ${target.sessionId}` };
      }
      if (!target.sessionId) {
        if (preExistingIds.has(resolvedSession)) {
          return { issue: `open_new delivery unexpectedly targeted existing session ${resolvedSession}` };
        }
        claimKey = JSON.stringify([ackAccountScope, ackComputer, ackEngine, resolvedSession]);
        const coord = this.ledgerCoordinator();
        const priorOwner = this.confirmedOpenNewSessions.get(claimKey)
          ?? this.claimingOpenNewSessions.get(claimKey)
          ?? coord?.confirmedOpenNewSessions.get(claimKey)
          ?? coord?.claimingOpenNewSessions.get(claimKey);
        if (priorOwner && priorOwner !== ctxMeta?.dispatchId) {
          return { issue: `open_new delivery collided with previously confirmed session ${resolvedSession}` };
        }
      }
    }
    return { issue: null, claimKey };
  }

  private applyOptionalPreferencePort(
    req: Omit<DispatchRequest, "deliver">,
    snapshotDigest: string,
    candidates: DispatchCandidate[],
    decisionAt: number,
  ): { candidates: DispatchCandidate[]; preferenceTrace?: DispatchPreferenceTrace } {
    if (!this.preferencePort || this.sessionBonus) return { candidates };
    // Explicit target session pinning or forceNew ALWAYS takes precedence over learned preferences.
    if (req.targetSessionId || req.forceNew || candidates.length === 0) {
      return {
        candidates,
        preferenceTrace: Object.freeze({
          mode: "disabled",
          policyVersion: "generic",
          applied: false,
          shadowPreferredSessionId: null,
          adjustments: Object.freeze([]),
        }),
      };
    }

    const accountScopeId = (req.accountScopeId ?? this.preferenceScope?.accountScopeId ?? "local-account").trim();
    const deviceScopeId = (req.deviceScopeId ?? this.preferenceScope?.deviceScopeId ?? req.computerId ?? candidates[0]!.session.computerId ?? "local-device").trim();
    const projectScopeId = (req.projectScopeId ?? this.preferenceScope?.projectScopeId ?? normalizeWorkspacePath(req.workspaceDir)).trim();

    const taskExtracted = extractDesensitizedFeatures({
      text: req.prompt,
      ...(req.targetFiles ? { files: req.targetFiles } : {}),
      ...(req.workItemId ? { workItemId: req.workItemId } : {}),
    });

    const slotToSessionId = new Map<string, string>();
    const eligibleViews: EligibleCandidateView[] = candidates.map((c, idx) => {
      const slotId = `slot-${idx + 1}`;
      slotToSessionId.set(slotId, c.session.sessionId);
      const candText = [c.session.lastHumanMessage ?? "", c.session.gitContext?.branch ?? ""].join(" ");
      const candExtracted = extractDesensitizedFeatures({
        text: candText,
        files: c.session.touchedFiles,
        ...(c.session.workItemId ? { workItemId: c.session.workItemId } : {}),
      });
      return Object.freeze({
        candidateSlotId: slotId,
        engine: c.session.engine,
        cacheState: c.session.cacheState,
        baseScore: c.score,
        matchedFeatureTokens: candExtracted.featureTokens,
        matchedFileHints: candExtracted.fileScopeHints,
        idleMs: Math.max(0, decisionAt - c.session.lastActivityAt),
      });
    });

    const res = this.preferencePort.evaluateAdjustments({
      scope: { accountScopeId, deviceScopeId, projectScopeId },
      taskFeatures: Object.freeze({
        snapshotDigest,
        featureTokens: taskExtracted.featureTokens,
        fileScopeHints: taskExtracted.fileScopeHints,
        workItemPrefix: taskExtracted.workItemPrefix,
        hasExplicitTarget: Boolean(req.targetSessionId),
      }),
      eligibleCandidates: Object.freeze(eligibleViews),
      nowMs: decisionAt,
    });

    const deltaBySession = new Map<string, number>();
    const traceAdjustments = res.adjustments.map(adj => {
      const sessionId = slotToSessionId.get(adj.candidateSlotId) ?? adj.candidateSlotId;
      deltaBySession.set(sessionId, adj.scoreDelta);
      return Object.freeze({
        sessionId,
        scoreDelta: adj.scoreDelta,
        contributingCorrectionIds: adj.contributingCorrectionIds,
      });
    });

    const shadowPreferredSessionId = res.shadowPreferredSlotId
      ? (slotToSessionId.get(res.shadowPreferredSlotId) ?? null)
      : null;

    const preferenceTrace: DispatchPreferenceTrace = Object.freeze({
      mode: res.mode,
      policyVersion: res.policyVersion,
      applied: res.applied,
      shadowPreferredSessionId,
      adjustments: Object.freeze(traceAdjustments),
    });

    // Only alter ranking when explicitly activated (active_local); shadow_only never alters actual routing.
    if (!res.applied || res.mode !== "active_local") {
      return { candidates, preferenceTrace };
    }

    const reranked = candidates
      .map(c => ({ ...c, score: c.score + (deltaBySession.get(c.session.sessionId) ?? 0) }))
      .sort((a, b) => b.score - a.score || a.estimate.estimatedTokens - b.estimate.estimatedTokens);
    return { candidates: reranked, preferenceTrace };
  }

  private hasUnpressuredAlternative(pool: readonly SchedulerEngineId[], available: readonly SchedulerEngineId[] | undefined, threshold: number): boolean {
    return pool.some(eng => !this.engineUnusable(eng, available) && !this.enginePressured(eng, threshold));
  }
}

type DecisionContext = {
  dispatchId: string; req: Omit<DispatchRequest, "deliver">; snapshotDigest: string; candidates: DispatchCandidate[];
  decisionAt: number;
  preCommitLedgerPos?: number;
  preCommitReservation?: ActivePreCommitReservation;
  attemptState?: { hasOwnInitialCommit: boolean; externalConflictAbort?: boolean };
  preDispatchSession?: SessionCard;
  activeShadowOverride?: CodexShadowAdvice;
  preferenceTrace?: DispatchPreferenceTrace;
};
type PlannedDispatch =
  | { kind: "settled"; decision: DispatchDecision }
  | {
    kind: "deliver"; ctx: DecisionContext; selectedSession: SessionCard | null; engine: SchedulerEngineId;
    action: DispatchAction; computerId: string | null; estimate: DispatchCostEstimate; success: DispatchReasonInput;
  };

function requestBanner(req: Omit<DispatchRequest, "deliver">, meta: Parameters<typeof formatProvenanceBanner>[0]) {
  if (!req.provenanceV2) return formatProvenanceBanner(meta);
  const decorated = decoratePromptWithProvenanceV2({ ...req.provenanceV2, dispatchId: meta.dispatchId }, req.prompt);
  if (!decorated.ok) throw Error(decorated.error);
  return decorated.banner;
}

type EngineOptions = Omit<ConstructorParameters<typeof SmartDispatch>[0], "snapshots"> & {
  snapshots: DispatchReader;
  hostAuth?: () => HostAuthContext;
  resolveOperation?: (operationId: string) => FrozenDispatch | undefined;
  authScope?: () => TrustedSnapshotAuthScope;
};

// Bind a queue to one authority for its lifetime. A request cannot switch
// authority by omitting a precondition on retry or during a drain.
export class DispatchDecisionEngine {
  private readonly engine: SmartDispatch | PlanningDispatch | SnapshotDispatch;
  private readonly options: EngineOptions;
  private evidence?: SnapshotDispatch;
  constructor(options: EngineOptions) {
    this.options = options;
    const scoped = options.authScope || ("authScope" in options.snapshots && options.snapshots.authScope);
    const boundJournal = options.accountScope === undefined && options.ledger?.all().some(e => {
      const r = e.record;
      return !!r && typeof r === "object" && ("userId" in r || "revoked" in r || "evidenceBinding" in r ||
        ("decoratedPrompt" in r && r.decoratedPrompt === ""));
    });
    if (scoped || boundJournal) {
      if (options.hostAuth || options.resolveOperation) throw Error("conflicting_dispatch_authority");
      this.engine = new SnapshotDispatch(options);
    } else {
      const snapshots = options.snapshots as SessionSnapshotReader;
      this.engine = options.hostAuth || options.resolveOperation
        ? new PlanningDispatch({ ...options, snapshots })
        : new SmartDispatch({ ...options, snapshots });
    }
  }

  private forRequest(req: Omit<DispatchRequest, "deliver">) {
    if (req.admissionPrecondition && !(this.engine instanceof PlanningDispatch)) throw Error("missing_dispatch_authority");
    if (req.handoffEvidence || req.handoffAuth || req.expectedSnapshotDigest !== undefined) {
      if (this.engine instanceof PlanningDispatch) throw Error("conflicting_dispatch_authority");
      if (this.engine instanceof SmartDispatch) return this.evidence ??= new SnapshotDispatch(this.options);
    }
    return this.engine;
  }
  selectCandidates(req: Omit<DispatchRequest, "deliver">) { return this.forRequest(req).selectCandidates(req); }
  decide(req: DispatchRequest) { return this.forRequest(req).decide(req); }
  decideAsync(req: AsyncDispatchRequest) { return this.forRequest(req).decideAsync(req); }
  dispatchStepDecisionV2(input: Omit<DispatchExecutionInputV2, "budget">) {
    if (!(this.engine instanceof SmartDispatch)) throw Error("conflicting_dispatch_authority");
    return this.engine.dispatchStepDecisionV2(input);
  }
  queuedForSession(id: string) { return this.engine.queuedForSession(id); }
  drainNextIfIdle(id: string, deliver?: DispatchRequest["deliver"]) { return this.engine.drainNextIfIdle(id, deliver); }
  reconcileTokens(id: string, actual: Usage | number) { return this.engine.reconcileTokens(id, actual); }
  recordOutcome(id: string, input: DispatchOutcomeInput) { return this.engine.recordOutcome(id, input); }
  summarizeCodexShadow() { return this.engine.summarizeCodexShadow(); }
  getRecord(id: string) { return this.engine.getRecord(id); }
  listRecords() { return this.engine.listRecords(); }
  listRecordsForTask(id: string) { return this.engine.listRecordsForTask(id); }
}
