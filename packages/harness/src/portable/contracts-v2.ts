import { ENGINE_NAME, isSchedulerEngine, type SchedulerEngineId } from "./engines.js";
import type { ContextHandoffMetadata } from "./handoff.js";
import type { SessionCostComparison } from "./session-cost.js";

// Shared contracts and causal verification

export type PortableDispatchAction = "resume_hot" | "resume_cold" | "open_new";

export type PortableStepKind = "research" | "code" | "write" | "review" | "test" | "external";

export type PortableStepSize = "S" | "M" | "L";

export type PortableQuotaFreshnessStatus = "fresh" | "stale" | "unknown" | "unsupported";

export type PortableQuotaPressureLevel = "ok" | "warning" | "tight" | "limited" | "exhausted" | "unknown";

export type PortableUnavailableCause =
  | "session_not_found"
  | "session_busy"
  | "session_archived"
  | "session_waiting_user"
  | "lease_conflict"
  | "computer_offline"
  | "engine_unavailable"
  | "unsupported_engine"
  | "unauthorized_scope"
  | "quota_exhausted"
  | "stale_quota_expired"
  | "display_only"
  | "delivery_failed";

export type PortableAuthorizationRejectionCause =
  | "missing_approval_grant"
  | "invalid_grant_kind"
  | "policy_auto_not_allowed"
  | "grant_expired"
  | "grant_future_timestamp"
  | "grant_host_attestation_invalid"
  | "matter_or_op_mismatch"
  | "account_scope_mismatch"
  | "scope_exceeded"
  | "authorization_revision_stale";

export type PortableDecisionClarifyOrRefusalCause = "ambiguous_tie" | "insufficient_evidence";

export type PortableDispatchRejectionCause =
  | PortableUnavailableCause
  | PortableAuthorizationRejectionCause
  | PortableDecisionClarifyOrRefusalCause
  | "budget_exceeded"
  | "task_halted"
  | "generation_mismatch"
  | "reservation_missing_or_released"
  | "reservation_already_bound_to_other_invocation"
  | "invalid_attribution"
  | "queue_cancel_unconfirmed"
  | "cancelled";

export type PortableProtectedConstraintItem = Readonly<{
  itemId: string;
  kind: "constraint" | "negation";
  sha256: string;
  protected: true;
}>;

export type PortableSessionLifecycle = "working" | "waiting_user" | "idle_open" | "closed_recoverable" | "archived" | "unknown";

export type PortableHumanInterventionKind =
  | "unnecessary_rescue"
  | "user_correction_reroute"
  | "normal_approval"
  | "budget_exceeded"
  | "delivery_uncertain"
  | "target_unavailable";

export type PortableWorkOrder = Readonly<{
  goal: string;
  deliverable: string;
  done: readonly string[];
  scope: readonly string[];
  askWhen: readonly string[];
}>;

export type PortableTestRegistry = Readonly<{ roots: readonly string[]; sessionIds: readonly string[] }>;

export type PortableAmbiguousFile = Readonly<{ path: string; candidateRefs: readonly SessionRef[]; reason: string }>;

export type PortableSessionEvidenceItem = Readonly<{
  itemId: string;
  kind: "constraint" | "negation" | "touched_file" | "human_message" | "tool_fact";
  text: string;
  protected: boolean;
  sourcePath?: string;
  turnIndex?: number;
  sha256: string;
}>;

export type PortableSessionSnapshotFilter = Readonly<{
  workspaceDir?: string;
  engines?: readonly SchedulerEngineId[];
  computerIds?: readonly string[];
  includeArchived?: boolean;
}>;

export type PortableCandidateSnapshot = Readonly<{
  ref: SessionRef;
  readStatus: "fresh" | "stale" | "partial";
  lifecycle: PortableSessionLifecycle;
  cacheState: "hot" | "cold" | "unknown";
  contextTokens: number | null;
  turnCount: number | null;
  lastActivityAt: number | null;
  score: number;
  matchedFiles: readonly string[];
  matchedKeywords: readonly string[];
  action: PortableDispatchAction;
  estimatedTokens: number | null;
}>;

export type PortableShadowAdviceSummary = Readonly<{
  version: string;
  recommendedAction: "resume_hot" | "resume_cold" | "open_new" | "open_new_with_brief";
  wouldSwitch: boolean;
  safeForAutoSwitch: boolean;
  modelVerified: boolean;
  guardrail: string | null;
  estimatedBudgetSavingsTokens: number;
  estimatedBudgetSavingsPct: number;
}>;

export type PortableRawUsageBreakdown = Readonly<{

  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning?: number;

  reasoningIncludedInOutput: boolean;
  dedupStrategy: "cumulative_thread_delta" | "message_or_turn_delta" | "raw_event";
}>;

export type PortableRedLineResult = Readonly<{
  line: 1 | 2 | 3 | 4 | 5;
  name: string;
  violations: readonly { taskId: string | null; ids: readonly string[]; message: string }[];
  unchecked: readonly string[];
}>;

export type PortableHandoffReason = "quota_pressure" | "context_bloat" | "engine_switch" | "failure_recovery" | "user_requested";

export type PortableMatterHandoffStatus = "pending" | "accepted" | "rejected" | "cancelled";

export type PortableHandoffFileStatus = "modified" | "added" | "deleted" | "renamed" | "read_only" | "unknown";

export type PortableHandoffSecretKind =
  | "pem_private_key"
  | "bearer_token"
  | "api_secret_key"
  | "github_token"
  | "aws_access_key"
  | "slack_token"
  | "google_api_key"
  | "jwt_token"
  | "proxy_key"
  | "webhook_secret"
  | "url_credential"
  | "env_secret";

export type PortableHandoffEndpoint = Readonly<{ ref: SessionRef; workspaceDir: string; role: string }>;

export type PortableHandoffTargetEndpoint = Readonly<{
  accountScope: string | null;
  computerId: string;
  engine: SchedulerEngineId;
  sessionId: string | null;
  workspaceDir?: string;
  role: string;
}>;

export type PortableHandoffV2EnvelopeSidecar = Readonly<{
  handoffId: string;
  v1PayloadDigest: string;
  v2CanonicalDigest: string;
  hasSourceEvidenceDigest: boolean;
  sourceEvidenceDigest?: string;
  operationId: string;
  matterRevision: number;
  fromAccountScope: string | null;
  toAccountScope: string | null;
  fromRole: string;
  toRole: string;
  fromWorkspaceDir: string;
  toWorkspaceDir?: string;
}>;

export type PortableHandoffSections = Readonly<{
  goal: string;
  hardConstraints: readonly string[];
  verifiedFacts: readonly string[];
  openQuestions: readonly string[];
  touchedFiles: readonly { path: string; sha256?: string; status: PortableHandoffFileStatus }[];
  failedAttempts: readonly string[];
  verificationCommands: readonly string[];
  remainingSteps: readonly string[];
  evidenceRefs: readonly string[];
}>;

export type PortableHandoffRedactionRecord = Readonly<{
  field: string;
  kind: PortableHandoffSecretKind;
  placeholder: string;
  reason: string;
  count: number;
}>;

export type PortableHandoffPacketV2 = Readonly<{
  schemaVersion: "portable-handoff-v2";
  handoffId: string;
  matterId: string;
  matterRevision: number;
  operationId: string;
  createdAtMs: number;
  from: PortableHandoffEndpoint;
  to: PortableHandoffTargetEndpoint;
  reason: PortableHandoffReason;
  sections: PortableHandoffSections;
  sourceEvidenceDigest?: string;
  tokenBudget: number;
  estimatedTokens: number;
  redactions: readonly PortableHandoffRedactionRecord[];
  fidelity: Readonly<{ truncated: boolean; omittedItems: readonly string[]; confidenceBoundary: string; preservesNegations: true }>;
}>;

export type SessionRef = Readonly<{
  accountScope: string | null;
  computerId: string;
  engine: SchedulerEngineId;
  sessionId: string;
}>;

export type HostAuthContext = Readonly<{
  userId: string;
  accountScope: string | null;
  projectKey: string;
  authorizedComputerIds: readonly string[];
  authorizedEngines: readonly SchedulerEngineId[];
  defaultComputerId: string | null;
  learningConsentMode: "off" | "local_only" | "shared_stats";

  currentAuthorizationRevision: number;

  currentLearningRevocationVersion: number;
}>;

export type TrustedSnapshotAuthScope = Pick<
  HostAuthContext,
  "userId" | "accountScope" | "authorizedComputerIds" | "authorizedEngines" | "currentAuthorizationRevision"
>;

export type NativeSnapshotEngineId = "cc" | "codex";

export interface EngineCapabilityRegistry {
  schedulerEngines: readonly SchedulerEngineId[];
  deliverableEngines: readonly SchedulerEngineId[];
  snapshotEngines: readonly SchedulerEngineId[];
  supportsTurnEndBrief: (engine: SchedulerEngineId) => boolean;
}

export type HostGrantAttestation = Readonly<{
  grantId: string;
  hostAuthAssertionRef: string;
  issuedByHost: true;
  recordedUserId: string;
  recordedAccountScope: string | null;
  recordedOperationId: string;
  recordedMatterId: string;
  recordedMatterRevision: number;
  recordedAuthorizationRevision: number;
  recordedAllowedScope: readonly string[];
  recordedGrantedAt: number;
  recordedExpiresAt: number | null;
  recordedGrantedBy: "user" | "policy_auto";
}>;

export type TrustedStepGrantRecord = Readonly<{
  issuedByHost: true;
  grantKind: "step_execution";
  grantId: string;
  hostAuthAssertionRef: string;
  recordedUserId: string;
  recordedAccountScope: string | null;
  recordedOperationId: string;
  recordedMatterId: string;
  recordedMatterRevision: number;
  recordedAuthorizationRevision: number;
  recordedAllowedScope: readonly string[];
  recordedGrantedAt: number;
  recordedExpiresAt: number | null;
  recordedGrantedBy: "user";
  revoked?: boolean;
}>;

export type ApprovalGrant = Readonly<{
  grantKind: "step_execution";
  grantId: string;
  grantedByUserId: string;
  hostAuthAssertionRef: string;
  accountScope: string | null;
  operationId: string;
  matterId: string;
  matterRevision: number;
  authorizationRevision: number;
  allowedScope: readonly string[];
  grantedAt: number;
  expiresAt: number | null;
  grantedBy: "user" | "policy_auto";
}>;

export type BudgetOverrideGrant = Readonly<{
  grantKind: "budget_override";
  grantId: string;
  taskId: string;
  accountScope: string | null;
  approvedByUserId: string;
  hostAuthAssertionRef: string;
  oldMaxTokens: number;
  newMaxTokens: number;
  budgetGeneration: number;
  grantedAt: number;
  expiresAt: number | null;
  grantedBy: "user";
}>;

export type TrustedBudgetGrantRecord = Readonly<{
  issuedByHost: true;
  grantKind: "budget_override";
  grantId: string;
  taskId: string;
  accountScope: string | null;
  approvedByUserId: string;
  hostAuthAssertionRef: string;
  oldMaxTokens: number;
  newMaxTokens: number;
  budgetGeneration: number;
  grantedAt: number;
  expiresAt: number | null;
  grantedBy: "user";
}>;

export type NonExecutablePlanTopology = "blocked_no_planner" | "clarify_needed" | "cancelled_by_revision";

export type TrustedPlanRecordV2 =
  | Readonly<{
      issuedBy04Planner: true;
      planKind: "executable";
      planId: string;
      matterId: string;
      matterRevision: number;
      acceptancePlanDigest: string;
      sourcePlanDigest?: string;
      planTopology: "direct_single" | "single_with_review" | "serial_pipeline" | "parallel_dag";
      planRequiresIndependentReview: boolean;
      requirements: Pick<StructuredIntentFrom03, "goal" | "acceptanceCriteria" | "hardConstraints" | "forbiddenActions">;
      expectedExecutionParticipants: readonly string[];
      expectedUsageParticipants: readonly string[];
      acceptanceSteps: readonly AcceptanceStepSpec[];
      stepExecutionConstraints: readonly CanonicalStepExecutionConstraintInput[];
      plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null;
      plannerBudget1xTokens: number | null;
      planBudgetCeilingTokens: number;
      frozenAt: number;
    }>
  | Readonly<{
      issuedBy04Planner: true;
      planKind: "non_executable_outcome";
      planId: string;
      matterId: string;
      matterRevision: number;
      acceptancePlanDigest: null;
      planningOutcomeDigest: string;
      topology: NonExecutablePlanTopology;
      requiresIndependentReview: boolean;
      requirements: Pick<StructuredIntentFrom03, "goal" | "acceptanceCriteria" | "hardConstraints" | "forbiddenActions">;
      expectedUsageParticipants: readonly string[];
      plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null;
      plannerBudget1xTokens: number | null;
      planBudgetCeilingTokens: number;
      clarificationQuestions?: readonly string[];
      blockedDetail?: Readonly<{ failedEngine: SchedulerEngineId; reason: string; triedEngines: readonly SchedulerEngineId[] }>;
      frozenAt: number;
    }>;

export type BudgetCategory = "execution" | "scheduler" | "verification";

export type BudgetPhaseTag = "plan" | "dispatch" | "drain" | "handoff" | "review" | "rework";

export type TaskBudgetReadonlyView = Readonly<{
  taskId: string;
  maxTokens: number;
  budgetGeneration: number;
  usedTokens: number;
  reservedTokens: number;
  remainingTokens: number;
  halted: boolean;
  hasUnresolvedRiskHold: boolean;
}>;

export const VALID_BUDGET_ADMISSION_KINDS = [
  "bridge_dispatch",
  "planner_call",
  "brief_summary",
  "independent_review",
] as const;

export const VALID_NON_BRIDGE_ADMISSION_KINDS = [
  "planner_call",
  "brief_summary",
  "independent_review",
] as const;

export type BudgetAdmissionKind = (typeof VALID_BUDGET_ADMISSION_KINDS)[number];

export const VALID_BUDGET_RELEASE_REASONS = [
  "cancelled",
  "refused",
  "queue_parked",
  "queue_expired",
  "budget_exceeded",
  "generation_mismatch",
] as const;

export type BudgetReleaseReason = (typeof VALID_BUDGET_RELEASE_REASONS)[number];

export type PortableTokenReceipt = Readonly<{
  receiptId: string;
  taskId: string;

  operationId: string;
  stepId: string;
  participantId: string;
  callKind: BudgetAdmissionKind | "deterministic_rule";

  invocationId: string;

  reservationId: string | null;
  dispatchAdmittedSeq: number | null;
  budgetGeneration: number;
  category: BudgetCategory;
  phaseTag: BudgetPhaseTag;
  engine: SchedulerEngineId | "deterministic_rule";
  nativeSessionId: string | null;
  nativeUsageRef: string | null;
  rawUsage: PortableRawUsageBreakdown | null;

  tokens: number | null;
  usageIncomplete?: true;

  reconcilesReceiptId?: string;

  incurredBeforeHaltHint?: boolean;
  at: number;
}>;

export type PortableReservationAttribution = Readonly<{
  participantId: string;
  engine: SchedulerEngineId;
  stepId: string;
  category: BudgetCategory;
  phaseTag: BudgetPhaseTag;

  nativeSessionId: string | null;
}>;

export type BudgetEventRecord =
  | Readonly<{ seq: number; at: number; type: "budget.configured"; taskId: string; maxTokens: number; budgetGeneration: number }>
  | Readonly<{
      seq: number;
      at: number;
      type: "budget.reserved";
      taskId: string;
      operationId: string;
      callKind: BudgetAdmissionKind;
      invocationId: string;
      reservationId: string;
      reservedSeq: number;
      budgetGeneration: number;
      reservedTokens: number;
      attribution?: PortableReservationAttribution;
    }>
  | Readonly<{
      seq: number;
      at: number;
      type: "budget.send_admitted";
      taskId: string;
      operationId: string;
      callKind: BudgetAdmissionKind;
      invocationId: string;
      reservationId: string;
      dispatchAdmittedSeq: number;
      budgetGeneration: number;
      attribution: PortableReservationAttribution;
    }>
  | Readonly<{
      seq: number;
      at: number;
      type: "budget.native_session_bound";
      taskId: string;
      operationId: string;
      invocationId: string;
      reservationId: string;
      accountScope: string | null;
      computerId: string;
      engine: SchedulerEngineId;
      nativeSessionId: string;
    }>
  | Readonly<{ seq: number; at: number; type: "budget.released"; taskId: string; operationId: string; reservationId: string; reason: "cancelled" | "refused" | "settled" | "queue_parked" | "queue_expired" | "budget_exceeded" | "generation_mismatch" }>
  | (PortableTokenReceipt & { seq: number; type: "budget.receipt"; admittedPostHaltLateSettlement: boolean; originalAdmitGeneration: number })
  | Readonly<{ seq: number; at: number; type: "budget.halted"; taskId: string; haltSeq: number; budgetGeneration: number; reason: "budget_exceeded"; usedTokens: number; maxTokens: number }>
  | Readonly<{ seq: number; at: number; type: "budget.resumed_approved"; taskId: string; overrideGrantId: string; budgetGeneration: number; oldMaxTokens: number; newMaxTokens: number; approvedByUserId: string }>;

export type NonBridgeBudgetAdmissionKind = Exclude<BudgetAdmissionKind, "bridge_dispatch">;

export interface BridgeBudgetAdmissionCapability {
  admitBridgeSend(
    taskId: string,
    operationId: string,
    dispatchId: string,
    reservationId: string,
    expectedBudgetGeneration: number,
    attribution: PortableReservationAttribution,
    now: number,
  ):
    | { outcome: "admitted_new"; admitted: true; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { outcome: "already_admitted"; admitted: true; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { outcome: "rejected"; admitted: false; reason: "task_halted" | "reservation_missing_or_released" | "generation_mismatch" | "budget_exceeded" | "reservation_already_bound_to_other_invocation" | "invalid_attribution" };

  syncOpenNewNativeSession(params: Readonly<{
    taskId: string;
    operationId: string;
    dispatchId: string;
    accountScope: string | null;
    computerId: string;
    engine: SchedulerEngineId;
    sessionId: string;
    at?: number;
  }>): { ok: boolean; updated: boolean; reason?: string };

  markUnconfirmedCancelHold(params: Readonly<{
    taskId: string;
    operationId: string;
    dispatchId: string;
    reservationId: string | null;
    attemptEstimatedTokens: number | null;
    hasUnconfirmedTicket: boolean;
  }>): { ok: boolean; heldTokens: number; missingReliableEstimate: boolean };

  releaseUnconfirmedCancelHold(params: Readonly<{
    taskId: string;
    operationId: string;
    dispatchId: string;
    reservationId: string;
    reason: "cancelled" | "refused";
    allTicketsConfirmedRemoved: boolean;
  }>): boolean;

  syncUnresolvedRiskHold(params: Readonly<{
    taskId: string;
    operationId: string;
    dispatchId: string;
    active: boolean;
  }>): void;
}

export interface TaskBudgetPort {

  configureTask(taskId: string, maxTokens: number): TaskBudgetReadonlyView;
  readonlyView(taskId: string): TaskBudgetReadonlyView;

  reserveBudget(
    taskId: string,
    operationId: string,
    callKind: BudgetAdmissionKind,
    invocationId: string,
    estimatedTokens: number,
    expectedBudgetGeneration: number,
    attribution?: PortableReservationAttribution,
    at?: number,
  ):
    | { allowed: true; alreadyReserved: boolean; reservationId: string; reservedSeq: number; budgetGeneration: number; remainingAfterReserve: number }
    | {
        allowed: false;
        reason:
          | "budget_exceeded"
          | "task_halted"
          | "generation_mismatch"
          | "reservation_already_bound_to_other_invocation"
          | "invocation_released_or_revoked"
          | "invalid_call_kind"
          | "invalid_attribution";
        usedTokens: number;
        reservedTokens: number;
        maxTokens: number;
      };

  admitModelCall(
    taskId: string,
    operationId: string,
    callKind: NonBridgeBudgetAdmissionKind,
    invocationId: string,
    reservationId: string,
    expectedBudgetGeneration: number,
    attribution?: PortableReservationAttribution,
    at?: number,
  ):
    | { outcome: "admitted_new"; admitted: true; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { outcome: "already_admitted"; admitted: true; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { outcome: "rejected"; admitted: false; reason: "task_halted" | "reservation_missing_or_released" | "generation_mismatch" | "budget_exceeded" | "reservation_already_bound_to_other_invocation" | "bridge_dispatch_requires_authorized_store" | "invalid_call_kind" | "invalid_attribution" };

  settleBudget(receipt: PortableTokenReceipt): {
    duplicate: boolean;
    haltedNow: boolean;
    settledAs: "active" | "admitted_late_in_flight" | "rejected_unreserved_or_unadmitted_post_halt";
    settledGeneration?: number;
  };
  verifyReservationActive(taskId: string, operationId: string, reservationId: string): boolean;

  releaseReservation(taskId: string, operationId: string, reservationId: string, reason: BudgetReleaseReason, at?: number): void;

  markOperationBridgeRevoked(taskId: string, operationId: string): void;

  approveBudgetResume(
    taskId: string,
    grant: BudgetOverrideGrant,
    hostAuth: HostAuthContext,
    now: number,
  ): { resumed: boolean; maxTokens: number; budgetGeneration: number; reason?: string };
  listEvents(taskId: string): readonly BudgetEventRecord[];
}

export interface SnapshotUpstreamFrom01 {
  computerId: string;
  engine: SchedulerEngineId;
  accountScope: string | null;
  liveSessions?: ReadonlyArray<{
    ref: SessionRef;
    pidAlive: boolean;
    activeTurnId?: string;
    state: "working" | "waiting_user" | "idle" | "closed" | "unknown";
    observedAt: number;
  }>;
  recordFiles?: ReadonlyArray<{
    ref: SessionRef;
    recordPath: string;
    archived: boolean;
    mtimeMs: number;
    size: number;
    inode: number;
  }>;
  testRegistry: PortableTestRegistry;
}

export interface RetrievalHintFrom03 {
  accountScope: string | null;
  workspaceDir?: string;
  workItemId?: string;
  mentionedPaths?: readonly string[];
  queryText?: string;
  queryKeywords?: readonly string[];
  maxEvidenceTokens?: number;
}

type SessionCardBase = Readonly<{
  ref: SessionRef;
  workspaceDir: string;
  gitContext?: { repoRoot: string; branch: string; worktree?: string };
  workItemId?: string;
  activeTurnId?: string;
  model?: string | null;
  title?: string | null;
  origin?: string | null;
  lastHumanMessage: string | null;
  compressedSummary?: string | null;
  constraintsHead: readonly string[];

  protectedHeadManifest: readonly PortableProtectedConstraintItem[];
  totalConstraintsCount: number;

  protectedTailManifest: readonly PortableProtectedConstraintItem[];
  touchedFiles: readonly string[];
  mentionedFiles: readonly string[];
  ambiguousFiles: readonly PortableAmbiguousFile[];
  linkedPullRequests: readonly string[];
  readAt: number;
  provenance: Readonly<{ source: "native_incremental" | "hook_event" | "bridge_runtime"; cursorOffsetBytes?: number; snapshotVersion: number }>;
}>;

export type CompleteSessionCardV2 = SessionCardBase & Readonly<{
  readStatus: "fresh" | "stale";
  turnCount: number;
  contextTokens: number;
  lastActivityAt: number;
  idleMs: number;
  cacheTtlMs: number;
  cacheRemainingMs: number;
  cacheState: "hot" | "cold";
  lifecycle: Exclude<PortableSessionLifecycle, "unknown">;
  archiveReason?: "user_archived" | "native_record_removed";
  hasReliableRuntimeLifecycle: true;
}>;

export type DegradedSessionCardV2 = SessionCardBase & Readonly<{
  readStatus: "partial";
  degradedReason: "no_native_transcript" | "truncated_trailing_line" | "stale_runtime_only";
  turnCount: number | null;
  contextTokens: number | null;
  lastActivityAt: number | null;
  idleMs: number | null;
  cacheTtlMs: number | null;
  cacheRemainingMs: number | null;
  cacheState: "hot" | "cold" | "unknown";
  lifecycle: PortableSessionLifecycle;

  hasReliableRuntimeLifecycle: boolean;
  lastKnown?: { contextTokens?: number; lifecycle?: PortableSessionLifecycle; capturedAt: number };
}>;

export type UnreadableSessionRecordV2 = Readonly<{
  ref: SessionRef;
  workspaceDir: string | null;
  readStatus: "unreadable";
  readError: string;
  readAt: number;
  lifecycle: "unknown";
  contextTokens: null;
  turnCount: null;
  cacheState: "unknown";
  hasReliableRuntimeLifecycle: false;
  lastKnown?: { contextTokens?: number; lifecycle?: PortableSessionLifecycle; capturedAt: number };
}>;

export type SessionCardV2 = CompleteSessionCardV2 | DegradedSessionCardV2 | UnreadableSessionRecordV2;

export type SnapshotReadResultV2 = Readonly<{
  snapshotDigest: string;
  authorizationRevision: number;
  readAt: number;
  accountScope: string | null;
  cards: readonly SessionCardV2[];
  degradedSources: readonly { engine: SchedulerEngineId; computerId: string; reason: string }[];
  excludedTestCount: number;
  modelCallsUsed: 0;
}>;

export type RefreshDispatchResultV2 =
  | Readonly<{ status: "ok"; changed: boolean; snapshot: SnapshotReadResultV2 }>
  | Readonly<{ status: "digest_conflict"; currentDigest: string; expectedDigest: string; snapshot: SnapshotReadResultV2 }>
  | Readonly<{ status: "rejected_scope_mismatch"; reason: "authorization_revision_stale" | "computer_unauthorized" | "engine_unauthorized" | "account_scope_mismatch" | "session_not_authorized" }>;

export type SessionEvidenceSlice = Readonly<{
  ref: SessionRef;
  snapshotDigest: string;
  authorizationRevision: number;
  readAt: number;
  items: readonly PortableSessionEvidenceItem[];
  estimatedTokens: number;
  truncated: boolean;
  omittedCount: number;
  protectedItemsOmitted: boolean;
  unreadableNotice?: string;
}>;

export type SessionEvidenceResultV2 =
  | Readonly<{ status: "ok"; slice: SessionEvidenceSlice }>
  | Readonly<{ status: "digest_conflict"; currentDigest: string; expectedDigest: string }>
  | Readonly<{ status: "rejected_unauthorized"; reason: "authorization_revision_stale" | "computer_unauthorized" | "engine_unauthorized" | "account_scope_mismatch" | "session_not_in_authorized_snapshot" }>;

export const SNAPSHOT_ELIGIBILITY_MATRIX = {
  fresh: { autoSelect: true, explicitPin: true, costSwitch: true },
  stale: { autoSelect: "refresh_first_or_refuse", explicitPin: "refresh_first_or_warn", costSwitch: false },
  partial: { autoSelect: false, explicitPin: "if_hasReliableRuntimeLifecycle", costSwitch: false },
  unreadable: { autoSelect: false, explicitPin: false, costSwitch: false },
} as const;

export interface SessionSnapshotPortV2 {

  enumerateAuthorizedSnapshots(
    auth: TrustedSnapshotAuthScope,
    filter?: PortableSessionSnapshotFilter,
  ): SnapshotReadResultV2;

  refreshForDispatch(
    auth: TrustedSnapshotAuthScope,
    refs: readonly SessionRef[],
    expectedSnapshotDigest: string,
    expectedAuthorizationRevision: number,
  ): Promise<RefreshDispatchResultV2>;

  getEvidenceSlice(
    auth: TrustedSnapshotAuthScope,
    ref: SessionRef,
    hint: RetrievalHintFrom03,
    expectedSnapshotDigest: string,
    expectedAuthorizationRevision: number,
  ): SessionEvidenceResultV2;
}

export type ReworkTicketV2 = Readonly<{
  matterId: string;
  workIdAlias?: string;
  fromMatterRevision: number;
  failedStepIds: readonly string[];
  failedCriteria: readonly string[];
  counterexample?: string;
  violatedScope?: readonly string[];
  requiresNewOperationIds: true;
}>;

export interface VerifiedPlannerContextFromHost {
  taskId: string;
  hostAuth: HostAuthContext;
  engineCapabilities: EngineCapabilityRegistry;

  availablePlannerEngines: ReadonlyArray<{
    engine: SchedulerEngineId;
    healthy: boolean;
    authStatus: "ok" | "oauth_expired" | "rate_limited" | "down";
    detail?: string;
  }>;

  activePledges: readonly { pledgeId: string; lockedPaths: readonly string[]; holderStepId: string; expiresAt: number | null }[];
  currentMatter?: { matterId: string; currentRevision: number; activePlanId: string | null; activeStepIds: readonly string[] } | null;
  reworkTicket?: ReworkTicketV2 | null;
  reworkCount: number;
  maxRedoLimit: number;
  budget: TaskBudgetPort;
}

export type PlanningIntentStatus = "ready" | "answer" | "clarify" | "wait" | "blocked" | "cancel";

// Legacy hosts supply only pins. A projected 03 decision also carries the exact
// currently eligible session (possibly the one explicitly allowed substitute).
export interface IntentExecutionConstraints {
  status?: PlanningIntentStatus;
  clarified?: boolean;
  eligibleSessionIds?: readonly string[];
  preferences?: readonly string[];
  fallbackWhenBusy?: string;
  pinnedSessionId?: string;
  allowQueueMatchedBusy?: boolean;
  budgetCeilingTokens?: number;
}

export function constrainIntentBudgetV2(view: TaskBudgetReadonlyView, ceiling?: number): TaskBudgetReadonlyView {
  if (ceiling === undefined) return view;
  const maxTokens = Number.isSafeInteger(ceiling) && ceiling >= 0 ? Math.min(view.maxTokens, ceiling) : 0;
  const remainingTokens = Math.min(view.remainingTokens, maxTokens - view.usedTokens - view.reservedTokens);
  return { ...view, maxTokens, remainingTokens: Math.max(0, remainingTokens),
    halted: view.halted || !(remainingTokens > 0) };
}

/** undefined: unbound. null: refuse, never fall back to unrestricted scoring. */
export function resolveIntentSessionV2(intent: IntentExecutionConstraints): string | null | undefined {
  const { status, eligibleSessionIds: ids, pinnedSessionId: pin } = intent;
  if (intent.clarified === false || (status !== undefined && status !== "ready" && status !== "answer")) return null;
  if (pin !== undefined && (typeof pin !== "string" || !pin.trim() || pin.trim() !== pin)) return null;
  if (ids === undefined) return pin;
  if (!Array.isArray(ids) || ids.length > 1) return null;
  if (!ids.length) return pin ? null : undefined;
  const id = ids[0];
  if (typeof id !== "string" || !id.trim() || id.trim() !== id || (pin && pin !== id)) return null;
  return id;
}

/** "Use B if A is busy" expires if the primary can no longer be verified
 * as busy. A new plan must choose again, without widening the old list. */
export function resolveDispatchSessionV2(input: DispatchDecisionInputV2): string | null | undefined {
  const { intent, stepContract, hostAuth, snapshot } = input;
  const id = resolveIntentSessionV2(intent);
  if (!id || id !== intent.fallbackWhenBusy) return id;
  const [primary] = intent.preferences ?? [];
  if (!primary || primary === id || intent.preferences?.length !== 1) return null;
  const computer = intent.pinnedComputerId ?? hostAuth.defaultComputerId;
  const engine = stepContract.pinnedEngine ?? intent.pinnedEngine;
  const matches = snapshot.cards.filter(c => c.ref.accountScope === hostAuth.accountScope &&
    c.ref.computerId === computer && c.ref.sessionId === primary && (!engine || c.ref.engine === engine));
  const [card] = matches;
  return matches.length === 1 && card?.readStatus === "fresh" && card.hasReliableRuntimeLifecycle &&
    card.workspaceDir === stepContract.workspaceDir && card.lifecycle === "working" ? id : null;
}

export interface StructuredIntentFrom03 extends IntentExecutionConstraints {
  question?: { field?: string; text: string };
  intentId: string;
  userRequestId: string;
  originSessionKey: string;
  accountScope: string | null;
  rawText: string;
  goal: string;
  deliverable: string;
  acceptanceCriteria: readonly string[];
  hardConstraints: readonly string[];
  forbiddenActions: readonly string[];
  isReadOnly: boolean;
  explicitCollaboration?: {
    requiresConfirmBeforeWrite?: boolean;
    requiresIndependentReview?: boolean;
    requiresHeterogeneousReviewer?: boolean;// U03
    minIndependentJudgments?: number;
    requestedTopology?: "direct" | "single" | "team";
  };
  pinnedComputerId?: string;
  pinnedEngine?: SchedulerEngineId;
  allowEngineFallback: boolean;
  allowCrossComputer?: boolean;
  followUpKind?: "fresh" | "rework" | "new_requirement" | "constraint_update" | "cancel";
  parentMatterId?: string;
  clarified: boolean;

  initialApprovalGrant?: ApprovalGrant | null;
}

export type PlanTopology =
  | "direct_single"
  | "single_with_review"
  | "serial_pipeline"
  | "parallel_dag"
  | "clarify_needed"
  | "awaiting_user_confirmation"
  | "cancelled_by_revision"
  | "blocked_max_redo"
  | "blocked_no_planner";

export type AuthorizedStepExecutionContractV2 = Readonly<{
  planId: string;
  matterId: string;
  matterRevision: number;
  accountScope: string | null;
  stepId: string;

  operationId: string;
  index: number;
  act: string;
  kind: PortableStepKind;
  size: PortableStepSize;
  role: "owner" | "worker" | "reviewer";
  participantId: string;
  workspaceDir: string;
  brief: string;
  acceptanceCriteria: readonly string[];
  hardConstraints: readonly string[];
  forbiddenActions: readonly string[];
  touchScope: readonly string[];
  readOnly: boolean;
  clarified: true;
  requiresConfirmBeforeSideEffect: boolean;

  allowQueueMatchedBusy: boolean;
  expectedAuthorizationRevision: number;
  expectedBudgetGeneration: number;
  approvalGrant: ApprovalGrant | null;
  approvalAttestation: HostGrantAttestation | null;
  excludeEngines: readonly SchedulerEngineId[];
  pinnedEngine?: SchedulerEngineId;
  requiresPledge: boolean;
  inputs: readonly number[];
  requiredForAcceptance: boolean;

  budget1xTokens: number;
  cancelledInRevision?: number;
}>;

export type AcceptanceStepSpec = Readonly<{
  stepId: string;
  operationId: string;
  participantId: string;
  role: "owner" | "worker" | "reviewer";
  matterRevision: number;
  requiredForAcceptance: boolean;
  acceptanceCriteria: readonly string[];
  touchScope: readonly string[];
  readOnly: boolean;
  requiresIndependentReview: boolean;

  requiresHeterogeneousReviewer: boolean;
  minIndependentJudgments: number;
  excludeReviewerEngines: readonly SchedulerEngineId[];
  requiredEvidenceKinds: readonly ("external_verifier_script" | "independent_reviewer_agent" | "clean_workspace_check" | "artifact_digest" | "export_gate")[];

  budget1xTokens: number;
}>;

export type VerifiedExecutionPlanV2 =
  | Readonly<{
      planKind: "executable";
      planId: string;
      matterId: string;
      matterRevision: number;

      acceptancePlanDigest: string;
      sourcePlanDigest?: string;
      topology: "direct_single" | "single_with_review" | "serial_pipeline" | "parallel_dag" | "awaiting_user_confirmation" | "blocked_max_redo";
      title: string;
      workOrder: PortableWorkOrder;
      steps: readonly AuthorizedStepExecutionContractV2[];
      acceptanceSteps: readonly AcceptanceStepSpec[];

      expectedExecutionParticipants: readonly string[];

      expectedUsageParticipants: readonly string[];
      reworkCount: number;
      planBudgetCeilingTokens: number;
      stopConditions: Readonly<{ maxRedo: number; maxBudgetTokens: number; stopOnScopeViolation: true }>;
      aggregationMode: "single_summary" | "direct_reply";
      requiresIndependentReview: boolean;
      plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null;

      plannerBudget1xTokens: number | null;
      plannerReceipts: readonly PortableTokenReceipt[];
    }>
  | Readonly<{
      planKind: "non_executable_outcome";
      planId: string;
      matterId: string;
      matterRevision: number;
      acceptancePlanDigest: null;

      planningOutcomeDigest: string;
      topology: NonExecutablePlanTopology;
      title: string;
      workOrder: PortableWorkOrder;
      steps: readonly [];
      acceptanceSteps: readonly [];
      expectedExecutionParticipants: readonly [];
      expectedUsageParticipants: readonly string[];
      reworkCount: number;
      planBudgetCeilingTokens: number;
      stopConditions: Readonly<{ maxRedo: number; maxBudgetTokens: number; stopOnScopeViolation: true }>;
      aggregationMode: "single_summary" | "direct_reply";
      requiresIndependentReview: boolean;
      plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null;
      plannerBudget1xTokens: number | null;
      plannerReceipts: readonly PortableTokenReceipt[];
      clarificationQuestions?: readonly string[];
      blockedDetail?: Readonly<{ failedEngine: SchedulerEngineId; reason: string; triedEngines: readonly SchedulerEngineId[] }>;
    }>;

export type CanonicalStepExecutionConstraintInput = Readonly<{
  stepId: string;
  operationId: string;
  accountScope: string | null;
  workspaceDir: string;
  budget1xTokens: number;
  hardConstraints: readonly string[];
  forbiddenActions: readonly string[];
  pinnedEngine?: SchedulerEngineId;
  excludeEngines: readonly SchedulerEngineId[];
}>;

export function stepExecutionConstraint({ stepId, operationId, accountScope, workspaceDir,
  hardConstraints, forbiddenActions, budget1xTokens, pinnedEngine, excludeEngines }: AuthorizedStepExecutionContractV2):
  CanonicalStepExecutionConstraintInput {
  return { stepId, operationId, accountScope, workspaceDir, hardConstraints, forbiddenActions,
    budget1xTokens, ...(pinnedEngine !== undefined && { pinnedEngine }), excludeEngines };
}

export const VALID_REQUIRED_EVIDENCE_KINDS: ReadonlySet<AcceptanceStepSpec["requiredEvidenceKinds"][number]> = new Set([
  "external_verifier_script",
  "independent_reviewer_agent",
  "clean_workspace_check",
  "artifact_digest",
  "export_gate",
]);

export function serializeCanonicalAcceptancePlanDigestInput(input: Readonly<{
  sourcePlanDigest?: string;
  planId: string;
  matterId: string;
  matterRevision: number;
  planTopology: "direct_single" | "single_with_review" | "serial_pipeline" | "parallel_dag";
  planRequiresIndependentReview: boolean;
  requirements: Pick<StructuredIntentFrom03, "goal" | "acceptanceCriteria" | "hardConstraints" | "forbiddenActions">;
  expectedExecutionParticipants: readonly string[];
  acceptanceSteps: readonly AcceptanceStepSpec[];
  stepExecutionConstraints: readonly CanonicalStepExecutionConstraintInput[];
  plannerBudget1xTokens: number | null;
  planBudgetCeilingTokens: number;
}>):
  | { ok: true; canonicalJson: string }
  | {
      ok: false;
      reason:
        | "empty_acceptance_steps"
        | "no_required_acceptance_step"
        | "duplicate_step_or_op"
        | "participant_set_mismatch"
        | "invalid_plan_identity"
        | "invalid_matter_revision"
        | "invalid_acceptance_step_flags"
        | "invalid_independent_review_spec"
        | "invalid_heterogeneous_review_spec"
        | "invalid_required_evidence_kinds"
        | "invalid_step_budget"
        | "invalid_plan_topology_or_review"
        | "invalid_plan_requirements"
        | "invalid_step_execution_constraints"
        | "invalid_planner_budget"
        | "invalid_plan_budget_ceiling";
    } {
  if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.planId !== "string" || input.planId.trim().length === 0) {
    return { ok: false, reason: "invalid_plan_identity" };
  }
  if (typeof input.matterId !== "string" || input.matterId.trim().length === 0) {
    return { ok: false, reason: "invalid_plan_requirements" };
  }
  if (typeof input.matterRevision !== "number" || !Number.isSafeInteger(input.matterRevision) || input.matterRevision < 1) {
    return { ok: false, reason: "invalid_matter_revision" };
  }
  if (!isDenseArrayWith<AcceptanceStepSpec>(input.acceptanceSteps, x => isPlainDataObject(x)) || input.acceptanceSteps.length === 0) {
    return { ok: false, reason: "empty_acceptance_steps" };
  }
  for (const s of input.acceptanceSteps) {
    if (
      typeof s.requiredForAcceptance !== "boolean" ||
      typeof s.requiresIndependentReview !== "boolean" ||
      typeof s.requiresHeterogeneousReviewer !== "boolean" ||
      typeof s.readOnly !== "boolean"
    ) {
      return { ok: false, reason: "invalid_acceptance_step_flags" };
    }
  }
  if (input.sourcePlanDigest !== undefined &&
      (typeof input.sourcePlanDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.sourcePlanDigest)))
    return { ok: false, reason: "invalid_plan_identity" };
  if (!input.acceptanceSteps.some(s => s.requiredForAcceptance === true)) {
    return { ok: false, reason: "no_required_acceptance_step" };
  }
  const stepIds = new Set<string>();
  const opIds = new Set<string>();
  const stepByPair = new Map<string, AcceptanceStepSpec>();
  const actualParticipants = new Set<string>();
  const allStepCriteria = new Set<string>();
  for (const s of input.acceptanceSteps) {
    if (
      typeof s.stepId !== "string" ||
      !s.stepId.trim() ||
      typeof s.operationId !== "string" ||
      !s.operationId.trim() ||
      typeof s.participantId !== "string" ||
      !s.participantId.trim() ||
      (s.role !== "owner" && s.role !== "worker" && s.role !== "reviewer")
    ) {
      return { ok: false, reason: "invalid_acceptance_step_flags" };
    }
    if (stepIds.has(s.stepId) || opIds.has(s.operationId)) return { ok: false, reason: "duplicate_step_or_op" };
    if (typeof s.matterRevision !== "number" || !Number.isSafeInteger(s.matterRevision) || s.matterRevision !== input.matterRevision) {
      return { ok: false, reason: "invalid_matter_revision" };
    }
    if (
      typeof s.minIndependentJudgments !== "number" ||
      !Number.isSafeInteger(s.minIndependentJudgments) ||
      s.minIndependentJudgments < 0 ||
      !isDenseArrayWith<SchedulerEngineId>(s.excludeReviewerEngines, x => typeof x === "string" && isSchedulerEngine(x)) ||
      !isDenseArrayWith<string>(s.touchScope, x => typeof x === "string" && x.trim().length > 0) ||
      (s.readOnly && s.touchScope.length !== 0) ||
      !isDenseArrayWith<string>(s.acceptanceCriteria, x => typeof x === "string" && x.trim().length > 0) ||
      s.acceptanceCriteria.length === 0
    ) {
      return { ok: false, reason: "invalid_independent_review_spec" };
    }
    if (
      !isDenseArrayWith<string>(s.requiredEvidenceKinds, x => typeof x === "string" && VALID_REQUIRED_EVIDENCE_KINDS.has(x as AcceptanceStepSpec["requiredEvidenceKinds"][number])) ||
      s.requiredEvidenceKinds.length === 0
    ) {
      return { ok: false, reason: "invalid_required_evidence_kinds" };
    }
    if (s.requiresIndependentReview && (s.minIndependentJudgments < 1 || !s.requiredEvidenceKinds.includes("independent_reviewer_agent"))) {
      return { ok: false, reason: "invalid_independent_review_spec" };
    }
    if (
      s.requiresHeterogeneousReviewer &&
      (!s.requiresIndependentReview || s.minIndependentJudgments < 1 || !s.requiredEvidenceKinds.includes("independent_reviewer_agent"))
    ) {
      return { ok: false, reason: "invalid_heterogeneous_review_spec" };
    }
    if (typeof s.budget1xTokens !== "number" || !Number.isSafeInteger(s.budget1xTokens) || s.budget1xTokens <= 0) {
      return { ok: false, reason: "invalid_step_budget" };
    }
    for (const ac of s.acceptanceCriteria) allStepCriteria.add(ac);
    stepIds.add(s.stepId);
    opIds.add(s.operationId);
    stepByPair.set(`${s.stepId}\0${s.operationId}`, s);
    actualParticipants.add(s.participantId);
  }
  if (!isDenseArrayWith<string>(input.expectedExecutionParticipants, x => typeof x === "string" && x.trim().length > 0)) {
    return { ok: false, reason: "participant_set_mismatch" };
  }
  const expectedSet = new Set(input.expectedExecutionParticipants);
  if (expectedSet.size !== input.expectedExecutionParticipants.length || actualParticipants.size !== expectedSet.size || [...actualParticipants].some(p => !expectedSet.has(p))) {
    return { ok: false, reason: "participant_set_mismatch" };
  }
  if (
    (input.planTopology !== "direct_single" &&
      input.planTopology !== "single_with_review" &&
      input.planTopology !== "serial_pipeline" &&
      input.planTopology !== "parallel_dag") ||
    typeof input.planRequiresIndependentReview !== "boolean" ||
    (input.planTopology === "single_with_review" && !input.planRequiresIndependentReview) ||
    (input.planTopology === "direct_single" && input.planRequiresIndependentReview)
  ) {
    return { ok: false, reason: "invalid_plan_topology_or_review" };
  }
  const anyStepDeclaresReview = input.acceptanceSteps.some(
    s => s.requiresIndependentReview || s.requiresHeterogeneousReviewer || s.requiredEvidenceKinds.includes("independent_reviewer_agent"),
  );
  const reqStepNeedsReview = input.acceptanceSteps.some(
    s => s.requiredForAcceptance && (s.requiresIndependentReview || s.requiresHeterogeneousReviewer || s.requiredEvidenceKinds.includes("independent_reviewer_agent")),
  );
  if ((input.planRequiresIndependentReview && !reqStepNeedsReview) || (!input.planRequiresIndependentReview && anyStepDeclaresReview)) {
    return { ok: false, reason: "invalid_plan_topology_or_review" };
  }
  if (
    !isPlainDataObject(input.requirements) ||
    !isDeepStrictPlainData(input.requirements) ||
    typeof input.requirements.goal !== "string" ||
    input.requirements.goal.trim().length === 0 ||
    !isDenseArrayWith<string>(input.requirements.acceptanceCriteria, x => typeof x === "string" && x.trim().length > 0) ||
    input.requirements.acceptanceCriteria.length === 0 ||
    !isDenseArrayWith<string>(input.requirements.hardConstraints, x => typeof x === "string" && x.trim().length > 0) ||
    !isDenseArrayWith<string>(input.requirements.forbiddenActions, x => typeof x === "string" && x.trim().length > 0)
  ) {
    return { ok: false, reason: "invalid_plan_requirements" };
  }
  const reqCritSet = new Set(input.requirements.acceptanceCriteria);
  for (const scCrit of allStepCriteria) {
    if (!reqCritSet.has(scCrit)) {
      return { ok: false, reason: "invalid_plan_requirements" };
    }
  }
  if (
    !isDenseArrayWith<CanonicalStepExecutionConstraintInput>(input.stepExecutionConstraints, x => isPlainDataObject(x)) ||
    input.stepExecutionConstraints.length !== input.acceptanceSteps.length
  ) {
    return { ok: false, reason: "invalid_step_execution_constraints" };
  }
  const seenScPairs = new Set<string>();
  const normalizedConstraints: Array<{
    stepId: string;
    operationId: string;
    accountScope: string | null;
    workspaceDir: string;
    budget1xTokens: number;
    pinnedEngine: SchedulerEngineId | null;
    hardConstraints: string[];
    forbiddenActions: string[];
    excludeEngines: SchedulerEngineId[];
  }> = [];
  for (const sc of input.stepExecutionConstraints) {
    if (
      !isDeepStrictPlainData(sc) ||
      typeof sc.stepId !== "string" ||
      !sc.stepId.trim() ||
      typeof sc.operationId !== "string" ||
      !sc.operationId.trim() ||
      (sc.accountScope !== null && (typeof sc.accountScope !== "string" || !sc.accountScope.trim())) ||
      typeof sc.workspaceDir !== "string" ||
      !sc.workspaceDir.trim() ||
      typeof sc.budget1xTokens !== "number" ||
      !Number.isSafeInteger(sc.budget1xTokens) ||
      sc.budget1xTokens <= 0 ||
      !isDenseArrayWith<string>(sc.hardConstraints, x => typeof x === "string" && x.trim().length > 0) ||
      !isDenseArrayWith<string>(sc.forbiddenActions, x => typeof x === "string" && x.trim().length > 0) ||
      (sc.pinnedEngine !== undefined && (typeof sc.pinnedEngine !== "string" || !isSchedulerEngine(sc.pinnedEngine))) ||
      !isDenseArrayWith<SchedulerEngineId>(sc.excludeEngines, x => typeof x === "string" && isSchedulerEngine(x))
    ) {
      return { ok: false, reason: "invalid_step_execution_constraints" };
    }
    const pairKey = `${sc.stepId}\0${sc.operationId}`;
    const matchedStep = stepByPair.get(pairKey);
    if (!matchedStep || seenScPairs.has(pairKey) || matchedStep.budget1xTokens !== sc.budget1xTokens) {
      return { ok: false, reason: "invalid_step_execution_constraints" };
    }
    if (sc.pinnedEngine !== undefined && sc.excludeEngines.includes(sc.pinnedEngine)) {
      return { ok: false, reason: "invalid_step_execution_constraints" };
    }
    seenScPairs.add(pairKey);
    normalizedConstraints.push({
      stepId: sc.stepId,
      operationId: sc.operationId,
      accountScope: sc.accountScope,
      workspaceDir: sc.workspaceDir,
      budget1xTokens: sc.budget1xTokens,
      hardConstraints: [...sc.hardConstraints],
      forbiddenActions: [...sc.forbiddenActions],
      pinnedEngine: sc.pinnedEngine ?? null,
      excludeEngines: [...new Set(sc.excludeEngines)].sort(),
    });
  }
  if (
    input.plannerBudget1xTokens !== null &&
    (typeof input.plannerBudget1xTokens !== "number" || !Number.isSafeInteger(input.plannerBudget1xTokens) || input.plannerBudget1xTokens <= 0)
  ) {
    return { ok: false, reason: "invalid_planner_budget" };
  }
  if (
    typeof input.planBudgetCeilingTokens !== "number" ||
    !Number.isSafeInteger(input.planBudgetCeilingTokens) ||
    input.planBudgetCeilingTokens <= 0
  ) {
    return { ok: false, reason: "invalid_plan_budget_ceiling" };
  }
  const cmpPair = (a: { stepId: string; operationId: string }, b: { stepId: string; operationId: string }): number =>
    a.stepId !== b.stepId ? (a.stepId < b.stepId ? -1 : 1) : a.operationId < b.operationId ? -1 : a.operationId > b.operationId ? 1 : 0;
  const sortedParticipants = [...expectedSet].sort();
  const sortedSteps = [...input.acceptanceSteps]
    .sort(cmpPair)
    .map(s => ({
      stepId: s.stepId,
      operationId: s.operationId,
      participantId: s.participantId,
      role: s.role,
      matterRevision: s.matterRevision,
      requiredForAcceptance: s.requiredForAcceptance,
      requiresIndependentReview: s.requiresIndependentReview,
      requiresHeterogeneousReviewer: s.requiresHeterogeneousReviewer,
      minIndependentJudgments: s.minIndependentJudgments,
      readOnly: s.readOnly,
      touchScope: [...s.touchScope].sort(),
      excludeReviewerEngines: [...s.excludeReviewerEngines].sort(),
      requiredEvidenceKinds: [...s.requiredEvidenceKinds].sort(),
      acceptanceCriteria: [...s.acceptanceCriteria],
      budget1xTokens: s.budget1xTokens,
    }));
  normalizedConstraints.sort(cmpPair);
  return {
    ok: true,
    canonicalJson: JSON.stringify({
      planId: input.planId,
      matterId: input.matterId,
      matterRevision: input.matterRevision,
      sourcePlanDigest: input.sourcePlanDigest,
      planTopology: input.planTopology,
      planRequiresIndependentReview: input.planRequiresIndependentReview,
      planBudgetCeilingTokens: input.planBudgetCeilingTokens,
      plannerBudget1xTokens: input.plannerBudget1xTokens,
      requirements: {
        goal: input.requirements.goal,
        acceptanceCriteria: [...new Set(input.requirements.acceptanceCriteria)].sort(),
        hardConstraints: [...new Set(input.requirements.hardConstraints)].sort(),
        forbiddenActions: [...new Set(input.requirements.forbiddenActions)].sort(),
      },
      expectedExecutionParticipants: sortedParticipants,
      acceptanceSteps: sortedSteps,
      stepExecutionConstraints: normalizedConstraints,
    }),
  };
}

export function compareUtf16CodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const VALID_NON_EXEC_TOPOLOGIES: ReadonlySet<string> = new Set<NonExecutablePlanTopology>([
  "blocked_no_planner",
  "clarify_needed",
  "cancelled_by_revision",
]);

export function serializeCanonicalNonExecutablePlanDigestInput(input: Readonly<{
  planId: string;
  matterId: string;
  matterRevision: number;
  topology: NonExecutablePlanTopology;
  requiresIndependentReview: boolean;
  requirements: Pick<StructuredIntentFrom03, "goal" | "acceptanceCriteria" | "hardConstraints" | "forbiddenActions">;
  expectedUsageParticipants: readonly string[];
  plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null;
  plannerBudget1xTokens: number | null;
  planBudgetCeilingTokens: number;
  clarificationQuestions?: readonly string[];
  blockedDetail?: Readonly<{ failedEngine: SchedulerEngineId; reason: string; triedEngines: readonly SchedulerEngineId[] }>;
}>): { ok: true; canonicalJson: string } | { ok: false; reason: string } {
  if (!input || typeof input !== "object" || Array.isArray(input) || !isDeepStrictPlainData(input)) {
    return { ok: false, reason: "invalid_non_exec_plan_input" };
  }
  if (typeof input.planId !== "string" || input.planId.trim().length === 0 || typeof input.matterId !== "string" || input.matterId.trim().length === 0) {
    return { ok: false, reason: "invalid_plan_identity" };
  }
  if (typeof input.matterRevision !== "number" || !Number.isSafeInteger(input.matterRevision) || input.matterRevision < 1) {
    return { ok: false, reason: "invalid_matter_revision" };
  }
  if (typeof input.topology !== "string" || !VALID_NON_EXEC_TOPOLOGIES.has(input.topology) || typeof input.requiresIndependentReview !== "boolean") {
    return { ok: false, reason: "invalid_non_exec_topology" };
  }
  if (
    !isPlainDataObject(input.requirements) ||
    typeof input.requirements.goal !== "string" ||
    input.requirements.goal.trim().length === 0 ||
    !isDenseArrayWith<string>(input.requirements.acceptanceCriteria, x => typeof x === "string" && x.trim().length > 0) ||
    input.requirements.acceptanceCriteria.length === 0 ||
    !isDenseArrayWith<string>(input.requirements.hardConstraints, x => typeof x === "string" && x.trim().length > 0) ||
    !isDenseArrayWith<string>(input.requirements.forbiddenActions, x => typeof x === "string" && x.trim().length > 0)
  ) {
    return { ok: false, reason: "invalid_plan_requirements" };
  }
  if (!isDenseArrayWith<string>(input.expectedUsageParticipants, x => typeof x === "string" && x.trim().length > 0)) {
    return { ok: false, reason: "invalid_usage_participants" };
  }
  const usageParticipantSet = new Set(input.expectedUsageParticipants);
  if (usageParticipantSet.size !== input.expectedUsageParticipants.length || usageParticipantSet.size === 0) {
    return { ok: false, reason: "invalid_usage_participants" };
  }
  if (
    input.plannerEngineUsed !== null &&
    input.plannerEngineUsed !== "deterministic_rule" &&
    (typeof input.plannerEngineUsed !== "string" || !isSchedulerEngine(input.plannerEngineUsed))
  ) {
    return { ok: false, reason: "invalid_planner_engine" };
  }
  if (
    input.plannerBudget1xTokens !== null &&
    (typeof input.plannerBudget1xTokens !== "number" || !Number.isSafeInteger(input.plannerBudget1xTokens) || input.plannerBudget1xTokens <= 0)
  ) {
    return { ok: false, reason: "invalid_planner_budget" };
  }
  if (input.plannerEngineUsed === "deterministic_rule" && input.plannerBudget1xTokens !== null) {
    return { ok: false, reason: "invalid_planner_budget" };
  }
  if (input.plannerEngineUsed !== null && input.plannerEngineUsed !== "deterministic_rule" && input.plannerBudget1xTokens === null) {
    return { ok: false, reason: "invalid_planner_budget" };
  }
  if (
    typeof input.planBudgetCeilingTokens !== "number" ||
    !Number.isSafeInteger(input.planBudgetCeilingTokens) ||
    input.planBudgetCeilingTokens <= 0
  ) {
    return { ok: false, reason: "invalid_plan_budget_ceiling" };
  }
  let normClarify: string[] | null = null;
  if (input.clarificationQuestions !== undefined) {
    if (!isDenseArrayWith<string>(input.clarificationQuestions, x => typeof x === "string" && x.trim().length > 0) || input.clarificationQuestions.length === 0) {
      return { ok: false, reason: "invalid_clarification_questions" };
    }
    normClarify = [...input.clarificationQuestions].sort(compareUtf16CodeUnits);
  }
  if (input.topology === "clarify_needed" && (!normClarify || normClarify.length === 0)) {
    return { ok: false, reason: "invalid_clarification_questions" };
  }
  let normBlocked: { failedEngine: SchedulerEngineId; reason: string; triedEngines: SchedulerEngineId[] } | null = null;
  if (input.blockedDetail !== undefined) {
    const bd = input.blockedDetail;
    if (
      !isPlainDataObject(bd) ||
      typeof bd.failedEngine !== "string" ||
      !isSchedulerEngine(bd.failedEngine) ||
      typeof bd.reason !== "string" ||
      bd.reason.trim().length === 0 ||
      !isDenseArrayWith<SchedulerEngineId>(bd.triedEngines, x => typeof x === "string" && isSchedulerEngine(x)) ||
      bd.triedEngines.length === 0 ||
      new Set(bd.triedEngines).size !== bd.triedEngines.length ||
      !bd.triedEngines.includes(bd.failedEngine)
    ) {
      return { ok: false, reason: "invalid_blocked_detail" };
    }
    normBlocked = {
      failedEngine: bd.failedEngine,
      reason: bd.reason,
      triedEngines: [...bd.triedEngines].sort(compareUtf16CodeUnits),
    };
  }
  if (input.topology === "blocked_no_planner" && input.plannerEngineUsed !== "deterministic_rule" && normBlocked === null) {
    return { ok: false, reason: "invalid_blocked_detail" };
  }
  return {
    ok: true,
    canonicalJson: JSON.stringify({
      planId: input.planId,
      matterId: input.matterId,
      matterRevision: input.matterRevision,
      topology: input.topology,
      requiresIndependentReview: input.requiresIndependentReview,
      plannerEngineUsed: input.plannerEngineUsed,
      plannerBudget1xTokens: input.plannerBudget1xTokens,
      planBudgetCeilingTokens: input.planBudgetCeilingTokens,
      requirements: {
        goal: input.requirements.goal,
        acceptanceCriteria: [...new Set(input.requirements.acceptanceCriteria)].sort(compareUtf16CodeUnits),
        hardConstraints: [...new Set(input.requirements.hardConstraints)].sort(compareUtf16CodeUnits),
        forbiddenActions: [...new Set(input.requirements.forbiddenActions)].sort(compareUtf16CodeUnits),
      },
      expectedUsageParticipants: [...usageParticipantSet].sort(compareUtf16CodeUnits),
      clarificationQuestions: normClarify,
      blockedDetail: normBlocked,
    }),
  };
}

export function verifyStepAuthorization7Checks(
  step: Pick<
    AuthorizedStepExecutionContractV2,
    "accountScope" | "matterId" | "matterRevision" | "operationId" | "touchScope" | "readOnly" | "requiresConfirmBeforeSideEffect" | "expectedAuthorizationRevision" | "cancelledInRevision"
  >,
  grant: ApprovalGrant | null,
  attestation: HostGrantAttestation | null,
  hostAuth: Pick<HostAuthContext, "userId" | "accountScope" | "currentAuthorizationRevision">,
  now: number,
  trustedStepGrant?: TrustedStepGrantRecord | null,
): { ok: true } | { ok: false; cause: PortableAuthorizationRejectionCause | "cancelled" } {
  const isStrictArrayLocal = (arr: unknown): arr is readonly string[] => {
    if (!Array.isArray(arr) || Object.getPrototypeOf(arr) !== Array.prototype) return false;
    if (Reflect.ownKeys(arr).length !== arr.length + 1) return false;
    for (let idx = 0; idx < arr.length; idx += 1) {
      const desc = Object.getOwnPropertyDescriptor(arr, idx);
      if (!desc || !desc.enumerable || !("value" in desc) || typeof desc.value !== "string") return false;
    }
    return true;
  };
  if (!isPlainDataObject(step) || !isDeepStrictPlainData(step) || !isPlainDataObject(hostAuth) || !isDeepStrictPlainData(hostAuth) || !isStrictArrayLocal(step.touchScope)) {
    return { ok: false, cause: "grant_host_attestation_invalid" };
  }
  if (typeof now !== "number" || !Number.isFinite(now)) return { ok: false, cause: "grant_future_timestamp" };
  if (step.cancelledInRevision !== undefined) return { ok: false, cause: "cancelled" };
  if (step.accountScope !== hostAuth.accountScope) return { ok: false, cause: "account_scope_mismatch" };
  if (step.expectedAuthorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return { ok: false, cause: "authorization_revision_stale" };
  }
  if (typeof step.readOnly !== "boolean" || typeof step.requiresConfirmBeforeSideEffect !== "boolean") {
    return { ok: false, cause: "scope_exceeded" };
  }
  if (!isStrictArrayLocal(step.touchScope)) return { ok: false, cause: "scope_exceeded" };

  if (step.readOnly && step.touchScope.length !== 0) return { ok: false, cause: "scope_exceeded" };
  if (step.requiresConfirmBeforeSideEffect === false && step.readOnly === true && grant === null) {
    return { ok: true };
  }
  if (grant === null || typeof grant !== "object") return { ok: false, cause: "missing_approval_grant" };
  if (!isPlainDataObject(grant) || !isDeepStrictPlainData(grant)) return { ok: false, cause: "grant_host_attestation_invalid" };
  if (grant.grantKind !== "step_execution") return { ok: false, cause: "invalid_grant_kind" };
  if (grant.grantedBy !== "user") return { ok: false, cause: "policy_auto_not_allowed" };
  if (
    typeof grant.grantId !== "string" ||
    !grant.grantId.trim() ||
    typeof grant.hostAuthAssertionRef !== "string" ||
    !grant.hostAuthAssertionRef.trim() ||
    typeof grant.grantedByUserId !== "string" ||
    grant.grantedByUserId !== hostAuth.userId ||
    typeof grant.grantedAt !== "number" ||
    !Number.isFinite(grant.grantedAt) ||
    (grant.expiresAt !== null && (typeof grant.expiresAt !== "number" || !Number.isFinite(grant.expiresAt) || grant.expiresAt < grant.grantedAt)) ||
    !Number.isInteger(grant.matterRevision) ||
    !Number.isInteger(grant.authorizationRevision) ||
    !isStrictArrayLocal(grant.allowedScope) ||
    attestation === null ||
    !isPlainDataObject(attestation) ||
    !isDeepStrictPlainData(attestation) ||
    attestation.issuedByHost !== true ||
    !isStrictArrayLocal(attestation.recordedAllowedScope) ||
    !isPlainDataObject(trustedStepGrant) ||
    !isDeepStrictPlainData(trustedStepGrant) ||
    !isStrictArrayLocal(trustedStepGrant.recordedAllowedScope) ||
    attestation.grantId !== grant.grantId ||
    attestation.hostAuthAssertionRef !== grant.hostAuthAssertionRef ||
    attestation.recordedUserId !== hostAuth.userId ||
    attestation.recordedGrantedBy !== grant.grantedBy ||
    attestation.recordedAccountScope !== grant.accountScope ||
    attestation.recordedOperationId !== grant.operationId ||
    attestation.recordedMatterId !== grant.matterId ||
    attestation.recordedMatterRevision !== grant.matterRevision ||
    attestation.recordedAuthorizationRevision !== grant.authorizationRevision ||
    typeof attestation.recordedGrantedAt !== "number" ||
    !Number.isFinite(attestation.recordedGrantedAt) ||
    (attestation.recordedExpiresAt !== null && (typeof attestation.recordedExpiresAt !== "number" || !Number.isFinite(attestation.recordedExpiresAt))) ||
    attestation.recordedGrantedAt !== grant.grantedAt ||
    attestation.recordedExpiresAt !== grant.expiresAt ||
    attestation.recordedAllowedScope.length !== grant.allowedScope.length ||
    attestation.recordedAllowedScope.some((p, idx) => p !== grant.allowedScope[idx])
  ) {
    return { ok: false, cause: "grant_host_attestation_invalid" };
  }
  if (
    !trustedStepGrant ||
    trustedStepGrant.issuedByHost !== true ||
    trustedStepGrant.grantKind !== "step_execution" ||
    (trustedStepGrant.revoked !== undefined && trustedStepGrant.revoked !== false) ||
    trustedStepGrant.grantId !== grant.grantId ||
    trustedStepGrant.hostAuthAssertionRef !== grant.hostAuthAssertionRef ||
    trustedStepGrant.recordedUserId !== hostAuth.userId ||
    trustedStepGrant.recordedGrantedBy !== grant.grantedBy ||
    trustedStepGrant.recordedAccountScope !== grant.accountScope ||
    trustedStepGrant.recordedOperationId !== grant.operationId ||
    trustedStepGrant.recordedMatterId !== grant.matterId ||
    trustedStepGrant.recordedMatterRevision !== grant.matterRevision ||
    trustedStepGrant.recordedAuthorizationRevision !== grant.authorizationRevision ||
    typeof trustedStepGrant.recordedGrantedAt !== "number" ||
    !Number.isFinite(trustedStepGrant.recordedGrantedAt) ||
    (trustedStepGrant.recordedExpiresAt !== null && (typeof trustedStepGrant.recordedExpiresAt !== "number" || !Number.isFinite(trustedStepGrant.recordedExpiresAt))) ||
    trustedStepGrant.recordedGrantedAt !== grant.grantedAt ||
    trustedStepGrant.recordedExpiresAt !== grant.expiresAt ||
    trustedStepGrant.recordedAllowedScope.length !== grant.allowedScope.length ||
    trustedStepGrant.recordedAllowedScope.some((p, idx) => p !== grant.allowedScope[idx])
  ) {
    return { ok: false, cause: "grant_host_attestation_invalid" };
  }
  if (grant.grantedAt > now) return { ok: false, cause: "grant_future_timestamp" };
  if (grant.expiresAt !== null && now >= grant.expiresAt) return { ok: false, cause: "grant_expired" };
  if (grant.matterId !== step.matterId || grant.matterRevision !== step.matterRevision || grant.operationId !== step.operationId) {
    return { ok: false, cause: "matter_or_op_mismatch" };
  }
  if (grant.accountScope !== hostAuth.accountScope) return { ok: false, cause: "account_scope_mismatch" };
  const allowed = new Set(grant.allowedScope);
  if (step.touchScope.some(p => !allowed.has(p))) return { ok: false, cause: "scope_exceeded" };
  if (
    grant.authorizationRevision !== step.expectedAuthorizationRevision ||
    step.expectedAuthorizationRevision !== hostAuth.currentAuthorizationRevision
  ) {
    return { ok: false, cause: "authorization_revision_stale" };
  }
  return { ok: true };
}

export type ScopedQuotaView = Readonly<{
  computerId: string;
  accountScope: string | null;
  engine: SchedulerEngineId;

  readStatus: PortableQuotaFreshnessStatus;
  pressureLevel: PortableQuotaPressureLevel;

  displayOnly: boolean;
  eligibleForAllocation: boolean;
  tightestRemainingPct: number | null;
  lastValidRemainingPct?: number | null;
  lastValidCapturedAt?: number | null;
  staleReason?: string | null;
  resetsAtMs: number | null;
  observedAt: number | null;
  source: string;
}>;

const VALID_QUOTA_PRESSURE_LEVELS: ReadonlySet<string> = new Set<PortableQuotaPressureLevel>([
  "ok",
  "warning",
  "tight",
  "limited",
  "exhausted",
  "unknown",
]);

function isValidQuotaPct(v: unknown): v is number | null {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100);
}

export function evaluateQuotaEligibility(
  quota: ScopedQuotaView,
  now: number,
  staleMaxAgeMs: number,
):
  | { usable: true; allowAutoCostSwitch: boolean; effectiveRemainingPct: number | null; mode: "fresh" | "stale_within_ttl" | "unknown_or_unsupported" }
  | { usable: false; reason: "display_only" | "quota_exhausted" | "stale_quota_expired" | "unauthorized_scope" } {
  if (!quota || typeof quota !== "object") return { usable: false, reason: "stale_quota_expired" };
  if (!isPlainDataObject(quota) || !isDeepStrictPlainData(quota)) return { usable: false, reason: "unauthorized_scope" };
  if (typeof quota.displayOnly !== "boolean" || typeof quota.eligibleForAllocation !== "boolean") {
    return { usable: false, reason: "unauthorized_scope" };
  }
  if (quota.displayOnly === true) return { usable: false, reason: "display_only" };
  if (quota.eligibleForAllocation !== true) return { usable: false, reason: "unauthorized_scope" };
  if (
    typeof now !== "number" ||
    !Number.isFinite(now) ||
    typeof staleMaxAgeMs !== "number" ||
    !Number.isFinite(staleMaxAgeMs) ||
    staleMaxAgeMs < 0 ||
    !VALID_QUOTA_PRESSURE_LEVELS.has(quota.pressureLevel) ||
    (quota.observedAt !== null && (typeof quota.observedAt !== "number" || !Number.isFinite(quota.observedAt) || quota.observedAt < 0 || quota.observedAt > now)) ||
    (quota.lastValidCapturedAt !== undefined &&
      quota.lastValidCapturedAt !== null &&
      (typeof quota.lastValidCapturedAt !== "number" || !Number.isFinite(quota.lastValidCapturedAt) || quota.lastValidCapturedAt < 0 || quota.lastValidCapturedAt > now)) ||
    (quota.resetsAtMs !== null &&
      (typeof quota.resetsAtMs !== "number" || !Number.isFinite(quota.resetsAtMs) || quota.resetsAtMs < 0)) ||
    !isValidQuotaPct(quota.tightestRemainingPct) ||
    (quota.lastValidRemainingPct !== undefined && !isValidQuotaPct(quota.lastValidRemainingPct))
  ) {
    return { usable: false, reason: "stale_quota_expired" };
  }
  switch (quota.readStatus) {
    case "unsupported":
    case "unknown":

      return { usable: true, allowAutoCostSwitch: false, effectiveRemainingPct: null, mode: "unknown_or_unsupported" };
    case "stale": {
      const capturedAt = quota.lastValidCapturedAt ?? null;
      if (capturedAt === null || now - capturedAt > staleMaxAgeMs) {
        return { usable: false, reason: "stale_quota_expired" };
      }
      if (quota.pressureLevel === "exhausted") return { usable: false, reason: "quota_exhausted" };
      const pct = quota.tightestRemainingPct ?? quota.lastValidRemainingPct ?? null;
      if (!isValidQuotaPct(pct)) return { usable: false, reason: "stale_quota_expired" };
      if (pct !== null && pct <= 0) return { usable: false, reason: "quota_exhausted" };
      return { usable: true, allowAutoCostSwitch: false, effectiveRemainingPct: pct, mode: "stale_within_ttl" };
    }
    case "fresh": {
      if (quota.pressureLevel === "exhausted" || (quota.tightestRemainingPct !== null && quota.tightestRemainingPct <= 0)) {
        return { usable: false, reason: "quota_exhausted" };
      }

      const hasFreshSwitchEvidence = quota.observedAt !== null && quota.observedAt >= 0 && quota.observedAt <= now && quota.tightestRemainingPct !== null;
      return { usable: true, allowAutoCostSwitch: hasFreshSwitchEvidence, effectiveRemainingPct: quota.tightestRemainingPct, mode: "fresh" };
    }
    default:
      return { usable: false, reason: "stale_quota_expired" };
  }
}

export interface VerifiedDispatchDecisionInputV2 {
  userRequestId: string;
  operationId: string;
  dispatchId?: string;
  taskId: string;
  now: number;

  quotaPolicy: Readonly<{ staleMaxAgeMs: number }>;
  hostAuth: HostAuthContext;
  snapshot: SnapshotReadResultV2;
  stepContract: AuthorizedStepExecutionContractV2;
  intent: IntentExecutionConstraints & {
    pinnedComputerId?: string;
    pinnedEngine?: SchedulerEngineId;
    allowEngineFallback: boolean;
    allowCrossComputer?: boolean;

    allowQueueMatchedBusy: boolean;
    targetFiles?: readonly string[];
    workItemId?: string;
  };
  computers: ReadonlyArray<{ computerId: string; online: boolean; deliverableEngines: readonly SchedulerEngineId[] }>;
  quotas: readonly ScopedQuotaView[];

  budgetView: TaskBudgetReadonlyView;
  engineCapabilities: EngineCapabilityRegistry;
  modelCalibrations: Readonly<Partial<Record<SchedulerEngineId, { calibratedModels: readonly string[]; minSavingsPct: number }>>>;
  benchArm?: "fresh" | "next" | "forced_legacy_resume";
  routingPolicy: "fresh_new_only" | "legacy_last_session" | "shadow" | "codex_smart_v1";
  contextHandoff?: ContextHandoffMetadata;
  expectedFollowupSteps?: number;
  quotaPressureThreshold?: number;
  personalPrior?: {
    ownerUserId: string;
    consentMode: "local_only" | "shared_stats";
    policyVersion: string;
    learningRevocationVersion: number;
    expiresAt: number;
    accountScope: string | null;
    projectKey: string;

    sessionBoosts: Readonly<Record<string, number>>;
  } | null;
}

export type DispatchDecisionKind = "dispatch_now" | "enqueue" | "clarify" | "refuse";

export type VerifiedDispatchDecisionPacketV2 = Readonly<{
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  taskId: string;
  snapshotDigest: string;
  authorizationRevision: number;

  expectedBudgetGeneration: number;
  policyVersion: string;
  decidedAt: number;
  decisionKind: DispatchDecisionKind;

  allowQueueMatchedBusy: boolean;
  stepContract: AuthorizedStepExecutionContractV2;
  requestedTarget: Readonly<{
    accountScope: string | null;
    computerId: string | null;
    engine: SchedulerEngineId | null;
    sessionId: string | null;
    pinLevel: "none" | "computer" | "engine" | "session";

    lockConstraints: Readonly<{
      pinComputer: boolean;
      pinEngine: boolean;
      pinSession: boolean;
    }>;
    allowEngineFallback: boolean;
    allowCrossComputer: boolean;
    defaultComputerId: string | null;
  }>;
  selectedTarget: Readonly<{
    accountScope: string | null;
    computerId: string;
    engine: SchedulerEngineId;
    model: string | null;
    sessionId: string | null;
    action: PortableDispatchAction;
    substitutedFrom?: SchedulerEngineId;
    substitutedReason?: string;
    substitutedQuotaPercent?: number;
    userVisibleAuditNote?: string;
  }> | null;
  candidates: readonly PortableCandidateSnapshot[];
  clarification?: Readonly<{ reasonCode: "ambiguous_tie" | "insufficient_evidence"; question: string; candidateRefs: readonly SessionRef[] }>;
  refusal?: Readonly<{
    status: "target_unavailable" | "budget_exceeded" | "contract_cancelled" | "approval_required";
    cause: PortableDispatchRejectionCause;
  }>;
  costEstimate: Readonly<{
    budget1xTokens: number;
    billing8xTokens: number | null;
    threeWay?: SessionCostComparison;
    shadowAdvice?: PortableShadowAdviceSummary | null;
  }>;

  sourceEvidenceContract:
    | Readonly<{ historyRequired: false }>
    | Readonly<{
        historyRequired: true;
        frozenSourceSnapshotDigest: string;
        frozenSourceCards: ReadonlyArray<{
          ref: SessionRef;
          constraintsHead: readonly string[];
          protectedHeadManifest: readonly PortableProtectedConstraintItem[];
          constraintsHeadCount: number;
          totalConstraintsCount: number;
          protectedTailManifest: readonly PortableProtectedConstraintItem[];
          touchedFiles: readonly string[];
          ambiguousFiles: readonly PortableAmbiguousFile[];
          snapshotDigest: string;
        }>;
      }>;

  handoffMode: "delta_only" | "hot_brief" | "portable_packet";
  reason: string;
}>;

export type PortableHandoffInput = Readonly<{
  handoffId: string;
  matterId: string;
  matterRevision: number;
  operationId: string;
  createdAtMs: number;
  from: PortableHandoffEndpoint;
  to: PortableHandoffTargetEndpoint;
  reason: PortableHandoffReason;
  sections: PortableHandoffSections;
  protectedConstraintsAndNegations: readonly string[];
  sourceEvidenceDigest: string;
  tokenBudget?: number;
}>;

export type VerifiedHandoffAcceptanceCredential = Readonly<{
  handoffId: string;
  matterId: string;
  acknowledgedRevision: number;
  acceptedBy: SessionRef;

  acceptedWorkspaceDir: string;
  operationId: string;
  acceptedAt: number;
}>;

export interface VerifiedHandoffLifecyclePort {
  persistPending(packet: PortableHandoffPacketV2): Promise<void>;

  registerOpenNewCreatedSession(handoffId: string, createdTarget: SessionRef): Promise<void>;

  markAccepted(
    credential: VerifiedHandoffAcceptanceCredential,
    currentMatterRevision: number,
    matterCancelled: boolean,
  ): Promise<
    | { accepted: true; packet: PortableHandoffPacketV2 }
    | { accepted: false; reason: "not_found" | "already_resolved_or_cancelled" | "stale_revision" | "operation_mismatch" | "target_mismatch" | "workspace_mismatch" | "self_target" }
  >;
  markRejected(handoffId: string, currentMatterRevision: number, reason: string, at: number): Promise<boolean>;
  markCancelled(handoffId: string, reason: string, at: number): Promise<boolean>;
  recoverPending(handoffId: string): Promise<{ status: PortableMatterHandoffStatus; packet: PortableHandoffPacketV2 } | null>;
  getSessionResponsibilities(
    matterId: string,
  ): Promise<ReadonlyArray<{ sessionId: string; engine: SchedulerEngineId; computerId: string; state: "active" | "handed_off"; responsibilityActive: boolean }>>;
}

export type VerifiedHandoffPayloadInput =
  | { mode: "delta_only"; evidence: HandoffSourceEvidenceBundle }
  | { mode: "hot_brief"; briefText: string; briefTokens: number; evidence: HandoffSourceEvidenceBundle }
  | { mode: "portable_packet"; portableHandoff: PortableHandoffInput; handoffLifecycle: VerifiedHandoffLifecyclePort; evidence: HandoffSourceEvidenceBundle };

export type VerifiedOperationLookupResult =
  | Readonly<{
      issuedBy: "operation_store_or_bridge_verifier";
      operationId: string;
      dispatchId: string;
      lookupStatus: "delivered_or_active";
      dispatchAdmittedSeq: number | null;
      nativeDeliveryFound: true;
      ack: VerifiedRawBridgeDeliveryAck;
      verifiedAt: number;
    }>
  | Readonly<{

      issuedBy: "operation_store_or_bridge_verifier";
      operationId: string;
      dispatchId: string;
      deliveredDispatchId: string;
      lookupStatus: "delivered_on_other_attempt";
      retryAllowed: false;
      dispatchAdmittedSeq: number | null;
      deliveredDispatchAdmittedSeq: number | null;
      nativeDeliveryFound: false;
      nonRetryableCause: "lease_conflict";
      ack: VerifiedRawBridgeDeliveryAck;
      verifiedAt: number;
    }>
  | Readonly<{
      issuedBy: "operation_store_or_bridge_verifier";
      operationId: string;
      dispatchId: string;
      lookupStatus: "verified_undelivered";

      verificationVersion: number;
      previousStatus: "target_unavailable" | "delivery_uncertain";
      previousCause: "lease_conflict" | "session_busy" | "session_waiting_user" | "computer_offline" | "engine_unavailable" | "unsupported_engine" | "delivery_failed" | "queue_cancel_unconfirmed";
      dispatchAdmittedSeq: null;
      nativeDeliveryFound: false;
      ack: VerifiedRawBridgeDeliveryAck | null;
      verifiedAt: number;
    }>
  | Readonly<{
      issuedBy: "operation_store_or_bridge_verifier";
      operationId: string;
      dispatchId: string;
      lookupStatus: "still_unknown" | "admitted_pending_verification" | "cancelled_or_revoked" | "budget_halted" | "not_found";
      dispatchAdmittedSeq: number | null;
      nativeDeliveryFound?: false;

      nonRetryableCause?: PortableDispatchRejectionCause;
      ack: VerifiedRawBridgeDeliveryAck | null;
      verifiedAt: number;
    }>;

export type PendingQueueTicketEntry = Readonly<{
  dispatchId: string;
  queueOwner: "local_session_queue" | "bridge_native_queue";
  queueTicket: string;
  status: "queued" | "already_started" | "cancel_failed";
}>;

export type DispatchOperationStorePort = Readonly<{

  reserveAttempt(
    packet: VerifiedDispatchDecisionPacketV2,
    upstreamIntent?: Pick<VerifiedDispatchDecisionInputV2["intent"], "allowQueueMatchedBusy">,
    hostAuth?: HostAuthContext,
  ): Promise<
    | { outcome: "reserved"; activeDispatchId: string }
    | { outcome: "in_flight"; activeDispatchId: string; operationId: string; status: "reserved" | "queued" | "delivery_uncertain" }
    | { outcome: "conflict_existing"; existing: VerifiedDeliveryReceiptV2 }
    | { outcome: "conflict_cancelled_tombstone"; operationId: string; matterId: string | null; matterRevision: number | null; status: "cancelled"; cause: "cancelled" }
  >;

  retryUnconfirmedAttempt(params: Readonly<{
    operationId: string;
    previousDispatchId: string;
    verificationLookup: VerifiedOperationLookupResult;
    nextPacket: VerifiedDispatchDecisionPacketV2;
    budget: TaskBudgetPort;
    matterCancelled: boolean;
  }>): Promise<
    | { outcome: "retried"; activeDispatchId: string; sealedDispatchId: string }
    | {
        outcome: "rejected";
        reason:
          | "operation_not_found"
          | "operation_id_mismatch"
          | "previous_dispatch_mismatch"
          | "same_dispatch_id_forbidden"
          | "already_admitted_or_delivered"
          | "already_admitted_in_ledger"
          | "already_cancelled_or_revoked"
          | "budget_halted_terminal"
          | "concurrent_attempt_exists"
          | "unverified_or_still_unknown_delivery";
      }
  >;

  cancelAndConfirmQueueTicket(params: Readonly<{
    operationId: string;
    dispatchId: string;
    queueTicket: string;
    queueOwner: "local_session_queue" | "bridge_native_queue";
  }>): Promise<{ confirmedRemoved: boolean; statusAfterCancel: "removed" | "not_found" | "already_started" | "cancel_failed" }>;

  commitAttemptResult(
    dispatchId: string,
    operationId: string,
    receipt: VerifiedDeliveryReceiptV2,
  ): Promise<{ committed: boolean; recordedLateFactAfterCancel: boolean }>;

  enqueueAtomic(
    packet: VerifiedDispatchDecisionPacketV2,
    targetRef: SessionRef,
    queueOwner: "local_session_queue" | "bridge_native_queue",
    queueTicket: string,
    previousReservationToRelease: { reservationId: string } | null,
    upstreamIntent: Pick<VerifiedDispatchDecisionInputV2["intent"], "allowQueueMatchedBusy">,
    hostAuth: Pick<HostAuthContext, "accountScope" | "defaultComputerId" | "currentAuthorizationRevision" | "authorizedComputerIds" | "authorizedEngines">,
  ): Promise<VerifiedDeliveryReceiptV2>;

  registerViolationNativeQueueTicket(params: Readonly<{
    operationId: string;
    dispatchId: string;
    queueOwner: "local_session_queue" | "bridge_native_queue";
    queueTicket: string;
    budget?: TaskBudgetPort;
  }>): Promise<void>;

  revokeOperationAuthorization(operationId: string): void;

  reReserveOnDequeue(params: Readonly<{
    operationId: string;
    previousDispatchId: string;
    queueTicket: string;
    queueOwner: "local_session_queue" | "bridge_native_queue";
    targetRef: SessionRef;
    refreshedDecision: VerifiedDispatchDecisionPacketV2;
    budget: TaskBudgetPort;
    now: number;
    hostAuth: Pick<HostAuthContext, "userId" | "accountScope" | "defaultComputerId" | "currentAuthorizationRevision" | "authorizedComputerIds" | "authorizedEngines">;
  }>): Promise<
    | { ok: true; newDispatchId: string; reservationId: string; budgetGeneration: number }
    | {
        ok: false;
        reason:
          | "ticket_already_consumed_or_not_queued"
          | "queue_owner_mismatch"
          | "decision_stale"
          | "budget_exceeded"
          | "task_halted"
          | "generation_mismatch"
          | "reservation_already_bound_to_other_invocation"
          | "invocation_released_or_revoked"
          | "invalid_attribution";
      }
  >;

  markOperationCancelled(operationId: string, matterId: string, matterRevision: number, at: number, budget?: TaskBudgetPort): Promise<void>;

  isAuthorizedAndActive(
    contract: AuthorizedStepExecutionContractV2,
    decision: VerifiedDispatchDecisionPacketV2,
    hostAuth: HostAuthContext,
    budget: TaskBudgetPort,
    reservationId: string | null,
    now: number,
    admissionPrecondition?: VerifiedPreparedDeliveryPayload["admissionPrecondition"],
  ): Promise<{ ok: true } | { ok: false; cause: PortableDispatchRejectionCause }>;

  admitAuthorizedBridgeSend(params: Readonly<{
    contract: AuthorizedStepExecutionContractV2;
    decision: VerifiedDispatchDecisionPacketV2;
    hostAuth: HostAuthContext;
    budget: TaskBudgetPort;
    reservationId: string | null;
    now: number;
    admissionPrecondition: VerifiedPreparedDeliveryPayload["admissionPrecondition"];
  }>): Promise<
    | { ok: true; outcome: "admitted_new" | "already_admitted"; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { ok: false; cause: PortableDispatchRejectionCause }
  >;

  listPendingQueueTickets(operationId: string): readonly PendingQueueTicketEntry[];

  registerOpenNewNativeSession(operationId: string, dispatchId: string, createdTarget: SessionRef, at?: number): void;

  getTrustedStepGrant(grantId: string): TrustedStepGrantRecord | null;

  getTrustedFrozenPlan(planId: string, matterId: string, matterRevision: number): TrustedPlanRecordV2 | null;

  lookupOperation(operationId: string, expectedDispatchId?: string, now?: number): Promise<VerifiedOperationLookupResult>;
}>;

export const DEFAULT_PROVENANCE_LABEL = "Next 派来" as const;

export interface VerifiedDispatchExecutionInputV2 {
  hostAuth: HostAuthContext;

  intent: Pick<VerifiedDispatchDecisionInputV2["intent"], "allowQueueMatchedBusy">;
  decision: VerifiedDispatchDecisionPacketV2;
  handoff: VerifiedHandoffPayloadInput;
  budget: TaskBudgetPort;
  provenanceLabel?: string;
  operationStore: DispatchOperationStorePort;
  transportDeliver: (payload: VerifiedPreparedDeliveryPayload) => Promise<VerifiedRawBridgeDeliveryAck>;
}

export type VerifiedPreparedDeliveryPayload = Readonly<{
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  reservationId: string;

  budgetAdmissionRequest: Readonly<{
    taskId: string;
    operationId: string;
    callKind: "bridge_dispatch";
    invocationId: string;
    dispatchId: string;
    reservationId: string;
    expectedBudgetGeneration: number;
  }>;
  stepContract: AuthorizedStepExecutionContractV2;
  target: { accountScope: string | null; computerId: string; engine: SchedulerEngineId; sessionId: string | null; action: PortableDispatchAction };

  admissionPrecondition: Readonly<{
    idleOnly: boolean;

    allowQueueMatchedBusy: boolean;
    expectedMatterRevision: number;
    expectedAuthorizationRevision: number;
    expectedBudgetGeneration: number;
    expectedReservationId: string;
    approvalGrant: ApprovalGrant | null;
    approvalAttestation: HostGrantAttestation | null;
    leaseToken?: string;
  }>;

  provenanceBanner: string;
  handoffPacket:
    | { mode: "delta_only"; stepBrief: string; revisionDelta?: string; hardConstraints: readonly string[]; forbiddenActions: readonly string[] }
    | { mode: "hot_brief"; briefText: string; briefTokens: number; preservesNegations: true }
    | { mode: "portable_packet"; packet: PortableHandoffPacketV2; handoffId: string };
  decoratedPrompt: string;
  redactionsApplied: readonly PortableHandoffRedactionRecord[];
}>;

type RawBridgeTransportAckCommon = Readonly<{
  outcomeKind: "transport_ack";

  operationId: string;
  dispatchId: string;

  dispatchAdmittedSeq?: number | null;
  admittedBudgetGeneration?: number | null;
  deliveryId?: string | null;
  queueTicket?: string | null;

  nativeAccountScopePresent?: boolean;
  nativeAccountScope?: string | null;
  nativeComputerId?: string | null;
  nativeEngine?: SchedulerEngineId | null;
  nativeSessionId?: string | null;
  nativeTurnId?: string | null;
  handoffAcceptance?: VerifiedHandoffAcceptanceCredential | null;
  lateDeliveredAfterCancel?: boolean;
  detail?: string;
}>;

export type VerifiedRawBridgeDeliveryAck =
  | Readonly<{

      outcomeKind: "budget_rejected";
      operationId: string;
      dispatchId: string;
      reason: "budget_exceeded" | "task_halted" | "generation_mismatch" | "reservation_missing_or_released" | "reservation_already_bound_to_other_invocation" | "invalid_attribution";
      dispatchAdmittedSeq: null;
      admittedBudgetGeneration: null;
      detail?: string;
    }>
  | (RawBridgeTransportAckCommon & Readonly<{
      transportStatus: "acked" | "queued" | "busy" | "waiting_user" | "cancelled" | "lease_conflict" | "uncertain";
      transportCause?: PortableDispatchRejectionCause | null;
    }>)
  | (RawBridgeTransportAckCommon & Readonly<{
      transportStatus: "target_unavailable";

      transportCause: PortableDispatchRejectionCause;
    }>)
  | (RawBridgeTransportAckCommon & Readonly<{
      transportStatus: "revoked";
      transportCause: PortableAuthorizationRejectionCause | "cancelled";
    }>);

export type PureDecisionOutcomeReceiptV2 = Readonly<{
  receiptKind: "pure_05_decision";
  dispatchId: string;
  operationId: string;
  invocationId: string | null;
  userRequestId: string;
  stepId: string;
  decisionKind: "clarify" | "refuse";
  status: "clarify" | "cancelled" | "approval_required" | "target_unavailable" | "budget_exceeded";
  cause: PortableDispatchRejectionCause;
  requestedTarget: VerifiedDispatchDecisionPacketV2["requestedTarget"];
  selectedTarget: null;
  physicalDeliveries: 0;
  dispatchAdmittedSeq: null;
  recordedAt: number;
}>;

export type VerifiedDeliveryReceiptV2 = Readonly<{
  receiptKind?: "bridge_06_delivery";
  dispatchId: string;
  operationId: string;
  invocationId?: string | null;
  userRequestId: string;
  matterRevision: number;
  stepId: string;
  reservationId: string | null;
  dispatchAdmittedSeq: number | null;
  admittedBudgetGeneration: number | null;
  verifiedAt: number;
  status: "confirmed" | "queued" | "cancelled" | "delivery_uncertain" | "target_unavailable" | "budget_exceeded";

  cause: PortableDispatchRejectionCause | null;
  queueOwner: "none" | "local_session_queue" | "bridge_native_queue";
  queueTicket: string | null;
  queueCancelStatus?: "removed" | "not_found" | "already_started" | "cancel_failed";
  requestedTarget: VerifiedDispatchDecisionPacketV2["requestedTarget"];
  selectedTarget: NonNullable<VerifiedDispatchDecisionPacketV2["selectedTarget"]>;

  nativeDelivered: Readonly<{
    accountScopePresent: boolean;
    accountScope: string | null;
    computerId: string | null;
    engine: SchedulerEngineId | null;
    sessionId: string | null;
    nativeTurnId: string | null;
    deliveryId: string | null;
  }> | null;
  identityMismatchAlert: Readonly<{ mismatched: boolean; diffs: readonly string[] }>;
  lateAdmittedAfterCancel?: boolean;
  lateDeliveredAfterCancel?: boolean;
  handoffId?: string;
  twoPhaseHandoffStatus: PortableMatterHandoffStatus | "not_applicable";
  handoffAcceptance?: VerifiedHandoffAcceptanceCredential | null;
  handoffTelemetry: Readonly<{
    mode: VerifiedPreparedDeliveryPayload["handoffPacket"]["mode"];
    injectedTokens: number;
    truncated: boolean;
    omittedItems: readonly string[];
    redactionCount: number;
    preservesNegations: true;
  }>;
  checkBeforeRetryHint?: { operationId: string; lookupPath: string };
}>;

export type PortableBenchOutcomeReceiptV2 = PureDecisionOutcomeReceiptV2 | VerifiedDeliveryReceiptV2;

export function sameSessionRef(a: SessionRef, b: SessionRef): boolean {
  return a.accountScope === b.accountScope && a.computerId === b.computerId && a.engine === b.engine && a.sessionId === b.sessionId;
}

const VALID_DISPATCH_ACTIONS: ReadonlySet<string> = new Set<PortableDispatchAction>(["resume_hot", "resume_cold", "open_new"]);

const VALID_PIN_LEVELS: ReadonlySet<string> = new Set(["none", "computer", "engine", "session"]);

const VALID_HANDOFF_REASONS: ReadonlySet<string> = new Set<PortableHandoffReason>([
  "quota_pressure",
  "context_bloat",
  "engine_switch",
  "failure_recovery",
  "user_requested",
]);

const VALID_HANDOFF_FILE_STATUSES: ReadonlySet<string> = new Set<PortableHandoffFileStatus>([
  "modified",
  "added",
  "deleted",
  "renamed",
  "read_only",
  "unknown",
]);

export function verifyStepEngineConstraints(
  step: Pick<AuthorizedStepExecutionContractV2, "pinnedEngine" | "excludeEngines">,
  selectedTarget: Pick<NonNullable<VerifiedDispatchDecisionPacketV2["selectedTarget"]>, "engine">,
  requestedTarget?: Pick<VerifiedDispatchDecisionPacketV2["requestedTarget"], "engine" | "lockConstraints" | "pinLevel" | "allowEngineFallback" | "allowCrossComputer">,
): { ok: true } | { ok: false; cause: "unauthorized_scope" | "engine_unavailable"; detail: string } {
  if (
    !isPlainDataObject(step) ||
    !isDeepStrictPlainData(step) ||
    !isDenseArrayWith(step.excludeEngines, e => typeof e === "string") ||
    !isPlainDataObject(selectedTarget) ||
    !isDeepStrictPlainData(selectedTarget) ||
    typeof selectedTarget.engine !== "string" ||
    !isSchedulerEngine(selectedTarget.engine)
  ) {
    return { ok: false, cause: "unauthorized_scope", detail: "invalid step or selectedTarget.engine" };
  }
  if (step.pinnedEngine !== undefined && (typeof step.pinnedEngine !== "string" || !isSchedulerEngine(step.pinnedEngine))) {
    return { ok: false, cause: "unauthorized_scope", detail: "invalid step.pinnedEngine" };
  }
  if (step.pinnedEngine && step.excludeEngines.includes(step.pinnedEngine)) {
    return { ok: false, cause: "unauthorized_scope", detail: "step pinnedEngine conflicts with excludeEngines" };
  }
  if (step.excludeEngines.includes(selectedTarget.engine)) {
    return { ok: false, cause: "unauthorized_scope", detail: `selected engine ${selectedTarget.engine} excluded by step.excludeEngines` };
  }
  if (step.pinnedEngine && selectedTarget.engine !== step.pinnedEngine) {
    return { ok: false, cause: "engine_unavailable", detail: `selected engine ${selectedTarget.engine} violates step.pinnedEngine=${step.pinnedEngine}` };
  }
  if (requestedTarget) {
    if (
      !isPlainDataObject(requestedTarget) ||
      !isDeepStrictPlainData(requestedTarget) ||
      typeof requestedTarget.pinLevel !== "string" ||
      !VALID_PIN_LEVELS.has(requestedTarget.pinLevel) ||
      (requestedTarget.engine !== null && (typeof requestedTarget.engine !== "string" || !isSchedulerEngine(requestedTarget.engine))) ||
      !isPlainDataObject(requestedTarget.lockConstraints) ||
      typeof requestedTarget.lockConstraints.pinComputer !== "boolean" ||
      typeof requestedTarget.lockConstraints.pinEngine !== "boolean" ||
      typeof requestedTarget.lockConstraints.pinSession !== "boolean" ||
      typeof requestedTarget.allowEngineFallback !== "boolean" ||
      typeof requestedTarget.allowCrossComputer !== "boolean"
    ) {
      return { ok: false, cause: "unauthorized_scope", detail: "requestedTarget pinLevel, lockConstraints, allowEngineFallback, and allowCrossComputer must be valid" };
    }
    const reqPinsEngine =
      requestedTarget.lockConstraints.pinSession ||
      requestedTarget.pinLevel === "session" ||
      requestedTarget.lockConstraints.pinEngine ||
      requestedTarget.pinLevel === "engine" ||
      (!requestedTarget.allowEngineFallback && requestedTarget.engine !== null);
    if (reqPinsEngine && requestedTarget.engine !== null) {
      if (step.excludeEngines.includes(requestedTarget.engine)) {
        return { ok: false, cause: "unauthorized_scope", detail: "pinned requested engine forbidden by step.excludeEngines" };
      }
      if (step.pinnedEngine && requestedTarget.engine !== step.pinnedEngine) {
        return { ok: false, cause: "unauthorized_scope", detail: "pinned requested engine conflicts with step.pinnedEngine" };
      }
    }
  }
  return { ok: true };
}

export function verifyRequestedToSelectedAuth(
  decision: Pick<VerifiedDispatchDecisionPacketV2, "authorizationRevision" | "requestedTarget" | "selectedTarget"> & {
    stepContract?: Pick<AuthorizedStepExecutionContractV2, "pinnedEngine" | "excludeEngines">;
  },
  hostAuth: Pick<HostAuthContext, "accountScope" | "defaultComputerId" | "currentAuthorizationRevision" | "authorizedComputerIds" | "authorizedEngines">,
): { ok: true } | { ok: false; cause: PortableDispatchRejectionCause; detail: string } {
  if (
    !isPlainDataObject(decision) ||
    !isDeepStrictPlainData(decision) ||
    !isPlainDataObject(hostAuth) ||
    !isDeepStrictPlainData(hostAuth) ||
    !isStrictArrayPrototype(hostAuth.authorizedComputerIds) ||
    !isStrictArrayPrototype(hostAuth.authorizedEngines)
  ) {
    return { ok: false, cause: "unauthorized_scope", detail: "invalid decision or hostAuth structure" };
  }
  if (decision.authorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return { ok: false, cause: "authorization_revision_stale", detail: "decision.authorizationRevision !== hostAuth.currentAuthorizationRevision" };
  }
  const req = decision.requestedTarget;
  const sel = decision.selectedTarget;
  if (sel === null || sel === undefined) return { ok: false, cause: "session_not_found", detail: "selectedTarget is null" };
  if (
    !isPlainDataObject(sel) ||
    !isPlainDataObject(req) ||
    typeof req.pinLevel !== "string" ||
    !VALID_PIN_LEVELS.has(req.pinLevel) ||
    (req.accountScope !== null && typeof req.accountScope !== "string") ||
    (req.defaultComputerId !== null && typeof req.defaultComputerId !== "string") ||
    (req.computerId !== null && typeof req.computerId !== "string") ||
    (req.sessionId !== null && typeof req.sessionId !== "string") ||
    (req.engine !== null && (typeof req.engine !== "string" || !isSchedulerEngine(req.engine))) ||
    (sel.accountScope !== null && typeof sel.accountScope !== "string") ||
    typeof sel.computerId !== "string" ||
    sel.computerId.trim().length === 0 ||
    typeof sel.engine !== "string" ||
    !isSchedulerEngine(sel.engine) ||
    typeof sel.action !== "string" ||
    !VALID_DISPATCH_ACTIONS.has(sel.action) ||
    (sel.sessionId !== null && typeof sel.sessionId !== "string") ||
    (sel.userVisibleAuditNote !== undefined && sel.userVisibleAuditNote !== null && typeof sel.userVisibleAuditNote !== "string") ||
    (sel.substitutedFrom !== undefined && sel.substitutedFrom !== null && typeof sel.substitutedFrom !== "string") ||
    !isPlainDataObject(req.lockConstraints) ||
    typeof req.lockConstraints.pinComputer !== "boolean" ||
    typeof req.lockConstraints.pinEngine !== "boolean" ||
    typeof req.lockConstraints.pinSession !== "boolean" ||
    typeof req.allowEngineFallback !== "boolean" ||
    typeof req.allowCrossComputer !== "boolean"
  ) {
    return {
      ok: false,
      cause: "unauthorized_scope",
      detail: "requestedTarget/selectedTarget action, pinLevel, engine, id types, lockConstraints, or boolean flags invalid",
    };
  }
  if (req.accountScope !== hostAuth.accountScope || sel.accountScope !== hostAuth.accountScope) {
    return { ok: false, cause: "account_scope_mismatch", detail: "accountScope mismatch across requestedTarget/selectedTarget/hostAuth" };
  }
  if (!hostAuth.authorizedComputerIds.includes(sel.computerId) || !hostAuth.authorizedEngines.includes(sel.engine)) {
    return { ok: false, cause: "unauthorized_scope", detail: `unauthorized target (${sel.computerId}, ${sel.engine})` };
  }
  if (sel.action === "open_new" && sel.sessionId !== null) {
    return { ok: false, cause: "unauthorized_scope", detail: "open_new selectedTarget.sessionId must be null prior to native delivery" };
  }
  if ((sel.action === "resume_hot" || sel.action === "resume_cold") && (typeof sel.sessionId !== "string" || sel.sessionId.trim().length === 0)) {
    return { ok: false, cause: "session_not_found", detail: "resume action requires non-empty non-whitespace selectedTarget.sessionId" };
  }
  if (req.defaultComputerId !== null && req.defaultComputerId !== hostAuth.defaultComputerId) {
    return { ok: false, cause: "unauthorized_scope", detail: "requested defaultComputerId disagrees with trusted hostAuth.defaultComputerId" };
  }
  const lockSession = req.lockConstraints.pinSession || req.pinLevel === "session";
  const lockEngine = lockSession || req.lockConstraints.pinEngine || req.pinLevel === "engine" || (!req.allowEngineFallback && req.engine !== null);
  const lockComputer = lockSession || req.lockConstraints.pinComputer || req.pinLevel === "computer";
  if (lockSession) {
    if (
      req.computerId === null || req.computerId.trim().length === 0 ||
      req.engine === null ||
      req.sessionId === null || req.sessionId.trim().length === 0
    ) {
      return { ok: false, cause: "unauthorized_scope", detail: "session pin requires explicit non-empty computerId, engine and sessionId" };
    }
    if (sel.action !== "resume_hot" && sel.action !== "resume_cold") {
      return { ok: false, cause: "unauthorized_scope", detail: "session pin forbids replacing pinned session with open_new" };
    }
    if (sel.computerId !== req.computerId || sel.engine !== req.engine || sel.sessionId !== req.sessionId) {
      return { ok: false, cause: "unauthorized_scope", detail: "session pin violation" };
    }
  }
  if (lockEngine) {
    if (req.engine === null) return { ok: false, cause: "unauthorized_scope", detail: "pinEngine requires non-null requested engine" };
    if (sel.engine !== req.engine) return { ok: false, cause: "engine_unavailable", detail: "engine pin overrides allowEngineFallback" };
  }
  if (lockComputer) {

    if (req.computerId === null || req.computerId.trim().length === 0) {
      return { ok: false, cause: "unauthorized_scope", detail: "pinComputer requires explicit non-empty requestedTarget.computerId" };
    }
    if (!hostAuth.authorizedComputerIds.includes(req.computerId)) {
      return { ok: false, cause: "unauthorized_scope", detail: "pinned computer is unauthorized" };
    }
    if (sel.computerId !== req.computerId) {
      return { ok: false, cause: "computer_offline", detail: "computer pin violation" };
    }
  }
  const effectiveOriginComputerId = req.computerId ?? hostAuth.defaultComputerId;
  if (!lockComputer && !req.allowCrossComputer) {
    if (effectiveOriginComputerId === null || !hostAuth.authorizedComputerIds.includes(effectiveOriginComputerId) || sel.computerId !== effectiveOriginComputerId) {
      return { ok: false, cause: "unauthorized_scope", detail: "cross-computer dispatch disallowed or default computer unauthorized" };
    }
  }
  const computerChanged = effectiveOriginComputerId !== null && sel.computerId !== effectiveOriginComputerId;
  const engineChanged = req.engine !== null && sel.engine !== req.engine;
  const sessionChanged =
    req.sessionId !== null &&
    req.sessionId.trim().length > 0 &&
    (sel.action === "open_new" || sel.sessionId !== req.sessionId);
  if ((computerChanged || engineChanged || sessionChanged) && (!sel.userVisibleAuditNote || sel.userVisibleAuditNote.trim().length === 0)) {
    return { ok: false, cause: "unauthorized_scope", detail: "reassignment requires non-empty userVisibleAuditNote" };
  }
  if (engineChanged && (!sel.substitutedFrom || sel.substitutedFrom !== req.engine)) {
    return { ok: false, cause: "unauthorized_scope", detail: "engine reassignment requires substitutedFrom" };
  }
  if (decision.stepContract) {
    const stepEngCheck = verifyStepEngineConstraints(decision.stepContract, sel, req);
    if (!stepEngCheck.ok) return stepEngCheck;
  }
  return { ok: true };
}

export function normalizeProtectedEvidenceText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

function utf8EncodePure(str: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 < str.length) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        } else {

          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {

      cp = 0xfffd;
    }
    if (cp < 0x80) {
      bytes.push(cp);
    } else if (cp < 0x800) {
      bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    }
  }
  return bytes;
}

export function sha256Utf8Hex(utf8Text: string): string {
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  const msg = utf8EncodePure(utf8Text);
  const bitLenHi = Math.floor((msg.length * 8) / 0x100000000);
  const bitLenLo = (msg.length * 8) >>> 0;
  msg.push(0x80);
  while ((msg.length % 64) !== 56) msg.push(0);
  for (let s = 24; s >= 0; s -= 8) msg.push((bitLenHi >>> s) & 0xff);
  for (let s = 24; s >= 0; s -= 8) msg.push((bitLenLo >>> s) & 0xff);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Array<number>(64);
  for (let off = 0; off < msg.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((msg[j]! << 24) | (msg[j + 1]! << 16) | (msg[j + 2]! << 8) | msg[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(v => (v >>> 0).toString(16).padStart(8, "0")).join("");
}

export function sha256Utf8NormalizedHex(text: string): string {
  return sha256Utf8Hex(normalizeProtectedEvidenceText(text));
}

type ValidatedNarrowedHandoffSourceEvidence =
  | { ok: true; mode: "not_applicable_open_new_no_prior_history" }
  | {
      ok: true;
      mode: "from_source_snapshot";
      evidence: Extract<HandoffSourceEvidenceBundle, { evidenceStatus: "from_source_snapshot" }>;
    }
  | { ok: false; needsBoundedRetry: boolean; reason: string };

export function isStrictArrayPrototype(arr: unknown): arr is readonly unknown[] {
  if (!Array.isArray(arr) || Object.getPrototypeOf(arr) !== Array.prototype) return false;
  const ownKeys = Reflect.ownKeys(arr);
  if (ownKeys.length !== arr.length + 1) return false;
  for (let i = 0; i < arr.length; i++) {
    const desc = Object.getOwnPropertyDescriptor(arr, i);
    if (!desc || !desc.enumerable || !("value" in desc)) return false;
  }
  const lenDesc = Object.getOwnPropertyDescriptor(arr, "length");
  return lenDesc !== undefined && "value" in lenDesc;
}

export function isDenseArrayWith<T>(arr: unknown, itemPred: (item: unknown, idx: number) => boolean): arr is readonly T[] {
  if (!isStrictArrayPrototype(arr)) return false;
  for (let i = 0; i < arr.length; i++) {
    if (!itemPred(arr[i], i)) return false;
  }
  return true;
}

export function isPlainDataObject(val: unknown): val is Record<string, unknown> {
  if (val === null || typeof val !== "object" || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(val)) {
    if (typeof key !== "string") return false;
    const desc = Object.getOwnPropertyDescriptor(val, key);
    if (!desc || !desc.enumerable || !("value" in desc)) return false;
  }
  return true;
}

export function isDeepStrictPlainData(val: unknown, seen: Set<object> = new Set()): boolean {
  if (
    val === null ||
    typeof val === "string" ||
    typeof val === "boolean" ||
    (typeof val === "number" && Number.isFinite(val))
  ) {
    return true;
  }
  if (typeof val !== "object") return false;
  if (seen.has(val)) return false;
  seen.add(val);
  if (Array.isArray(val)) {
    if (!isStrictArrayPrototype(val)) {
      seen.delete(val);
      return false;
    }
    for (let i = 0; i < val.length; i++) {
      if (!isDeepStrictPlainData(val[i], seen)) {
        seen.delete(val);
        return false;
      }
    }
    seen.delete(val);
    return true;
  }
  if (!isPlainDataObject(val)) {
    seen.delete(val);
    return false;
  }
  for (const key of Reflect.ownKeys(val)) {
    if (!isDeepStrictPlainData((val as Record<string, unknown>)[key as string], seen)) {
      seen.delete(val);
      return false;
    }
  }
  seen.delete(val);
  return true;
}

function isDeepStrictHandoffInput(h: unknown): h is VerifiedHandoffPayloadInput {
  if (!isPlainDataObject(h)) return false;
  for (const key of Reflect.ownKeys(h)) {
    if (key === "handoffLifecycle" && h.mode === "portable_packet") {
      const lc = (h as Record<string, unknown>)[key];
      if (!lc || typeof lc !== "object") return false;
      continue;
    }
    if (!isDeepStrictPlainData((h as Record<string, unknown>)[key as string])) {
      return false;
    }
  }
  return true;
}

function isValidSessionRefObjPure(ref: unknown): ref is SessionRef {
  if (!isPlainDataObject(ref)) return false;
  return (
    (ref.accountScope === null || (typeof ref.accountScope === "string" && ref.accountScope.trim().length > 0)) &&
    typeof ref.computerId === "string" &&
    ref.computerId.trim().length > 0 &&
    typeof ref.engine === "string" &&
    isSchedulerEngine(ref.engine) &&
    typeof ref.sessionId === "string" &&
    ref.sessionId.trim().length > 0
  );
}

function isValidProtectedConstraintItemPure(m: unknown): m is PortableProtectedConstraintItem {
  if (!isPlainDataObject(m)) return false;
  return (
    typeof m.itemId === "string" &&
    m.itemId.trim().length > 0 &&
    (m.kind === "constraint" || m.kind === "negation") &&
    m.protected === true &&
    typeof m.sha256 === "string" &&
    /^[0-9a-f]{64}$/.test(m.sha256)
  );
}

function isValidAmbiguousFilePure(af: unknown): af is PortableAmbiguousFile {
  if (!isPlainDataObject(af)) return false;
  return (
    typeof af.path === "string" &&
    af.path.trim().length > 0 &&
    typeof af.reason === "string" &&
    af.reason.trim().length > 0 &&
    isDenseArrayWith<SessionRef>(af.candidateRefs, isValidSessionRefObjPure)
  );
}

type FrozenSourceCardType = Extract<VerifiedDispatchDecisionPacketV2["sourceEvidenceContract"], { historyRequired: true }>["frozenSourceCards"][number];

function isValidFrozenSourceCardPure(
  card: unknown,
  computeRawSha256Hex?: (normalizedText: string) => string,
): card is FrozenSourceCardType {
  if (!isPlainDataObject(card)) return false;
  const c = card;
  if (
    !isValidSessionRefObjPure(c.ref) ||
    typeof c.constraintsHeadCount !== "number" ||
    !Number.isSafeInteger(c.constraintsHeadCount) ||
    c.constraintsHeadCount < 0 ||
    typeof c.totalConstraintsCount !== "number" ||
    !Number.isSafeInteger(c.totalConstraintsCount) ||
    c.totalConstraintsCount < c.constraintsHeadCount ||
    !isDenseArrayWith<string>(c.constraintsHead, x => typeof x === "string" && normalizeProtectedEvidenceText(x).length > 0) ||
    c.constraintsHead.length !== c.constraintsHeadCount ||
    !isDenseArrayWith<PortableProtectedConstraintItem>(c.protectedHeadManifest, isValidProtectedConstraintItemPure) ||
    c.protectedHeadManifest.length !== c.constraintsHeadCount ||
    !isDenseArrayWith<PortableProtectedConstraintItem>(c.protectedTailManifest, isValidProtectedConstraintItemPure) ||
    c.protectedTailManifest.length !== c.totalConstraintsCount - c.constraintsHeadCount ||
    !isDenseArrayWith<string>(c.touchedFiles, x => typeof x === "string" && x.trim().length > 0) ||
    !isDenseArrayWith<PortableAmbiguousFile>(c.ambiguousFiles, isValidAmbiguousFilePure) ||
    typeof c.snapshotDigest !== "string" ||
    c.snapshotDigest.trim().length === 0
  ) {
    return false;
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < c.protectedHeadManifest.length; i++) {
    const m = c.protectedHeadManifest[i]!;
    const cleanId = m.itemId.trim();
    if (seenIds.has(cleanId)) return false;
    seenIds.add(cleanId);
    if (computeRawSha256Hex) {
      const headNorm = normalizeProtectedEvidenceText(c.constraintsHead[i]!);
      if (headNorm.length === 0 || computeRawSha256Hex(headNorm) !== m.sha256) {
        return false;
      }
    }
  }
  for (const m of c.protectedTailManifest) {
    const cleanId = m.itemId.trim();
    if (seenIds.has(cleanId)) return false;
    seenIds.add(cleanId);
  }
  return seenIds.size === c.totalConstraintsCount;
}

function findUniqueValidFrozenSourceCard(
  cards: unknown,
  sourceRef: SessionRef,
  computeRawSha256Hex?: (normalizedText: string) => string,
):
  | { ok: true; card: FrozenSourceCardType }
  | { ok: false; reason: "source_ref_not_in_frozen_05_cards" | "source_card_duplicate_or_conflicting_session_ref" } {
  if (!isDenseArrayWith<FrozenSourceCardType>(cards, card => isValidFrozenSourceCardPure(card, computeRawSha256Hex))) {
    return { ok: false, reason: "source_ref_not_in_frozen_05_cards" };
  }
  const seenRefs = new Set<string>();
  let matchedCard: FrozenSourceCardType | undefined;
  for (const card of cards) {
    const refKey = JSON.stringify([card.ref.accountScope, card.ref.computerId, card.ref.engine, card.ref.sessionId]);
    if (seenRefs.has(refKey)) {
      return { ok: false, reason: "source_card_duplicate_or_conflicting_session_ref" };
    }
    seenRefs.add(refKey);
    if (sameSessionRef(card.ref, sourceRef)) {
      matchedCard = card;
    }
  }
  if (!matchedCard) {
    return { ok: false, reason: "source_ref_not_in_frozen_05_cards" };
  }
  return { ok: true, card: matchedCard };
}

function validateAndNarrowHandoffSourceEvidence(
  decision: Pick<VerifiedDispatchDecisionPacketV2, "selectedTarget" | "sourceEvidenceContract">,
  handoff: VerifiedHandoffPayloadInput,
  hostAuth: Pick<HostAuthContext, "accountScope" | "currentAuthorizationRevision" | "authorizedComputerIds" | "authorizedEngines">,
  computeRawSha256Hex: (normalizedText: string) => string = sha256Utf8Hex,
): ValidatedNarrowedHandoffSourceEvidence {
  if (
    !isPlainDataObject(decision) ||
    !isDeepStrictPlainData(decision) ||
    !isPlainDataObject(decision.sourceEvidenceContract) ||
    typeof (decision.sourceEvidenceContract as { historyRequired?: unknown }).historyRequired !== "boolean" ||
    !isPlainDataObject(handoff) ||
    !isDeepStrictHandoffInput(handoff) ||
    !isPlainDataObject(hostAuth) ||
    !isDeepStrictPlainData(hostAuth) ||
    !isDenseArrayWith<string>(hostAuth.authorizedComputerIds, x => typeof x === "string") ||
    !isDenseArrayWith<SchedulerEngineId>(hostAuth.authorizedEngines, x => typeof x === "string" && isSchedulerEngine(x))
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "invalid_handoff_source_evidence_status" };
  }
  const ev = handoff.evidence;
  const contract = decision.sourceEvidenceContract;
  if (!isPlainDataObject(ev)) {
    return { ok: false, needsBoundedRetry: false, reason: "invalid_handoff_source_evidence_status" };
  }
  if (ev.evidenceStatus === "not_applicable_open_new_no_prior_history") {
    if (contract.historyRequired === false && decision.selectedTarget?.action === "open_new" && handoff.mode !== "portable_packet") {
      return { ok: true, mode: "not_applicable_open_new_no_prior_history" };
    }
    return { ok: false, needsBoundedRetry: false, reason: "prior_history_evidence_required_by_05" };
  }
  if (ev.evidenceStatus !== "from_source_snapshot") {
    return { ok: false, needsBoundedRetry: false, reason: "invalid_handoff_source_evidence_status" };
  }
  if (!contract.historyRequired) {
    return { ok: false, needsBoundedRetry: false, reason: "unexpected_source_evidence_for_no_history_open_new" };
  }
  if (
    !isValidSessionRefObjPure(ev.sourceRef) ||
    !isPlainDataObject(ev.evidenceResult) ||
    !isStrictArrayPrototype(contract.frozenSourceCards)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "invalid_handoff_source_evidence_status" };
  }
  const cardCheck = findUniqueValidFrozenSourceCard(contract.frozenSourceCards, ev.sourceRef, computeRawSha256Hex);
  if (!cardCheck.ok) {
    return { ok: false, needsBoundedRetry: false, reason: cardCheck.reason };
  }
  const matchedCard = cardCheck.card;

  if (
    ev.sourceRef.accountScope !== hostAuth.accountScope ||
    !hostAuth.authorizedComputerIds.includes(ev.sourceRef.computerId) ||
    !hostAuth.authorizedEngines.includes(ev.sourceRef.engine)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "source_ref_unauthorized_or_revoked" };
  }
  if (
    matchedCard.constraintsHeadCount !== matchedCard.constraintsHead.length ||
    matchedCard.protectedHeadManifest.length !== matchedCard.constraintsHead.length ||
    ev.sourceConstraintsHeadCount !== matchedCard.constraintsHeadCount ||
    ev.sourceTotalConstraintsCount !== matchedCard.totalConstraintsCount ||
    ev.sourceConstraintsHeadCount > ev.sourceTotalConstraintsCount
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "source_constraints_count_mismatch_trusted_card" };
  }
  const headManifestById = new Map<string, PortableProtectedConstraintItem>();
  for (let i = 0; i < matchedCard.protectedHeadManifest.length; i++) {
    const m = matchedCard.protectedHeadManifest[i]!;
    const cleanId = m.itemId.trim();
    const headNorm = normalizeProtectedEvidenceText(matchedCard.constraintsHead[i]!);
    if (
      !cleanId ||
      headManifestById.has(cleanId) ||
      !m.protected ||
      !/^[0-9a-f]{64}$/.test(m.sha256) ||
      headNorm.length === 0 ||
      computeRawSha256Hex(headNorm) !== m.sha256
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "trusted_head_manifest_duplicate_or_invalid" };
    }
    headManifestById.set(cleanId, m);
  }
  const missingTailCount = ev.sourceTotalConstraintsCount - ev.sourceConstraintsHeadCount;
  const tailManifestById = new Map<string, PortableProtectedConstraintItem>();
  for (let i = 0; i < matchedCard.protectedTailManifest.length; i++) {
    const m = matchedCard.protectedTailManifest[i]!;
    const cleanId = m.itemId.trim();
    if (!cleanId || headManifestById.has(cleanId) || tailManifestById.has(cleanId) || !m.protected || !/^[0-9a-f]{64}$/.test(m.sha256)) {
      return { ok: false, needsBoundedRetry: false, reason: "trusted_tail_manifest_duplicate_or_invalid" };
    }
    tailManifestById.set(cleanId, m);
  }
  if (tailManifestById.size !== missingTailCount || matchedCard.protectedTailManifest.length !== missingTailCount) {
    return { ok: false, needsBoundedRetry: false, reason: "trusted_tail_manifest_count_mismatch" };
  }
  if (ev.evidenceResult.status !== "ok") {
    return { ok: false, needsBoundedRetry: ev.evidenceResult.status === "digest_conflict", reason: `evidence_result_${ev.evidenceResult.status}` };
  }
  const slice = ev.evidenceResult.slice;
  if (
    !isPlainDataObject(slice) ||
    !slice.ref ||
    typeof slice.ref !== "object" ||
    !isDenseArrayWith<PortableSessionEvidenceItem>(
      slice.items,
      it =>
        Boolean(it) &&
        typeof it === "object" &&
        typeof (it as Record<string, unknown>).itemId === "string" &&
        typeof (it as Record<string, unknown>).text === "string" &&
        typeof (it as Record<string, unknown>).sha256 === "string" &&
        typeof (it as Record<string, unknown>).protected === "boolean",
    )
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "invalid_handoff_source_evidence_status" };
  }
  if (!sameSessionRef(slice.ref, ev.sourceRef)) {
    return { ok: false, needsBoundedRetry: false, reason: "slice_ref_mismatch_outer_source_ref" };
  }
  if (slice.snapshotDigest !== contract.frozenSourceSnapshotDigest || slice.snapshotDigest !== matchedCard.snapshotDigest) {
    return { ok: false, needsBoundedRetry: true, reason: "slice_digest_mismatch" };
  }
  if (slice.authorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return { ok: false, needsBoundedRetry: false, reason: "slice_authorization_revision_stale" };
  }
  if (handoff.mode === "portable_packet") {
    if (!sameSessionRef(handoff.portableHandoff.from.ref, ev.sourceRef)) {
      return { ok: false, needsBoundedRetry: false, reason: "portable_from_ref_mismatch_source" };
    }
    if (handoff.portableHandoff.sourceEvidenceDigest !== slice.snapshotDigest) {
      return { ok: false, needsBoundedRetry: false, reason: "portable_source_evidence_digest_mismatch" };
    }
  }
  if (slice.protectedItemsOmitted) {
    return { ok: false, needsBoundedRetry: true, reason: "protected_items_omitted" };
  }
  const sliceById = new Map<string, PortableSessionEvidenceItem>();
  for (const item of slice.items) {
    const cleanId = item.itemId.trim();
    if (!cleanId) return { ok: false, needsBoundedRetry: false, reason: "slice_empty_item_id" };
    const existing = sliceById.get(cleanId);
    if (existing) {
      if (
        existing.kind !== item.kind ||
        existing.protected !== item.protected ||
        existing.sha256 !== item.sha256 ||
        normalizeProtectedEvidenceText(existing.text) !== normalizeProtectedEvidenceText(item.text)
      ) {
        return { ok: false, needsBoundedRetry: false, reason: "slice_conflicting_duplicate_item_id" };
      }
      continue;
    }
    sliceById.set(cleanId, item);
  }

  for (const [cleanId, item] of sliceById) {
    const expected = tailManifestById.get(cleanId) ?? headManifestById.get(cleanId);
    const isTail = tailManifestById.has(cleanId);
    if (!expected) {
      if (item.protected) {
        return { ok: false, needsBoundedRetry: false, reason: "unbound_protected_slice_item" };
      }
      continue;
    }
    if (item.kind !== expected.kind || !item.protected) {
      return {
        ok: false,
        needsBoundedRetry: true,
        reason: isTail ? "protected_tail_manifest_mismatch" : "protected_head_manifest_mismatch",
      };
    }
    const normText = normalizeProtectedEvidenceText(item.text);
    if (normText.length === 0) {
      return {
        ok: false,
        needsBoundedRetry: true,
        reason: isTail ? "protected_tail_empty_text" : "protected_head_empty_text",
      };
    }
    const recomputedSha = computeRawSha256Hex(normText);
    if (item.sha256 !== expected.sha256 || recomputedSha !== item.sha256) {
      return {
        ok: false,
        needsBoundedRetry: false,
        reason: isTail ? "protected_tail_content_digest_mismatch" : "protected_head_content_digest_mismatch",
      };
    }
  }
  if (missingTailCount > 0) {
    for (const expectedTail of matchedCard.protectedTailManifest) {
      if (!sliceById.has(expectedTail.itemId.trim())) {
        return { ok: false, needsBoundedRetry: true, reason: "protected_tail_manifest_mismatch" };
      }
    }
  }
  return { ok: true, mode: "from_source_snapshot", evidence: ev };
}

export function verifyHandoffSourceEvidence(
  decision: Pick<VerifiedDispatchDecisionPacketV2, "selectedTarget" | "sourceEvidenceContract">,
  handoff: VerifiedHandoffPayloadInput,
  hostAuth: Pick<HostAuthContext, "accountScope" | "currentAuthorizationRevision" | "authorizedComputerIds" | "authorizedEngines">,
  computeRawSha256Hex: (normalizedText: string) => string = sha256Utf8Hex,
): { ok: true } | { ok: false; needsBoundedRetry: boolean; reason: string } {
  const res = validateAndNarrowHandoffSourceEvidence(decision, handoff, hostAuth, computeRawSha256Hex);
  return res.ok ? { ok: true } : res;
}

export function verifyDispatchQueuePolicy(
  decision: Pick<VerifiedDispatchDecisionPacketV2, "decisionKind" | "allowQueueMatchedBusy"> & {
    stepContract: Pick<AuthorizedStepExecutionContractV2, "readOnly" | "requiresConfirmBeforeSideEffect" | "allowQueueMatchedBusy">;
    selectedTarget?: Pick<NonNullable<VerifiedDispatchDecisionPacketV2["selectedTarget"]>, "action" | "sessionId"> | null;
  },
  prepared?: Pick<VerifiedPreparedDeliveryPayload, "admissionPrecondition" | "stepContract">,
  intent?: Pick<VerifiedDispatchDecisionInputV2["intent"], "allowQueueMatchedBusy">,
): { ok: true } | { ok: false; cause: "unauthorized_scope" | "session_busy"; detail: string } {
  if (
    !isPlainDataObject(decision) ||
    !isDeepStrictPlainData(decision) ||
    !isPlainDataObject(decision.stepContract) ||
    (prepared !== undefined &&
      (!isPlainDataObject(prepared) ||
        !isDeepStrictPlainData(prepared) ||
        !isPlainDataObject(prepared.stepContract) ||
        !isPlainDataObject(prepared.admissionPrecondition))) ||
    (intent !== undefined && (!isPlainDataObject(intent) || !isDeepStrictPlainData(intent))) ||
    typeof decision.stepContract.readOnly !== "boolean" ||
    typeof decision.stepContract.requiresConfirmBeforeSideEffect !== "boolean" ||
    typeof decision.stepContract.allowQueueMatchedBusy !== "boolean" ||
    typeof decision.allowQueueMatchedBusy !== "boolean" ||
    (prepared &&
      (typeof prepared.stepContract.readOnly !== "boolean" ||
        typeof prepared.stepContract.requiresConfirmBeforeSideEffect !== "boolean" ||
        typeof prepared.stepContract.allowQueueMatchedBusy !== "boolean" ||
        typeof prepared.admissionPrecondition.allowQueueMatchedBusy !== "boolean" ||
        typeof prepared.admissionPrecondition.idleOnly !== "boolean"))
  ) {
    return { ok: false, cause: "unauthorized_scope", detail: "non-boolean step or queue policy flags forbidden" };
  }
  const isProtectedStep = decision.stepContract.readOnly !== true || decision.stepContract.requiresConfirmBeforeSideEffect !== false;
  if (!intent || typeof intent.allowQueueMatchedBusy !== "boolean") {
    if (
      decision.decisionKind === "enqueue" ||
      decision.allowQueueMatchedBusy ||
      decision.stepContract.allowQueueMatchedBusy ||
      prepared?.stepContract.allowQueueMatchedBusy ||
      prepared?.admissionPrecondition.allowQueueMatchedBusy
    ) {
      return { ok: false, cause: "unauthorized_scope", detail: "missing upstream intent forbids queuing" };
    }
  } else if (!intent.allowQueueMatchedBusy && (decision.stepContract.allowQueueMatchedBusy || decision.allowQueueMatchedBusy)) {
    return { ok: false, cause: "unauthorized_scope", detail: "downstream decision/step cannot relax upstream intent.allowQueueMatchedBusy=false" };
  }
  if (!decision.stepContract.allowQueueMatchedBusy && decision.allowQueueMatchedBusy) {
    return { ok: false, cause: "unauthorized_scope", detail: "decision.allowQueueMatchedBusy cannot relax stepContract.allowQueueMatchedBusy=false" };
  }
  if (isProtectedStep && (decision.allowQueueMatchedBusy || decision.stepContract.allowQueueMatchedBusy)) {
    return { ok: false, cause: "unauthorized_scope", detail: "side-effect or confirm step must set allowQueueMatchedBusy=false" };
  }
  if (decision.decisionKind === "enqueue" && (!decision.allowQueueMatchedBusy || !decision.stepContract.allowQueueMatchedBusy || isProtectedStep)) {
    return { ok: false, cause: "session_busy", detail: "enqueue disallowed when allowQueueMatchedBusy=false or protected step" };
  }
  if (decision.decisionKind === "enqueue") {
    if (
      !decision.selectedTarget ||
      (decision.selectedTarget.action !== "resume_hot" && decision.selectedTarget.action !== "resume_cold") ||
      typeof decision.selectedTarget.sessionId !== "string" ||
      decision.selectedTarget.sessionId.trim().length === 0
    ) {
      return { ok: false, cause: "unauthorized_scope", detail: "enqueue disallowed for missing/open_new target or empty sessionId" };
    }
  }
  if (prepared) {
    if (prepared.stepContract.allowQueueMatchedBusy !== decision.stepContract.allowQueueMatchedBusy) {
      return { ok: false, cause: "unauthorized_scope", detail: "prepared.stepContract.allowQueueMatchedBusy disagrees with decision.stepContract" };
    }
    if (prepared.admissionPrecondition.allowQueueMatchedBusy !== decision.allowQueueMatchedBusy) {
      return { ok: false, cause: "unauthorized_scope", detail: "admissionPrecondition.allowQueueMatchedBusy disagrees with frozen decision" };
    }
    if (!decision.stepContract.allowQueueMatchedBusy && prepared.admissionPrecondition.allowQueueMatchedBusy) {
      return { ok: false, cause: "unauthorized_scope", detail: "admissionPrecondition cannot relax stepContract.allowQueueMatchedBusy=false" };
    }
    if (isProtectedStep && (prepared.admissionPrecondition.allowQueueMatchedBusy || !prepared.admissionPrecondition.idleOnly)) {
      return { ok: false, cause: "unauthorized_scope", detail: "side-effect or confirm step forbids queuing and requires idleOnly=true" };
    }
  }
  return { ok: true };
}

const VALID_12_SECRET_KINDS: ReadonlySet<PortableHandoffSecretKind> = new Set<PortableHandoffSecretKind>([
  "pem_private_key",
  "bearer_token",
  "api_secret_key",
  "github_token",
  "aws_access_key",
  "slack_token",
  "google_api_key",
  "jwt_token",
  "proxy_key",
  "webhook_secret",
  "url_credential",
  "env_secret",
]);

const EXACT_VALID_REDACTED_TOKEN_SOURCE =
  "\\[REDACTED:(?:pem_private_key|bearer_token|api_secret_key|github_token|aws_access_key|slack_token|google_api_key|jwt_token|proxy_key|webhook_secret|url_credential|env_secret)(?::(?:r\\d+|f\\d+|i\\d+|[0-9a-f]{4,16}))?\\]";

const EXACT_VALID_REDACTED_TOKEN_RE = new RegExp(`^${EXACT_VALID_REDACTED_TOKEN_SOURCE}$`);

const ENV_SAFE_VALUE_SOURCE =
  "(?:\\$\\{?[A-Za-z_][A-Za-z0-9_]*\\}?|process\\.env\\.[A-Za-z0-9_]+|<[A-Z0-9_-]+>|true|false|null|undefined|none|required|optional|missing)";

const ENV_SAFE_VALUE_SET_RE = new RegExp(`^${ENV_SAFE_VALUE_SOURCE}$`, "i");

const ENV_QUOTED_DOUBLE_VALUE = `"(?!${EXACT_VALID_REDACTED_TOKEN_SOURCE}")(?!${ENV_SAFE_VALUE_SOURCE}")(?:\\\\.|[^"\\\\\\r\\n]){6,}"`;

const ENV_QUOTED_SINGLE_VALUE = `'(?!${EXACT_VALID_REDACTED_TOKEN_SOURCE}')(?!${ENV_SAFE_VALUE_SOURCE}')(?:\\\\.|[^'\\\\\\r\\n]){6,}'`;

const ENV_UNQUOTED_VALUE = `(?!${EXACT_VALID_REDACTED_TOKEN_SOURCE}(?:[\\s,;}\\]\\)]|$))(?!${ENV_SAFE_VALUE_SOURCE}(?:[\\s,;}\\]\\)]|$))(?:\\[REDACTED:[^\\s"'\\]]{1,64}\\][^\\s"'\`,;}\\]\\)]{0,}|[^\\s"'\`,;}\\]\\)]{6,})`;

const EN_NEGATION_OR_BOUNDARY_RE =
  /(?<![A-Za-z0-9_-])(?:not|never|no|none|neither|nor|cannot|can't|won't|wouldn't|shouldn't|mustn't|don't|doesn't|didn't|isn't|aren't|wasn't|weren't|without|except|unless|forbid|forbidden|prohibit|prohibited|must\s+not|do\s+not|only\s+if|untested|unverified|partial|caveat)(?![A-Za-z0-9_-])/i;

const ZH_NEGATION_OR_BOUNDARY_RE =
  /(?:不得|严禁|禁止|不要|不可|不能|绝不|切勿|切忌|勿|未测|未验证|未经|尚未|暂未|没有|不是|并非|不可用|不允许|除非|除了|除外|仅限|初步通过|未通过)/;

export function containsNegationOrBoundary(text: string): boolean {
  return EN_NEGATION_OR_BOUNDARY_RE.test(text) || ZH_NEGATION_OR_BOUNDARY_RE.test(text);
}

export const SECRET_KIND_PATTERNS_12: ReadonlyArray<{ kind: PortableHandoffSecretKind; pattern: RegExp }> = [
  { kind: "pem_private_key", pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/ },
  { kind: "bearer_token", pattern: /\b(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])[ \t]+(?![a-z]{8,19}(?![A-Za-z0-9._~+/=-]))[A-Za-z0-9._~+/=-]{8,}/ },
  { kind: "api_secret_key", pattern: /\b(?:sk-(?:proj-|ant-(?:api\d{2}-)?|live-|test-|svcacct-)?|sk_(?:live|test)_)[A-Za-z0-9_-]{12,}\b/ },
  { kind: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,})\b/ },
  { kind: "aws_access_key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "slack_token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "jwt_token", pattern: /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/ },
  { kind: "proxy_key", pattern: /\bpxk_[A-Za-z0-9_-]{12,}\b/ },
  { kind: "webhook_secret", pattern: /\bwhsec_[A-Za-z0-9_-]{10,}\b/ },
  {
    kind: "url_credential",
    pattern: new RegExp(
      `\\b(?:postgres(?:ql)?|mysql|mongodb(?:\\+srv)?|redis|rediss|amqp|amqps|https?):\\/\\/[^/\\s:@]{0,64}:(?!${EXACT_VALID_REDACTED_TOKEN_SOURCE}@)[^@\\s/]{1,256}@`,
      "i",
    ),
  },
  {
    kind: "env_secret",
    pattern: new RegExp(
      `(["']?)(?:X[-_](?:API[-_]KEY|AUTH[-_]TOKEN|ACCESS[-_]TOKEN|SECRET[-_]KEY)|[A-Za-z0-9_-]*(?:SECRET[-_]ACCESS[-_]KEY|SERVICE[-_]ROLE[-_]KEY|ENCRYPTION[-_]KEY(?:[-_]PREVIOUS)?|(?:JWT|HMAC|SESSION)[-_]SECRET|API[-_]KEY|SECRET[-_]KEY|ACCESS[-_]TOKEN|REFRESH[-_]TOKEN|PRIVATE[-_]KEY|CLIENT[-_]SECRET|AUTH[-_]TOKEN|SIGNING[-_]SECRET|WEBHOOK[-_]SECRET|(?:DB|DATABASE|REDIS)[-_]PASSWORD|PASSWORD|PASSWD)[A-Za-z0-9_-]*)\\1\\s*[=:]\\s*(${ENV_QUOTED_DOUBLE_VALUE}|${ENV_QUOTED_SINGLE_VALUE}|${ENV_UNQUOTED_VALUE})`,
      "i",
    ),
  },
];

export function detectUnredactedSecretKind(text: string): PortableHandoffSecretKind | null {
  for (const { kind, pattern } of SECRET_KIND_PATTERNS_12) {
    if (kind === "env_secret") {
      const re = new RegExp(pattern.source, "gi");
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const rawVal = (m[2] ?? "").trim();
        const rhsRaw =
          (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
            ? rawVal.slice(1, -1)
            : rawVal;
        if (EXACT_VALID_REDACTED_TOKEN_RE.test(rhsRaw) || ENV_SAFE_VALUE_SET_RE.test(rhsRaw)) continue;
        return "env_secret";
      }
      continue;
    }
    if (pattern.test(text)) return kind;
  }
  return null;
}

function isValidRedactionPlaceholder(kind: PortableHandoffSecretKind, placeholder: string): boolean {
  return (
    VALID_12_SECRET_KINDS.has(kind) &&
    new RegExp(`^\\[REDACTED:${kind}(?::(?:r\\d+|f\\d+|i\\d+|[0-9a-f]{4,16}))?\\]$`).test(placeholder) &&
    detectUnredactedSecretKind(placeholder) === null
  );
}

function isCjkCodePointForBudget(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

export const MIN_PORTABLE_HANDOFF_TOKEN_BUDGET = 256;

export const HARD_MAX_PORTABLE_HANDOFF_TOKEN_BUDGET = 16_000;

export const MAX_PORTABLE_HANDOFF_TIMESTAMP_MS = 253_402_300_799_999;

export function estimatePortableHandoffTextTokens(text: string): number {
  if (!text) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      units += 0.15;
    } else if (isCjkCodePointForBudget(code)) {
      units += 1.5;
    } else {
      units += 0.28;
    }
  }
  return Math.max(1, Math.ceil(units));
}

export type PortableHandoffEstimateV1Input = Readonly<{
  schemaVersion: "portable-handoff-v1";
  handoffId: string;
  matterId: string;
  matterRevision: number;
  from: PortableHandoffEndpoint | Readonly<{ engine: SchedulerEngineId; computerId: string; sessionId: string | null }>;
  to: PortableHandoffTargetEndpoint | Readonly<{ engine: SchedulerEngineId; computerId: string; sessionId?: string | null }>;
  reason: PortableHandoffReason;
  tokenBudget: number;
  estimatedTokens?: number;
  sections: PortableHandoffSections;
  fidelity: Readonly<{ truncated: boolean; omittedItems: readonly string[]; confidenceBoundary: string; preservesNegations: true }>;
  redactions: ReadonlyArray<Readonly<{ field: string; kind: PortableHandoffSecretKind; placeholder: string; reason: string; count: number }>>;
}>;

export type PortableHandoffEstimateV2Input = Omit<PortableHandoffPacketV2, "estimatedTokens" | "schemaVersion"> &
  Readonly<{
    schemaVersion: "portable-handoff-v2";
    estimatedTokens?: number;
  }>;

export type PortableHandoffEstimateInput = PortableHandoffEstimateV1Input | PortableHandoffEstimateV2Input;

function renderPortablePacketForEstimate(packet: PortableHandoffEstimateInput, locale: "zh" | "en"): string {
  const isZh = locale === "zh";
  const noneLabel = isZh ? "（无）" : "(none)";
  const fmtEp = (
    ep:
      | PortableHandoffEndpoint
      | PortableHandoffTargetEndpoint
      | Readonly<{ engine: SchedulerEngineId; computerId: string; sessionId?: string | null; workspaceDir?: string }>,
  ) => {
    const r = "ref" in ep ? ep.ref : ep;
    const engineName = ENGINE_NAME[r.engine] ?? r.engine;
    const sessionPart = r.sessionId ? ` / session=${r.sessionId}` : " / session=(new)";
    const base = `${engineName} (${r.engine}) @ ${r.computerId}${sessionPart}`;
    if (packet.schemaVersion === "portable-handoff-v1") return base;
    const ws = "workspaceDir" in ep ? ep.workspaceDir : undefined;
    return `${base}${ws ? ` / dir=${ws}` : ""}`;
  };
  const fmtList = (title: string, items: readonly string[]) =>
    items.length === 0 ? `## ${title}\n- ${noneLabel}` : `## ${title}\n${items.map(it => `- ${it}`).join("\n")}`;
  const fmtFiles = (title: string, files: PortableHandoffSections["touchedFiles"]) =>
    files.length === 0
      ? `## ${title}\n- ${noneLabel}`
      : `## ${title}\n${files.map(f => `- [${f.status}] ${f.path}${f.sha256 ? ` (sha256=${f.sha256})` : ""}`).join("\n")}`;
  const header = [
    isZh ? `# 跨引擎任务交接包 (${packet.schemaVersion})` : `# Portable Agent Handoff Packet (${packet.schemaVersion})`,
    `- handoffId: ${packet.handoffId}`,
    `- matterId: ${packet.matterId} (revision=${packet.matterRevision})`,
    `- from: ${fmtEp(packet.from)}`,
    `- to: ${fmtEp(packet.to)}`,
    `- reason: ${packet.reason}`,
    `- tokenBudget: ${packet.tokenBudget}`,
  ].join("\n");
  const fidelity = [
    `## ${isZh ? "保真与脱敏声明 (Fidelity & Redactions)" : "Fidelity & Redaction Disclosure"}`,
    `- truncated: ${String(packet.fidelity.truncated)}`,
    `- preservesNegations: ${String(packet.fidelity.preservesNegations)}`,
    `- confidenceBoundary: ${packet.fidelity.confidenceBoundary}`,
    ...(packet.fidelity.omittedItems.length > 0 ? [`- omittedItems:\n${packet.fidelity.omittedItems.map(x => `  - ${x}`).join("\n")}`] : []),
    ...(packet.redactions.length > 0 ? [`- redactions:\n${packet.redactions.map(r => `  - ${r.field}: ${r.placeholder} x${r.count} (${r.reason})`).join("\n")}`] : []),
  ].join("\n");
  return [
    header,
    `## ${isZh ? "共同目标 (Goal)" : "Goal"}\n${packet.sections.goal}`,
    fmtList(isZh ? "硬约束 (Hard Constraints · 严禁违反)" : "Hard Constraints (MUST NOT VIOLATE)", packet.sections.hardConstraints),
    fmtList(isZh ? "已失败尝试 (Failed Attempts · 勿重复踩坑)" : "Failed Attempts (DO NOT REPEAT)", packet.sections.failedAttempts),
    fmtList(isZh ? "已核实事实 (Verified Facts)" : "Verified Facts", packet.sections.verifiedFacts),
    fmtFiles(isZh ? "涉及文件 (Touched Files)" : "Touched Files", packet.sections.touchedFiles),
    fmtList(isZh ? "验证命令 (Verification Commands)" : "Verification Commands", packet.sections.verificationCommands),
    fmtList(isZh ? "剩余步骤 (Remaining Steps)" : "Remaining Steps", packet.sections.remainingSteps),
    fmtList(isZh ? "未决问题 (Open Questions)" : "Open Questions", packet.sections.openQuestions),
    fmtList(isZh ? "原始证据引用 (Evidence Refs)" : "Evidence References", packet.sections.evidenceRefs),
    fidelity,
  ].join("\n\n");
}

export function estimatePortableHandoffPacketTokens(packet: PortableHandoffEstimateInput): number {
  return Math.max(
    estimatePortableHandoffTextTokens(renderPortablePacketForEstimate(packet, "zh")),
    estimatePortableHandoffTextTokens(renderPortablePacketForEstimate(packet, "en")),
  );
}

function collectAllPreparedStringLeaves(val: unknown, pathPrefix: string, out: Array<{ path: string; text: string }>): void {
  if (typeof val === "string") {
    out.push({ path: pathPrefix, text: val });
    return;
  }
  if (val === null || val === undefined || typeof val !== "object") return;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) collectAllPreparedStringLeaves(val[i], `${pathPrefix}[${i}]`, out);
    return;
  }
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    collectAllPreparedStringLeaves(v, pathPrefix ? `${pathPrefix}.${k}` : k, out);
  }
}

function countLiteralOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function hasExactNormalizedLineWindow(haystackText: string, expectedNormalizedItem: string): boolean {
  const rawHayLines = normalizeProtectedEvidenceText(haystackText)
    .split("\n")
    .map(l => l.trim());
  const expLines = normalizeProtectedEvidenceText(expectedNormalizedItem)
    .split("\n")
    .map(l => l.trim());
  if (expLines.length === 0 || expLines.every(l => l.length === 0)) return false;
  const matchExactWindow = (lines: readonly string[]): boolean => {
    for (let i = 0; i <= lines.length - expLines.length; i++) {
      let allEq = true;
      for (let j = 0; j < expLines.length; j++) {
        if (lines[i + j] !== expLines[j]) {
          allEq = false;
          break;
        }
      }
      if (allEq) return true;
    }
    return false;
  };
  if (matchExactWindow(rawHayLines)) return true;
  for (let i = 0; i <= rawHayLines.length - expLines.length; i++) {
    const firstLineUnwrapped = rawHayLines[i]!.replace(/^(?:[-*•]\s+|\d+\.\s+)/, "").trim();
    if (firstLineUnwrapped !== expLines[0]) continue;
    let tailMatch = true;
    for (let j = 1; j < expLines.length; j++) {
      if (rawHayLines[i + j] !== expLines[j]) {
        tailMatch = false;
        break;
      }
    }
    if (tailMatch) return true;
  }
  return false;
}

function hasExactNormalizedArrayElement(arr: readonly string[], expectedNormalizedItem: string): boolean {
  return arr.some(el => normalizeProtectedEvidenceText(el) === expectedNormalizedItem);
}

function samePrimitiveArray<T>(a: readonly T[], b: readonly T[]): boolean {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, idx) => v === b[idx]);
}

function sameApprovalGrant(a: ApprovalGrant | null, b: ApprovalGrant | null): boolean {
  if (a === null || b === null) return a === b;
  if (typeof a !== "object" || typeof b !== "object") return false;
  return (
    a.grantKind === b.grantKind &&
    a.grantId === b.grantId &&
    a.grantedByUserId === b.grantedByUserId &&
    a.hostAuthAssertionRef === b.hostAuthAssertionRef &&
    a.accountScope === b.accountScope &&
    a.operationId === b.operationId &&
    a.matterId === b.matterId &&
    a.matterRevision === b.matterRevision &&
    a.authorizationRevision === b.authorizationRevision &&
    a.grantedAt === b.grantedAt &&
    a.expiresAt === b.expiresAt &&
    a.grantedBy === b.grantedBy &&
    samePrimitiveArray(a.allowedScope, b.allowedScope)
  );
}

function sameHostAttestation(a: HostGrantAttestation | null, b: HostGrantAttestation | null): boolean {
  if (a === null || b === null) return a === b;
  if (typeof a !== "object" || typeof b !== "object") return false;
  return (
    a.grantId === b.grantId &&
    a.hostAuthAssertionRef === b.hostAuthAssertionRef &&
    a.issuedByHost === b.issuedByHost &&
    a.recordedUserId === b.recordedUserId &&
    a.recordedAccountScope === b.recordedAccountScope &&
    a.recordedOperationId === b.recordedOperationId &&
    a.recordedMatterId === b.recordedMatterId &&
    a.recordedMatterRevision === b.recordedMatterRevision &&
    a.recordedAuthorizationRevision === b.recordedAuthorizationRevision &&
    a.recordedGrantedAt === b.recordedGrantedAt &&
    a.recordedExpiresAt === b.recordedExpiresAt &&
    a.recordedGrantedBy === b.recordedGrantedBy &&
    samePrimitiveArray(a.recordedAllowedScope, b.recordedAllowedScope)
  );
}

function isRedactionAuditLeafPath(path: string): boolean {
  return (
    path === "redactionsApplied" ||
    path.startsWith("redactionsApplied[") ||
    path === "handoffPacket.packet.redactions" ||
    path.startsWith("handoffPacket.packet.redactions[")
  );
}

function canonicalizeRedactionFieldPath(
  mode: VerifiedPreparedDeliveryPayload["handoffPacket"]["mode"],
  rawField: string,
): string | null {
  const trimmed = rawField.trim();
  if (!trimmed) return null;
  if (mode === "portable_packet") {
    if (trimmed.startsWith("handoffPacket.packet.")) return trimmed.slice("handoffPacket.packet.".length);
    if (trimmed.startsWith("handoffPacket.")) return null;
    return trimmed;
  }
  if (trimmed.startsWith("handoffPacket.packet.")) return null;
  if (trimmed.startsWith("handoffPacket.")) return trimmed.slice("handoffPacket.".length);
  return trimmed;
}

function canonicalizeContentLeafPath(
  mode: VerifiedPreparedDeliveryPayload["handoffPacket"]["mode"],
  leafPath: string,
): string {
  if (mode === "portable_packet" && leafPath.startsWith("handoffPacket.packet.")) {
    return leafPath.slice("handoffPacket.packet.".length);
  }
  if (mode !== "portable_packet" && leafPath.startsWith("handoffPacket.")) {
    return leafPath.slice("handoffPacket.".length);
  }
  return leafPath;
}

function normalizeFidelityHeadingCandidateLinear(trimmedLine: string): {
  startsWithMarkupOrBracket: boolean;
  stripped: string;
} {
  const isWs = (ch: string): boolean => ch === " " || ch === "\t";
  const isOuterLeft = (ch: string): boolean =>
    isWs(ch) || ch === "*" || ch === "_" || ch === "`" || ch === "~" || ch === ">" || ch === "-" || ch === "[" || ch === "【" || ch === "［";
  const isInnerDec = (ch: string): boolean =>
    isWs(ch) || ch === "*" || ch === "_" || ch === "`" || ch === "~" || ch === "[" || ch === "【" || ch === "［";
  const isRightDec = (ch: string): boolean =>
    isWs(ch) ||
    ch === "*" ||
    ch === "_" ||
    ch === "`" ||
    ch === "~" ||
    ch === "]" ||
    ch === "】" ||
    ch === "］" ||
    ch === ":" ||
    ch === "：" ||
    ch === "." ||
    ch === "。" ||
    ch === "!" ||
    ch === "！";

  let start = 0;
  let end = trimmedLine.length;
  const firstChar = trimmedLine[0] ?? "";
  const startsWithMarkupOrBracket =
    firstChar === "#" ||
    firstChar === ">" ||
    firstChar === "*" ||
    firstChar === "_" ||
    firstChar === "`" ||
    firstChar === "~" ||
    firstChar === "[" ||
    firstChar === "【" ||
    firstChar === "［" ||
    firstChar === "(" ||
    firstChar === "（" ||
    firstChar === "-";

  while (start < end && isOuterLeft(trimmedLine[start]!)) start++;
  let hashCount = 0;
  let hashIdx = start;
  while (hashIdx < end && trimmedLine[hashIdx] === "#" && hashCount < 6) {
    hashIdx++;
    hashCount++;
  }
  if (hashCount > 0 && hashIdx < end && isWs(trimmedLine[hashIdx]!)) {
    start = hashIdx + 1;
    while (start < end && isInnerDec(trimmedLine[start]!)) start++;
  }
  while (end > start && isRightDec(trimmedLine[end - 1]!)) end--;

  let core = trimmedLine
    .slice(start, end)
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .replace(/[［\[]/g, "(")
    .replace(/[］\]]/g, ")")
    .replace(/＆/g, "&")
    .replace(/[ \t]+/g, " ")
    .trim();
  while (core.length >= 2 && core.startsWith("(") && core.endsWith(")")) {
    core = core.slice(1, -1).trim();
  }
  return { startsWithMarkupOrBracket, stripped: core };
}

function isFidelityDisclosureHeadingCandidate(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) return false;
  const { startsWithMarkupOrBracket, stripped } = normalizeFidelityHeadingCandidateLinear(trimmed);
  if (stripped.length === 0) return false;
  const lower = stripped.toLowerCase();
  const isExactPhrase =
    lower === "保真与脱敏声明 (fidelity & redactions)" ||
    lower === "保真与脱敏声明(fidelity & redactions)" ||
    lower === "保真与脱敏声明" ||
    lower === "fidelity & redaction disclosure" ||
    lower === "fidelity & redactions";
  if (isExactPhrase) {
    return startsWithMarkupOrBracket || stripped === trimmed || /^保真与脱敏声明|^fidelity & redaction/i.test(trimmed);
  }
  if (!startsWithMarkupOrBracket) return false;
  return /^(?:保真与脱敏声明(?:[ \t]*\(?[ \t]*fidelity[ \t]*&[ \t]*redactions[ \t]*\)?)?|fidelity[ \t]*&[ \t]*redaction(?:[ \t]+disclosure|s))(?=$|[ \t:：.。!！([【])/i.test(
    stripped,
  );
}

function stripUpTo3MarkdownIndentCols(line: string): string | null {
  let col = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === " ") {
      col += 1;
    } else if (ch === "\t") {
      col += 4 - (col % 4);
    } else {
      break;
    }
    if (col > 3) return null;
    i += 1;
  }
  return line.slice(i);
}

type ParsedPromptDisclosure = Readonly<{
  truncated?: boolean;
  preservesNegations?: boolean;
  confidenceBoundary?: string;
  hasOmittedSection: boolean;
  omittedItems: readonly string[];
  hasRedactionsSection: boolean;
  redactions: ReadonlyArray<Readonly<{ field: string; placeholder: string; count: number; reason: string }>>;
}>;

function countLeadingIndentColsAndRest(line: string): { cols: number; rest: string } {
  let cols = 0;
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === " ") {
      cols += 1;
    } else if (ch === "\t") {
      cols += 4 - (cols % 4);
    } else {
      break;
    }
    i += 1;
  }
  return { cols, rest: line.slice(i) };
}

function stripHtmlCommentBlocksAndDetectAmbiguous(
  raw: string,
  inRelStrip: string | null,
):
  | { action: "none" }
  | { action: "open_comment" }
  | { action: "single_line_comment" }
  | { action: "error" } {
  if (!raw.includes("<!--") && !raw.includes("-->")) {
    return { action: "none" };
  }
  if (inRelStrip === null || !inRelStrip.startsWith("<!--")) {
    return { action: "error" };
  }
  const closeIdx = inRelStrip.indexOf("-->", 4);
  if (closeIdx === -1) {
    return { action: "open_comment" };
  }
  const afterClose = inRelStrip.slice(closeIdx + 3);
  if (!/^[ \t]*$/.test(afterClose) || afterClose.includes("<!--")) {
    return { action: "error" };
  }
  return { action: "single_line_comment" };
}

function stripBlockquotePrefixCols(line: string, initialCol = 0): { stripped: boolean; content: string; col: number } {
  let i = 0;
  let col = initialCol;
  let sawBq = false;
  let virtualSpaces = 0;
  while (i < line.length) {
    let spCols = virtualSpaces;
    let probeCol = col + virtualSpaces;
    let j = i;
    while (j < line.length) {
      const ch = line[j]!;
      if (ch === " ") {
        spCols += 1;
        probeCol += 1;
      } else if (ch === "\t") {
        const adv = 4 - (probeCol % 4);
        spCols += adv;
        probeCol += adv;
      } else {
        break;
      }
      j += 1;
    }
    if (spCols > 3 || line[j] !== ">") {
      break;
    }
    sawBq = true;
    virtualSpaces = 0;
    j += 1;
    col = probeCol + 1;
    if (j < line.length && line[j] === " ") {
      j += 1;
      col += 1;
    } else if (j < line.length && line[j] === "\t") {
      const adv = 4 - (col % 4);
      j += 1;
      col += adv;
      if (adv > 1) {
        virtualSpaces = adv - 1;
        col -= virtualSpaces;
      }
    }
    i = j;
  }
  const content = virtualSpaces > 0 ? `${" ".repeat(virtualSpaces)}${line.slice(i)}` : line.slice(i);
  return { stripped: sawBq, content, col };
}

function countWsColsFrom(text: string, startCol: number): { wsCols: number; rest: string } {
  let wsCols = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " ") {
      wsCols += 1;
    } else if (ch === "\t") {
      wsCols += 4 - ((startCol + wsCols) % 4);
    } else {
      break;
    }
    i += 1;
  }
  return { wsCols, rest: text.slice(i) };
}

const COMMONMARK_TYPE1_START_RE = /^<(pre|script|style|textarea)(?=[\t >]|$)/i;

const HTML_VOID_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const PROVABLY_VISIBLE_HTML_TAGS = new Set([
  "p", "br", "hr", "b", "strong", "i", "em", "u", "s", "del", "ins",
  "code", "kbd", "samp", "var", "sub", "sup", "small", "mark", "abbr",
  "cite", "q", "blockquote", "pre", "div", "span", "section", "article",
  "aside", "header", "footer", "main", "nav", "ul", "ol", "li", "dl",
  "dt", "dd", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead",
  "tbody", "tfoot", "tr", "th", "td", "caption", "a",
]);

const PROVABLY_VISIBLE_HTML_ATTRS = new Set([
  "class", "id", "lang", "dir", "role", "style", "href", "src", "alt",
  "colspan", "rowspan", "scope", "aria-label", "aria-hidden",
]);

function isCssStyleProvablyVisible(raw: string): boolean {
  if (raw.includes("/*") || raw.includes("*/") || raw.includes("\\") || raw.includes("&")) {
    return false;
  }
  const safeDisplay = new Set(["block", "inline", "inline-block", "flex", "inline-flex", "grid", "inline-grid", "list-item", "table", "table-row", "table-cell"]);
  const safeAlign = new Set(["left", "right", "center", "justify", "start", "end"]);
  const safeWs = new Set(["normal", "pre", "pre-wrap", "pre-line", "nowrap"]);
  const safeFontStyle = new Set(["normal", "italic", "oblique"]);
  for (const rawDecl of raw.split(";")) {
    const decl = rawDecl.trim();
    if (!decl) continue;
    const colon = decl.indexOf(":");
    if (colon === -1) return false;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const valClean = decl.slice(colon + 1).trim().replace(/\s+!important$/i, "").toLowerCase();
    if (!valClean || valClean.includes("var(") || valClean.includes("calc(")) return false;
    if (prop === "display") {
      if (!safeDisplay.has(valClean)) return false;
    } else if (prop === "visibility") {
      if (valClean !== "visible") return false;
    } else if (prop === "opacity") {
      const isPct = valClean.endsWith("%");
      const numStr = (isPct ? valClean.slice(0, -1) : valClean).trim();
      if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(numStr)) return false;
      const num = Number(numStr);
      if (!Number.isFinite(num) || !(num > 0)) return false;
    } else if (prop === "text-align") {
      if (!safeAlign.has(valClean)) return false;
    } else if (prop === "white-space") {
      if (!safeWs.has(valClean)) return false;
    } else if (prop === "font-style") {
      if (!safeFontStyle.has(valClean)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function hasUnsafeOrHiddenHtmlAttributes(attrTail: string): boolean {
  let pos = 0;
  const len = attrTail.length;
  while (pos < len) {
    while (pos < len && /[ \t\r\n\f]/.test(attrTail[pos]!)) pos++;
    if (pos >= len) break;
    if (attrTail[pos] === "/") {
      pos++;
      while (pos < len && /[ \t\r\n\f]/.test(attrTail[pos]!)) pos++;
      return pos < len;
    }
    const nameSlice = attrTail.slice(pos);
    const nameMatch = /^[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(nameSlice);
    if (!nameMatch) return true;
    const attrName = nameMatch[0]!.toLowerCase();
    pos += nameMatch[0]!.length;
    while (pos < len && /[ \t\r\n\f]/.test(attrTail[pos]!)) pos++;
    let attrVal: string | null = null;
    if (pos < len && attrTail[pos] === "=") {
      pos++;
      while (pos < len && /[ \t\r\n\f]/.test(attrTail[pos]!)) pos++;
      if (pos >= len) return true;
      const ch = attrTail[pos]!;
      if (ch === '"' || ch === "'") {
        const qClose = attrTail.indexOf(ch, pos + 1);
        if (qClose === -1) return true;
        attrVal = attrTail.slice(pos + 1, qClose);
        pos = qClose + 1;
        if (pos < len && !/[ \t\r\n\f/]/.test(attrTail[pos]!)) return true;
      } else {
        const unqMatch = /^[^\s"'=<>`]+/.exec(attrTail.slice(pos));
        if (!unqMatch) return true;
        let rawVal = unqMatch[0]!;
        if (rawVal.endsWith("/") && pos + rawVal.length === len) {
          rawVal = rawVal.slice(0, -1);
          pos += unqMatch[0]!.length;
        } else {
          pos += rawVal.length;
        }
        attrVal = rawVal;
      }
    }
    if (!PROVABLY_VISIBLE_HTML_ATTRS.has(attrName)) return true;
    if (attrName === "aria-hidden") {
      if (attrVal === null || attrVal.trim().toLowerCase() !== "false") {
        return true;
      }
    }
    if (attrName === "style") {
      if (attrVal === null || !isCssStyleProvablyVisible(attrVal)) {
        return true;
      }
    }
  }
  return false;
}

const ASCII_PUNCTUATION = "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~";

function stripInlineCodeSpansSingleLine(line: string): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length && ASCII_PUNCTUATION.includes(line[i + 1]!)) {
      out += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] === "<") {
      const rest = line.slice(i);
      if (rest.startsWith("<!--")) {
        const endC = line.indexOf("-->", i + 4);
        const endIdx = endC === -1 ? line.length : endC + 3;
        out += line.slice(i, endIdx);
        i = endIdx;
        continue;
      }
      if (/^<(?:[A-Za-z][A-Za-z0-9-]*(?=[\t />]|$)|\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)/.test(rest)) {
        let quote: '"' | "'" | null = null;
        let endTag = -1;
        for (let q = i + 1; q < line.length; q++) {
          const ch = line[q]!;
          if (quote !== null) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === ">") {
            endTag = q;
            break;
          }
        }
        if (endTag !== -1) {
          out += line.slice(i, endTag + 1);
          i = endTag + 1;
          continue;
        }
      }
    }
    if (line[i] === "`") {
      let tickEnd = i;
      while (tickEnd < line.length && line[tickEnd] === "`") tickEnd++;
      const runLen = tickEnd - i;
      let j = tickEnd;
      let closeStart = -1;
      while (j < line.length) {
        if (line[j] === "`") {
          let k = j;
          while (k < line.length && line[k] === "`") k++;
          if (k - j === runLen) {
            closeStart = k;
            break;
          }
          j = k;
        } else {
          j++;
        }
      }
      if (closeStart !== -1) {
        out += " ".repeat(closeStart - i);
        i = closeStart;
        continue;
      }
      out += line.slice(i, tickEnd);
      i = tickEnd;
    } else {
      out += line[i];
      i++;
    }
  }
  return out;
}

const COMMONMARK_TYPE6_START_RE =
  /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[\s\/>]|$)/i;

const COMMONMARK_TYPE7_START_RE =
  /^<(?:[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][A-Za-z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?|\/[A-Za-z][A-Za-z0-9-]*\s*)>[ \t]*$/;

function stripRedactionDisclosureFromPrompt(
  prompt: string,
): { ok: true; body: string; disclosure: ParsedPromptDisclosure | null } | { ok: false; reason: "prepared_redaction_ambiguous_disclosure" } {

  const rawLines = prompt.split(/\r\n|\n|\r/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const lines = rawLines.slice();
  const visibleLineText = rawLines.slice();
  const matchedIndices: number[] = [];
  const inFence = new Array<boolean>(lines.length).fill(false);
  const inHtmlBlockArr = new Array<boolean>(lines.length).fill(false);
  const hiddenFromBody = new Array<boolean>(lines.length).fill(false);
  let fenceState: { ch: "`" | "~"; len: number; containerMinIndent: number; inBlockquote: boolean } | null = null;
  type HtmlBlockState =
    | { kind: "type1"; openTag: string; endRe: RegExp; hideBody: boolean; isTextarea: boolean; inComment: boolean }
    | { kind: "type2_comment"; hideBody: true; inComment: true }
    | { kind: "type3_pi"; hideBody: true; inComment: false }
    | { kind: "type4_decl"; hideBody: true; inComment: false }
    | { kind: "type5_cdata"; hideBody: true; inComment: false }
    | { kind: "type6_or_7_blank"; hideBody: false; inComment: boolean };
  let htmlBlock: HtmlBlockState | null = null;
  const listContainers: Array<{ indent: number; emptyPending: boolean }> = [];
  let inParagraph = false;

  const domTagStack: string[] = [];
  const sanitizeVisibleHtmlLine = (
    textNoComment: string,
  ): { ok: true; visible: string } | { ok: false } => {
    let out = "";
    let pos = 0;
    while (pos < textNoComment.length) {
      const lt = textNoComment.indexOf("<", pos);
      if (lt === -1) {
        out += textNoComment.slice(pos);
        break;
      }
      out += textNoComment.slice(pos, lt);
      const afterLt = textNoComment.slice(lt + 1);
      if (!/^[/?!A-Za-z]/.test(afterLt)) {
        out += "<";
        pos = lt + 1;
        continue;
      }
      if (afterLt.startsWith("!") || afterLt.startsWith("?")) {
        return { ok: false };
      }
      let quote: '"' | "'" | null = null;
      let endTag = -1;
      for (let q = lt + 1; q < textNoComment.length; q++) {
        const ch = textNoComment[q]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else {
          if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === ">") {
            endTag = q;
            break;
          }
        }
      }
      if (endTag === -1) {
        return { ok: false };
      }
      const tagInner = textNoComment.slice(lt + 1, endTag);
      const tagNameMatch = /^\/?[ \t]*([A-Za-z][A-Za-z0-9-]*)/.exec(tagInner);
      const tagName = tagNameMatch ? tagNameMatch[1]!.toLowerCase() : "";
      if (!tagName || !PROVABLY_VISIBLE_HTML_TAGS.has(tagName)) {
        return { ok: false };
      }
      if (tagInner.startsWith("/")) {
        if (!HTML_VOID_TAGS.has(tagName)) {
          if (domTagStack.length === 0 || domTagStack[domTagStack.length - 1] !== tagName) {
            return { ok: false };
          }
          domTagStack.pop();
        }
      } else {
        const attrTail = tagNameMatch ? tagInner.slice(tagNameMatch[0].length) : tagInner;
        if (hasUnsafeOrHiddenHtmlAttributes(attrTail)) {
          return { ok: false };
        }
        if (!HTML_VOID_TAGS.has(tagName)) {
          domTagStack.push(tagName);
        }
      }
      out += " ";
      pos = endTag + 1;
    }
    return { ok: true, visible: out };
  };

  const inspectOpenHtmlBlockLine = (
    rawLine: string,
    afterOpenRest: string,
    htmlState: { hideBody: boolean; nextBlock: HtmlBlockState | null },
  ): { ok: true; visible: string; nextBlock: HtmlBlockState | null } | { ok: false } => {
    if (htmlState.hideBody) {
      return { ok: true, visible: "", nextBlock: htmlState.nextBlock };
    }
    if (htmlState.nextBlock?.kind === "type1") {
      let quote: '"' | "'" | null = null;
      let gtIdx = -1;
      for (let q = 1; q < afterOpenRest.length; q++) {
        const ch = afterOpenRest[q]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === ">") {
          gtIdx = q;
          break;
        }
      }
      if (gtIdx === -1) return { ok: false };
      const openTagCheck = sanitizeVisibleHtmlLine(afterOpenRest.slice(0, gtIdx + 1));
      if (!openTagCheck.ok) return { ok: false };
      const tailAfterPre = afterOpenRest.slice(gtIdx + 1);
      const cRes = stripHtmlCommentsOnBlockLine(tailAfterPre, false);
      if (!cRes.ok) return { ok: false };
      const visCheck = sanitizeVisibleHtmlLine(cRes.visible);
      if (!visCheck.ok) return { ok: false };
      return {
        ok: true,
        visible: visCheck.visible,
        nextBlock: { ...htmlState.nextBlock, inComment: cRes.inCommentAfter },
      };
    }
    const cRes = stripHtmlCommentsOnBlockLine(rawLine, false);
    if (!cRes.ok) return { ok: false };
    const visCheck = sanitizeVisibleHtmlLine(cRes.visible);
    if (!visCheck.ok) return { ok: false };
    if (htmlState.nextBlock && htmlState.nextBlock.kind === "type6_or_7_blank") {
      return {
        ok: true,
        visible: visCheck.visible,
        nextBlock: { kind: "type6_or_7_blank", hideBody: false, inComment: cRes.inCommentAfter },
      };
    }
    return { ok: true, visible: visCheck.visible, nextBlock: htmlState.nextBlock };
  };

  const stripHtmlCommentsOnBlockLine = (
    raw: string,
    startInComment: boolean,
  ): { ok: true; visible: string; inCommentAfter: boolean } | { ok: false } => {
    let inC = startInComment;
    let pos = 0;
    const chunks: string[] = [];
    while (pos < raw.length) {
      if (inC) {
        const closeIdx = raw.indexOf("-->", pos);
        const endSlice = closeIdx === -1 ? raw.length : closeIdx;
        if (raw.slice(pos, endSlice).includes("<!--")) {
          return { ok: false };
        }
        if (closeIdx === -1) {
          break;
        }
        inC = false;
        pos = closeIdx + 3;
      } else {
        const openIdx = raw.indexOf("<!--", pos);
        const closeIdx = raw.indexOf("-->", pos);
        if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
          return { ok: false };
        }
        if (openIdx === -1) {
          chunks.push(raw.slice(pos));
          break;
        }
        chunks.push(raw.slice(pos, openIdx));
        inC = true;
        pos = openIdx + 4;
      }
    }
    return { ok: true, visible: chunks.join(""), inCommentAfter: inC };
  };

  const tryStartHtmlBlockFromRest = (
    rest: string,
    allowType7 = true,
  ):
    | { matched: false }
    | { matched: true; error: true }
    | { matched: true; error: false; hideBody: boolean; nextBlock: HtmlBlockState | null } => {
    const mType1 = COMMONMARK_TYPE1_START_RE.exec(rest);
    if (mType1) {
      const tag = mType1[1]!.toLowerCase();
      const hideBody = tag === "script" || tag === "style";
      const isTextarea = tag === "textarea";
      const tagEndRe = new RegExp(`</${tag}>`, "i");
      const em = tagEndRe.exec(rest);
      if (em) {
        if (!/^[ \t]*$/.test(rest.slice(em.index + em[0].length))) {
          return { matched: true, error: true };
        }
        return { matched: true, error: false, hideBody, nextBlock: null };
      }
      return {
        matched: true,
        error: false,
        hideBody,
        nextBlock: { kind: "type1", openTag: tag, endRe: tagEndRe, hideBody, isTextarea, inComment: false },
      };
    }
    if (/^<\/?(?:template|title|noscript|noframes|noembed|iframe|object|svg|head)(?=[\s\/>]|$)/i.test(rest)) {
      return { matched: true, error: true };
    }
    if (rest.startsWith("<?")) {
      const closeIdx = rest.indexOf("?>", 2);
      if (closeIdx !== -1) {
        if (!/^[ \t]*$/.test(rest.slice(closeIdx + 2))) {
          return { matched: true, error: true };
        }
        return { matched: true, error: false, hideBody: true, nextBlock: null };
      }
      return { matched: true, error: false, hideBody: true, nextBlock: { kind: "type3_pi", hideBody: true, inComment: false } };
    }
    if (/^<![A-Z]/.test(rest)) {
      const closeIdx = rest.indexOf(">", 2);
      if (closeIdx !== -1) {
        if (!/^[ \t]*$/.test(rest.slice(closeIdx + 1))) {
          return { matched: true, error: true };
        }
        return { matched: true, error: false, hideBody: true, nextBlock: null };
      }
      return { matched: true, error: false, hideBody: true, nextBlock: { kind: "type4_decl", hideBody: true, inComment: false } };
    }
    if (rest.startsWith("<![CDATA[")) {
      const closeIdx = rest.indexOf("]]>", 9);
      if (closeIdx !== -1) {
        if (!/^[ \t]*$/.test(rest.slice(closeIdx + 3))) {
          return { matched: true, error: true };
        }
        return { matched: true, error: false, hideBody: true, nextBlock: null };
      }
      return { matched: true, error: false, hideBody: true, nextBlock: { kind: "type5_cdata", hideBody: true, inComment: false } };
    }
    if (COMMONMARK_TYPE6_START_RE.test(rest) || (allowType7 && COMMONMARK_TYPE7_START_RE.test(rest))) {
      return {
        matched: true,
        error: false,
        hideBody: false,
        nextBlock: { kind: "type6_or_7_blank", hideBody: false, inComment: false },
      };
    }
    return { matched: false };
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const { cols: leadCols, rest: leadRest } = countLeadingIndentColsAndRest(raw);
    const isBlank = leadRest.length === 0;
    if (fenceState === null) {
      if (htmlBlock !== null) {
        if (htmlBlock.kind === "type6_or_7_blank" && isBlank) {
          if (htmlBlock.inComment) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          htmlBlock = null;
          while (listContainers.length > 0 && listContainers[listContainers.length - 1]!.emptyPending) {
            listContainers.pop();
          }
          continue;
        }
        inHtmlBlockArr[i] = true;
        if (htmlBlock.hideBody) {
          hiddenFromBody[i] = true;
        }
        if (htmlBlock.kind === "type2_comment") {
          if (raw.includes("<!--")) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          const closeIdx = raw.indexOf("-->");
          if (closeIdx !== -1) {
            if (!/^[ \t]*$/.test(raw.slice(closeIdx + 3))) {
              return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
            }
            htmlBlock = null;
          }
          continue;
        }
        if (htmlBlock.kind === "type1") {
          if (htmlBlock.hideBody) {
            const em = htmlBlock.endRe.exec(raw);
            if (em) {
              if (!/^[ \t]*$/.test(raw.slice(em.index + em[0].length))) {
                return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
              }
              htmlBlock = null;
            }
            continue;
          }
          if (htmlBlock.isTextarea && (raw.includes("<!--") || raw.includes("-->"))) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          const cRes = stripHtmlCommentsOnBlockLine(raw, htmlBlock.inComment);
          if (!cRes.ok) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          if (cRes.inCommentAfter && htmlBlock.endRe.test(raw)) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          const em = htmlBlock.endRe.exec(cRes.visible);
          let lineVisForSanitize = cRes.visible;
          if (em) {
            if (htmlBlock.inComment || !/^[ \t]*$/.test(cRes.visible.slice(em.index + em[0].length))) {
              return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
            }
            lineVisForSanitize = cRes.visible.slice(0, em.index);
          }
          const visRes = htmlBlock.isTextarea ? { ok: true as const, visible: lineVisForSanitize } : sanitizeVisibleHtmlLine(lineVisForSanitize);
          if (!visRes.ok) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          visibleLineText[i] = visRes.visible;
          if (visRes.visible.trim().length === 0) {
            hiddenFromBody[i] = true;
          }
          htmlBlock.inComment = cRes.inCommentAfter;
          if (em) {
            if (!htmlBlock.hideBody && domTagStack[domTagStack.length - 1] === htmlBlock.openTag) {
              domTagStack.pop();
            }
            htmlBlock = null;
          }
          continue;
        }
        if (htmlBlock.kind === "type3_pi" || htmlBlock.kind === "type4_decl" || htmlBlock.kind === "type5_cdata") {
          const tok = htmlBlock.kind === "type3_pi" ? "?>" : htmlBlock.kind === "type4_decl" ? ">" : "]]>";
          const closeIdx = raw.indexOf(tok);
          if (closeIdx !== -1) {
            if (!/^[ \t]*$/.test(raw.slice(closeIdx + tok.length))) {
              return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
            }
            htmlBlock = null;
          }
          continue;
        }

        if (!htmlBlock.inComment && COMMONMARK_TYPE1_START_RE.test(raw.trimStart())) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        const cRes = stripHtmlCommentsOnBlockLine(raw, htmlBlock.inComment);
        if (!cRes.ok) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        const visRes = sanitizeVisibleHtmlLine(cRes.visible);
        if (!visRes.ok) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        visibleLineText[i] = visRes.visible;
        if (visRes.visible.trim().length === 0) {
          hiddenFromBody[i] = true;
        }
        htmlBlock.inComment = cRes.inCommentAfter;
        continue;
      }

      if (isBlank) {
        inParagraph = false;
        while (listContainers.length > 0 && listContainers[listContainers.length - 1]!.emptyPending) {
          listContainers.pop();
        }
        continue;
      }

      while (listContainers.length > 0 && leadCols < listContainers[listContainers.length - 1]!.indent) {
        listContainers.pop();
      }
      if (listContainers.length > 0) {
        listContainers[listContainers.length - 1]!.emptyPending = false;
      }
      const baseIndent = listContainers.length > 0 ? listContainers[listContainers.length - 1]!.indent : 0;
      const inRelStrip = leadCols >= baseIndent && leadCols - baseIndent <= 3 ? leadRest : null;

      const commentAction = stripHtmlCommentBlocksAndDetectAmbiguous(raw, inRelStrip);
      if (commentAction.action === "error") {
        return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      }
      if (commentAction.action === "open_comment") {
        inParagraph = false;
        inHtmlBlockArr[i] = true;
        hiddenFromBody[i] = true;
        htmlBlock = { kind: "type2_comment", hideBody: true, inComment: true };
        continue;
      }
      if (commentAction.action === "single_line_comment") {
        inParagraph = false;
        inHtmlBlockArr[i] = true;
        hiddenFromBody[i] = true;
        continue;
      }

      if (inRelStrip !== null) {
        const topHtml = tryStartHtmlBlockFromRest(inRelStrip, !inParagraph);
        if (topHtml.matched) {
          if (topHtml.error) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          const openVis = inspectOpenHtmlBlockLine(raw, inRelStrip, topHtml);
          if (!openVis.ok) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
          inParagraph = false;
          inHtmlBlockArr[i] = true;
          visibleLineText[i] = openVis.visible;
          if (topHtml.hideBody || openVis.visible.trim().length === 0) hiddenFromBody[i] = true;
          htmlBlock = openVis.nextBlock;
          continue;
        }

        const bq = stripBlockquotePrefixCols(inRelStrip, leadCols);
        if (bq.stripped) {
          inParagraph = false;
          const inspectBqContainer = (initContent: string, initCol: number): boolean => {
            let curContent = initContent;
            let curCol = initCol;
            for (let depth = 0; depth < 32; depth++) {
              const { wsCols: bqLead, rest: bqTrimmed } = countWsColsFrom(curContent, curCol);
              if (bqLead > 3) {
                return false;
              }
              if (
                /^(`{3,}|~{3,})/.test(bqTrimmed) ||
                isFidelityDisclosureHeadingCandidate(bqTrimmed) ||
                tryStartHtmlBlockFromRest(bqTrimmed, true).matched ||
                /^<(?:pre|script|style|textarea|template|title|noscript|noframes|noembed|iframe|object|svg|head|dialog|details|!--|\?|!\[CDATA\[|\/?(?:address|div|details|section|table|p|blockquote)\b)/i.test(bqTrimmed)
              ) {
                return true;
              }
              const bqNoTicks = stripInlineCodeSpansSingleLine(bqTrimmed);
              if (!sanitizeVisibleHtmlLine(bqNoTicks).ok) {
                return true;
              }
              const innerBq = stripBlockquotePrefixCols(bqTrimmed, curCol + bqLead);
              if (innerBq.stripped) {
                curContent = innerBq.content;
                curCol = innerBq.col;
                continue;
              }
              const mList = /^([-*+]|\d{1,9}[.)])(.*)$/.exec(bqTrimmed);
              if (mList) {
                const marker = mList[1]!;
                const { wsCols: listWs, rest: afterListWs } = countWsColsFrom(mList[2]!, curCol + bqLead + marker.length);
                if (listWs >= 1 || afterListWs.length === 0) {
                  if (
                    /^(`{3,}|~{3,}|>|<)/.test(afterListWs) ||
                    isFidelityDisclosureHeadingCandidate(afterListWs) ||
                    tryStartHtmlBlockFromRest(afterListWs, true).matched
                  ) {
                    return true;
                  }
                  const listNoTicks = stripInlineCodeSpansSingleLine(afterListWs);
                  if (!sanitizeVisibleHtmlLine(listNoTicks).ok) {
                    return true;
                  }
                  if (afterListWs.length > 0) {
                    curContent = afterListWs;
                    curCol = curCol + bqLead + marker.length + listWs;
                    continue;
                  }
                }
              }
              return false;
            }
            return true;
          };
          if (inspectBqContainer(bq.content, bq.col)) {
            return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
          }
        }

        const mOpen = /^(`{3,}|~{3,})([^\r\n]*)$/.exec(inRelStrip);
        if (mOpen) {
          const seq = mOpen[1]!;
          const ch = seq[0] as "`" | "~";
          const info = mOpen[2]!;
          if (!(ch === "`" && info.includes("`"))) {
            inParagraph = false;
            fenceState = { ch, len: seq.length, containerMinIndent: baseIndent, inBlockquote: bq.stripped };
            inFence[i] = true;
            continue;
          }
        }

        if (/^(?:-[ \t]*){3,}$|^(?:\*[ \t]*){3,}$|^(?:_[ \t]*){3,}$/.test(inRelStrip)) {
          inParagraph = false;
        } else if (/^#{1,6}(?:[ \t]|$)/.test(inRelStrip)) {
          inParagraph = false;
        } else {
          let scanCol = leadCols;
          let scanRest = inRelStrip;
          let enteredListHtml = false;
          let openedListContainer = false;
          while (true) {
            const mMarker = /^([-*+]|\d{1,9}[.)])(.*)$/.exec(scanRest);
            if (!mMarker) break;
            const marker = mMarker[1]!;
            const { wsCols, rest: afterWs } = countWsColsFrom(mMarker[2]!, scanCol + marker.length);
            if (wsCols === 0 && afterWs.length > 0) {
              break;
            }
            const isOrdered = /\d/.test(marker[0]!);
            const canInterruptPara =
              afterWs.length > 0 && (!isOrdered || Number(marker.slice(0, -1)) === 1);
            if (inParagraph && !canInterruptPara) {
              break;
            }
            if (
              /^(`{3,}|~{3,}|>)/.test(afterWs) ||
              isFidelityDisclosureHeadingCandidate(afterWs)
            ) {
              return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
            }
            openedListContainer = true;
            const padding = afterWs.length === 0 || wsCols >= 5 ? 1 : wsCols;
            listContainers.push({ indent: scanCol + marker.length + padding, emptyPending: afterWs.length === 0 });
            if (wsCols >= 5 || afterWs.length === 0) {
              break;
            }
            const listHtml = tryStartHtmlBlockFromRest(afterWs, true);
            if (listHtml.matched) {
              if (listHtml.error) {
                return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
              }
              const openListVis = inspectOpenHtmlBlockLine(afterWs, afterWs, listHtml);
              if (!openListVis.ok) {
                return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
              }
              inHtmlBlockArr[i] = true;
              visibleLineText[i] = openListVis.visible;
              if (listHtml.hideBody || openListVis.visible.trim().length === 0) hiddenFromBody[i] = true;
              htmlBlock = openListVis.nextBlock;
              enteredListHtml = true;
              break;
            }
            scanCol += marker.length + wsCols;
            scanRest = afterWs;
          }
          if (enteredListHtml) {
            inParagraph = false;
            continue;
          }
          if (openedListContainer) {
            const scanNoTicks = stripInlineCodeSpansSingleLine(scanRest.trimStart());
            if (!sanitizeVisibleHtmlLine(scanNoTicks).ok) {
              return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
            }
            inParagraph = scanRest.length > 0;
          } else if (!bq.stripped) {
            const noTicks = stripInlineCodeSpansSingleLine(inRelStrip);
            if (!sanitizeVisibleHtmlLine(noTicks).ok) {
              return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
            }
            inParagraph = true;
          }
        }
      }
      if (isFidelityDisclosureHeadingCandidate(raw)) {

        if (
          baseIndent > 0 ||
          (raw !== "## 保真与脱敏声明 (Fidelity & Redactions)" &&
            raw !== "## Fidelity & Redaction Disclosure")
        ) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        inParagraph = false;
        matchedIndices.push(i);
      }
    } else {
      inParagraph = false;
      if (isFidelityDisclosureHeadingCandidate(raw)) {

        return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      }
      if (!isBlank && leadCols < fenceState.containerMinIndent) {

        return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      }
      inFence[i] = true;
      const inRelClose = !isBlank && leadCols >= fenceState.containerMinIndent && leadCols - fenceState.containerMinIndent <= 3 ? leadRest : null;
      if (inRelClose !== null) {
        const mClose = /^(`{3,}|~{3,})([^\r\n]*)$/.exec(inRelClose);
        if (mClose && mClose[1]![0] === fenceState.ch && mClose[1]!.length >= fenceState.len && /^[ \t]*$/.test(mClose[2]!)) {
          fenceState = null;
        }
      }
    }
  }
  if (
    fenceState !== null ||
    domTagStack.length > 0 ||
    (htmlBlock !== null && (htmlBlock.kind !== "type6_or_7_blank" || htmlBlock.inComment))
  ) {
    return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
  }
  const visibleLines = lines.map((_, idx) => (hiddenFromBody[idx] ? "" : visibleLineText[idx]!));
  const normalizedJoinedBody = normalizeProtectedEvidenceText(visibleLines.join("\n"));
  if (matchedIndices.length === 0) return { ok: true, body: normalizedJoinedBody, disclosure: null };
  if (matchedIndices.length > 1) {
    return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
  }
  const startIdx = matchedIndices[0]!;
  let endIdx = lines.length;
  for (let j = startIdx + 1; j < lines.length; j++) {
    if (inFence[j] || inHtmlBlockArr[j]) continue;
    const hLine = stripUpTo3MarkdownIndentCols(lines[j]!);
    if (hLine !== null && /^#{1,6}[ \t]+\S/.test(hLine)) {
      endIdx = j;
      break;
    }
  }
  const sectionLines = lines.slice(startIdx + 1, endIdx);
  for (let k = startIdx + 1; k < endIdx; k++) {
    if (inFence[k] || inHtmlBlockArr[k]) {
      return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
    }
  }
  let listState: "none" | "omittedItems" | "redactions" = "none";
  let seenTruncated = false;
  let seenPreservesNegations = false;
  let seenConfidenceBoundary = false;
  let hasOmittedSection = false;
  let hasRedactionsSection = false;
  let truncatedVal: boolean | undefined;
  let preservesNegationsVal: boolean | undefined;
  let confidenceBoundaryVal: string | undefined;
  const omittedItems: string[] = [];
  const redactions: Array<{ field: string; placeholder: string; count: number; reason: string }> = [];

  for (let k = 0; k < sectionLines.length; k++) {
    const line = sectionLines[k]!;
    if (/^[ \t]*$/.test(line)) {
      continue;
    }
    if (/^[ \t]{2,}-[ \t]+/.test(line)) {
      if (listState === "redactions") {

        const mRed = /^[ \t]{2,}-[ \t]+([^\s:：*`]+):[ \t]+(\[REDACTED:[a-z_]+(?::(?:r\d+|f\d+|i\d+|[a-f0-9]+))?\])[ \t]+x([1-9]\d*)[ \t]+\(([^)\r\n]*)\)[ \t]*$/.exec(
          line,
        );
        if (!mRed || !EXACT_VALID_REDACTED_TOKEN_RE.test(mRed[2]!)) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        const countNum = Number(mRed[3]!);
        if (!Number.isSafeInteger(countNum) || countNum <= 0 || mRed[4]!.trim().length === 0) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        redactions.push({ field: mRed[1]!, placeholder: mRed[2]!, count: countNum, reason: mRed[4]! });
        continue;
      }
      if (listState === "omittedItems") {
        if (/\[REDACTED:|redactions\b/i.test(line)) {
          return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        omittedItems.push(line.replace(/^[ \t]{2,}-[ \t]+/, ""));
        continue;
      }
      return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
    }
    listState = "none";
    const mTrunc = /^- truncated:[ \t]+(true|false)[ \t]*$/.exec(line);
    if (mTrunc) {
      if (seenTruncated) return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      seenTruncated = true;
      truncatedVal = mTrunc[1] === "true";
      continue;
    }
    const mNeg = /^- preservesNegations:[ \t]+(true|false)[ \t]*$/.exec(line);
    if (mNeg) {
      if (seenPreservesNegations) return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      seenPreservesNegations = true;
      preservesNegationsVal = mNeg[1] === "true";
      continue;
    }
    const mConf = /^- confidenceBoundary:[ \t]+(\S[^\r\n]*)$/.exec(line);
    if (mConf && !/\[REDACTED:/i.test(line)) {
      if (seenConfidenceBoundary) return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      seenConfidenceBoundary = true;
      confidenceBoundaryVal = mConf[1]!.replace(/[ \t]+$/, "");
      continue;
    }
    if (/^- omittedItems:[ \t]*$/.test(line)) {
      if (hasOmittedSection) return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      hasOmittedSection = true;
      listState = "omittedItems";
      continue;
    }
    if (/^- redactions:[ \t]*$/.test(line)) {
      if (hasRedactionsSection) return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
      hasRedactionsSection = true;
      listState = "redactions";
      continue;
    }

    return { ok: false, reason: "prepared_redaction_ambiguous_disclosure" };
  }

  return {
    ok: true,
    body: [...visibleLines.slice(0, startIdx), ...visibleLines.slice(endIdx)].join("\n"),
    disclosure: {
      ...(truncatedVal !== undefined ? { truncated: truncatedVal } : {}),
      ...(preservesNegationsVal !== undefined ? { preservesNegations: preservesNegationsVal } : {}),
      ...(confidenceBoundaryVal !== undefined ? { confidenceBoundary: confidenceBoundaryVal } : {}),
      hasOmittedSection,
      omittedItems,
      hasRedactionsSection,
      redactions,
    },
  };
}

export function verifyPreparedDeliveryPayload(params: Readonly<{
  decision: Pick<
    VerifiedDispatchDecisionPacketV2,
    | "dispatchId"
    | "operationId"
    | "userRequestId"
    | "taskId"
    | "decisionKind"
    | "authorizationRevision"
    | "expectedBudgetGeneration"
    | "allowQueueMatchedBusy"
    | "stepContract"
    | "requestedTarget"
    | "selectedTarget"
    | "costEstimate"
    | "handoffMode"
    | "sourceEvidenceContract"
  >;
  handoff: VerifiedHandoffPayloadInput;
  prepared: VerifiedPreparedDeliveryPayload;
  hostAuth: Pick<
    HostAuthContext,
    "userId" | "accountScope" | "defaultComputerId" | "currentAuthorizationRevision" | "authorizedComputerIds" | "authorizedEngines"
  >;

  now: number;
  computeRawSha256Hex?: (normalizedText: string) => string;
  forbiddenRawSecrets?: readonly string[];
  intent?: Pick<VerifiedDispatchDecisionInputV2["intent"], "allowQueueMatchedBusy">;
  trustedStepGrant?: TrustedStepGrantRecord | null;

  trustedPlanRecord: TrustedPlanRecordV2 | null;
}>): { ok: true } | { ok: false; needsBoundedRetry: boolean; reason: string } {
  if (!isPlainDataObject(params)) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_budget_or_fidelity_invalid" };
  }
  const { decision, handoff, prepared, hostAuth, now, computeRawSha256Hex = sha256Utf8Hex, forbiddenRawSecrets = [], intent, trustedStepGrant, trustedPlanRecord } = params;
  if (
    !isDeepStrictPlainData(decision) ||
    !isDeepStrictHandoffInput(handoff) ||
    !isDeepStrictPlainData(prepared) ||
    !isDeepStrictPlainData(hostAuth) ||
    !isDeepStrictPlainData(forbiddenRawSecrets) ||
    (intent !== undefined && !isDeepStrictPlainData(intent)) ||
    (trustedStepGrant !== undefined && !isDeepStrictPlainData(trustedStepGrant)) ||
    (trustedPlanRecord !== undefined && trustedPlanRecord !== null && !isDeepStrictPlainData(trustedPlanRecord))
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_budget_or_fidelity_invalid" };
  }
  if (typeof now !== "number" || !Number.isFinite(now)) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_invalid_now_timestamp" };
  }
  const isStringArrayPure = (v: unknown): v is readonly string[] =>
    isDenseArrayWith<string>(v, x => typeof x === "string");
  const isValidRedactionsArrayPure = (arr: unknown): arr is readonly PortableHandoffRedactionRecord[] =>
    isDenseArrayWith<PortableHandoffRedactionRecord>(
      arr,
      r =>
        isPlainDataObject(r) &&
        typeof r.field === "string" &&
        typeof r.kind === "string" &&
        typeof r.placeholder === "string" &&
        typeof r.reason === "string" &&
        typeof r.count === "number" &&
        Number.isSafeInteger(r.count) &&
        r.count > 0,
    );
  const isValidSectionsShapePure = (sec: unknown): sec is PortableHandoffSections => {
    if (!isPlainDataObject(sec)) return false;
    const s = sec;
    return (
      typeof s.goal === "string" &&
      isStringArrayPure(s.hardConstraints) &&
      isStringArrayPure(s.verifiedFacts) &&
      isStringArrayPure(s.openQuestions) &&
      isStringArrayPure(s.failedAttempts) &&
      isStringArrayPure(s.verificationCommands) &&
      isStringArrayPure(s.remainingSteps) &&
      isStringArrayPure(s.evidenceRefs) &&
      isDenseArrayWith<PortableHandoffSections["touchedFiles"][number]>(s.touchedFiles, tf => {
        if (!isPlainDataObject(tf)) return false;
        const rtf = tf;
        return (
          typeof rtf.path === "string" &&
          typeof rtf.status === "string" &&
          VALID_HANDOFF_FILE_STATUSES.has(rtf.status) &&
          (rtf.sha256 === undefined || (typeof rtf.sha256 === "string" && /^[0-9a-f]{64}$/.test(rtf.sha256)))
        );
      })
    );
  };
  const isValidFidelityShapePure = (fid: unknown): fid is PortableHandoffPacketV2["fidelity"] => {
    if (!isPlainDataObject(fid)) return false;
    const f = fid;
    return (
      typeof f.truncated === "boolean" &&
      isStringArrayPure(f.omittedItems) &&
      (f.truncated ? f.omittedItems.length > 0 : f.omittedItems.length === 0) &&
      typeof f.confidenceBoundary === "string" &&
      f.preservesNegations === true
    );
  };
  const isValidFromEndpointPure = (ep: unknown): boolean => {
    if (!isPlainDataObject(ep)) return false;
    const e = ep;
    return (
      isValidSessionRefObjPure(e.ref) &&
      typeof e.workspaceDir === "string" &&
      e.workspaceDir.trim().length > 0 &&
      typeof e.role === "string" &&
      e.role.trim().length > 0
    );
  };
  const isValidToEndpointPure = (ep: unknown): boolean => {
    if (!isPlainDataObject(ep)) return false;
    const e = ep;
    return (
      (e.accountScope === null || (typeof e.accountScope === "string" && e.accountScope.trim().length > 0)) &&
      typeof e.computerId === "string" &&
      e.computerId.trim().length > 0 &&
      typeof e.engine === "string" &&
      isSchedulerEngine(e.engine) &&
      (e.sessionId === null || (typeof e.sessionId === "string" && e.sessionId.trim().length > 0)) &&
      (e.workspaceDir === undefined || (typeof e.workspaceDir === "string" && e.workspaceDir.trim().length > 0)) &&
      typeof e.role === "string" &&
      e.role.trim().length > 0
    );
  };
  const isValidStepContractStructPure = (sc: unknown): sc is AuthorizedStepExecutionContractV2 => {
    if (!isPlainDataObject(sc)) return false;
    const s = sc;
    return (
      typeof s.planId === "string" &&
      typeof s.matterId === "string" &&
      typeof s.matterRevision === "number" &&
      Number.isSafeInteger(s.matterRevision) &&
      (s.accountScope === null || typeof s.accountScope === "string") &&
      typeof s.stepId === "string" &&
      typeof s.operationId === "string" &&
      typeof s.index === "number" &&
      typeof s.act === "string" &&
      typeof s.kind === "string" &&
      typeof s.size === "string" &&
      typeof s.role === "string" &&
      typeof s.participantId === "string" &&
      typeof s.workspaceDir === "string" &&
      typeof s.brief === "string" &&
      typeof s.expectedAuthorizationRevision === "number" &&
      typeof s.expectedBudgetGeneration === "number" &&
      typeof s.budget1xTokens === "number" &&
      Number.isSafeInteger(s.budget1xTokens) &&
      s.budget1xTokens > 0 &&
      typeof s.requiresPledge === "boolean" &&
      typeof s.requiredForAcceptance === "boolean" &&
      (s.cancelledInRevision === undefined || typeof s.cancelledInRevision === "number") &&
      (s.pinnedEngine === undefined || typeof s.pinnedEngine === "string") &&
      isStringArrayPure(s.touchScope) &&
      isStringArrayPure(s.acceptanceCriteria) &&
      isStringArrayPure(s.hardConstraints) &&
      isStringArrayPure(s.forbiddenActions) &&
      isStringArrayPure(s.excludeEngines) &&
      isDenseArrayWith<number>(s.inputs, v => typeof v === "number" && Number.isSafeInteger(v) && v >= 0)
    );
  };
  const isValidPreparedTargetPure = (t: unknown): boolean => {
    if (!isPlainDataObject(t)) return false;
    const x = t;
    return (
      (x.accountScope === null || typeof x.accountScope === "string") &&
      typeof x.computerId === "string" &&
      typeof x.engine === "string" &&
      (x.sessionId === null || typeof x.sessionId === "string") &&
      typeof x.action === "string"
    );
  };
  const isValidBudgetAdmissionReqPure = (b: unknown): boolean => {
    if (!isPlainDataObject(b)) return false;
    const x = b;
    return (
      typeof x.taskId === "string" &&
      typeof x.operationId === "string" &&
      typeof x.callKind === "string" &&
      typeof x.invocationId === "string" &&
      typeof x.dispatchId === "string" &&
      typeof x.reservationId === "string" &&
      typeof x.expectedBudgetGeneration === "number"
    );
  };
  const isValidPreconditionStructPure = (p: unknown): boolean => {
    if (!isPlainDataObject(p)) return false;
    const x = p;
    return (
      typeof x.expectedMatterRevision === "number" &&
      typeof x.expectedAuthorizationRevision === "number" &&
      typeof x.expectedBudgetGeneration === "number" &&
      typeof x.expectedReservationId === "string"
    );
  };
  if (
    !isPlainDataObject(decision) ||
    !isDeepStrictPlainData(decision) ||
    !isPlainDataObject(handoff) ||
    !isDeepStrictHandoffInput(handoff) ||
    !isPlainDataObject(prepared) ||
    !isDeepStrictPlainData(prepared) ||
    !isPlainDataObject(hostAuth) ||
    !isDeepStrictPlainData(hostAuth) ||
    !isStringArrayPure(hostAuth.authorizedComputerIds) ||
    !isStringArrayPure(hostAuth.authorizedEngines) ||
    !isValidStepContractStructPure(decision.stepContract) ||
    !isValidStepContractStructPure(prepared.stepContract) ||
    !isValidPreparedTargetPure(prepared.target) ||
    !isValidBudgetAdmissionReqPure(prepared.budgetAdmissionRequest) ||
    !isValidPreconditionStructPure(prepared.admissionPrecondition) ||
    !isPlainDataObject(prepared.handoffPacket) ||
    typeof prepared.decoratedPrompt !== "string" ||
    typeof prepared.provenanceBanner !== "string" ||
    !isValidRedactionsArrayPure(prepared.redactionsApplied)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_budget_or_fidelity_invalid" };
  }
  if (prepared.handoffPacket.mode === "portable_packet") {
    const inHPre = (handoff as Extract<VerifiedHandoffPayloadInput, { mode: "portable_packet" }>).portableHandoff;
    const pktPre = prepared.handoffPacket.packet;
    if (
      !inHPre ||
      typeof inHPre !== "object" ||
      !pktPre ||
      typeof pktPre !== "object" ||
      typeof inHPre.handoffId !== "string" ||
      typeof inHPre.matterId !== "string" ||
      typeof inHPre.operationId !== "string" ||
      typeof inHPre.reason !== "string" ||
      !VALID_HANDOFF_REASONS.has(inHPre.reason) ||
      typeof pktPre.handoffId !== "string" ||
      typeof pktPre.matterId !== "string" ||
      typeof pktPre.operationId !== "string" ||
      typeof pktPre.reason !== "string" ||
      !VALID_HANDOFF_REASONS.has(pktPre.reason) ||
      !isValidFromEndpointPure(inHPre.from) ||
      !isValidFromEndpointPure(pktPre.from) ||
      !isValidToEndpointPure(inHPre.to) ||
      !isValidToEndpointPure(pktPre.to) ||
      !isValidSectionsShapePure(inHPre.sections) ||
      !isValidSectionsShapePure(pktPre.sections) ||
      !isStringArrayPure(inHPre.protectedConstraintsAndNegations) ||
      !isValidFidelityShapePure(pktPre.fidelity) ||
      !isValidRedactionsArrayPure(pktPre.redactions)
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_budget_or_fidelity_invalid" };
    }
  } else if (prepared.handoffPacket.mode === "hot_brief") {
    const inHbPre = handoff as Extract<VerifiedHandoffPayloadInput, { mode: "hot_brief" }>;
    const hpHbPre = prepared.handoffPacket;
    if (
      typeof inHbPre.briefText !== "string" ||
      typeof inHbPre.briefTokens !== "number" ||
      typeof hpHbPre.briefText !== "string" ||
      typeof hpHbPre.briefTokens !== "number" ||
      hpHbPre.preservesNegations !== true
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_hot_brief_budget_or_negation_flag_invalid" };
    }
  } else if (prepared.handoffPacket.mode === "delta_only") {
    const hpDelPre = prepared.handoffPacket;
    if (
      typeof hpDelPre.stepBrief !== "string" ||
      !isStringArrayPure(hpDelPre.hardConstraints) ||
      !isStringArrayPure(hpDelPre.forbiddenActions) ||
      (hpDelPre.revisionDelta !== undefined && typeof hpDelPre.revisionDelta !== "string")
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_delta_missing_protected_constraint" };
    }
  } else {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_handoff_mode_mismatch" };
  }
  if (decision.decisionKind !== "dispatch_now" || !decision.selectedTarget) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_decision_not_dispatch_now_or_null_target" };
  }
  const authCheck = verifyRequestedToSelectedAuth(decision, hostAuth);
  if (!authCheck.ok) {
    return { ok: false, needsBoundedRetry: false, reason: `prepared_auth_${authCheck.cause}` };
  }
  const scD = decision.stepContract;
  if (
    scD.operationId !== decision.operationId ||
    scD.accountScope !== hostAuth.accountScope ||
    scD.expectedAuthorizationRevision !== decision.authorizationRevision ||
    scD.expectedBudgetGeneration !== decision.expectedBudgetGeneration
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_decision_step_header_mismatch" };
  }
  const stepAuth = verifyStepAuthorization7Checks(
    scD,
    scD.approvalGrant,
    scD.approvalAttestation,
    hostAuth,
    now,
    trustedStepGrant,
  );
  if (!stepAuth.ok) {
    return { ok: false, needsBoundedRetry: false, reason: `prepared_step_auth_${stepAuth.cause}` };
  }
  const qCheck = verifyDispatchQueuePolicy(decision, prepared, intent);
  if (!qCheck.ok) {
    return { ok: false, needsBoundedRetry: false, reason: `queue_policy_${qCheck.cause}` };
  }
  const evCheck = validateAndNarrowHandoffSourceEvidence(decision, handoff, hostAuth, computeRawSha256Hex);
  if (!evCheck.ok) return evCheck;

  const sel = decision.selectedTarget;
  if (
    prepared.dispatchId !== decision.dispatchId ||
    prepared.operationId !== decision.operationId ||
    prepared.userRequestId !== decision.userRequestId
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_dispatch_or_operation_id_mismatch" };
  }
  if (
    prepared.target.accountScope !== sel.accountScope ||
    prepared.target.computerId !== sel.computerId ||
    prepared.target.engine !== sel.engine ||
    prepared.target.sessionId !== sel.sessionId ||
    prepared.target.action !== sel.action
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_target_mismatch_selected" };
  }
  const scP = prepared.stepContract;
  if (
    scP.planId !== scD.planId ||
    scP.matterId !== scD.matterId ||
    scP.matterRevision !== scD.matterRevision ||
    scP.accountScope !== scD.accountScope ||
    scP.stepId !== scD.stepId ||
    scP.operationId !== scD.operationId ||
    scP.index !== scD.index ||
    scP.act !== scD.act ||
    scP.kind !== scD.kind ||
    scP.size !== scD.size ||
    scP.role !== scD.role ||
    scP.participantId !== scD.participantId ||
    scP.workspaceDir !== scD.workspaceDir ||
    scP.brief !== scD.brief ||
    scP.readOnly !== scD.readOnly ||
    scP.clarified !== scD.clarified ||
    scP.requiresConfirmBeforeSideEffect !== scD.requiresConfirmBeforeSideEffect ||
    scP.allowQueueMatchedBusy !== scD.allowQueueMatchedBusy ||
    scP.expectedAuthorizationRevision !== scD.expectedAuthorizationRevision ||
    scP.expectedBudgetGeneration !== scD.expectedBudgetGeneration ||
    scP.budget1xTokens !== scD.budget1xTokens ||
    scP.requiresPledge !== scD.requiresPledge ||
    scP.requiredForAcceptance !== scD.requiredForAcceptance ||
    scP.cancelledInRevision !== scD.cancelledInRevision ||
    scP.pinnedEngine !== scD.pinnedEngine ||
    !samePrimitiveArray(scP.touchScope, scD.touchScope) ||
    !samePrimitiveArray(scP.acceptanceCriteria, scD.acceptanceCriteria) ||
    !samePrimitiveArray(scP.hardConstraints, scD.hardConstraints) ||
    !samePrimitiveArray(scP.forbiddenActions, scD.forbiddenActions) ||
    !samePrimitiveArray(scP.excludeEngines, scD.excludeEngines) ||
    !samePrimitiveArray(scP.inputs, scD.inputs) ||
    !sameApprovalGrant(scP.approvalGrant, scD.approvalGrant) ||
    !sameHostAttestation(scP.approvalAttestation, scD.approvalAttestation)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_step_contract_mismatch" };
  }
  if (
    !isPlainDataObject(decision.costEstimate) ||
    typeof decision.costEstimate.budget1xTokens !== "number" ||
    !Number.isSafeInteger(decision.costEstimate.budget1xTokens) ||
    decision.costEstimate.budget1xTokens < scD.budget1xTokens
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_budget_estimate_below_step_floor" };
  }

  if (
    !trustedPlanRecord ||
    !isPlainDataObject(trustedPlanRecord) ||
    trustedPlanRecord.issuedBy04Planner !== true ||
    trustedPlanRecord.planKind !== "executable" ||
    trustedPlanRecord.planId !== scD.planId ||
    trustedPlanRecord.matterId !== scD.matterId ||
    trustedPlanRecord.matterRevision !== scD.matterRevision
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_trusted_plan_missing_or_mismatch" };
  }
  const trustedPlanCanon = serializeCanonicalAcceptancePlanDigestInput(trustedPlanRecord);
  if (
    !trustedPlanCanon.ok ||
    typeof trustedPlanRecord.acceptancePlanDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(trustedPlanRecord.acceptancePlanDigest) ||
    sha256Utf8Hex(trustedPlanCanon.canonicalJson) !== trustedPlanRecord.acceptancePlanDigest
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_trusted_plan_missing_or_mismatch" };
  }
  const authStep = trustedPlanRecord.acceptanceSteps.find(
    s => s.stepId === scD.stepId && s.operationId === scD.operationId,
  );
  const authConstraint = trustedPlanRecord.stepExecutionConstraints.find(
    c => c.stepId === scD.stepId && c.operationId === scD.operationId,
  );
  if (
    !authStep ||
    !authConstraint ||
    authStep.participantId !== scD.participantId ||
    authStep.role !== scD.role ||
    authStep.matterRevision !== scD.matterRevision ||
    authStep.readOnly !== scD.readOnly ||
    authStep.requiredForAcceptance !== scD.requiredForAcceptance ||
    !samePrimitiveArray(authStep.touchScope, scD.touchScope) ||
    !samePrimitiveArray(authStep.acceptanceCriteria, scD.acceptanceCriteria) ||
    !samePrimitiveArray(authConstraint.hardConstraints, scD.hardConstraints) ||
    !samePrimitiveArray(authConstraint.forbiddenActions, scD.forbiddenActions) ||
    authConstraint.accountScope !== scD.accountScope ||
    authConstraint.workspaceDir !== scD.workspaceDir ||
    authConstraint.pinnedEngine !== scD.pinnedEngine ||
    !samePrimitiveArray(authConstraint.excludeEngines, scD.excludeEngines)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_trusted_plan_missing_or_mismatch" };
  }
  if (scD.budget1xTokens !== authStep.budget1xTokens || decision.costEstimate.budget1xTokens < authStep.budget1xTokens) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_budget_below_trusted_plan_floor" };
  }
  const bar = prepared.budgetAdmissionRequest;
  if (
    bar.taskId !== decision.taskId ||
    bar.operationId !== decision.operationId ||
    bar.callKind !== "bridge_dispatch" ||
    bar.invocationId !== decision.dispatchId ||
    bar.dispatchId !== decision.dispatchId ||
    bar.reservationId !== prepared.reservationId ||
    bar.expectedBudgetGeneration !== decision.expectedBudgetGeneration
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_budget_admission_request_mismatch" };
  }
  const stepEngCheck = verifyStepEngineConstraints(scD, decision.selectedTarget, decision.requestedTarget);
  if (!stepEngCheck.ok) {
    return { ok: false, needsBoundedRetry: false, reason: `prepared_step_engine_${stepEngCheck.cause}` };
  }
  const ap = prepared.admissionPrecondition;
  const isProtectedStep = !scD.readOnly || scD.requiresConfirmBeforeSideEffect;
  if (
    ap.expectedMatterRevision !== scD.matterRevision ||
    ap.expectedAuthorizationRevision !== decision.authorizationRevision ||
    ap.expectedAuthorizationRevision !== hostAuth.currentAuthorizationRevision ||
    ap.expectedBudgetGeneration !== decision.expectedBudgetGeneration ||
    ap.expectedReservationId !== prepared.reservationId ||
    (isProtectedStep && !ap.idleOnly) ||
    !sameApprovalGrant(ap.approvalGrant, scD.approvalGrant) ||
    !sameHostAttestation(ap.approvalAttestation, scD.approvalAttestation)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_admission_precondition_mismatch" };
  }
  if (prepared.handoffPacket.mode !== decision.handoffMode || prepared.handoffPacket.mode !== handoff.mode) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_handoff_mode_mismatch" };
  }

  const promptLines = prepared.decoratedPrompt.split(/\r\n?|\n/);
  const firstBodyLine = promptLines.slice(1).find(l => l.trim().length > 0)?.trim() ?? "";
  if (
    promptLines[0]?.trim() !== prepared.provenanceBanner.trim() ||
    !matchesExpectedProvenanceBanner("dispatch_envelope", prepared.decoratedPrompt, {
      dispatchId: decision.dispatchId,
      operationId: decision.operationId,
      matterId: scD.matterId,
      matterRevision: scD.matterRevision,
    }) ||
    firstBodyLine.length === 0 ||
    parseStrictProvenanceBannerLine("dispatch_envelope", firstBodyLine).matched ||
    /^\[(?:Next 派来|Dispatched by Next)(?=[｜|\s\]])/.test(firstBodyLine)
  ) {
    return { ok: false, needsBoundedRetry: false, reason: "prepared_provenance_banner_invalid" };
  }

  const requiredStepConstraints = new Set<string>();
  const requiredHistoryEntries: Array<{ itemId?: string; normText: string; expectedSha?: string }> = [];
  const seenRequiredTexts = new Set<string>();
  const protectedIds = new Set<string>();

  for (const c of [...scD.hardConstraints, ...scD.forbiddenActions]) {
    const nc = normalizeProtectedEvidenceText(c);
    if (nc.length > 0) {
      requiredStepConstraints.add(nc);
      seenRequiredTexts.add(nc);
    }
  }
  if (decision.sourceEvidenceContract.historyRequired && evCheck.mode === "from_source_snapshot") {
    const evSnap = evCheck.evidence;
    const cardChk = findUniqueValidFrozenSourceCard(decision.sourceEvidenceContract.frozenSourceCards, evSnap.sourceRef, computeRawSha256Hex);
    if (!cardChk.ok) {
      return { ok: false, needsBoundedRetry: false, reason: cardChk.reason };
    }
    const matchedCard = cardChk.card;
    if (matchedCard && evSnap.evidenceResult.status === "ok") {
      for (let i = 0; i < matchedCard.constraintsHead.length; i++) {
        const nhc = normalizeProtectedEvidenceText(matchedCard.constraintsHead[i]!);
        const hm = matchedCard.protectedHeadManifest[i];
        if (nhc.length > 0) {
          seenRequiredTexts.add(nhc);
          requiredHistoryEntries.push({ itemId: hm?.itemId, normText: nhc, expectedSha: hm?.sha256 });
        }
      }
      for (const m of matchedCard.protectedHeadManifest) protectedIds.add(m.itemId.trim());
      for (const m of matchedCard.protectedTailManifest) protectedIds.add(m.itemId.trim());
      const tailById = new Map(matchedCard.protectedTailManifest.map(m => [m.itemId.trim(), m]));
      for (const it of evSnap.evidenceResult.slice.items) {
        if (it.protected || protectedIds.has(it.itemId.trim())) {
          const nit = normalizeProtectedEvidenceText(it.text);
          if (nit.length > 0) {
            seenRequiredTexts.add(nit);
            const tm = tailById.get(it.itemId.trim());
            requiredHistoryEntries.push({ itemId: it.itemId, normText: nit, expectedSha: tm?.sha256 ?? it.sha256 });
          }
        }
      }
    }
  }
  if (handoff.mode === "hot_brief") {
    const briefLines = normalizeProtectedEvidenceText(handoff.briefText).split("\n");
    for (const bl of briefLines) {
      const trimmedLine = bl.trim();
      if (trimmedLine.length > 0 && containsNegationOrBoundary(trimmedLine)) {
        seenRequiredTexts.add(trimmedLine);
      }
    }
  }
  if (handoff.mode === "portable_packet") {
    for (const hc of handoff.portableHandoff.sections.hardConstraints) {
      const nhc = normalizeProtectedEvidenceText(hc);
      if (nhc.length > 0) {
        if (!hasExactNormalizedArrayElement(handoff.portableHandoff.protectedConstraintsAndNegations, nhc)) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_input_hard_constraints_not_protected" };
        }
        seenRequiredTexts.add(nhc);
        requiredHistoryEntries.push({ normText: nhc });
      }
    }
    for (const pc of handoff.portableHandoff.protectedConstraintsAndNegations) {
      const npc = normalizeProtectedEvidenceText(pc);
      if (npc.length > 0) {
        seenRequiredTexts.add(npc);
        requiredHistoryEntries.push({ normText: npc });
      }
    }
  }

  for (const entry of requiredHistoryEntries) {
    if (entry.expectedSha && computeRawSha256Hex(entry.normText) !== entry.expectedSha) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_manifest_sha_mismatch" };
    }
  }
  const strippedPromptEarly = stripRedactionDisclosureFromPrompt(prepared.decoratedPrompt);
  if (!strippedPromptEarly.ok) {
    return { ok: false, needsBoundedRetry: false, reason: strippedPromptEarly.reason };
  }
  const promptBodyOnly = strippedPromptEarly.body;

  for (const req of seenRequiredTexts) {
    if (!hasExactNormalizedLineWindow(promptBodyOnly, req)) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_missing_protected_constraint" };
    }
  }

  const hp = prepared.handoffPacket;
  if (hp.mode === "delta_only") {
    const arrSurface = [...hp.hardConstraints, ...hp.forbiddenActions];
    for (const req of requiredStepConstraints) {
      if (!hasExactNormalizedArrayElement(arrSurface, req)) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_delta_missing_protected_constraint" };
      }
    }
    const normStepBrief = normalizeProtectedEvidenceText(scD.brief);
    if (
      normStepBrief.length === 0 ||
      !hasExactNormalizedLineWindow(hp.stepBrief, normStepBrief) ||
      !hasExactNormalizedLineWindow(promptBodyOnly, normStepBrief)
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_delta_missing_protected_constraint" };
    }
    for (const req of seenRequiredTexts) {
      if (!hasExactNormalizedLineWindow(hp.stepBrief, req) && !hasExactNormalizedArrayElement(arrSurface, req)) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_delta_missing_protected_constraint" };
      }
    }
  } else if (hp.mode === "hot_brief") {
    const recomputedBriefTokens = estimatePortableHandoffTextTokens(hp.briefText);
    const briefBytesFloor = Math.ceil(utf8EncodePure(hp.briefText).length / 4);
    const recomputedInBriefTokens = handoff.mode === "hot_brief" ? estimatePortableHandoffTextTokens(handoff.briefText) : 0;
    const inBriefBytesFloor = handoff.mode === "hot_brief" ? Math.ceil(utf8EncodePure(handoff.briefText).length / 4) : 0;
    const recomputedPromptTokens = Math.max(
      estimatePortableHandoffTextTokens(prepared.decoratedPrompt),
      Math.ceil(utf8EncodePure(prepared.decoratedPrompt).length / 4),
    );
    if (
      handoff.mode !== "hot_brief" ||
      !Number.isInteger(hp.briefTokens) ||
      !Number.isInteger(handoff.briefTokens) ||
      hp.briefTokens <= 0 ||
      handoff.briefTokens <= 0 ||
      hp.briefTokens !== recomputedBriefTokens ||
      handoff.briefTokens !== recomputedInBriefTokens ||
      recomputedBriefTokens > 16_000 ||
      briefBytesFloor > 16_000 ||
      recomputedInBriefTokens > 16_000 ||
      inBriefBytesFloor > 16_000 ||
      recomputedPromptTokens > 16_000 ||
      hp.preservesNegations !== true
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_hot_brief_budget_or_negation_flag_invalid" };
    }
    for (const req of seenRequiredTexts) {
      if (!hasExactNormalizedLineWindow(hp.briefText, req)) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_hot_brief_missing_protected_constraint" };
      }
    }
  } else {
    if (handoff.mode !== "portable_packet") {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_handoff_mode_mismatch" };
    }
    const inH = handoff.portableHandoff;
    const pkt = hp.packet;

    if (
      hp.handoffId !== inH.handoffId ||
      pkt.handoffId !== inH.handoffId ||
      pkt.schemaVersion !== "portable-handoff-v2" ||
      pkt.operationId !== inH.operationId ||
      pkt.operationId !== decision.operationId ||
      pkt.matterId !== inH.matterId ||
      pkt.matterId !== scD.matterId ||
      pkt.matterRevision !== inH.matterRevision ||
      pkt.matterRevision !== scD.matterRevision ||
      pkt.reason !== inH.reason ||
      !VALID_HANDOFF_REASONS.has(pkt.reason) ||
      !sameSessionRef(pkt.from.ref, inH.from.ref) ||
      pkt.from.role !== inH.from.role ||
      pkt.from.workspaceDir !== inH.from.workspaceDir ||
      inH.to.accountScope !== sel.accountScope ||
      pkt.to.accountScope !== sel.accountScope ||
      inH.to.computerId !== sel.computerId ||
      pkt.to.computerId !== sel.computerId ||
      inH.to.engine !== sel.engine ||
      pkt.to.engine !== sel.engine ||
      inH.to.sessionId !== sel.sessionId ||
      pkt.to.sessionId !== sel.sessionId ||
      scD.workspaceDir.trim().length === 0 ||
      typeof inH.to.workspaceDir !== "string" ||
      inH.to.workspaceDir !== scD.workspaceDir ||
      typeof pkt.to.workspaceDir !== "string" ||
      pkt.to.workspaceDir !== scD.workspaceDir ||
      pkt.to.role !== inH.to.role ||
      pkt.sections.touchedFiles.length !== inH.sections.touchedFiles.length ||
      pkt.sections.touchedFiles.some((tf, idx) => {
        const inTf = inH.sections.touchedFiles[idx]!;
        return tf.path !== inTf.path || tf.status !== inTf.status || tf.sha256 !== inTf.sha256;
      })
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_identity_or_endpoint_mismatch" };
    }
    if (decision.sourceEvidenceContract.historyRequired && evCheck.mode === "from_source_snapshot") {
      const evSnap = evCheck.evidence;
      const evRes = evSnap.evidenceResult;
      if (evRes.status === "ok") {
        if (
          !sameSessionRef(pkt.from.ref, evSnap.sourceRef) ||
          !pkt.sourceEvidenceDigest ||
          pkt.sourceEvidenceDigest !== evRes.slice.snapshotDigest ||
          pkt.sourceEvidenceDigest !== inH.sourceEvidenceDigest
        ) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_source_digest_mismatch" };
        }
      }
    }

    const effectiveTokenBudget = inH.tokenBudget ?? 12_000;
    const recomputedPacketTokens = estimatePortableHandoffPacketTokens(pkt);
    const minPromptBytesTokens = Math.ceil(utf8EncodePure(prepared.decoratedPrompt).length / 4);
    const recomputedPromptTokens = Math.max(estimatePortableHandoffTextTokens(prepared.decoratedPrompt), minPromptBytesTokens);
    const timestampsValid =
      typeof pkt.createdAtMs === "number" &&
      Number.isSafeInteger(pkt.createdAtMs) &&
      pkt.createdAtMs >= 0 &&
      pkt.createdAtMs <= MAX_PORTABLE_HANDOFF_TIMESTAMP_MS &&
      typeof inH.createdAtMs === "number" &&
      Number.isSafeInteger(inH.createdAtMs) &&
      inH.createdAtMs >= 0 &&
      inH.createdAtMs <= MAX_PORTABLE_HANDOFF_TIMESTAMP_MS &&
      pkt.createdAtMs === inH.createdAtMs;
    if (
      typeof effectiveTokenBudget !== "number" ||
      !Number.isSafeInteger(effectiveTokenBudget) ||
      typeof pkt.tokenBudget !== "number" ||
      !Number.isSafeInteger(pkt.tokenBudget) ||
      effectiveTokenBudget < MIN_PORTABLE_HANDOFF_TOKEN_BUDGET ||
      effectiveTokenBudget > HARD_MAX_PORTABLE_HANDOFF_TOKEN_BUDGET ||
      pkt.tokenBudget !== effectiveTokenBudget ||
      pkt.estimatedTokens !== recomputedPacketTokens ||
      recomputedPacketTokens > effectiveTokenBudget ||
      recomputedPromptTokens > effectiveTokenBudget ||
      !timestampsValid
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_budget_or_fidelity_invalid" };
    }
    const failedNormSet = new Set(
      inH.sections.failedAttempts.map(f => normalizeProtectedEvidenceText(f)).filter(f => f.length > 0),
    );
    const normGoal = normalizeProtectedEvidenceText(inH.sections.goal);
    const nonOmissibleProtectedPaths = new Set<string>([
      "goal",
      "sections.goal",
      "stepcontract.brief",
      "brief",
      "hardconstraints",
      "sections.hardconstraints",
      "failedattempts",
      "sections.failedattempts",
      "protectedconstraintsandnegations",
    ]);
    for (let hi = 0; hi < inH.sections.hardConstraints.length; hi++) {
      nonOmissibleProtectedPaths.add(`hardconstraints[${hi}]`);
      nonOmissibleProtectedPaths.add(`sections.hardconstraints[${hi}]`);
    }
    for (let fi = 0; fi < inH.sections.failedAttempts.length; fi++) {
      nonOmissibleProtectedPaths.add(`failedattempts[${fi}]`);
      nonOmissibleProtectedPaths.add(`sections.failedattempts[${fi}]`);
    }
    for (let pi = 0; pi < inH.protectedConstraintsAndNegations.length; pi++) {
      nonOmissibleProtectedPaths.add(`protectedconstraintsandnegations[${pi}]`);
    }
    const crossFieldProtected = new Set<string>();
    const protectedSectionKeys = ["verifiedFacts", "openQuestions", "verificationCommands", "remainingSteps"] as const;
    for (const sec of protectedSectionKeys) {
      const lowerSec = sec.toLowerCase();
      for (let idx = 0; idx < inH.sections[sec].length; idx++) {
        const item = inH.sections[sec][idx]!;
        const nit = normalizeProtectedEvidenceText(item);
        if (nit.length > 0 && containsNegationOrBoundary(nit)) {
          crossFieldProtected.add(nit);
          nonOmissibleProtectedPaths.add(lowerSec);
          nonOmissibleProtectedPaths.add(`sections.${lowerSec}`);
          nonOmissibleProtectedPaths.add(`${lowerSec}[${idx}]`);
          nonOmissibleProtectedPaths.add(`sections.${lowerSec}[${idx}]`);
          if (!hasExactNormalizedArrayElement(pkt.sections[sec], nit)) {
            return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_dropped_negation_item" };
          }
          if (!hasExactNormalizedLineWindow(promptBodyOnly, nit)) {
            return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_prompt_missing_negation_item" };
          }
        }
      }
    }
    if (normGoal.length === 0 || normalizeProtectedEvidenceText(pkt.sections.goal) !== normGoal) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_sections_goal_mismatch" };
    }
    if (!hasExactNormalizedLineWindow(promptBodyOnly, normGoal)) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_prompt_missing_goal" };
    }
    for (const req of seenRequiredTexts) {
      if (!hasExactNormalizedArrayElement(pkt.sections.hardConstraints, req)) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_sections_missing_protected_constraint" };
      }
    }
    for (const fa of failedNormSet) {
      if (!hasExactNormalizedArrayElement(pkt.sections.failedAttempts, fa) || !hasExactNormalizedLineWindow(promptBodyOnly, fa)) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_failed_attempts_missing" };
      }
    }
    if (prepared.redactionsApplied.length !== pkt.redactions.length) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_count_mismatch" };
    }
  }

  if (strippedPromptEarly.disclosure !== null) {
    const disc = strippedPromptEarly.disclosure;
    if (disc.preservesNegations === false) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_ambiguous_disclosure" };
    }
    if (
      (disc.truncated === true && disc.omittedItems.length === 0) ||
      (disc.truncated === false && disc.omittedItems.length > 0)
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_ambiguous_disclosure" };
    }
    if (hp.mode === "portable_packet") {
      if (
        (disc.truncated !== undefined && disc.truncated !== hp.packet.fidelity.truncated) ||
        (disc.confidenceBoundary !== undefined && disc.confidenceBoundary !== hp.packet.fidelity.confidenceBoundary) ||
        (disc.hasOmittedSection && !samePrimitiveArray(disc.omittedItems, hp.packet.fidelity.omittedItems))
      ) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_ambiguous_disclosure" };
      }
    } else if (disc.truncated === true || (disc.hasOmittedSection && disc.omittedItems.length > 0)) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_ambiguous_disclosure" };
    }
    if (disc.hasRedactionsSection) {
      if (disc.redactions.length !== prepared.redactionsApplied.length) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_packet_record_mismatch" };
      }
      const appliedSet = new Map<string, { field: string; placeholder: string; count: number; reason: string }>();
      for (const ar of prepared.redactionsApplied) {
        const cf = canonicalizeRedactionFieldPath(hp.mode, ar.field);
        if (cf === null) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_metadata_invalid" };
        }
        appliedSet.set(`${cf}::${ar.placeholder}`, { field: cf, placeholder: ar.placeholder, count: ar.count, reason: ar.reason });
      }
      const matchedDiscKeys = new Set<string>();
      for (const dr of disc.redactions) {
        const df = canonicalizeRedactionFieldPath(hp.mode, dr.field);
        if (df === null) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_ambiguous_disclosure" };
        }
        const k = `${df}::${dr.placeholder}`;
        const expected = appliedSet.get(k);
        if (!expected || matchedDiscKeys.has(k) || expected.count !== dr.count || expected.reason !== dr.reason) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_packet_record_mismatch" };
        }
        matchedDiscKeys.add(k);
      }
    }
  }

  const leaves: Array<{ path: string; text: string }> = [];
  collectAllPreparedStringLeaves(prepared, "", leaves);

  const contentLeavesByCanonPath = new Map<string, { path: string; text: string }>();
  for (const leaf of leaves) {
    if (isRedactionAuditLeafPath(leaf.path)) continue;
    const canonPath = canonicalizeContentLeafPath(hp.mode, leaf.path);
    if (!contentLeavesByCanonPath.has(canonPath)) {
      contentLeavesByCanonPath.set(canonPath, leaf);
    }
  }

  const seenRedactionKeys = new Set<string>();
  const aggByLeafPlaceholder = new Map<string, { leafPath: string; leafText: string; placeholder: string; totalCount: number }>();
  const aggPromptByPlaceholder = new Map<string, number>();

  for (let i = 0; i < prepared.redactionsApplied.length; i++) {
    const r = prepared.redactionsApplied[i]!;
    const cleanField = canonicalizeRedactionFieldPath(hp.mode, r.field);
    if (
      !VALID_12_SECRET_KINDS.has(r.kind) ||
      cleanField === null ||
      r.reason.trim().length === 0 ||
      !Number.isInteger(r.count) ||
      r.count <= 0 ||
      !isValidRedactionPlaceholder(r.kind, r.placeholder)
    ) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_metadata_invalid" };
    }
    const dedupKey = `${cleanField}::${r.kind}::${r.placeholder}`;
    if (seenRedactionKeys.has(dedupKey)) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_duplicate_record" };
    }
    seenRedactionKeys.add(dedupKey);

    if (hp.mode === "portable_packet") {
      const pr = hp.packet.redactions[i];
      if (!pr || pr.field !== r.field || pr.kind !== r.kind || pr.placeholder !== r.placeholder || pr.reason !== r.reason || pr.count !== r.count) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_packet_record_mismatch" };
      }
    }

    const targetLeaf = contentLeavesByCanonPath.get(cleanField);
    if (!targetLeaf) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_field_location_mismatch" };
    }
    const lpKey = `${targetLeaf.path}::${r.placeholder}`;
    const existingLp = aggByLeafPlaceholder.get(lpKey);
    aggByLeafPlaceholder.set(lpKey, {
      leafPath: targetLeaf.path,
      leafText: targetLeaf.text,
      placeholder: r.placeholder,
      totalCount: (existingLp?.totalCount ?? 0) + r.count,
    });
    aggPromptByPlaceholder.set(r.placeholder, (aggPromptByPlaceholder.get(r.placeholder) ?? 0) + r.count);
  }

  for (const [placeholder, totalNeeded] of aggPromptByPlaceholder) {
    if (countLiteralOccurrences(promptBodyOnly, placeholder) !== totalNeeded) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_placeholder_invalid_or_missing" };
    }
  }
  for (const { leafText, placeholder, totalCount } of aggByLeafPlaceholder.values()) {
    if (countLiteralOccurrences(leafText, placeholder) !== totalCount) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_field_location_mismatch" };
    }
  }

  for (const m of promptBodyOnly.matchAll(/\[REDACTED:[^\s\]\r\n]*\]/g)) {
    const tok = m[0];
    if (!EXACT_VALID_REDACTED_TOKEN_RE.test(tok) || !aggPromptByPlaceholder.has(tok)) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_unrecorded_placeholder" };
    }
  }
  for (const leaf of leaves) {
    if (!isRedactionAuditLeafPath(leaf.path) && leaf.path !== "decoratedPrompt") {
      const normLeaf = normalizeProtectedEvidenceText(leaf.text);
      for (const m of normLeaf.matchAll(/\[REDACTED:[^\s\]\r\n]*\]/g)) {
        const tok = m[0];
        if (!EXACT_VALID_REDACTED_TOKEN_RE.test(tok) || !aggByLeafPlaceholder.has(`${leaf.path}::${tok}`)) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_redaction_unrecorded_placeholder" };
        }
      }
    }
    for (const raw of forbiddenRawSecrets) {
      if (raw.length > 0 && leaf.text.includes(raw)) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_unredacted_secret_leak" };
      }
    }
    if (leaf.text.length > 0 && detectUnredactedSecretKind(leaf.text) !== null) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_unredacted_secret_leak" };
    }
  }

  if (hp.mode === "portable_packet" && handoff.mode === "portable_packet") {
    const inH = handoff.portableHandoff;
    const pkt = hp.packet;
    const inSec = inH.sections;
    const pktSec = pkt.sections;
    const normGoalPort = normalizeProtectedEvidenceText(inSec.goal);
    const failedNormPort = new Set(inSec.failedAttempts.map(f => normalizeProtectedEvidenceText(f)).filter(f => f.length > 0));
    const nonOmissibleProtectedPathsPort = new Set<string>([
      "goal",
      "sections.goal",
      "stepcontract.brief",
      "brief",
      "hardconstraints",
      "sections.hardconstraints",
      "sections.hardconstraints[*]",
      "failedattempts",
      "sections.failedattempts",
      "sections.failedattempts[*]",
    ]);
    for (let i = 0; i < inSec.hardConstraints.length; i++) {
      nonOmissibleProtectedPathsPort.add(`hardconstraints[${i}]`);
      nonOmissibleProtectedPathsPort.add(`sections.hardconstraints[${i}]`);
    }
    for (let i = 0; i < inSec.failedAttempts.length; i++) {
      nonOmissibleProtectedPathsPort.add(`failedattempts[${i}]`);
      nonOmissibleProtectedPathsPort.add(`sections.failedattempts[${i}]`);
    }
    const crossFieldProtectedPort = new Set<string>();
    const protectedOptionalSectionKeys = ["verifiedFacts", "openQuestions", "verificationCommands", "remainingSteps"] as const;
    for (const sec of protectedOptionalSectionKeys) {
      const lowerSec = sec.toLowerCase();
      for (let idx = 0; idx < inSec[sec].length; idx++) {
        const nit = normalizeProtectedEvidenceText(inSec[sec][idx]!);
        if (nit.length > 0 && containsNegationOrBoundary(nit)) {
          crossFieldProtectedPort.add(nit);
          nonOmissibleProtectedPathsPort.add(lowerSec);
          nonOmissibleProtectedPathsPort.add(`sections.${lowerSec}`);
          nonOmissibleProtectedPathsPort.add(`${lowerSec}[${idx}]`);
          nonOmissibleProtectedPathsPort.add(`sections.${lowerSec}[${idx}]`);
        }
      }
    }

    type FieldRedactionItem = Readonly<{ placeholder: string; kind: PortableHandoffSecretKind }>;
    const redactionsByField = new Map<string, FieldRedactionItem[]>();
    for (const r of prepared.redactionsApplied) {
      const cf = canonicalizeRedactionFieldPath("portable_packet", r.field);
      if (cf) {
        const existing = redactionsByField.get(cf) ?? [];
        existing.push({ placeholder: r.placeholder, kind: r.kind });
        redactionsByField.set(cf, existing);
      }
    }
    const envSecretSpec = SECRET_KIND_PATTERNS_12.find(x => x.kind === "env_secret")!;
    const isTrustedRedactedGap = (
      inNorm: string,
      gStart: number,
      gEnd: number,
      kind: PortableHandoffSecretKind,
      placeholder: string,
    ): boolean => {
      if (gEnd <= gStart) return false;
      const gap = inNorm.slice(gStart, gEnd);
      if (gap === placeholder) return true;
      if (kind === "pem_private_key") {
        return /^-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----(?:[\sA-Za-z0-9+/=_-]+-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|[ \tA-Za-z0-9+/=_-]*)$/.test(gap);
      }
      if (kind === "bearer_token") {
        const re = new RegExp(SECRET_KIND_PATTERNS_12.find(x => x.kind === "bearer_token")!.pattern.source, "g");
        let m: RegExpExecArray | null;
        while ((m = re.exec(inNorm)) !== null) {
          const mStart = m.index;
          const mEnd = mStart + m[0].length;
          if (mStart === gStart && mEnd === gEnd) return true;
          if (mStart < gStart && gEnd === mEnd && /^(?:Bearer|Basic)[ \t]+$/i.test(inNorm.slice(mStart, gStart))) {
            return true;
          }
        }
        return false;
      }
      if (kind === "url_credential") {
        const re = new RegExp(SECRET_KIND_PATTERNS_12.find(x => x.kind === "url_credential")!.pattern.source, "gi");
        let m: RegExpExecArray | null;
        while ((m = re.exec(inNorm)) !== null) {
          const mStart = m.index;
          const mEnd = mStart + m[0].length;
          if (gStart >= mStart && gEnd <= mEnd && !/[\s/@]/.test(gap)) {
            if ((mStart === gStart && mEnd === gEnd) || (gEnd + 1 === mEnd && inNorm[gEnd] === "@")) {
              return true;
            }
          }
        }
        return false;
      }
      if (kind === "env_secret") {
        const re = new RegExp(envSecretSpec.pattern.source, "gi");
        let m: RegExpExecArray | null;
        while ((m = re.exec(inNorm)) !== null) {
          const mStart = m.index;
          const mEnd = mStart + m[0].length;
          const rhsRaw = m[2] ?? "";
          const rhsStart = mEnd - rhsRaw.length;
          if (rhsRaw.length > 0 && gStart >= mStart && gEnd <= mEnd && rhsStart >= mStart && inNorm.slice(rhsStart, mEnd) === rhsRaw) {
            if (ENV_SAFE_VALUE_SET_RE.test(gap)) return false;
            if (gStart === rhsStart && gEnd === mEnd) return true;
            if (
              ((rhsRaw.startsWith('"') && rhsRaw.endsWith('"')) || (rhsRaw.startsWith("'") && rhsRaw.endsWith("'"))) &&
              gStart === rhsStart + 1 &&
              gEnd === mEnd - 1
            ) {
              return true;
            }
          }
        }
        return false;
      }
      const spec = SECRET_KIND_PATTERNS_12.find(x => x.kind === kind);
      if (!spec) return false;
      const flags = spec.pattern.flags.includes("g") ? spec.pattern.flags : `${spec.pattern.flags}g`;
      const re = new RegExp(spec.pattern.source, flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(inNorm)) !== null) {
        if (m.index === gStart && m.index + m[0].length === gEnd) return true;
      }
      return false;
    };

    const matchesRedactedSource = (inNorm: string, pktNorm: string, fieldReds: readonly FieldRedactionItem[]): boolean => {
      if (inNorm === pktNorm) return true;
      if (fieldReds.length === 0) return false;
      const byPh = new Map<string, PortableHandoffSecretKind>();
      for (const fr of fieldReds) byPh.set(fr.placeholder, fr.kind);
      const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const phList = [...byPh.keys()].sort((a, b) => b.length - a.length);
      const phRe = new RegExp(phList.map(escapeRe).join("|"), "g");
      const literals: string[] = [];
      const toks: FieldRedactionItem[] = [];
      let lastIdx = 0;
      let m: RegExpExecArray | null;
      while ((m = phRe.exec(pktNorm)) !== null) {
        literals.push(pktNorm.slice(lastIdx, m.index));
        toks.push({ placeholder: m[0], kind: byPh.get(m[0])! });
        lastIdx = m.index + m[0].length;
      }
      literals.push(pktNorm.slice(lastIdx));
      if (toks.length === 0) return false;
      const lit0 = literals[0]!;
      if (!inNorm.startsWith(lit0)) return false;
      const memo = new Map<string, boolean>();
      const matchFrom = (tokIdx: number, inPos: number): boolean => {
        if (tokIdx === toks.length) {
          return inPos === inNorm.length;
        }
        const mKey = `${tokIdx}:${inPos}`;
        const cached = memo.get(mKey);
        if (cached !== undefined) return cached;
        const tok = toks[tokIdx]!;
        const nextLit = literals[tokIdx + 1]!;
        const isLast = tokIdx + 1 === toks.length;
        let ok = false;
        if (nextLit.length === 0) {
          if (isLast) {
            ok = isTrustedRedactedGap(inNorm, inPos, inNorm.length, tok.kind, tok.placeholder);
          } else {
            for (let gEnd = inPos + 1; gEnd <= inNorm.length; gEnd++) {
              if (isTrustedRedactedGap(inNorm, inPos, gEnd, tok.kind, tok.placeholder) && matchFrom(tokIdx + 1, gEnd)) {
                ok = true;
                break;
              }
            }
          }
        } else {
          let searchFrom = inPos + 1;
          while (searchFrom <= inNorm.length - nextLit.length) {
            const hit = inNorm.indexOf(nextLit, searchFrom);
            if (hit === -1) break;
            const afterLit = hit + nextLit.length;
            const tailOk = isLast ? afterLit === inNorm.length : true;
            if (
              tailOk &&
              isTrustedRedactedGap(inNorm, inPos, hit, tok.kind, tok.placeholder) &&
              matchFrom(tokIdx + 1, afterLit)
            ) {
              ok = true;
              break;
            }
            searchFrom = hit + 1;
          }
        }
        memo.set(mKey, ok);
        return ok;
      };
      return matchFrom(0, lit0.length);
    };

    const sectionNames = [
      "hardConstraints",
      "verifiedFacts",
      "openQuestions",
      "failedAttempts",
      "verificationCommands",
      "remainingSteps",
      "evidenceRefs",
    ] as const;
    const omissibleSectionKeysSet = new Set<string>(["verifiedFacts", "openQuestions", "verificationCommands", "remainingSteps", "evidenceRefs"]);
    const sectionMatches = new Map<string, { inArr: readonly string[]; pktArr: readonly string[]; usedIn: readonly boolean[] }>();
    const keptInputNorms = new Set<string>();
    const keptPktNorms = new Set<string>();

    for (const sec of sectionNames) {
      const inArr = inSec[sec].map(x => normalizeProtectedEvidenceText(x));
      // Only hard constraints can also originate in the verified step, history or protected list.
      if (sec === "hardConstraints") {
        const original = new Set(inArr);
        for (const text of seenRequiredTexts) if (!original.has(text)) inArr.push(text);
      }
      const pktArr = pktSec[sec].map(x => normalizeProtectedEvidenceText(x));
      const usedIn = new Array<boolean>(inArr.length).fill(false);
      const matchedPkt = new Array<boolean>(pktArr.length).fill(false);

      for (let pi = 0; pi < pktArr.length; pi++) {
        const pItem = pktArr[pi]!;
        keptPktNorms.add(pItem);
        const fieldReds = redactionsByField.get(`sections.${sec}[${pi}]`) ?? [];
        if (fieldReds.length > 0) continue;
        for (let ii = 0; ii < inArr.length; ii++) {
          if (!usedIn[ii] && inArr[ii] === pItem) {
            usedIn[ii] = true;
            matchedPkt[pi] = true;
            keptInputNorms.add(inArr[ii]!);
            break;
          }
        }
      }

      for (let pi = 0; pi < pktArr.length; pi++) {
        if (matchedPkt[pi]) continue;
        const pItem = pktArr[pi]!;
        const fieldReds = redactionsByField.get(`sections.${sec}[${pi}]`) ?? [];
        let matchedIdx = -1;
        for (let ii = 0; ii < inArr.length; ii++) {
          if (!usedIn[ii] && matchesRedactedSource(inArr[ii]!, pItem, fieldReds)) {
            matchedIdx = ii;
            break;
          }
        }
        if (matchedIdx === -1) {
          return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_unsourced_section_item" };
        }
        usedIn[matchedIdx] = true;
        matchedPkt[pi] = true;
        keptInputNorms.add(inArr[matchedIdx]!);
      }
      sectionMatches.set(sec, { inArr, pktArr, usedIn });
    }

    type OmissibleEntity = {
      kind: "section" | "slice_only";
      rawNorm: string;
      pathAliasesLower: Set<string>;
      sliceIdsExact: Set<string>;
      consumed: boolean;
    };
    const entities: OmissibleEntity[] = [];
    const eligibleSliceIdsByNorm = new Map<string, string[]>();

    if (decision.sourceEvidenceContract.historyRequired && evCheck.mode === "from_source_snapshot" && evCheck.evidence.evidenceResult.status === "ok") {
      const seenOmissibleSliceIds = new Set<string>();
      for (let si = 0; si < evCheck.evidence.evidenceResult.slice.items.length; si++) {
        const it = evCheck.evidence.evidenceResult.slice.items[si]!;
        const cleanId = it.itemId.trim();
        if (cleanId.length === 0 || seenOmissibleSliceIds.has(cleanId)) {
          continue;
        }
        seenOmissibleSliceIds.add(cleanId);
        const nit = normalizeProtectedEvidenceText(it.text);
        const stillKept =
          keptInputNorms.has(nit) ||
          keptPktNorms.has(nit) ||
          (nit.length > 0 && hasExactNormalizedLineWindow(promptBodyOnly, nit));
        if (
          !it.protected &&
          !protectedIds.has(cleanId) &&
          cleanId.length > 0 &&
          nit.length > 0 &&
          !containsNegationOrBoundary(nit) &&
          !seenRequiredTexts.has(nit) &&
          !failedNormPort.has(nit) &&
          !crossFieldProtectedPort.has(nit) &&
          nit !== normGoalPort &&
          !stillKept
        ) {
          const list = eligibleSliceIdsByNorm.get(nit) ?? [];
          list.push(cleanId);
          eligibleSliceIdsByNorm.set(nit, list);
        }
      }
    }

    const auditedOmitRawList = pkt.fidelity.omittedItems.map(x => normalizeProtectedEvidenceText(x));
    const auditedOmitLowerSet = new Set(auditedOmitRawList.map(x => x.toLowerCase()));

    for (const sec of sectionNames) {
      const { inArr, usedIn } = sectionMatches.get(sec)!;
      const lowerSec = sec.toLowerCase();
      for (let ii = 0; ii < inArr.length; ii++) {
        if (!usedIn[ii]) {
          const rawNorm = inArr[ii]!;
          const omittedPathLower = `sections.${lowerSec}[${ii}]`;
          const shortPathLower = `${lowerSec}[${ii}]`;
          const stillKeptElsewhere =
            keptInputNorms.has(rawNorm) ||
            keptPktNorms.has(rawNorm) ||
            (rawNorm.length > 0 && hasExactNormalizedLineWindow(promptBodyOnly, rawNorm));
          const isDisallowed =
            !omissibleSectionKeysSet.has(sec) ||
            rawNorm.length === 0 ||
            stillKeptElsewhere ||
            containsNegationOrBoundary(rawNorm) ||
            seenRequiredTexts.has(rawNorm) ||
            failedNormPort.has(rawNorm) ||
            crossFieldProtectedPort.has(rawNorm) ||
            rawNorm === normGoalPort;
          if (isDisallowed) {
            if (auditedOmitLowerSet.has(omittedPathLower) || auditedOmitLowerSet.has(shortPathLower)) {
              return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_truncated_protected_constraint" };
            }
            return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_missing_omission_audit" };
          }
          const matchingSliceQueue = eligibleSliceIdsByNorm.get(rawNorm);
          const linkedSliceIds = new Set<string>();
          if (matchingSliceQueue && matchingSliceQueue.length > 0) {
            linkedSliceIds.add(matchingSliceQueue.shift()!);
          }
          entities.push({
            kind: "section",
            rawNorm,
            pathAliasesLower: new Set([omittedPathLower, shortPathLower]),
            sliceIdsExact: linkedSliceIds,
            consumed: false,
          });
        }
      }
    }

    for (const [nit, cleanIds] of eligibleSliceIdsByNorm) {
      for (const cleanId of cleanIds) {
        entities.push({
          kind: "slice_only",
          rawNorm: nit,
          pathAliasesLower: new Set(),
          sliceIdsExact: new Set([cleanId]),
          consumed: false,
        });
      }
    }

    const claimHandled = new Array<boolean>(pkt.fidelity.omittedItems.length).fill(false);
    const parsedClaims = pkt.fidelity.omittedItems.map(omitted => {
      const trimmed = omitted.trim();
      const no = normalizeProtectedEvidenceText(omitted);
      const lo = no.toLowerCase();
      return { trimmed, no, lo };
    });
    for (const c of parsedClaims) {
      if (
        c.no.length === 0 ||
        protectedIds.has(c.trimmed) ||
        seenRequiredTexts.has(c.no) ||
        failedNormPort.has(c.no) ||
        crossFieldProtectedPort.has(c.no) ||
        c.no === normGoalPort ||
        nonOmissibleProtectedPathsPort.has(c.lo)
      ) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_truncated_protected_constraint" };
      }
    }
    if (!pkt.fidelity.truncated && (parsedClaims.length > 0 || entities.some(e => e.kind === "section"))) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_missing_omission_audit" };
    }

    for (let ci = 0; ci < parsedClaims.length; ci++) {
      const c = parsedClaims[ci]!;
      const specificMatch = entities.find(
        e => !e.consumed && (e.pathAliasesLower.has(c.lo) || e.sliceIdsExact.has(c.no) || e.sliceIdsExact.has(c.trimmed)),
      );
      if (specificMatch) {
        specificMatch.consumed = true;
        claimHandled[ci] = true;
      }
    }

    for (let ci = 0; ci < parsedClaims.length; ci++) {
      if (claimHandled[ci]) continue;
      const c = parsedClaims[ci]!;
      const textMatch = entities.find(e => !e.consumed && e.rawNorm === c.no);
      if (!textMatch) {
        return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_truncated_protected_constraint" };
      }
      textMatch.consumed = true;
      claimHandled[ci] = true;
    }

    if (entities.some(e => e.kind === "section" && !e.consumed)) {
      return { ok: false, needsBoundedRetry: false, reason: "prepared_portable_missing_omission_audit" };
    }
  }
  return { ok: true };
}

export type NativeProvenanceMessageRole = "dispatch_envelope" | "user" | "assistant" | "system" | "tool";

export type ParsedProvenanceBanner =
  | Readonly<{ matched: true; format: "v2"; label: "Next 派来" | "Dispatched by Next"; dispatchId: string; matterId: string; matterRevision: number; operationId: string }>
  | Readonly<{ matched: true; format: "legacy_en"; label: "Dispatched by Next"; dispatchId: string; taskId: string; engine: SchedulerEngineId; action: PortableDispatchAction; target: string }>
  | Readonly<{ matched: false }>;

export function parseStrictProvenanceBannerLine(
  role: NativeProvenanceMessageRole,
  messageText: string,
): ParsedProvenanceBanner {
  if (role !== "dispatch_envelope" && role !== "user") return { matched: false };
  const firstLine = messageText.split(/\r\n?|\n/, 1)[0]?.trim() ?? "";
  if (!firstLine.startsWith("[") || !firstLine.endsWith("]")) return { matched: false };
  const inner = firstLine.slice(1, -1);
  if (inner.length === 0) return { matched: false };
  const rawParts = inner.split(/[｜|]/).map(s => s.trim());
  if (rawParts.some(p => p.length === 0) || rawParts.length < 2) return { matched: false };
  const label = rawParts[0];
  if (label !== "Next 派来" && label !== "Dispatched by Next") return { matched: false };
  const seenKeys = new Set<string>();
  const fields = new Map<string, string>();
  for (const part of rawParts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq <= 0) return { matched: false };
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key || !val || /[\s\[\]]/.test(key) || /[\s\[\]]/.test(val) || seenKeys.has(key)) return { matched: false };
    seenKeys.add(key);
    fields.set(key, val);
  }
  const dispatchId = fields.get("id");
  if (!dispatchId) return { matched: false };
  if (seenKeys.has("matter") || seenKeys.has("op")) {
    const operationId = fields.get("op");
    const matterRaw = fields.get("matter");
    if (seenKeys.size !== 3 || !operationId || !matterRaw) return { matched: false };
    const m = matterRaw.match(/^([^@\s]+)@r([1-9]\d*)$/);
    if (!m) return { matched: false };
    return { matched: true, format: "v2", label, dispatchId, matterId: m[1]!, matterRevision: Number(m[2]!), operationId };
  }
  if (label === "Dispatched by Next" && seenKeys.size === 5) {
    const taskId = fields.get("task");
    const engine = fields.get("engine");
    const action = fields.get("action");
    const target = fields.get("target");
    if (
      taskId &&
      engine &&
      isSchedulerEngine(engine) &&
      (action === "resume_hot" || action === "resume_cold" || action === "open_new") &&
      target
    ) {
      return { matched: true, format: "legacy_en", label, dispatchId, taskId, engine, action, target };
    }
  }
  return { matched: false };
}

export function matchesExpectedProvenanceBanner(
  role: NativeProvenanceMessageRole,
  messageText: string,
  expected: Readonly<{ dispatchId: string; operationId: string; matterId: string; matterRevision: number }>,
): boolean {
  const parsed = parseStrictProvenanceBannerLine(role, messageText);
  if (!parsed.matched || parsed.format !== "v2") return false;
  return (
    parsed.dispatchId === expected.dispatchId &&
    parsed.operationId === expected.operationId &&
    parsed.matterId === expected.matterId &&
    parsed.matterRevision === expected.matterRevision
  );
}

/** Copy data without invoking accessors or retaining mutable references. */
export function snapshotPlainDataStrict<T>(value: T): T {
  if (!isDeepStrictPlainData(value)) throw new Error("invalid_plain_data");
  function copy(item: unknown): unknown {
    if (item === null || typeof item !== "object") return item;
    if (Array.isArray(item)) return Object.freeze(item.map(copy));
    return Object.freeze(Object.fromEntries(Object.entries(item).map(([k, v]) => [k, copy(v)])));
  }
  return copy(value) as T;
}

export const DELIVERY_CAUSES: ReadonlySet<PortableDispatchRejectionCause> = new Set<PortableDispatchRejectionCause>([
  "session_not_found", "session_busy", "session_archived", "session_waiting_user", "lease_conflict",
  "computer_offline", "engine_unavailable", "unsupported_engine", "unauthorized_scope", "quota_exhausted",
  "stale_quota_expired", "display_only", "delivery_failed", "missing_approval_grant", "invalid_grant_kind",
  "policy_auto_not_allowed", "grant_expired", "grant_future_timestamp", "grant_host_attestation_invalid",
  "matter_or_op_mismatch", "account_scope_mismatch", "scope_exceeded", "authorization_revision_stale",
  "ambiguous_tie", "insufficient_evidence", "budget_exceeded", "task_halted", "generation_mismatch",
  "reservation_missing_or_released", "reservation_already_bound_to_other_invocation", "invalid_attribution",
  "queue_cancel_unconfirmed", "cancelled",
]);

export function isValidDeliveryReceiptUnionStruct(value: unknown): value is VerifiedDeliveryReceiptV2 {
  if (!isPlainDataObject(value) || !isDeepStrictPlainData(value)) return false;
  const d = value as VerifiedDeliveryReceiptV2;
  const id = (s: unknown) => typeof s === "string" && s.trim().length > 0;
  const nat = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const admitted = nat(d.dispatchAdmittedSeq) && d.dispatchAdmittedSeq !== 0 && nat(d.admittedBudgetGeneration);
  const h = d.handoffTelemetry;
  const req = d.requestedTarget, sel = d.selectedTarget;
  const nullableId = (s: unknown) => s === null || id(s);
  if (!isPlainDataObject(req) || !isPlainDataObject(sel) || !isPlainDataObject(req.lockConstraints) ||
      !VALID_PIN_LEVELS.has(req.pinLevel) || !VALID_DISPATCH_ACTIONS.has(sel.action) ||
      ![req.accountScope, req.computerId, req.defaultComputerId, req.sessionId, sel.accountScope].every(nullableId) ||
      ![req.lockConstraints.pinComputer, req.lockConstraints.pinEngine, req.lockConstraints.pinSession,
        req.allowEngineFallback, req.allowCrossComputer].every(flag => typeof flag === "boolean") ||
      (req.engine !== null && !isSchedulerEngine(req.engine)) || !isSchedulerEngine(sel.engine) ||
      !id(sel.computerId) || (sel.action === "open_new" ? sel.sessionId !== null : !id(sel.sessionId)) ||
      (sel.model !== null && typeof sel.model !== "string") ||
      (sel.substitutedFrom !== undefined && !isSchedulerEngine(sel.substitutedFrom)) ||
      (sel.userVisibleAuditNote !== undefined && typeof sel.userVisibleAuditNote !== "string")) return false;
  if (![d.dispatchId, d.operationId, d.userRequestId, d.stepId].every(id) ||
      (d.receiptKind !== undefined && d.receiptKind !== "bridge_06_delivery") ||
      !nat(d.matterRevision) || !d.matterRevision || !nat(d.verifiedAt) ||
      (d.reservationId !== null && !id(d.reservationId)) ||
      (d.invocationId != null && !id(d.invocationId)) ||
      (admitted ? !id(d.reservationId) : d.dispatchAdmittedSeq !== null || d.admittedBudgetGeneration !== null) ||
      (d.cause !== null && !DELIVERY_CAUSES.has(d.cause)) ||
      (d.queueCancelStatus !== undefined && !["removed", "not_found", "already_started", "cancel_failed"].includes(d.queueCancelStatus)) ||
      [d.lateAdmittedAfterCancel, d.lateDeliveredAfterCancel].some(v => v !== undefined && typeof v !== "boolean") ||
      (d.handoffId !== undefined && !id(d.handoffId)) ||
      !isPlainDataObject(d.identityMismatchAlert) || typeof d.identityMismatchAlert.mismatched !== "boolean" ||
      !isDenseArrayWith(d.identityMismatchAlert.diffs, id) ||
      !h || !["delta_only", "hot_brief", "portable_packet"].includes(h.mode) ||
      !nat(h.injectedTokens) || !nat(h.redactionCount) || typeof h.truncated !== "boolean" ||
      !isDenseArrayWith(h.omittedItems, id) || h.preservesNegations !== true ||
      !["pending", "accepted", "rejected", "cancelled", "not_applicable"].includes(d.twoPhaseHandoffStatus)) return false;
  if (d.status === "queued") {
    return !admitted && d.nativeDelivered === null && d.cause === null && id(d.queueTicket) &&
      (d.queueOwner === "local_session_queue" || d.queueOwner === "bridge_native_queue");
  }
  if (d.queueTicket !== null || d.queueOwner !== "none") return false;
  if (d.status !== "confirmed") {
    return ["cancelled", "delivery_uncertain", "target_unavailable", "budget_exceeded"].includes(d.status) &&
      d.nativeDelivered === null && id(d.cause);
  }
  const n = d.nativeDelivered;
  return admitted && d.cause === null && !d.identityMismatchAlert.mismatched &&
    !d.identityMismatchAlert.diffs.length && !!n && n.accountScopePresent === true &&
    (n.accountScope === null || id(n.accountScope)) && !!n.engine && isSchedulerEngine(n.engine) &&
    [n.computerId, n.sessionId, n.nativeTurnId, n.deliveryId].every(id);
}

// Routing and quota policy

export type RoutingAuthorizedStepExecutionContractV2 = Readonly<{
  planId: string;
  matterId: string;
  matterRevision: number;
  stepId: string;
  operationId: string;
  index: number;
  act: string;
  kind: PortableStepKind;
  size: PortableStepSize;
  role: "owner" | "worker" | "reviewer";
  participantId: string;
  workspaceDir: string;
  brief: string;
  acceptanceCriteria: readonly string[];
  hardConstraints: readonly string[];
  forbiddenActions: readonly string[];
  touchScope: readonly string[];
  readOnly: boolean;
  clarified: true;
  requiresConfirmBeforeSideEffect: boolean;
  expectedAuthorizationRevision: number;
  approvalGrant: ApprovalGrant | null;
  excludeEngines: readonly SchedulerEngineId[];
  pinnedEngine?: SchedulerEngineId;
  requiresPledge: boolean;
  inputs: readonly number[];
  requiredForAcceptance: boolean;
  cancelledInRevision?: number;
}>;

export interface DispatchDecisionInputV2 {
  userRequestId: string;
  operationId: string;
  dispatchId?: string;
  taskId: string;
  now: number;
  hostAuth: HostAuthContext;
  snapshot: SnapshotReadResultV2;
  stepContract: RoutingAuthorizedStepExecutionContractV2;
  intent: IntentExecutionConstraints & {
    pinnedComputerId?: string;
    pinnedEngine?: SchedulerEngineId;
    allowEngineFallback: boolean;
    allowCrossComputer?: boolean;
    targetFiles?: readonly string[];
    workItemId?: string;
  };
  computers: ReadonlyArray<{ computerId: string; online: boolean; deliverableEngines: readonly SchedulerEngineId[] }>;
  quotas: readonly ScopedQuotaView[];
  budgetView: TaskBudgetReadonlyView;
  engineCapabilities: EngineCapabilityRegistry;
  modelCalibrations: Readonly<Partial<Record<SchedulerEngineId, { calibratedModels: readonly string[]; minSavingsPct: number }>>>;
  benchArm?: "fresh" | "next" | "forced_legacy_resume";
  routingPolicy: "fresh_new_only" | "legacy_last_session" | "shadow" | "codex_smart_v1";
  contextHandoff?: ContextHandoffMetadata;
  expectedFollowupSteps?: number;
  quotaPressureThreshold?: number;
  personalPrior?: {
    ownerUserId: string;
    consentMode: "local_only" | "shared_stats";
    policyVersion: string;
    learningRevocationVersion: number;
    expiresAt: number;
    accountScope: string | null;
    projectKey: string;
    /** Canonical SessionRef string: `${accountScope ?? ""}::${computerId}::${engine}::${sessionId}`. */
    sessionBoosts: Readonly<Record<string, number>>;
  } | null;
}

export type DispatchDecisionPacketV2 = Readonly<{
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  taskId: string;
  snapshotDigest: string;
  authorizationRevision: number;
  policyVersion: string;
  decidedAt: number;
  decisionKind: DispatchDecisionKind;
  stepContract: RoutingAuthorizedStepExecutionContractV2;
  requestedTarget: Readonly<{
    accountScope: string | null;
    computerId: string | null;
    engine: SchedulerEngineId | null;
    sessionId: string | null;
    pinLevel: "none" | "computer" | "engine" | "session";
    allowEngineFallback: boolean;
    allowCrossComputer: boolean;
    defaultComputerId: string | null;
  }>;
  selectedTarget: Readonly<{
    accountScope: string | null;
    computerId: string;
    engine: SchedulerEngineId;
    model: string | null;
    sessionId: string | null;
    action: PortableDispatchAction;
    substitutedFrom?: SchedulerEngineId;
    substitutedReason?: string;
    substitutedQuotaPercent?: number;
    userVisibleAuditNote?: string;
  }> | null;
  candidates: readonly PortableCandidateSnapshot[];
  clarification?: Readonly<{ reasonCode: "ambiguous_tie" | "insufficient_evidence"; question: string; candidateRefs: readonly SessionRef[] }>;
  refusal?: Readonly<{
    status: "target_unavailable" | "budget_exceeded" | "contract_cancelled" | "approval_required";
    cause: PortableUnavailableCause | "budget_exceeded" | "cancelled" | "missing_approval_grant" | "policy_auto_not_allowed" | "authorization_revision_stale";
  }>;
  costEstimate: Readonly<{
    budget1xTokens: number;
    billing8xTokens: number | null;
    threeWay?: SessionCostComparison;
    shadowAdvice?: PortableShadowAdviceSummary | null;
  }>;
  handoffMode: "delta_only" | "hot_brief" | "portable_packet";
  handoffSourceRef?: SessionRef | null;
  reason: string;
}>;

export type HandoffPayloadInput =
  | { mode: "delta_only"; evidence: HandoffSourceEvidenceBundle }
  | { mode: "hot_brief"; briefText: string; briefTokens: number; evidence: HandoffSourceEvidenceBundle }
  | { mode: "portable_packet"; portableHandoff: PortableHandoffInput; handoffLifecycle: HandoffLifecyclePort; evidence: HandoffSourceEvidenceBundle };

// ========== Verification & Delivery Contracts ==========
export type VendorUsageReadingV2 = Readonly<{
  readingId: string;
  participantId: string;
  operationId: string;
  engine: SchedulerEngineId | "deterministic_rule";
  nativeSessionId: string | null;
  nativeUsageRef: string | null;
  status: "ok" | "missing_vendor_data";
  vendorBudget1xTokens: number | null;
  vendorBilling8xTokens: number | null;
  rawUsage: PortableRawUsageBreakdown | null;
  measuredAt: number;
}>;

export type IndependentCheckFindingV2 = Readonly<{
  criterion: string;
  severity: "blocking" | "advisory";
  failingInput?: string;
  expected?: string;
  actual?: string;
}>;

type IndependentCheckBaseV2 = Readonly<{
  checkId: string;
  stepId: string;
  dispatchId: string;
  operationId: string;
  matterRevision: number;
  reviewedExecutionTurnId: string | null;
  executionReceiptId?: string | null;
  checkedArtifactSha256s: readonly string[];
  coveredCriteria: readonly string[];
  passed: boolean;
  findings: readonly IndependentCheckFindingV2[];
}>;

export type IndependentCheckResultV2 =
  | (IndependentCheckBaseV2 & Readonly<{
      checkerKind: "external_verifier_script";
      executedAssertionsCount: number;
      verifierRunId: string;
    }>)
  | (IndependentCheckBaseV2 & Readonly<{
      checkerKind: "independent_reviewer_agent";
      reviewerEngine: SchedulerEngineId;
      reviewerParticipantId: string;
      reviewerNativeTurnId: string;
    }>)
  | (IndependentCheckBaseV2 & Readonly<{
      checkerKind: "clean_workspace_check";
      cleanWorkspaceVerified: boolean;
      executedAssertionsCount: number;
    }>)
  | (IndependentCheckBaseV2 & Readonly<{
      checkerKind: "artifact_digest";
      verifiedDigests: readonly { path: string; sha256: string }[];
    }>)
  | (IndependentCheckBaseV2 & Readonly<{
      checkerKind: "export_gate";
      privateFindingsCount: number;
      checkedFilesCount: number;
    }>);

export interface VerificationAndDeliveryInputV2 {
  matterId: string;
  latestMatterRevision: number;
  acceptancePlanDigest: string;
  expectedParticipants: readonly string[];
  requiresHeterogeneousReviewer?: boolean;
  originSessionKey: string;
  reportId: string;
  requirements: Pick<StructuredIntentFrom03, "goal" | "acceptanceCriteria" | "hardConstraints" | "forbiddenActions">;
  acceptanceSteps: readonly AcceptanceStepSpec[];
  deliveries: readonly DeliveryReceiptV2[];
  budgetEvents: readonly BudgetEventRecord[];
  vendorUsageReadings: readonly VendorUsageReadingV2[];
  executions: ReadonlyArray<{
    participantId: string;
    stepId: string;
    matterRevision: number;
    dispatchId: string;
    operationId: string;
    computerId: string;
    engine: SchedulerEngineId;
    sessionId: string;
    nativeTurnId: string | null;
    dispatchedAt: number;
    nativeExecutedAt: number | null;
    terminalStatus: "success" | "failed" | "cancelled" | "timed_out" | "awaiting_user";
    replyText?: string;
    outputContentSha256: string | null;
    changedFiles: readonly string[];
    artifactRefs: readonly { path: string; sha256: string; readable: boolean }[];
    ledgerReceiptIds: readonly string[];
    currencyCost?: { amount: number; currency: string } | null;
    interventions: readonly { kind: PortableHumanInterventionKind; isNormalApproval: boolean; humanMinutes?: number }[];
  }>;
  independentChecks: readonly IndependentCheckResultV2[];
  reportSink: OriginReportSinkPort;
}

export interface OriginReportSinkPort {
  verifyBarrierReady(matterId: string, matterRevision: number, requiredSteps: readonly AcceptanceStepSpec[], now: number): Promise<{ ready: boolean; status: "all_terminal" | "timeout_partial" | "pending" }>;
  writeOriginReportOnce(report: SingleDeliveryReportV2): Promise<{ written: boolean; nativeMessageId: string; actualMessageCountForReportId: number }>;
  listOriginMessagesByReport(originSessionKey: string, reportId: string): Promise<readonly { nativeMessageId: string; reportId: string; sentAt: number }[]>;
}

export type DeliveryVerdict = "accepted" | "partial_accepted" | "rejected" | "blocked" | "unverified";

export type CostLedgerSummaryV2 = Readonly<{
  tokensByCategory: {
    execution: number;
    scheduler: number;
    verification: number;
    handoffBreakdown: number;
    reworkBreakdown: number;
  };
  totalKnownBudgetTokens1x: number;
  totalKnownBillingTokens8x: number | null;
  perParticipantUsage: ReadonlyArray<{ participantId: string; inputTokens: number | null; outputTokens: number | null; budget1xTokens: number | null }>;
  currencyTotals: ReadonlyArray<{ currency: string; amount: number }>;
  usageIncompleteParticipants: readonly string[];
  vendorUsageUncheckedTasks: readonly string[];
  unknownCurrencyParticipants: readonly string[];
  vendorReconcileMaxErrorPct: number | null;
  humanEffort: { normalApprovalsCount: number; unnecessaryRescuesCount: number; totalHumanMinutes: number | null };
}>;

export type SingleDeliveryReportV2 = Readonly<{
  reportId: string;
  originSessionKey: string;
  matterId: string;
  matterRevision: number;
  verdict: DeliveryVerdict;
  redLines: readonly PortableRedLineResult[];
  participantOutcomes: ReadonlyArray<{
    stepId: string;
    participantId: string;
    engine: SchedulerEngineId | "planner_unassigned";
    sessionId: string | null;
    status: "completed" | "failed" | "cancelled" | "unverified";
    artifacts: readonly string[];
    gaps: readonly string[];
  }>;
  blockingFindings: readonly IndependentCheckFindingV2[];
  costSummary: CostLedgerSummaryV2;
  originMessageText: string;
  reworkTicketFor04?: ReworkTicketV2;
  outcomeSignalFor09: Readonly<{
    verdict: DeliveryVerdict;
    redLinePass: boolean;
    vendorReconcilePass: boolean;
    suspectEarliestNode?: "01" | "02" | "03" | "04" | "05" | "06" | "07" | "08";
  }>;
}>;

// ========== Extended Legacy Status & Redacted Pre-Decision Evidence ==========
export const SUPPORTED_DISPATCH_STATUSES_V2 = [
  "dispatched",
  "queued",
  "target_unavailable",
  "delivery_uncertain",
  "budget_exceeded",
  "clarify",
  "cancelled",
  "approval_required",
] as const;

export type PortableDispatchStatusV2 = (typeof SUPPORTED_DISPATCH_STATUSES_V2)[number];

export type PreDecisionCandidateExclusionV2 = Readonly<{
  ref: SessionRef;
  stage: "auth_scope" | "pin_lock" | "availability" | "snapshot_matrix" | "budget" | "quota" | "tie_clarify" | "cost_switch";
  reasonCode: string;
  detail: string;
}>;

/** Sanitized pre-decision snapshot archived for offline attribution and evaluation (Node 09 consumer). */
export type PreDecisionSnapshotV2 = Readonly<{
  schemaVersion: "pre-decision-snapshot-v2";
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  taskId: string;
  decidedAt: number;
  snapshotDigest: string;
  authorizationRevision: number;
  policyVersion: string;
  decisionKind: DispatchDecisionKind;
  requestedTarget: DispatchDecisionPacketV2["requestedTarget"];
  algorithmPreferred: DispatchDecisionPacketV2["selectedTarget"];
  selectedTarget: DispatchDecisionPacketV2["selectedTarget"];
  candidates: readonly PortableCandidateSnapshot[];
  excludedCandidates: readonly PreDecisionCandidateExclusionV2[];
  quotaSnapshotSummary: ReadonlyArray<{
    computerId: string;
    engine: SchedulerEngineId;
    readStatus: PortableQuotaFreshnessStatus;
    pressureLevel: PortableQuotaPressureLevel;
    eligibleForAllocation: boolean;
    tightestRemainingPct: number | null;
  }>;
  costEstimate: DispatchDecisionPacketV2["costEstimate"];
  handoffMode: DispatchDecisionPacketV2["handoffMode"];
  handoffSourceRef?: SessionRef | null;
  clarification?: DispatchDecisionPacketV2["clarification"];
  refusal?: DispatchDecisionPacketV2["refusal"];
  redacted: true;
}>;

// ========== Pure Identity, Authorization, Quota, Transition & Redaction Helpers ==========
export function canonicalSessionRefKey(
  ref: Pick<SessionRef, "accountScope" | "computerId" | "engine" | "sessionId">,
): string {
  return `${ref.accountScope ?? ""}::${ref.computerId}::${ref.engine}::${ref.sessionId}`;
}

export function parseCanonicalSessionRefKey(key: string): SessionRef | null {
  if (typeof key !== "string" || !key) return null;
  const parts = key.split("::");
  if (parts.length !== 4) return null;
  const [rawScope, computerId, engine, sessionId] = parts;
  if (!computerId || !engine || !sessionId || !isSchedulerEngine(engine)) return null;
  return {
    accountScope: rawScope ? rawScope : null,
    computerId,
    engine,
    sessionId,
  };
}

export type ScopePathPlatform = "posix" | "win32";

export function inferWorkspacePlatform(workspaceDir: string): ScopePathPlatform {
  const trimmed = typeof workspaceDir === "string" ? workspaceDir.trim() : "";
  return /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed) ? "win32" : "posix";
}

/**
 * Shared path segment parser & normalizer for both portable step authorization and POSIX/Windows workspace execution.
 * On POSIX, raw backslashes (`\`) are rejected as ambiguous separators so `src\file.ts` can never bypass `src` limits
 * vs literal filenames. On Windows (`win32`), `/` and `\` are both parsed as separators.
 */
export function parseAuthorizedRelativeSegments(
  raw: unknown,
  opts: { platform?: ScopePathPlatform; allowInternalDotDot?: boolean } = {},
): string[] | null {
  if (typeof raw !== "string") return null;
  const rawStr = raw.trim();
  if (raw !== rawStr) return null;
  const win = opts.platform === "win32";
  if (
    !rawStr
    || rawStr.includes("\0")
    || (!win && rawStr.includes("\\"))
    || rawStr.startsWith("/")
    || (win && rawStr.startsWith("\\"))
    || /^[A-Za-z]:/.test(rawStr)
  ) {
    return null;
  }
  const splitRe = win ? /[\\/]+/ : /\/+/;
  const segments = rawStr.split(splitRe);
  const stack: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (!seg) {
      if (i === segments.length - 1) continue;
      return null;
    }
    if (seg !== seg.trim()) return null;
    if (seg === ".") continue;
    if (stack.length === 0 && /^[A-Za-z]:/.test(seg)) return null;
    if (seg === "..") {
      if (opts.allowInternalDotDot) {
        if (stack.length === 0) return null;
        stack.pop();
        continue;
      }
      return null;
    }
    stack.push(seg);
  }
  return stack;
}

export function normalizeScopePath(
  raw: string,
  opts: { platform?: ScopePathPlatform } = {},
): string | null {
  const segments = parseAuthorizedRelativeSegments(raw, { platform: opts.platform, allowInternalDotDot: false });
  if (!segments || segments.length === 0) return null;
  const normalized = segments.join("/");
  const reparsed = parseAuthorizedRelativeSegments(normalized, { platform: opts.platform, allowInternalDotDot: false });
  if (!reparsed || reparsed.length !== segments.length || reparsed.join("/") !== normalized) {
    return null;
  }
  return normalized;
}

export function isScopeSubset(
  requiredScope: readonly string[],
  allowedScope: readonly string[],
  opts: { platform?: ScopePathPlatform } = {},
): boolean {
  if (allowedScope.length === 0) return false;
  if (allowedScope.some(entry => entry.trim() === "(read-only)")) return false;
  const reqNormalized: string[] = [];
  for (const reqRaw of requiredScope) {
    const req = normalizeScopePath(reqRaw, opts);
    if (!req) return false;
    reqNormalized.push(req);
  }
  const allowedNormalized: string[] = [];
  let hasWildcard = false;
  for (const raw of allowedScope) {
    if (raw === "*") {
      hasWildcard = true;
      continue;
    }
    const norm = normalizeScopePath(raw, opts);
    if (norm) allowedNormalized.push(norm);
  }
  if (hasWildcard) return true;
  if (allowedNormalized.length === 0) return false;
  if (reqNormalized.length === 0) return true;
  for (const req of reqNormalized) {
    const matched = allowedNormalized.some(allowed => req === allowed || req.startsWith(`${allowed}/`));
    if (!matched) return false;
  }
  return true;
}

export type StepAuthorizationCheckResult =
  | Readonly<{ valid: true }>
  | Readonly<{
      valid: false;
      status: "contract_cancelled" | "approval_required" | "target_unavailable";
      cause: NonNullable<DispatchDecisionPacketV2["refusal"]>["cause"];
      detail: string;
    }>;

/** Unified 7-check step authorization verifier shared across 05 decision, 06 transport, and bridge gates. */
export function verifyStepAuthorizationGrant(
  contract: RoutingAuthorizedStepExecutionContractV2,
  hostAuth: HostAuthContext,
  now: number,
): StepAuthorizationCheckResult {
  if (!Number.isFinite(now)) {
    return {
      valid: false,
      status: "approval_required",
      cause: "authorization_revision_stale",
      detail: "invalid verification timestamp",
    };
  }
  if (contract.cancelledInRevision !== undefined && contract.cancelledInRevision >= contract.matterRevision) {
    return {
      valid: false,
      status: "contract_cancelled",
      cause: "cancelled",
      detail: `step cancelled at revision ${contract.cancelledInRevision}`,
    };
  }
  if (contract.expectedAuthorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return {
      valid: false,
      status: "approval_required",
      cause: "authorization_revision_stale",
      detail: `expected authorizationRevision ${contract.expectedAuthorizationRevision} differs from host ${hostAuth.currentAuthorizationRevision}`,
    };
  }
  if (contract.readOnly && contract.touchScope.length > 0) {
    return {
      valid: false,
      status: "approval_required",
      cause: "unauthorized_scope",
      detail: "readOnly step must not declare writable touchScope",
    };
  }
  const scopePlatform = inferWorkspacePlatform(contract.workspaceDir);
  for (const scopePath of contract.touchScope) {
    if (!normalizeScopePath(scopePath, { platform: scopePlatform })) {
      return {
        valid: false,
        status: "approval_required",
        cause: "unauthorized_scope",
        detail: "step touchScope contains invalid or out-of-workspace path",
      };
    }
  }
  const grant = contract.approvalGrant;
  if (!grant) {
    if (contract.requiresConfirmBeforeSideEffect) {
      return {
        valid: false,
        status: "approval_required",
        cause: "missing_approval_grant",
        detail: "step requires explicit user approval grant before side effect",
      };
    }
    return { valid: true };
  }
  if (grant.grantKind !== "step_execution") {
    return {
      valid: false,
      status: "approval_required",
      cause: "missing_approval_grant",
      detail: "invalid grantKind",
    };
  }
  if (grant.grantedBy !== "user") {
    return {
      valid: false,
      status: "approval_required",
      cause: "policy_auto_not_allowed",
      detail: "policy_auto grants cannot authorize controlled execution",
    };
  }
  if (!Number.isFinite(grant.grantedAt) || grant.grantedAt > now) {
    return {
      valid: false,
      status: "approval_required",
      cause: "authorization_revision_stale",
      detail: "approval grant grantedAt is invalid or in the future",
    };
  }
  if (grant.expiresAt !== null && (!Number.isFinite(grant.expiresAt) || grant.expiresAt <= grant.grantedAt || now >= grant.expiresAt)) {
    return {
      valid: false,
      status: "approval_required",
      cause: "authorization_revision_stale",
      detail: "approval grant is invalid or has expired",
    };
  }
  if (
    grant.matterId !== contract.matterId
    || grant.matterRevision !== contract.matterRevision
    || grant.operationId !== contract.operationId
  ) {
    return {
      valid: false,
      status: "approval_required",
      cause: "missing_approval_grant",
      detail: "approval grant does not match step matterId, matterRevision, or operationId",
    };
  }
  if (grant.accountScope !== hostAuth.accountScope) {
    return {
      valid: false,
      status: "target_unavailable",
      cause: "unauthorized_scope",
      detail: "approval grant accountScope differs from host accountScope",
    };
  }
  if (!contract.readOnly && !isScopeSubset(contract.touchScope, grant.allowedScope, { platform: scopePlatform })) {
    return {
      valid: false,
      status: "approval_required",
      cause: "unauthorized_scope",
      detail: "step touchScope exceeds approval grant allowedScope",
    };
  }
  if (grant.authorizationRevision !== contract.expectedAuthorizationRevision) {
    return {
      valid: false,
      status: "approval_required",
      cause: "authorization_revision_stale",
      detail: "approval grant authorizationRevision does not match step expectedAuthorizationRevision",
    };
  }
  return { valid: true };
}

export type ValidatedPersonalPriorResult =
  | Readonly<{ eligible: true; boosts: Readonly<Record<string, number>> }>
  | Readonly<{ eligible: false; reason: string; boosts: Readonly<Record<string, number>> }>;

/** Strict owner/consent/account/project/revocation/expiry guard for learned personal priors. */
export function validatePersonalPrior(
  prior: DispatchDecisionInputV2["personalPrior"],
  hostAuth: HostAuthContext,
  now: number,
): ValidatedPersonalPriorResult {
  const empty: Readonly<Record<string, number>> = {};
  if (!prior) return { eligible: false, reason: "absent", boosts: empty };
  if (hostAuth.learningConsentMode === "off") {
    return { eligible: false, reason: "consent_off", boosts: empty };
  }
  if (!hostAuth.userId.trim() || !prior.ownerUserId.trim() || prior.ownerUserId !== hostAuth.userId) {
    return { eligible: false, reason: "owner_mismatch", boosts: empty };
  }
  if (prior.consentMode !== hostAuth.learningConsentMode) {
    return { eligible: false, reason: "consent_mode_downgraded_or_mismatch", boosts: empty };
  }
  if (prior.accountScope !== hostAuth.accountScope) {
    return { eligible: false, reason: "account_scope_mismatch", boosts: empty };
  }
  if (!prior.projectKey || prior.projectKey !== hostAuth.projectKey) {
    return { eligible: false, reason: "project_key_mismatch", boosts: empty };
  }
  if (prior.learningRevocationVersion !== hostAuth.currentLearningRevocationVersion) {
    return { eligible: false, reason: "revocation_version_stale", boosts: empty };
  }
  if (!Number.isFinite(prior.expiresAt) || now >= prior.expiresAt) {
    return { eligible: false, reason: "expired", boosts: empty };
  }
  const cleanBoosts: Record<string, number> = {};
  const expectedPrefix = `${hostAuth.accountScope ?? ""}::`;
  for (const [key, val] of Object.entries(prior.sessionBoosts)) {
    if (!key.startsWith(expectedPrefix)) continue;
    const parsed = parseCanonicalSessionRefKey(key);
    if (!parsed || parsed.accountScope !== hostAuth.accountScope) continue;
    if (!hostAuth.authorizedComputerIds.includes(parsed.computerId)) continue;
    if (!hostAuth.authorizedEngines.includes(parsed.engine)) continue;
    if (typeof val === "number" && Number.isFinite(val)) cleanBoosts[key] = val;
  }
  return { eligible: true, boosts: cleanBoosts };
}

/** Verifies whether a raw bridge ack cryptographically/structurally matches the expected target and request identity. */
export function verifyBridgeDeliveryIdentity(input: {
  ack: RawBridgeDeliveryAck | null | undefined;
  expectedAccountScope: string | null;
  expectedOperationId: string;
  expectedDispatchId: string;
  expectedTarget: { computerId: string; engine: SchedulerEngineId; sessionId: string | null };
}): Readonly<{ verified: boolean; diffs: readonly string[] }> {
  const { ack, expectedAccountScope, expectedOperationId, expectedDispatchId, expectedTarget } = input;
  const diffs: string[] = [];
  if (!ack) {
    return { verified: false, diffs: ["missing_ack"] };
  }
  if (ack.transportStatus !== "acked") {
    diffs.push(`transportStatus:${ack.transportStatus}`);
  }
  if (ack.operationId !== expectedOperationId) {
    diffs.push("operationId");
  }
  if (ack.dispatchId !== expectedDispatchId) {
    diffs.push("dispatchId");
  }
  if (ack.nativeAccountScopePresent !== true || ack.nativeAccountScope !== expectedAccountScope) {
    diffs.push("accountScope");
  }
  if (
    typeof expectedTarget.computerId !== "string" || !expectedTarget.computerId.trim()
    || typeof ack.nativeComputerId !== "string" || !ack.nativeComputerId.trim()
    || ack.nativeComputerId !== expectedTarget.computerId
  ) {
    diffs.push("computerId");
  }
  if (ack.nativeEngine !== expectedTarget.engine) {
    diffs.push("engine");
  }
  if (expectedTarget.sessionId !== null) {
    if (ack.nativeSessionId !== expectedTarget.sessionId) {
      diffs.push("sessionId");
    }
  } else if (typeof ack.nativeSessionId !== "string" || !ack.nativeSessionId.trim()) {
    diffs.push("sessionId");
  }
  return { verified: diffs.length === 0, diffs };
}

export type EvaluatedScopedQuota = Readonly<{
  engine: SchedulerEngineId;
  computerId: string;
  accountScope: string | null;
  hasAnyEntries: boolean;
  eligibleEntries: readonly ScopedQuotaView[];
  ignoredDisplayOnlyCount: number;
  readStatus: PortableQuotaFreshnessStatus;
  pressureLevel: PortableQuotaPressureLevel;
  tightestRemainingPct: number | null;
  isPressured: boolean;
  blocksDispatch: boolean;
  allowsAutoSwitch: boolean;
  refusalCause: "quota_exhausted" | null;
}>;

const PRESSURE_SEVERITY: Record<PortableQuotaPressureLevel, number> = {
  unknown: 0,
  ok: 1,
  warning: 2,
  tight: 3,
  limited: 4,
  exhausted: 5,
};

/**
 * Evaluates quotas for one (engine, computerId, accountScope) strictly excluding ineligible/displayOnly rows.
 * Merge rule across multiple eligible readings in the same scope:
 * - displayOnly / foreign rows are stripped first; having only displayOnly rows behaves identically to having no quota entries.
 * - Unknown / unsupported rows never waive exhaustion and disallow automatic cost switching.
 * - Fresh exhaustion blocks dispatch unconditionally; stale exhaustion blocks unless a fresh trusted non-exhausted reading supersedes it.
 */
export function evaluateScopedQuotaView(
  quotas: readonly ScopedQuotaView[],
  engine: SchedulerEngineId,
  computerId: string,
  accountScope: string | null,
  pressureThresholdPercent = 90,
): EvaluatedScopedQuota {
  const scoped = quotas.filter(
    q => q.engine === engine && q.computerId === computerId && q.accountScope === accountScope,
  );
  const eligible = scoped.filter(q => q.eligibleForAllocation === true);
  const ignoredDisplayOnlyCount = scoped.length - eligible.length;
  if (eligible.length === 0) {
    return {
      engine,
      computerId,
      accountScope,
      hasAnyEntries: false,
      eligibleEntries: [],
      ignoredDisplayOnlyCount,
      readStatus: "unknown",
      pressureLevel: "unknown",
      tightestRemainingPct: null,
      isPressured: false,
      blocksDispatch: false,
      allowsAutoSwitch: false,
      refusalCause: null,
    };
  }

  let worstPressure: PortableQuotaPressureLevel = "unknown";
  let tightestPct: number | null = null;
  let allFresh = true;
  let anyFreshExhausted = false;
  let anyStaleExhausted = false;
  let anyFreshTrustedNonExhausted = false;
  let freshWorstPressure: PortableQuotaPressureLevel = "unknown";
  let freshTightestPct: number | null = null;

  for (const q of eligible) {
    if (q.readStatus !== "fresh") allFresh = false;
    if (q.readStatus === "unsupported" || q.readStatus === "unknown") continue;

    if (PRESSURE_SEVERITY[q.pressureLevel] > PRESSURE_SEVERITY[worstPressure]) {
      worstPressure = q.pressureLevel;
    }
    const rawPct = q.tightestRemainingPct ?? q.lastValidRemainingPct ?? null;
    const pct = rawPct !== null && Number.isFinite(rawPct) ? rawPct : null;
    if (pct !== null) {
      tightestPct = tightestPct === null ? pct : Math.min(tightestPct, pct);
    }

    const isExhausted = q.pressureLevel === "exhausted" || (pct !== null && pct <= 0);
    if (q.readStatus === "fresh") {
      if (PRESSURE_SEVERITY[q.pressureLevel] > PRESSURE_SEVERITY[freshWorstPressure]) {
        freshWorstPressure = q.pressureLevel;
      }
      if (pct !== null) {
        freshTightestPct = freshTightestPct === null ? pct : Math.min(freshTightestPct, pct);
      }
      if (isExhausted) {
        anyFreshExhausted = true;
      } else if (pct !== null || q.pressureLevel !== "unknown") {
        anyFreshTrustedNonExhausted = true;
      }
    } else if (q.readStatus === "stale" && isExhausted) {
      anyStaleExhausted = true;
    }
  }

  const representativeStatus: PortableQuotaFreshnessStatus = eligible.some(q => q.readStatus === "fresh")
    ? "fresh"
    : eligible.some(q => q.readStatus === "stale")
      ? "stale"
      : eligible.every(q => q.readStatus === "unsupported")
        ? "unsupported"
        : "unknown";

  const freshSupersedesStale = !anyFreshExhausted && anyFreshTrustedNonExhausted;
  const effectivePressure = freshSupersedesStale ? freshWorstPressure : worstPressure;
  const effectiveTightestPct = freshSupersedesStale ? freshTightestPct : tightestPct;
  const blocksDispatch = anyFreshExhausted || (anyStaleExhausted && !anyFreshTrustedNonExhausted);

  const remainingCutoffPct = Math.max(0, 100 - pressureThresholdPercent);
  const isPressured =
    blocksDispatch
    || effectivePressure === "tight"
    || effectivePressure === "limited"
    || effectivePressure === "exhausted"
    || (effectiveTightestPct !== null && effectiveTightestPct <= remainingCutoffPct);

  const allowsAutoSwitch =
    allFresh
    && representativeStatus === "fresh"
    && anyFreshTrustedNonExhausted
    && !blocksDispatch;

  const isTrustedStatus = representativeStatus === "fresh" || representativeStatus === "stale";
  return {
    engine,
    computerId,
    accountScope,
    hasAnyEntries: true,
    eligibleEntries: eligible,
    ignoredDisplayOnlyCount,
    readStatus: representativeStatus,
    pressureLevel: isTrustedStatus ? effectivePressure : "unknown",
    tightestRemainingPct: isTrustedStatus ? effectiveTightestPct : null,
    isPressured: isTrustedStatus ? isPressured : false,
    blocksDispatch: isTrustedStatus ? blocksDispatch : false,
    allowsAutoSwitch,
    refusalCause: isTrustedStatus && blocksDispatch ? "quota_exhausted" : null,
  };
}

export type DispatchTransitionResolution = Readonly<{
  receiptStatus: "clarify" | DeliveryReceiptV2["status"] | "budget_exceeded";
  legacyStatus: PortableDispatchStatusV2;
  queueOwner: DeliveryReceiptV2["queueOwner"];
  reservationAction: "none" | "reserve_and_admit" | "keep_reserved" | "release" | "re_reserve_on_dequeue";
  maxPhysicalSends: 0 | 1;
  requiresQueueTicket: boolean;
  recheckBeforeRetry: boolean;
}>;

export type BridgeIdentityExpectation = Readonly<{
  accountScope: string | null;
  operationId: string;
  dispatchId: string;
  target: { computerId: string; engine: SchedulerEngineId; sessionId: string | null };
}>;

function verifyBridgeAckIdentityForTransition(
  ack: Pick<RawBridgeDeliveryAck, "transportStatus"> & Partial<RawBridgeDeliveryAck>,
  expected: BridgeIdentityExpectation,
): boolean {
  if (ack.transportStatus === "acked") {
    return verifyBridgeDeliveryIdentity({
      ack: ack as RawBridgeDeliveryAck,
      expectedAccountScope: expected.accountScope,
      expectedOperationId: expected.operationId,
      expectedDispatchId: expected.dispatchId,
      expectedTarget: expected.target,
    }).verified;
  }
  if (typeof ack.operationId !== "string" || !ack.operationId.trim() || ack.operationId !== expected.operationId) {
    return false;
  }
  if (typeof ack.dispatchId !== "string" || !ack.dispatchId.trim() || ack.dispatchId !== expected.dispatchId) {
    return false;
  }
  if (ack.nativeAccountScopePresent !== undefined || ack.nativeAccountScope !== undefined) {
    if (ack.nativeAccountScopePresent !== true || ack.nativeAccountScope !== expected.accountScope) return false;
  }
  if (ack.nativeComputerId !== undefined) {
    if (typeof ack.nativeComputerId !== "string" || !ack.nativeComputerId.trim() || ack.nativeComputerId !== expected.target.computerId) {
      return false;
    }
  }
  if (ack.nativeEngine !== undefined && ack.nativeEngine !== expected.target.engine) {
    return false;
  }
  if (expected.target.sessionId !== null && ack.nativeSessionId !== undefined && ack.nativeSessionId !== expected.target.sessionId) {
    return false;
  }
  return true;
}

/** Authoritative state transition mapper aligning 05 decision kinds and all 9 bridge ack statuses. */
export function resolveDispatchStateTransition(input: {
  decisionKind: DispatchDecisionKind;
  refusalStatus?: NonNullable<DispatchDecisionPacketV2["refusal"]>["status"];
  ack?: (Pick<RawBridgeDeliveryAck, "transportStatus" | "queueTicket" | "lateDeliveredAfterCancel"> & Partial<RawBridgeDeliveryAck>) | null;
  identityVerified?: boolean;
  expectedIdentity?: BridgeIdentityExpectation;
  allowQueueOnBusy?: boolean;
  requiresApproval?: boolean;
}): DispatchTransitionResolution {
  if (input.decisionKind === "clarify") {
    return {
      receiptStatus: "clarify",
      legacyStatus: "clarify",
      queueOwner: "none",
      reservationAction: "none",
      maxPhysicalSends: 0,
      requiresQueueTicket: false,
      recheckBeforeRetry: false,
    };
  }
  if (input.decisionKind === "refuse") {
    const status = input.refusalStatus ?? "target_unavailable";
    const legacyStatus: PortableDispatchStatusV2 =
      status === "contract_cancelled"
        ? "cancelled"
        : status === "approval_required"
          ? "approval_required"
          : status === "budget_exceeded"
            ? "budget_exceeded"
            : "target_unavailable";
    return {
      receiptStatus:
        status === "contract_cancelled"
          ? "cancelled"
          : status === "budget_exceeded"
            ? "budget_exceeded"
            : "target_unavailable",
      legacyStatus,
      queueOwner: "none",
      reservationAction: "none",
      maxPhysicalSends: 0,
      requiresQueueTicket: false,
      recheckBeforeRetry: false,
    };
  }
  if (input.decisionKind === "enqueue" && !input.ack) {
    return {
      receiptStatus: "queued",
      legacyStatus: "queued",
      queueOwner: "local_session_queue",
      reservationAction: "re_reserve_on_dequeue",
      maxPhysicalSends: 0,
      requiresQueueTicket: true,
      recheckBeforeRetry: false,
    };
  }

  const uncertain = (maxPhysicalSends: 0 | 1): DispatchTransitionResolution => ({
    receiptStatus: "delivery_uncertain",
    legacyStatus: "delivery_uncertain",
    queueOwner: "none",
    reservationAction: "keep_reserved",
    maxPhysicalSends,
    requiresQueueTicket: false,
    recheckBeforeRetry: true,
  });

  const ts = input.ack?.transportStatus;
  if (!ts || ts === "uncertain") {
    return uncertain(input.decisionKind === "enqueue" && ts === "uncertain" ? 0 : 1);
  }
  if (input.expectedIdentity && input.ack) {
    const okIdentity = verifyBridgeAckIdentityForTransition(input.ack, input.expectedIdentity) && input.identityVerified !== false;
    if (!okIdentity) {
      return uncertain(ts === "acked" || input.decisionKind !== "enqueue" ? 1 : 0);
    }
  } else if (input.identityVerified === false) {
    return uncertain(ts === "acked" ? 1 : 0);
  }
  if (ts === "acked") {
    const ok = input.expectedIdentity ? true : input.identityVerified === true;
    return {
      receiptStatus: ok ? "confirmed" : "delivery_uncertain",
      legacyStatus: ok ? "dispatched" : "delivery_uncertain",
      queueOwner: "none",
      reservationAction: ok ? "reserve_and_admit" : "keep_reserved",
      maxPhysicalSends: 1,
      requiresQueueTicket: false,
      recheckBeforeRetry: !ok,
    };
  }
  if (ts === "busy") {
    const enqueue = input.decisionKind === "enqueue"
      ? !input.requiresApproval
      : Boolean(input.allowQueueOnBusy && !input.requiresApproval);
    return {
      receiptStatus: enqueue ? "queued" : "target_unavailable",
      legacyStatus: enqueue ? "queued" : "target_unavailable",
      queueOwner: enqueue ? "local_session_queue" : "none",
      reservationAction: enqueue ? "re_reserve_on_dequeue" : "release",
      maxPhysicalSends: 0,
      requiresQueueTicket: enqueue,
      recheckBeforeRetry: false,
    };
  }
  if (ts === "queued") {
    const validTicket = typeof input.ack?.queueTicket === "string" && input.ack.queueTicket.trim().length > 0;
    return {
      receiptStatus: validTicket ? "queued" : "delivery_uncertain",
      legacyStatus: validTicket ? "queued" : "delivery_uncertain",
      queueOwner: validTicket ? "bridge_native_queue" : "none",
      reservationAction: validTicket ? "re_reserve_on_dequeue" : "keep_reserved",
      maxPhysicalSends: 0,
      requiresQueueTicket: validTicket,
      recheckBeforeRetry: !validTicket,
    };
  }
  if (ts === "waiting_user" || ts === "lease_conflict" || ts === "target_unavailable") {
    return {
      receiptStatus: "target_unavailable",
      legacyStatus: "target_unavailable",
      queueOwner: "none",
      reservationAction: "release",
      maxPhysicalSends: 0,
      requiresQueueTicket: false,
      recheckBeforeRetry: false,
    };
  }
  if (ts === "revoked" || ts === "cancelled") {
    return {
      receiptStatus: "cancelled",
      legacyStatus: "cancelled",
      queueOwner: "none",
      reservationAction: "release",
      maxPhysicalSends: 0,
      requiresQueueTicket: false,
      recheckBeforeRetry: false,
    };
  }
  return {
    receiptStatus: "delivery_uncertain",
    legacyStatus: "delivery_uncertain",
    queueOwner: "none",
    reservationAction: "keep_reserved",
    maxPhysicalSends: input.decisionKind === "enqueue" ? 0 : 1,
    requiresQueueTicket: false,
    recheckBeforeRetry: true,
  };
}

export function computeRawUsageMetrics(
  raw: PortableRawUsageBreakdown,
  engine: SchedulerEngineId | "deterministic_rule",
): Readonly<{
  totalInputTokens: number;
  effectiveOutputTokens: number;
  budget1xTokens: number;
  billing8xTokens: number | null;
}> {
  const uncached = Math.max(0, Math.round(raw.uncachedInput));
  const cached = Math.max(0, Math.round(raw.cacheRead));
  const cacheWrite = Math.max(0, Math.round(raw.cacheWrite));
  const reasoning = Math.max(0, Math.round(raw.reasoning ?? 0));
  const baseOut = Math.max(0, Math.round(raw.output));
  const effectiveOutput = raw.reasoningIncludedInOutput ? baseOut : baseOut + reasoning;
  const totalInput = uncached + cached + cacheWrite;
  const budget1x = Math.round(uncached + 0.1 * cached + cacheWrite + effectiveOutput);
  const billing8x = engine === "codex" ? Math.round(uncached + 0.1 * cached + cacheWrite + 8 * effectiveOutput) : null;
  return {
    totalInputTokens: totalInput,
    effectiveOutputTokens: effectiveOutput,
    budget1xTokens: budget1x,
    billing8xTokens: billing8x,
  };
}

export function formatProvenanceBannerV2(input: {
  dispatchId: string;
  matterId: string;
  matterRevision: number;
  operationId: string;
  label?: string;
}): string {
  const label = (input.label && input.label.trim()) || DEFAULT_PROVENANCE_LABEL;
  return `[${label}｜id=${input.dispatchId}｜matter=${input.matterId}@r${input.matterRevision}｜op=${input.operationId}]`;
}

function isRoutingBannerLine(rawLine: string): boolean {
  const s = rawLine.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return false;
  const inner = s.slice(1, -1);
  if (inner.includes("\n") || inner.includes("\r")) return false;
  const lower = inner.toLowerCase();
  if (lower.startsWith("dispatched by next")) {
    const rest = inner.slice("dispatched by next".length).trimStart();
    if (rest.startsWith("|")) {
      return rest.slice(1).trimStart().toLowerCase().startsWith("id=");
    }
  }
  const parts = inner.split("｜");
  if (parts.length < 2) return false;
  const head = parts[0]!.trim();
  if (!head || head.includes("|")) return false;
  if (head.toLowerCase().startsWith("next 派来")
    && parts.slice(1).every(seg => !seg.includes("|"))
    && parts.slice(1).some(seg => seg.trimStart().toLowerCase().startsWith("id="))) {
    return true;
  }
  let idIdx = -1;
  for (let idx = 1; idx < parts.length; idx++) {
    const seg = parts[idx]!;
    if (seg.includes("|")) return false;
    const segLower = seg.trimStart().toLowerCase();
    if (idIdx < 0) {
      if (segLower.startsWith("id=")) idIdx = idx;
    } else if (segLower.startsWith("matter=")) {
      return true;
    }
  }
  return false;
}

function stripRoutingBanners(raw: string): string {
  const lines = raw.split(/\r?\n/);
  let idx = 0;
  let strippedAny = false;
  while (idx < lines.length) {
    const line = lines[idx] ?? "";
    if (isRoutingBannerLine(line)) {
      idx += 1;
      strippedAny = true;
      continue;
    }
    if (line.trim() === "") {
      let lookahead = idx + 1;
      while (lookahead < lines.length && (lines[lookahead] ?? "").trim() === "") {
        lookahead += 1;
      }
      if (lookahead < lines.length && isRoutingBannerLine(lines[lookahead] ?? "")) {
        idx = lookahead;
        continue;
      }
      if (strippedAny) {
        idx = lookahead;
        break;
      }
    }
    break;
  }
  return lines.slice(idx).join("\n").trim();
}

const ENV_PLACEHOLDER_SAFE_VALUE_RE =
  /^(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|process\.env\.[A-Za-z0-9_]+|<[A-Z0-9_-]+>)$/i;

const ENV_UNQUOTED_SAFE_VALUE_RE =
  /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|process\.env\.[A-Za-z0-9_]+|<[A-Z0-9_-]+>|true|false|null|undefined|none|required|optional|missing)$/i;

type PortableSecretRule = Readonly<{
  kind: PortableHandoffSecretKind;
  placeholder: string;
  reason: string;
  apply: (input: string) => { text: string; count: number };
}>;

const PORTABLE_SECRET_RULES: readonly PortableSecretRule[] = [
  {
    kind: "pem_private_key",
    placeholder: "[REDACTED:pem_private_key]",
    reason: "Suspected PEM private key material redacted",
    apply(input) {
      const tokenRe = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE [K]EY-----|-----END [A-Z0-9 ]{0,40}PRIVATE [K]EY-----/g;
      let out = "";
      let cursor = 0;
      let openStart = -1;
      let count = 0;
      for (const m of input.matchAll(tokenRe)) {
        const idx = m.index ?? 0;
        const text = m[0]!;
        const isBegin = text.startsWith("-----BEGIN ");
        if (isBegin) {
          if (openStart >= 0) {
            out += input.slice(cursor, openStart) + "[REDACTED:pem_private_key]" + (input[idx - 1] === "\n" ? "\n" : "");
            cursor = idx;
            count += 1;
          }
          openStart = idx;
        } else if (openStart >= 0) {
          out += input.slice(cursor, openStart) + "[REDACTED:pem_private_key]";
          cursor = idx + text.length;
          openStart = -1;
          count += 1;
        }
      }
      if (openStart >= 0) {
        out += input.slice(cursor, openStart) + "[REDACTED:pem_private_key]";
        cursor = input.length;
        count += 1;
      }
      if (count === 0) return { text: input, count: 0 };
      return { text: out + input.slice(cursor), count };
    },
  },
  {
    kind: "bearer_token",
    placeholder: "[REDACTED:bearer_token]",
    reason: "Suspected HTTP Authorization credential redacted",
    apply(input) {
      let count = 0;
      const KNOWN_AUTH_SCHEME_RE =
        /^(Bearer|Basic|Digest|Token|ApiKey|API-Key|HOBA|Mutual|Negotiate|NTLM|OAuth|VAPID|AWS4-HMAC-SHA256)([ \t]+)(.+)$/i;
      const maskHeaderCred = (raw: string): string | null => {
        const trimmed = raw.trim();
        if (!trimmed || /^\[REDACTED:[a-z0-9_]+\]$/i.test(trimmed)) return null;
        const m = KNOWN_AUTH_SCHEME_RE.exec(trimmed);
        if (m) {
          const cred = m[3]!.trim();
          if (!cred || /^\[REDACTED:[a-z0-9_]+\]$/i.test(cred)) return null;
          return `${m[1]!}${m[2]!}[REDACTED:bearer_token]`;
        }
        return "[REDACTED:bearer_token]";
      };
      const hdrRe = /(^|[^A-Za-z0-9_-])((?:Proxy-)?Authorization)((['"])[ \t\r\n]*:[ \t\r\n]*|[ \t]*:[ \t]*)/gi;
      let hdrOut = "";
      let hdrCursor = 0;
      const maskQuotedSlice = (openQPos: number): { end: number; updated: string; didMask: boolean } => {
        const valQ = input[openQPos]!;
        let p = openQPos + 1;
        while (p < input.length) {
          const ch = input[p]!;
          if (ch === "\\" && p + 1 < input.length) { p += 2; continue; }
          if (ch === "\r" || ch === "\n" || ch === valQ) break;
          p++;
        }
        const rawInner = input.slice(openQPos + 1, p);
        const masked = maskHeaderCred(rawInner);
        const end = p < input.length && input[p] === valQ ? p + 1 : p;
        if (!masked) return { end, updated: input.slice(openQPos, end), didMask: false };
        return { end, updated: valQ + masked + (p < input.length && input[p] === valQ ? valQ : ""), didMask: true };
      };
      const maskHeaderArray = (openBrPos: number): { end: number; updated: string; maskedCount: number } => {
        let p = openBrPos + 1;
        let arrOut = "[";
        let arrCursor = openBrPos + 1;
        let maskedCount = 0;
        while (p < input.length) {
          const ch = input[p]!;
          if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === ",") { p++; continue; }
          if (ch === "]") { p++; break; }
          if (ch === '"' || ch === "'") {
            const qRes = maskQuotedSlice(p);
            if (qRes.didMask) {
              arrOut += input.slice(arrCursor, p) + qRes.updated;
              arrCursor = qRes.end;
              maskedCount += 1;
            }
            p = qRes.end;
            continue;
          }
          const itemStart = p;
          while (p < input.length && input[p] !== "," && input[p] !== "]" && input[p] !== "\r" && input[p] !== "\n") p++;
          const masked = maskHeaderCred(input.slice(itemStart, p));
          if (masked) {
            arrOut += input.slice(arrCursor, itemStart) + masked;
            arrCursor = p;
            maskedCount += 1;
          }
        }
        arrOut += input.slice(arrCursor, p);
        return { end: p, updated: arrOut, maskedCount };
      };
      let m: RegExpExecArray | null;
      while ((m = hdrRe.exec(input)) !== null) {
        const matchStart = m.index;
        const lead = m[1]!;
        const headerStart = matchStart + lead.length;
        const colonPrefixEnd = matchStart + m[0]!.length;
        const keyQuoted = m[4];
        if (matchStart < hdrCursor) continue;
        const outerWrapQ = !keyQuoted && (lead === '"' || lead === "'") ? lead : null;
        if (keyQuoted && headerStart > 0 && input[headerStart - 1] !== keyQuoted) continue;
        let valStart = colonPrefixEnd;
        if (!keyQuoted && !outerWrapQ) {
          let nlPeek = colonPrefixEnd;
          while (nlPeek < input.length && (input[nlPeek] === " " || input[nlPeek] === "\t" || input[nlPeek] === "\r" || input[nlPeek] === "\n")) {
            nlPeek++;
          }
          if (nlPeek > colonPrefixEnd && (input[nlPeek] === '"' || input[nlPeek] === "'" || input[nlPeek] === "[")) {
            valStart = nlPeek;
          }
        }
        const valChar = input[valStart];
        if (valChar === "[") {
          const arrRes = maskHeaderArray(valStart);
          if (arrRes.maskedCount > 0) {
            hdrOut += input.slice(hdrCursor, valStart) + arrRes.updated;
            hdrCursor = arrRes.end;
            count += arrRes.maskedCount;
          }
          hdrRe.lastIndex = Math.max(hdrRe.lastIndex, arrRes.end);
          continue;
        }
        if (!outerWrapQ && (valChar === '"' || valChar === "'")) {
          const qRes = maskQuotedSlice(valStart);
          if (qRes.didMask) {
            hdrOut += input.slice(hdrCursor, valStart) + qRes.updated;
            hdrCursor = qRes.end;
            count += 1;
          }
          hdrRe.lastIndex = Math.max(hdrRe.lastIndex, qRes.end);
          continue;
        }
        let valEnd = colonPrefixEnd;
        if (keyQuoted) {
          let p = colonPrefixEnd;
          while (p < input.length && input[p] !== "\r" && input[p] !== "\n" && input[p] !== "," && input[p] !== "}" && input[p] !== "]") p++;
          valEnd = p;
        } else if (outerWrapQ) {
          let p = colonPrefixEnd;
          while (p < input.length) {
            const ch = input[p]!;
            if (ch === "\\" && p + 1 < input.length) { p += 2; continue; }
            if (ch === "\r" || ch === "\n" || ch === outerWrapQ) break;
            p++;
          }
          valEnd = p;
        } else {
          let p = colonPrefixEnd;
          while (p < input.length && input[p] !== "\r" && input[p] !== "\n") p++;
          valEnd = p;
        }
        const masked = maskHeaderCred(input.slice(colonPrefixEnd, valEnd));
        if (!masked) continue;
        hdrOut += input.slice(hdrCursor, colonPrefixEnd) + masked;
        hdrCursor = valEnd;
        count += 1;
        hdrRe.lastIndex = Math.max(hdrRe.lastIndex, valEnd);
      }
      const afterHeaders = hdrCursor === 0 ? input : hdrOut + input.slice(hdrCursor);
      const re = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{8,})/gi;
      const next = afterHeaders.replace(re, (full, scheme: string, space: string, token: string) => {
        if (token.startsWith("[REDACTED:")) return full;
        count += 1;
        return `${scheme}${space}[REDACTED:bearer_token]`;
      });
      return { text: next, count };
    },
  },
  {
    kind: "api_secret_key",
    placeholder: "[REDACTED:api_secret_key]",
    reason: "Suspected API secret key prefix redacted",
    apply(input) {
      let count = 0;
      const re = /\b(?:sk-(?:proj-|ant-(?:api\d{2}-)?|live-|test-|svcacct-)?|sk_(?:live|test)_)[A-Za-z0-9_-]{12,}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:api_secret_key]"; });
      return { text: next, count };
    },
  },
  {
    kind: "github_token",
    placeholder: "[REDACTED:github_token]",
    reason: "Suspected GitHub token redacted",
    apply(input) {
      let count = 0;
      const re = /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:github_token]"; });
      return { text: next, count };
    },
  },
  {
    kind: "aws_access_key",
    placeholder: "[REDACTED:aws_access_key]",
    reason: "Suspected AWS access key ID redacted",
    apply(input) {
      let count = 0;
      const re = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:aws_access_key]"; });
      return { text: next, count };
    },
  },
  {
    kind: "slack_token",
    placeholder: "[REDACTED:slack_token]",
    reason: "Suspected Slack token redacted",
    apply(input) {
      let count = 0;
      const re = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:slack_token]"; });
      return { text: next, count };
    },
  },
  {
    kind: "google_api_key",
    placeholder: "[REDACTED:google_api_key]",
    reason: "Suspected Google API key redacted",
    apply(input) {
      let count = 0;
      const re = /\bAIza[0-9A-Za-z_-]{35}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:google_api_key]"; });
      return { text: next, count };
    },
  },
  {
    kind: "jwt_token",
    placeholder: "[REDACTED:jwt_token]",
    reason: "Suspected JWT credential redacted",
    apply(input) {
      let count = 0;
      const re = /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:jwt_token]"; });
      return { text: next, count };
    },
  },
  {
    kind: "proxy_key",
    placeholder: "[REDACTED:proxy_key]",
    reason: "Suspected proxy key redacted",
    apply(input) {
      let count = 0;
      const re = /\bpxk_[A-Za-z0-9_-]{12,}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:proxy_key]"; });
      return { text: next, count };
    },
  },
  {
    kind: "webhook_secret",
    placeholder: "[REDACTED:webhook_secret]",
    reason: "Suspected webhook secret redacted",
    apply(input) {
      let count = 0;
      const re = /\bwhsec_[A-Za-z0-9_-]{10,}\b/g;
      const next = input.replace(re, () => { count += 1; return "[REDACTED:webhook_secret]"; });
      return { text: next, count };
    },
  },
  {
    kind: "url_credential",
    placeholder: "[REDACTED:url_credential]",
    reason: "Suspected credential in URL redacted",
    apply(input) {
      let count = 0;
      const re = /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]{0,64}:)([^@\s/]{1,256})(@)/gi;
      const next = input.replace(re, (full, prefix: string, secret: string, at: string) => {
        if (secret.startsWith("[REDACTED:")) return full;
        count += 1;
        return `${prefix}[REDACTED:url_credential]${at}`;
      });
      return { text: next, count };
    },
  },
  {
    kind: "env_secret",
    placeholder: "[REDACTED:env_secret]",
    reason: "Suspected secret assignment or header value redacted",
    apply(input) {
      const REDACTED_EXACT_RE = /^\[REDACTED:[a-z0-9_]+\]$/i;
      const isSensitiveKey = (raw: string): boolean => {
        if (!raw || raw.length > 128) return false;
        const snake = raw
          .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
          .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2");
        const norm = snake.toUpperCase().replace(/-/g, "_");
        const parts = norm.split("_").filter(Boolean);
        if (parts.length === 0) return false;
        if (parts.some(p => p === "SECRET" || p === "SECRETS" || p === "PASSWORD" || p === "PASSWD" || p === "PASSPHRASE")) {
          return true;
        }
        const last = parts[parts.length - 1]!;
        if (last === "TOKEN") return true;
        if (parts.length >= 2 && parts[parts.length - 2] === "TOKEN" && ["DEV", "PROD", "STAGING", "TEST", "VAL", "VALUE"].includes(last)) {
          return true;
        }
        const suffixes = [
          "API_KEY",
          "AUTH_KEY",
          "PRIVATE_KEY",
          "SIGNING_KEY",
          "ACCESS_KEY",
          "SECRET_KEY",
          "ENCRYPTION_KEY",
          "ENCRYPTION_KEY_PREVIOUS",
          "SERVICE_ROLE_KEY",
          "MASTER_KEY",
          "SESSION_KEY",
          "CLIENT_KEY",
          "HMAC_KEY",
          "WEBHOOK_KEY",
        ];
        return suffixes.some(sfx => norm === sfx || norm.endsWith(`_${sfx}`));
      };

      let out = "";
      let cursor = 0;
      let count = 0;
      const n = input.length;

      const isIdent = (ch: string): boolean =>
        (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "-";
      const isHorizontalSpace = (ch: string): boolean => ch === " " || ch === "\t";
      const isLineBreak = (ch: string): boolean => ch === "\r" || ch === "\n";
      const startsWithEnvAssignment = (pos: number): boolean => {
        if (pos >= n) return false;
        if (!((input[pos]! >= "a" && input[pos]! <= "z") || (input[pos]! >= "A" && input[pos]! <= "Z") || input[pos] === "_")) {
          return false;
        }
        let kEnd = pos;
        while (kEnd < n && kEnd - pos <= 128 && isIdent(input[kEnd]!)) kEnd++;
        while (kEnd < n && isHorizontalSpace(input[kEnd]!)) kEnd++;
        if (kEnd >= n || input[kEnd] !== "=" || input[kEnd + 1] === "=") return false;
        const afterEq = input[kEnd + 1];
        return afterEq !== undefined && !isLineBreak(afterEq) && !isHorizontalSpace(afterEq);
      };
      const matchYamlPropLen = (pos: number): number => {
        if (pos >= n) return 0;
        const ch = input[pos]!;
        if (ch === "!") {
          const rest = input.slice(pos, Math.min(n, pos + 256));
          const m = /^!(?:![A-Za-z0-9_.-]+|<[^>\r\n]+>|[A-Za-z_][A-Za-z0-9_.:/-]*)(?=[ \t\r\n,\]}#]|$)/.exec(rest);
          return m ? m[0].length : 0;
        }
        if (ch === "&") {
          const rest = input.slice(pos, Math.min(n, pos + 256));
          const m = /^&(?!\s)[^ \t\r\n,[\]{}#]+(?=[ \t\r\n,\]}#]|$)/.exec(rest);
          return m ? m[0].length : 0;
        }
        return 0;
      };
      const skipCommentAndBlanks = (pos: number): number => {
        let p = pos;
        while (p < n) {
          while (p < n && (isHorizontalSpace(input[p]!) || isLineBreak(input[p]!))) p++;
          if (p < n && input[p] === "#") {
            while (p < n && !isLineBreak(input[p]!)) p++;
            continue;
          }
          break;
        }
        return p;
      };
      const looksLikeYamlEntryStart = (pos: number): boolean => {
        if (pos >= n) return false;
        let lineEnd = pos;
        while (lineEnd < n && !isLineBreak(input[lineEnd]!)) lineEnd++;
        const line = input.slice(pos, Math.min(lineEnd, pos + 512));
        if (/^(?:[-?](?:[ \t]|$))/.test(line)) return true;
        const trimmed = line.trimStart();
        if (!trimmed || trimmed[0] === "#" || trimmed[0] === "[" || trimmed[0] === "{") return false;
        if (trimmed[0] === '"' || trimmed[0] === "'") {
          const q = trimmed[0];
          let k = 1;
          while (k < trimmed.length) {
            if (q === '"' && trimmed[k] === "\\") { k += 2; continue; }
            if (q === "'" && trimmed[k] === "'" && trimmed[k + 1] === "'") { k += 2; continue; }
            if (trimmed[k] === q) {
              k++;
              while (k < trimmed.length && isHorizontalSpace(trimmed[k]!)) k++;
              return trimmed[k] === ":" && (k + 1 >= trimmed.length || isHorizontalSpace(trimmed[k + 1]!));
            }
            k++;
          }
          return false;
        }
        if (trimmed[0] === "&" || trimmed[0] === "!") {
          const trimOffset = line.length - trimmed.length;
          let afterProp = trimOffset;
          while (pos + afterProp < lineEnd) {
            const pl = matchYamlPropLen(pos + afterProp);
            if (pl <= 0) break;
            afterProp += pl;
            while (pos + afterProp < lineEnd && isHorizontalSpace(input[pos + afterProp]!)) afterProp++;
          }
          if (afterProp > trimOffset && pos + afterProp < lineEnd) {
            return looksLikeYamlEntryStart(pos + afterProp);
          }
        }
        for (let k = 0; k < trimmed.length; k++) {
          const ch = trimmed[k]!;
          if (ch === "#" && k > 0 && isHorizontalSpace(trimmed[k - 1]!)) return false;
          if (ch === ":" && (k + 1 >= trimmed.length || isHorizontalSpace(trimmed[k + 1]!))) {
            return k > 0;
          }
        }
        return false;
      };
      const isBlankLineBreakAt = (pos: number): boolean => {
        if (pos >= n) return false;
        let q = pos;
        if (input[q] === "\r" && input[q + 1] === "\n") q += 2;
        else if (input[q] === "\n" || input[q] === "\r") q += 1;
        else return false;
        while (q < n && isHorizontalSpace(input[q]!)) q++;
        return q < n && isLineBreak(input[q]!);
      };

      const quotedLiteralPrefixLen = (pos: number): number | null => {
        if (pos >= n) return null;
        const ch = input[pos]!;
        if (ch === '"' || ch === "'" || ch === "`") return 0;
        if (pos + 2 < n) {
          const p2 = input.slice(pos, pos + 2).toLowerCase();
          const after2 = input[pos + 2]!;
          if ((p2 === "fr" || p2 === "rf" || p2 === "br" || p2 === "rb") && (after2 === '"' || after2 === "'")) {
            return 2;
          }
        }
        if (pos + 1 < n) {
          const p1 = ch.toLowerCase();
          const after1 = input[pos + 1]!;
          if ((p1 === "r" || p1 === "u" || p1 === "f" || p1 === "b") && (after1 === '"' || after1 === "'")) {
            return 1;
          }
        }
        return null;
      };
      const scanYamlBlockScalar = (
        pos: number,
        keyStart: number,
      ):
        | { kind: "empty"; afterHeader: number }
        | { kind: "block"; afterHeader: number; end: number; indent: number }
        | null => {
        if (pos >= n || (input[pos] !== "|" && input[pos] !== ">")) return null;
        let h = pos + 1;
        let hasChomp = false;
        let explicitIndent: number | null = null;
        while (h < n) {
          const ch = input[h]!;
          if (!hasChomp && (ch === "+" || ch === "-")) { hasChomp = true; h++; continue; }
          if (explicitIndent === null && ch >= "1" && ch <= "9") { explicitIndent = ch.charCodeAt(0) - 48; h++; continue; }
          break;
        }
        while (h < n && isHorizontalSpace(input[h]!)) h++;
        if (h < n && input[h] === "#") {
          while (h < n && !isLineBreak(input[h]!)) h++;
        }
        if (h >= n) return { kind: "empty", afterHeader: n };
        if (!isLineBreak(input[h]!)) return null;
        const afterHeader = input[h] === "\r" && input[h + 1] === "\n" ? h + 2 : h + 1;

        let lineStart = keyStart;
        while (lineStart > 0 && !isLineBreak(input[lineStart - 1]!)) lineStart--;
        let keyLineIndent = 0;
        while (lineStart + keyLineIndent < keyStart && input[lineStart + keyLineIndent] === " ") keyLineIndent++;
        let seqPos = lineStart;
        let onlySeqPrefix = true;
        while (seqPos < keyStart) {
          while (seqPos < keyStart && input[seqPos] === " ") seqPos++;
          if (seqPos >= keyStart) break;
          if (input[seqPos] === "-") {
            seqPos++;
            if (seqPos >= keyStart || !isHorizontalSpace(input[seqPos]!)) { onlySeqPrefix = false; break; }
            while (seqPos < keyStart && isHorizontalSpace(input[seqPos]!)) seqPos++;
            continue;
          }
          onlySeqPrefix = false;
          break;
        }
        const explicitBaseIndent = onlySeqPrefix ? keyStart - lineStart : keyLineIndent;

        let blockIndent: number | null = null;
        let lastContentEnd = -1;
        let p = afterHeader;
        while (p < n) {
          let spaces = 0;
          while (p + spaces < n && input[p + spaces] === " ") spaces++;
          let scan = p + spaces;
          while (scan < n && isHorizontalSpace(input[scan]!)) scan++;
          let lineEnd = scan;
          while (lineEnd < n && !isLineBreak(input[lineEnd]!)) lineEnd++;
          const hasContent = lineEnd > scan;
          const nextPos = lineEnd < n ? (input[lineEnd] === "\r" && input[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1) : n;
          if (!hasContent) {
            p = nextPos;
            continue;
          }
          if (blockIndent === null) {
            const minAllowed = explicitIndent !== null ? explicitBaseIndent + explicitIndent : explicitBaseIndent + 1;
            if (spaces < minAllowed) break;
            blockIndent = explicitIndent !== null ? explicitBaseIndent + explicitIndent : spaces;
          } else if (spaces < blockIndent) {
            break;
          }
          lastContentEnd = lineEnd;
          p = nextPos;
        }
        if (lastContentEnd < 0 || blockIndent === null) return { kind: "empty", afterHeader };
        return { kind: "block", afterHeader, end: lastContentEnd, indent: blockIndent };
      };

      const lineStarts: number[] = [0];
      const lineSpaces: number[] = [];
      (() => {
        let sp = 0;
        let inLeading = true;
        for (let k = 0; k < n; k++) {
          const ch = input[k]!;
          if (ch === "\r") {
            if (inLeading) lineSpaces.push(sp);
            if (input[k + 1] === "\n") k++;
            lineStarts.push(k + 1);
            sp = 0;
            inLeading = true;
          } else if (ch === "\n") {
            if (inLeading) lineSpaces.push(sp);
            lineStarts.push(k + 1);
            sp = 0;
            inLeading = true;
          } else if (inLeading) {
            if (ch === " ") sp++;
            else { lineSpaces.push(sp); inLeading = false; }
          }
        }
        if (inLeading) lineSpaces.push(sp);
      })();
      const lineLeadingSpaces = (pos: number): { lineStart: number; spaces: number } => {
        let lo = 0;
        let hi = lineStarts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (lineStarts[mid]! <= pos) lo = mid;
          else hi = mid - 1;
        }
        return { lineStart: lineStarts[lo]!, spaces: lineSpaces[lo] ?? 0 };
      };
      const commentSpans: number[] = [];
      const stringSpans: number[] = [];
      const yamlBlockSpans: number[] = [];
      const findEnclosingSpan = (spans: readonly number[], pos: number): number => {
        let lo = 0;
        let hi = (spans.length >> 1) - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const s = spans[mid * 2]!;
          const e = spans[mid * 2 + 1]!;
          if (pos < s) hi = mid - 1;
          else if (pos >= e) lo = mid + 1;
          else return s;
        }
        return -1;
      };
      const findEnclosingSpanEnd = (spans: readonly number[], pos: number): number => {
        let lo = 0;
        let hi = (spans.length >> 1) - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const s = spans[mid * 2]!;
          const e = spans[mid * 2 + 1]!;
          if (pos < s) hi = mid - 1;
          else if (pos >= e) lo = mid + 1;
          else return e;
        }
        return -1;
      };
      const skipBackwardWsAndComments = (pos: number, minPos: number): number => {
        let p = pos;
        while (p >= minPos) {
          const ch = input[p]!;
          if (isHorizontalSpace(ch) || isLineBreak(ch)) { p--; continue; }
          const cStart = findEnclosingSpan(commentSpans, p);
          if (cStart >= minPos) { p = cStart - 1; continue; }
          break;
        }
        return p;
      };
      const isRegexFlag = (ch: string): boolean =>
        ch === "d" || ch === "g" || ch === "i" || ch === "m" || ch === "s" || ch === "u" || ch === "v" || ch === "y";
      const isRegexPrecedingCharOrKeyword = (slashPos: number, minLimit: number): boolean => {
        const p = skipBackwardWsAndComments(slashPos - 1, minLimit);
        if (p < minLimit) return true;
        const ch = input[p]!;
        if (ch === "+" || ch === "-") {
          return !(p - 1 >= minLimit && input[p - 1] === ch);
        }
        if ("=([{,;?:!&|^~*%<>`".includes(ch)) return true;
        if (ch === "/" && (p - 1 < minLimit || input[p - 1] !== "/")) return true;
        if (ch === ")") {
          let depth = 1;
          let k = p - 1;
          while (k >= minLimit && k >= p - 512 && depth > 0) {
            const c = input[k]!;
            if (c === ")") depth++;
            else if (c === "(") depth--;
            k--;
          }
          if (depth === 0) {
            const beforeParen = skipBackwardWsAndComments(k, minLimit);
            if (beforeParen >= minLimit && isIdent(input[beforeParen]!)) {
              let w = beforeParen;
              while (w >= minLimit && isIdent(input[w]!)) w--;
              const kw = input.slice(w + 1, beforeParen + 1);
              return kw === "if" || kw === "while" || kw === "for" || kw === "with";
            }
          }
          return false;
        }
        if (isIdent(ch)) {
          let w = p;
          while (w >= minLimit && isIdent(input[w]!)) w--;
          if (w >= minLimit && input[w] === ".") return false;
          const word = input.slice(w + 1, p + 1);
          return /^(?:return|throw|case|delete|void|typeof|await|yield|in|instanceof|new|else|do|export|default)$/.test(word);
        }
        return false;
      };
      const scanRegexLiteral = (slashPos: number): number | null => {
        if (slashPos + 1 >= n || input[slashPos] !== "/") return null;
        const next = input[slashPos + 1]!;
        if (next === "/" || next === "*" || isLineBreak(next)) return null;
        let k = slashPos + 1;
        let inClass = false;
        while (k < n) {
          const ch = input[k]!;
          if (isLineBreak(ch)) return null;
          if (ch === "\\") {
            if (k + 1 >= n || isLineBreak(input[k + 1]!)) return null;
            k += 2;
            continue;
          }
          if (ch === "[" && !inClass) { inClass = true; k++; continue; }
          if (ch === "]" && inClass) { inClass = false; k++; continue; }
          if (ch === "/" && !inClass) {
            let f = k + 1;
            while (f < n && isRegexFlag(input[f]!)) f++;
            if (f < n) {
              const after = input[f]!;
              if (after === "/") {
                const nxtAfter = input[f + 1];
                if (nxtAfter === "*") {
                  if (input.indexOf("*/", f + 2) < 0) return null;
                  return f;
                }
                if (nxtAfter === "/") return f;
                return null;
              }
              if (after === "$" || isIdent(after)) return null;
            }
            return f;
          }
          k++;
        }
        return null;
      };
      const scanTemplateLiteral = (openPos: number): { end: number; closed: boolean } => {
        let p = openPos + 1;
        while (p < n) {
          const ch = input[p]!;
          if (ch === "\\" && p + 1 < n) {
            if (input[p + 1] === "\r" && input[p + 2] === "\n") { p += 3; continue; }
            p += 2;
            continue;
          }
          if (ch === "`") return { end: p + 1, closed: true };
          if (ch === "$" && input[p + 1] === "{") {
            const exprMin = p + 2;
            p += 2;
            let braceDepth = 1;
            while (p < n && braceDepth > 0) {
              const c = input[p]!;
              if (c === "\\" && p + 1 < n) { p += 2; continue; }
              if (c === "`") {
                p = scanTemplateLiteral(p).end;
                continue;
              }
              if (c === '"' || c === "'") {
                const qc = c;
                p++;
                while (p < n) {
                  if (input[p] === "\\" && p + 1 < n) { p += 2; continue; }
                  if (input[p] === qc) { p++; break; }
                  p++;
                }
                continue;
              }
              if (c === "/" && p + 1 < n) {
                if (input[p + 1] === "/") { p += 2; while (p < n && !isLineBreak(input[p]!)) p++; continue; }
                if (input[p + 1] === "*") { const ec = input.indexOf("*/", p + 2); p = ec >= 0 ? ec + 2 : n; continue; }
                if (isRegexPrecedingCharOrKeyword(p, exprMin)) {
                  const rxEnd = scanRegexLiteral(p);
                  if (rxEnd !== null) { p = rxEnd; continue; }
                }
              }
              if (c === "{") braceDepth++;
              else if (c === "}") braceDepth--;
              p++;
            }
            continue;
          }
          p++;
        }
        return { end: n, closed: false };
      };
      const canContinueAsYamlSingleQuote = (startPos: number): boolean => {
        let k = startPos;
        while (k < n) {
          const ch = input[k]!;
          if (ch === "'") {
            if (k + 1 < n && input[k + 1] === "'") {
              k += 2;
              continue;
            }
            let afterQ = k + 1;
            while (afterQ < n && isHorizontalSpace(input[afterQ]!)) afterQ++;
            const nextC = afterQ < n ? input[afterQ]! : "";
            return afterQ >= n || isLineBreak(nextC) || nextC === "," || nextC === "}" || nextC === "]"
              || (nextC === "#" && afterQ > k + 1);
          }
          k++;
        }
        return false;
      };
      const isYamlFlowQuoteCloseWithCtx = (
        backslashPos: number,
        directOpener: "{" | "[" | null,
        isExplicitJs: boolean,
      ): boolean => {
        if (isExplicitJs) return false;
        const q2Pos = backslashPos + 1;
        if (q2Pos + 1 < n && input[q2Pos + 1] === "'") {
          if (canContinueAsYamlSingleQuote(q2Pos + 2)) {
            return true;
          }
          let afterSecond = q2Pos + 2;
          while (afterSecond < n && isHorizontalSpace(input[afterSecond]!)) afterSecond++;
          const nextCh2 = afterSecond < n ? input[afterSecond]! : "";
          if (afterSecond >= n || nextCh2 === "}" || nextCh2 === "]" || nextCh2 === ";" || isLineBreak(nextCh2)) {
            return false;
          }
          if (nextCh2 === ",") {
            const nextTokenPos = skipCommentAndBlanks(afterSecond + 1);
            if (nextTokenPos >= n) return false;
            const rest2 = input.slice(nextTokenPos, Math.min(n, nextTokenPos + 256));
            if (directOpener === "[") {
              if (/^(?:\]|\/\/|\/\*|["'`\[{]|-?\d+(?:[.\deE+-]*)?(?=[ \t,\r\n\]])|(?:true|false|null)(?=[ \t,\r\n\]])|[A-Za-z0-9_.-]+:[ \t])/.test(rest2)) {
                return false;
              }
            } else if (/^(?:[}\]]|\/\/|\/\*|\.\.\.|(?:[A-Za-z0-9_.-]+|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\r\n]|'')*')[ \t]*:(?:[ \t\r\n]|$))/.test(rest2)) {
              return false;
            }
          }
          return true;
        }
        let look = q2Pos + 1;
        while (look < n && isHorizontalSpace(input[look]!)) look++;
        const afterClose = look < n ? input[look]! : "";
        if (look >= n || isLineBreak(afterClose)) return true;
        if (afterClose === "#") {
          if (look === q2Pos + 1) return false;
          let scan = look + 1;
          while (scan < n && !isLineBreak(input[scan]!)) {
            if (input[scan] === "'") {
              let k = scan + 1;
              while (k < n && isHorizontalSpace(input[k]!)) k++;
              if (k < n && (input[k] === "," || input[k] === "}" || input[k] === "]" || input[k] === ";")) {
                return false;
              }
            }
            scan++;
          }
          return true;
        }
        if (afterClose === "}" || afterClose === "]") {
          let afterB = look + 1;
          while (afterB < n && isHorizontalSpace(input[afterB]!)) afterB++;
          const chAfter = afterB < n ? input[afterB]! : "";
          return afterB >= n || isLineBreak(chAfter) || chAfter === "," || chAfter === "}" || chAfter === "]" || chAfter === ";" || chAfter === ")" || chAfter === "#";
        }
        if (afterClose === ",") {
          const nextTokenPos = skipCommentAndBlanks(look + 1);
          if (nextTokenPos >= n) return true;
          const rest = input.slice(nextTokenPos, Math.min(n, nextTokenPos + 256));
          return /^(?:[}\]]|(?:[A-Za-z0-9_.-]+|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\r\n]|'')*')[ \t]*:(?:[ \t\r\n]|$))/.test(rest);
        }
        return false;
      };
      const isYamlBlockScalarHeaderLine = (lineSlice: string): { isSeqItem: boolean; explicitIndent: number | null; baseKeyOffset: number } | null => {
        const trimmed = lineSlice.trim();
        if (!trimmed || (!trimmed.includes("|") && !trimmed.includes(">"))) return null;
        if (trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("/*")) return null;
        if (/^(?:export[ \t]+)?(?:const|let|var|return|function|class|if|for|while)[ \t\b]/.test(trimmed)) return null;
        const mLen = trimmed.length;
        const parseHeaderTail = (startPos: number): { explicitIndent: number | null } | null => {
          let q = startPos;
          while (q < mLen) {
            while (q < mLen && isHorizontalSpace(trimmed[q]!)) q++;
            if (q >= mLen) return null;
            const c = trimmed[q]!;
            if (c === "&" || c === "!") {
              q++;
              if (q >= mLen || isHorizontalSpace(trimmed[q]!) || trimmed[q] === "#") return null;
              while (q < mLen && !isHorizontalSpace(trimmed[q]!) && trimmed[q] !== "#") q++;
              continue;
            }
            break;
          }
          if (q >= mLen || (trimmed[q] !== "|" && trimmed[q] !== ">")) return null;
          q++;
          let explicitIndent: number | null = null;
          let hasChomp = false;
          if (q < mLen && (trimmed[q] === "+" || trimmed[q] === "-")) { hasChomp = true; q++; }
          if (q < mLen && trimmed[q]! >= "1" && trimmed[q]! <= "9") {
            explicitIndent = trimmed[q]!.charCodeAt(0) - 48;
            q++;
            if (!hasChomp && q < mLen && (trimmed[q] === "+" || trimmed[q] === "-")) q++;
          }
          while (q < mLen && isHorizontalSpace(trimmed[q]!)) q++;
          if (q < mLen && trimmed[q] !== "#") return null;
          return { explicitIndent };
        };
        if (trimmed[0] === "-" && (mLen === 1 || isHorizontalSpace(trimmed[1]!))) {
          let seqPos = 1;
          while (seqPos < mLen && isHorizontalSpace(trimmed[seqPos]!)) seqPos++;
          if (seqPos < mLen && (trimmed[seqPos] === "|" || trimmed[seqPos] === ">" || trimmed[seqPos] === "&" || trimmed[seqPos] === "!")) {
            const seqHdr = parseHeaderTail(seqPos);
            if (seqHdr) return { isSeqItem: true, explicitIndent: seqHdr.explicitIndent, baseKeyOffset: 0 };
          }
        }
        let p = 0;
        while (p < mLen && trimmed[p] === "-") {
          let sp = p + 1;
          if (sp >= mLen || !isHorizontalSpace(trimmed[sp]!)) break;
          while (sp < mLen && isHorizontalSpace(trimmed[sp]!)) sp++;
          p = sp;
        }
        const baseKeyOffset = p;
        if (p >= mLen) return null;
        if (trimmed[p] === '"' || trimmed[p] === "'") {
          const qChar = trimmed[p]!;
          p++;
          let closed = false;
          while (p < mLen) {
            if (qChar === '"' && trimmed[p] === "\\") { p += 2; continue; }
            if (qChar === "'" && trimmed[p] === "'" && trimmed[p + 1] === "'") { p += 2; continue; }
            if (trimmed[p] === qChar) { p++; closed = true; break; }
            p++;
          }
          if (!closed) return null;
        } else {
          const keyBegin = p;
          while (p < mLen) {
            const c = trimmed[p]!;
            if (c === ":") break;
            if (c === "{" || c === "}" || c === "[" || c === "]" || c === "=" || c === '"' || c === "'") return null;
            p++;
          }
          if (p === keyBegin) return null;
        }
        while (p < mLen && isHorizontalSpace(trimmed[p]!)) p++;
        if (p >= mLen || trimmed[p] !== ":") return null;
        const mapHdr = parseHeaderTail(p + 1);
        if (!mapHdr) return null;
        return { isSeqItem: false, explicitIndent: mapHdr.explicitIndent, baseKeyOffset };
      };

      const flowPositions: number[] = [0];
      const flowBraceDepths: number[] = [0];
      const flowDirectOpeners: number[] = [0]; // 0 = null, 1 = '{', 2 = '['
      const flowExplicitJsFlags: number[] = [0];
      const flowJsBlockFlags: number[] = [0];
      const jsOpenPrefixRe =
        /(?:(?:^|[;{}()\r\n])[ \t]*(?:export[ \t]+default|return|(?:export[ \t]+)?(?:const|let|var)[ \t]+[^;\r\n=]+(?::[ \t]*[^=\r\n]+)?=|(?:module\.)?exports(?:\.[A-Za-z_$][\w$]*)?[ \t]*=|[A-Za-z_$][\w$.]*[ \t]*=)|=>)(?:[ \t]*\()?[ \t]*$|(?:^|[\s;{}()=:,])[ \t]*[A-Za-z_$][\w$.]*[ \t]*\([ \t]*$/;
      const jsBlockOpenRe =
        /(?:(?:^|[;{}()\r\n])[ \t]*(?:(?:export[ \t]+(?:default[ \t]+)?)?(?:async[ \t]+)?function\b[^;{]*|\b(?:if|else|for|while|do|try|catch|finally|switch|class)\b[^;{]*|else)|=>)[ \t]*$/;
      (() => {
        type Frame = { ch: "{" | "["; explicitJs: boolean; jsBlock: boolean };
        let stack: Frame[] = [];
        let braceDepth = 0;
        let explicitJsDepth = 0;
        let jsBlockDepth = 0;
        let pendingYamlBlock: { baseIndent: number; explicitIndent: number | null } | null = null;
        let activeYamlBlock: { minIndent: number; bodyStart: number } | null = null;
        const pushFlowCheckpoint = (pos: number): void => {
          let direct = 0;
          for (let s = stack.length - 1; s >= 0; s--) {
            if (stack[s]!.ch === "{") { direct = 1; break; }
            if (stack[s]!.ch === "[") { direct = 2; break; }
          }
          const lastIdx = flowPositions.length - 1;
          if (flowPositions[lastIdx] === pos) {
            flowBraceDepths[lastIdx] = braceDepth;
            flowDirectOpeners[lastIdx] = direct;
            flowExplicitJsFlags[lastIdx] = explicitJsDepth > 0 ? 1 : 0;
            flowJsBlockFlags[lastIdx] = jsBlockDepth > 0 ? 1 : 0;
          } else {
            flowPositions.push(pos);
            flowBraceDepths.push(braceDepth);
            flowDirectOpeners.push(direct);
            flowExplicitJsFlags.push(explicitJsDepth > 0 ? 1 : 0);
            flowJsBlockFlags.push(jsBlockDepth > 0 ? 1 : 0);
          }
        };
        const advanceLineEnd = (from: number): number => {
          let q = from;
          while (q < n && !isLineBreak(input[q]!)) q++;
          return q;
        };
        const skipLineBreakAt = (lb: number): number =>
          lb < n && input[lb] === "\r" && input[lb + 1] === "\n" ? lb + 2 : lb < n ? lb + 1 : n;
        const exitsActiveYamlBlock = (fromPos: number, endPos: number, minIndent: number): boolean => {
          const startLineIdx = (() => {
            let lo = 0, hi = lineStarts.length - 1;
            while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (lineStarts[mid]! <= fromPos) lo = mid; else hi = mid - 1; }
            return lo;
          })();
          for (let li = startLineIdx + 1; li < lineStarts.length && lineStarts[li]! < endPos; li++) {
            const ls = lineStarts[li]!;
            const sp = lineSpaces[li] ?? 0;
            let k = ls + sp;
            while (k < n && isHorizontalSpace(input[k]!)) k++;
            if (k < n && !isLineBreak(input[k]!) && sp < minIndent) return true;
          }
          return false;
        };

        let p = 0;
        let lineStart = 0;
        let atLineStart = true;
        while (p < n) {
          if (atLineStart) {
            atLineStart = false;
            lineStart = p;
            let spaces = 0;
            while (p + spaces < n && input[p + spaces] === " ") spaces++;
            let scan = p + spaces;
            while (scan < n && isHorizontalSpace(input[scan]!)) scan++;
            const le = advanceLineEnd(scan);
            const isBlank = le === scan;
            if (!isBlank) {
              if (pendingYamlBlock) {
                const needed = pendingYamlBlock.explicitIndent !== null
                  ? pendingYamlBlock.baseIndent + pendingYamlBlock.explicitIndent
                  : pendingYamlBlock.baseIndent + 1;
                if (spaces >= needed) {
                  activeYamlBlock = { minIndent: pendingYamlBlock.explicitIndent !== null ? needed : spaces, bodyStart: lineStart };
                  stack = [];
                  braceDepth = 0;
                  explicitJsDepth = 0;
                  jsBlockDepth = 0;
                  pushFlowCheckpoint(lineStart);
                }
                pendingYamlBlock = null;
              }
              if (activeYamlBlock !== null && spaces < activeYamlBlock.minIndent) {
                yamlBlockSpans.push(activeYamlBlock.bodyStart, lineStart);
                activeYamlBlock = null;
                stack = [];
                braceDepth = 0;
                explicitJsDepth = 0;
                jsBlockDepth = 0;
                pushFlowCheckpoint(lineStart);
              }
              if (activeYamlBlock === null && stack.length === 0) {
                const hdr = isYamlBlockScalarHeaderLine(input.slice(lineStart, le));
                if (hdr) {
                  pendingYamlBlock = { baseIndent: spaces + hdr.baseKeyOffset, explicitIndent: hdr.explicitIndent };
                  p = skipLineBreakAt(le);
                  atLineStart = true;
                  continue;
                }
              }
            }
          }

          const ch = input[p]!;
          if (isLineBreak(ch)) {
            p = skipLineBreakAt(p);
            atLineStart = true;
            continue;
          }
          const topIsExplicitJs = explicitJsDepth > 0;
          const blockLowerBound = activeYamlBlock !== null ? activeYamlBlock.bodyStart : 0;
          if (ch === "/" && p + 1 < n) {
            if (input[p + 1] === "/" && (p === lineStart || isHorizontalSpace(input[p - 1]!) || ";{}(),".includes(input[p - 1]!))) {
              const cStart = p;
              p += 2;
              while (p < n && !isLineBreak(input[p]!)) p++;
              commentSpans.push(cStart, p);
              continue;
            }
            if (input[p + 1] === "*") {
              const closeIdx = input.indexOf("*/", p + 2);
              if (closeIdx >= 0 && (activeYamlBlock === null || !exitsActiveYamlBlock(p, closeIdx + 2, activeYamlBlock.minIndent))) {
                const cEnd = closeIdx + 2;
                commentSpans.push(p, cEnd);
                let lb = closeIdx;
                while (lb >= p && !isLineBreak(input[lb]!)) lb--;
                if (lb >= p) lineStart = lb + 1;
                p = cEnd;
                continue;
              }
            }
            if ((topIsExplicitJs || input[skipBackwardWsAndComments(p - 1, Math.max(blockLowerBound, p - 128))] === "=")
              && isRegexPrecedingCharOrKeyword(p, Math.max(blockLowerBound, p - 256))) {
              const rxEnd = scanRegexLiteral(p);
              if (rxEnd !== null) {
                p = rxEnd;
                continue;
              }
            }
          }
          if (ch === "#" && !topIsExplicitJs && (p === lineStart || isHorizontalSpace(input[p - 1]!))) {
            const cStart = p;
            while (p < n && !isLineBreak(input[p]!)) p++;
            commentSpans.push(cStart, p);
            continue;
          }
          if (ch === "`") {
            if (p + 2 < n && input[p + 1] === "`" && input[p + 2] === "`") {
              while (p < n && input[p] === "`") p++;
              continue;
            }
            const prevNonWs = skipBackwardWsAndComments(p - 1, Math.max(blockLowerBound, p - 64));
            const tplCodeContext = topIsExplicitJs || (prevNonWs >= blockLowerBound && "=(,[?:+!~;{}".includes(input[prevNonWs]!));
            if (tplCodeContext) {
              const strStart = p;
              const tpl = scanTemplateLiteral(p);
              if (activeYamlBlock === null || (tpl.closed && !exitsActiveYamlBlock(p, tpl.end, activeYamlBlock.minIndent))) {
                stringSpans.push(strStart, tpl.end);
                p = tpl.end;
                continue;
              }
            }
            const strStart = p;
            let k = p + 1;
            let closedSameLine = false;
            while (k < n && !isLineBreak(input[k]!)) {
              if (input[k] === "\\" && k + 1 < n) { k += 2; continue; }
              if (input[k] === "`") { k++; closedSameLine = true; break; }
              k++;
            }
            if (closedSameLine) {
              stringSpans.push(strStart, k);
              p = k;
              continue;
            }
            p++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            if (stack.length === 0) {
              if (p + 2 < n && input[p + 1] === ch && input[p + 2] === ch) {
                const closeTriple = input.indexOf(ch.repeat(3), p + 3);
                if (closeTriple >= 0 && (activeYamlBlock === null || !exitsActiveYamlBlock(p, closeTriple + 3, activeYamlBlock.minIndent))) {
                  const sEnd = closeTriple + 3;
                  stringSpans.push(p, sEnd);
                  let lb = closeTriple;
                  while (lb >= p && !isLineBreak(input[lb]!)) lb--;
                  if (lb >= p) lineStart = lb + 1;
                  p = sEnd;
                  continue;
                }
              }
              if (ch === "'" && p > 0 && isIdent(input[p - 1]!)) {
                p++;
                continue;
              }
              const sStart = p;
              let k = p + 1;
              while (k < n) {
                const c = input[k]!;
                if (c === "\\" && k + 1 < n) {
                  if (input[k + 1] === "\r" && input[k + 2] === "\n") { k += 3; lineStart = k; continue; }
                  if (isLineBreak(input[k + 1]!)) { k += 2; lineStart = k; continue; }
                  k += 2;
                  continue;
                }
                if (isLineBreak(c)) break;
                if (c === ch) { k++; break; }
                k++;
              }
              if (k > sStart + 1 && input[k - 1] === ch) {
                stringSpans.push(sStart, k);
                p = k;
              } else {
                p++;
              }
              continue;
            }
            const qStart = p;
            const topFrame = stack[stack.length - 1]!;
            let k = p + 1;
            if (!topIsExplicitJs && ch === "'") {
              let closed = false;
              while (k < n) {
                const c = input[k]!;
                if (c === "'" && input[k + 1] === "'") { k += 2; continue; }
                if (c === "\\" && input[k + 1] === "'") {
                  if (isYamlFlowQuoteCloseWithCtx(k, topFrame.ch, false)) { k += 1; continue; }
                  k += 2;
                  continue;
                }
                if (c === "'") { k++; closed = true; break; }
                if (isLineBreak(c)) {
                  const nextLb = skipLineBreakAt(k);
                  if (activeYamlBlock !== null && exitsActiveYamlBlock(k, nextLb + 1, activeYamlBlock.minIndent)) break;
                  lineStart = nextLb;
                  k = nextLb;
                  continue;
                }
                k++;
              }
              if (closed) stringSpans.push(qStart, k);
              p = k;
              continue;
            }
            let closed = false;
            while (k < n) {
              const c = input[k]!;
              if (c === "\\" && k + 1 < n) {
                if (input[k + 1] === "\r" && input[k + 2] === "\n") {
                  if (activeYamlBlock !== null && exitsActiveYamlBlock(k, k + 3, activeYamlBlock.minIndent)) break;
                  k += 3; lineStart = k; continue;
                }
                if (isLineBreak(input[k + 1]!)) {
                  if (activeYamlBlock !== null && exitsActiveYamlBlock(k, k + 2, activeYamlBlock.minIndent)) break;
                  k += 2; lineStart = k; continue;
                }
                k += 2;
                continue;
              }
              if (topIsExplicitJs && isLineBreak(c)) break;
              if (c === "\n" || c === "\r") {
                const nextLb = skipLineBreakAt(k);
                if (activeYamlBlock !== null && exitsActiveYamlBlock(k, nextLb + 1, activeYamlBlock.minIndent)) break;
                lineStart = nextLb;
              }
              if (c === ch) { k++; closed = true; break; }
              k++;
            }
            if (closed) {
              stringSpans.push(qStart, k);
              p = k;
            } else {
              p++;
            }
            continue;
          }
          if (ch === "{" || ch === "[") {
            const before = skipBackwardWsAndComments(p - 1, Math.max(blockLowerBound, p - 512)) + 1;
            const head = input.slice(Math.max(blockLowerBound, before - 256), before);
            const selfJs = jsOpenPrefixRe.test(head);
            const selfJsBlock = ch === "{" && jsBlockOpenRe.test(head);
            const frameExplicit = selfJs || selfJsBlock || topIsExplicitJs;
            const frameJsBlock = selfJsBlock || jsBlockDepth > 0;
            stack.push({ ch, explicitJs: frameExplicit, jsBlock: frameJsBlock });
            if (ch === "{") braceDepth++;
            if (frameExplicit) explicitJsDepth++;
            if (frameJsBlock) jsBlockDepth++;
            pushFlowCheckpoint(p + 1);
            p++;
            continue;
          }
          if (ch === "}" || ch === "]") {
            const expected = ch === "}" ? "{" : "[";
            if (stack.length > 0 && stack[stack.length - 1]!.ch === expected) {
              const popped = stack.pop()!;
              if (popped.ch === "{") braceDepth--;
              if (popped.explicitJs) explicitJsDepth--;
              if (popped.jsBlock) jsBlockDepth--;
              pushFlowCheckpoint(p + 1);
            }
            p++;
            continue;
          }
          p++;
        }
        if (activeYamlBlock !== null) {
          yamlBlockSpans.push(activeYamlBlock.bodyStart, n);
        }
      })();
      const flowAt = (pos: number): { braceDepth: number; directOpener: "{" | "[" | null; isExplicitJs: boolean; isJsBlock: boolean } => {
        let lo = 0;
        let hi = flowPositions.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (flowPositions[mid]! <= pos) lo = mid;
          else hi = mid - 1;
        }
        const dir = flowDirectOpeners[lo]!;
        return {
          braceDepth: flowBraceDepths[lo]!,
          directOpener: dir === 1 ? "{" : dir === 2 ? "[" : null,
          isExplicitJs: flowExplicitJsFlags[lo] === 1,
          isJsBlock: flowJsBlockFlags[lo] === 1,
        };
      };
      const isInsideFlowBraces = (keyStart: number): boolean => {
        const p = skipBackwardWsAndComments(keyStart - 1, cursor);
        if (p < cursor) return false;
        const prevCh = input[p]!;
        if (prevCh !== "{" && prevCh !== ",") return false;
        if (prevCh === "{") return true;
        return flowAt(p).braceDepth > 0;
      };
      const inspectFlowContext = (pos: number): { directOpener: "{" | "[" | null; isExplicitJs: boolean } => {
        const f = flowAt(pos);
        return { directOpener: f.directOpener, isExplicitJs: f.isExplicitJs };
      };
      const unescapeQuotedKey = (raw: string): string => {
        if (!raw.includes("\\")) return raw;
        return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\\/"'`bfnrtv0])/g, (full, esc: string) => {
          if (esc.startsWith("u{")) {
            const cp = parseInt(esc.slice(2, -1), 16);
            return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
          }
          if (esc.startsWith("u") || esc.startsWith("x")) {
            return String.fromCharCode(parseInt(esc.slice(1), 16));
          }
          switch (esc) {
            case '"': return '"';
            case "'": return "'";
            case "`": return "`";
            case "\\": return "\\";
            case "/": return "/";
            case "b": return "\b";
            case "f": return "\f";
            case "n": return "\n";
            case "r": return "\r";
            case "t": return "\t";
            case "v": return "\v";
            case "0": return "\0";
            default: return full;
          }
        });
      };
      const parseStaticStringExpr = (start: number, end: number): string | null => {
        let p = start;
        const skipWsCommentsFwd = (): void => {
          while (p < end) {
            const c = input[p]!;
            if (isHorizontalSpace(c) || isLineBreak(c)) { p++; continue; }
            if (c === "/" && p + 1 < end) {
              if (input[p + 1] === "/") { p += 2; while (p < end && !isLineBreak(input[p]!)) p++; continue; }
              if (input[p + 1] === "*") {
                const ec = input.indexOf("*/", p + 2);
                if (ec >= 0 && ec + 2 <= end) { p = ec + 2; continue; }
                return;
              }
            }
            break;
          }
        };
        const parseTerm = (): string | null => {
          skipWsCommentsFwd();
          if (p >= end) return null;
          const ch = input[p]!;
          if (ch === "(") {
            p++;
            const inner = parseExpr();
            if (inner === null) return null;
            skipWsCommentsFwd();
            if (p >= end || input[p] !== ")") return null;
            p++;
            return inner;
          }
          if (ch === "'" || ch === '"' || ch === "`") {
            const q = ch;
            p++;
            let raw = "";
            let closed = false;
            while (p < end) {
              const c = input[p]!;
              if (c === "\\" && p + 1 < end) {
                const nxt = input[p + 1]!;
                if (nxt === "\r" && input[p + 2] === "\n") { p += 3; continue; }
                if (nxt === "\n" || nxt === "\r") { p += 2; continue; }
                raw += "\\" + nxt;
                p += 2;
                continue;
              }
              if (q === "`" && c === "$" && input[p + 1] === "{") return null;
              if (q !== "`" && isLineBreak(c)) return null;
              if (c === q) { closed = true; p++; break; }
              raw += c;
              p++;
            }
            return closed ? unescapeQuotedKey(raw) : null;
          }
          return null;
        };
        const parseExpr = (): string | null => {
          let acc = parseTerm();
          if (acc === null) return null;
          while (p < end) {
            skipWsCommentsFwd();
            if (p >= end || input[p] !== "+") break;
            p++;
            const rhs = parseTerm();
            if (rhs === null) return null;
            acc += rhs;
          }
          return acc;
        };
        const res = parseExpr();
        if (res === null) return null;
        skipWsCommentsFwd();
        return p === end ? res : null;
      };
      const resolveStaticComputedKey = (closeBracketPos: number, minIdx: number, requireFlowBraces = true): { keyName: string; openBr: number } | null => {
        const searchMin = Math.max(minIdx, closeBracketPos - 1024);
        let tried = 0;
        for (let k = closeBracketPos - 1; k >= searchMin && tried < 16; k--) {
          if (input[k] !== "[") continue;
          tried++;
          const resolved = parseStaticStringExpr(k + 1, closeBracketPos);
          if (resolved !== null && (!requireFlowBraces || isInsideFlowBraces(k))) {
            return { keyName: resolved, openBr: k };
          }
        }
        return null;
      };
      const isBeforeKeySeqOnly = (lineStartPos: number, keyStartPos: number): boolean => {
        let k = lineStartPos;
        while (k < keyStartPos) {
          while (k < keyStartPos && input[k] === " ") k++;
          if (k >= keyStartPos) return true;
          if (input[k] !== "-") return false;
          k++;
          if (k >= keyStartPos || !isHorizontalSpace(input[k]!)) return false;
          while (k < keyStartPos && isHorizontalSpace(input[k]!)) k++;
        }
        return true;
      };
      const hasCurrentStmtKeyword = (stmtStartPos: number, minBound: number): boolean => {
        const limit = Math.max(minBound, stmtStartPos - 4096);
        let p = stmtStartPos - 1;
        let depth = 0;
        let seenCommaAtTop = false;
        let seenEqAtTop = false;
        while (p >= limit) {
          const ch = input[p]!;
          if (isHorizontalSpace(ch) || isLineBreak(ch)) { p--; continue; }
          const cStart = findEnclosingSpan(commentSpans, p);
          if (cStart >= limit) { p = cStart - 1; continue; }
          const sStart = findEnclosingSpan(stringSpans, p);
          if (sStart >= limit) { p = sStart - 1; continue; }
          if (ch === ")" || ch === "]" || ch === "}") {
            if (ch === "}" && depth === 0 && !seenCommaAtTop && !seenEqAtTop) break;
            depth++; p--; continue;
          }
          if (ch === "(" || ch === "[" || ch === "{") {
            if (depth === 0) break;
            depth--; p--; continue;
          }
          if (depth === 0 && ch === ";") break;
          if (depth === 0) {
            if (ch === ",") seenCommaAtTop = true;
            else if (ch === "=") seenEqAtTop = true;
            if (isIdent(ch)) {
              let w = p;
              while (w > limit && isIdent(input[w - 1]!)) w--;
              const word = input.slice(w, p + 1);
              if ((word === "const" || word === "let" || word === "var") && (w === limit || input[w - 1] !== ".")) {
                return true;
              }
              p = w - 1;
              continue;
            }
          }
          p--;
        }
        return false;
      };
      const hasPriorScopeDecl = (keyName: string, stmtStartPos: number, minBound: number): boolean => {
        const scopeStart = Math.max(minBound, stmtStartPos - 4096);
        if (!input.slice(scopeStart, stmtStartPos).includes(keyName)) return false;
        let p = scopeStart;
        let depth = 0;
        const skipLex = (): void => {
          while (p < stmtStartPos) {
            const c = input[p]!;
            if (isHorizontalSpace(c) || isLineBreak(c)) { p++; continue; }
            const cEnd = findEnclosingSpanEnd(commentSpans, p);
            if (cEnd > p) { p = Math.min(cEnd, stmtStartPos); continue; }
            const sEnd = findEnclosingSpanEnd(stringSpans, p);
            if (sEnd > p) { p = Math.min(sEnd, stmtStartPos); continue; }
            break;
          }
        };
        while (p < stmtStartPos) {
          const ch = input[p]!;
          const cEnd = findEnclosingSpanEnd(commentSpans, p);
          if (cEnd > p) { p = Math.min(cEnd, stmtStartPos); continue; }
          const sEnd = findEnclosingSpanEnd(stringSpans, p);
          if (sEnd > p) { p = Math.min(sEnd, stmtStartPos); continue; }
          if (ch === "{" || ch === "(" || ch === "[") { depth++; p++; continue; }
          if (ch === "}" || ch === ")" || ch === "]") { if (depth > 0) depth--; p++; continue; }
          if (isIdent(ch) && (p === scopeStart || !isIdent(input[p - 1]!))) {
            let wEnd = p;
            while (wEnd < stmtStartPos && isIdent(input[wEnd]!)) wEnd++;
            const word = input.slice(p, wEnd);
            p = wEnd;
            if (word === "const" || word === "let" || word === "var") {
              const declDepth = depth;
              let expectId = true;
              while (p < stmtStartPos) {
                skipLex();
                if (p >= stmtStartPos) break;
                const c = input[p]!;
                if (depth === declDepth && (c === ";" || c === "}")) break;
                if (c === "{" || c === "(" || c === "[") { depth++; p++; continue; }
                if (c === "}" || c === ")" || c === "]") { if (depth > 0) depth--; p++; continue; }
                if (depth === declDepth && c === ",") { expectId = true; p++; continue; }
                if (depth === declDepth && c === "=") { expectId = false; p++; continue; }
                if (expectId && isIdent(c)) {
                  let idEnd = p;
                  while (idEnd < stmtStartPos && (isIdent(input[idEnd]!) || input[idEnd] === "$")) idEnd++;
                  if (input.slice(p, idEnd) === keyName) return true;
                  p = idEnd;
                  expectId = false;
                  continue;
                }
                p++;
              }
            }
            continue;
          }
          p++;
        }
        return false;
      };

      const traceEqLvalueChain = (
        endPos: number,
        bound: number,
      ): { stmtStart: number; hasMemberDot: boolean; hasBracketMemberOwner: boolean } => {
        let pos = endPos;
        if (pos > bound && input[pos - 1] === "]") {
          const br = resolveStaticComputedKey(pos - 1, bound, false);
          if (br) pos = br.openBr;
        } else {
          while (pos > bound && isIdent(input[pos - 1]!)) pos--;
        }
        let stmtStart = pos;
        let hasMemberDot = false;
        let hasBracketMemberOwner = false;
        while (stmtStart > bound) {
          const prevTok = skipBackwardWsAndComments(stmtStart - 1, bound);
          if (prevTok >= bound && input[prevTok] === ".") {
            let segStart = prevTok - 1;
            while (segStart >= bound && (isIdent(input[segStart]!) || input[segStart] === "$")) segStart--;
            if (segStart + 1 <= prevTok - 1) {
              stmtStart = segStart + 1;
              hasMemberDot = true;
              continue;
            }
          }
          if (prevTok >= bound && input[prevTok] === "]") {
            const br = resolveStaticComputedKey(prevTok, bound, false);
            if (br) {
              const ownerEnd = skipBackwardWsAndComments(br.openBr - 1, bound);
              if (ownerEnd >= bound && (isIdent(input[ownerEnd]!) || input[ownerEnd] === "$" || input[ownerEnd] === "]" || input[ownerEnd] === ")")) {
                stmtStart = br.openBr;
                hasBracketMemberOwner = true;
                continue;
              }
            }
          }
          if (endPos > bound && input[endPos - 1] === "]" && !hasBracketMemberOwner && stmtStart === pos) {
            if (prevTok >= bound && (isIdent(input[prevTok]!) || input[prevTok] === "$" || input[prevTok] === "]" || input[prevTok] === ")")) {
              let segStart = prevTok;
              while (segStart > bound && (isIdent(input[segStart - 1]!) || input[segStart - 1] === "$")) segStart--;
              stmtStart = segStart;
              hasBracketMemberOwner = true;
              continue;
            }
          }
          break;
        }
        return { stmtStart, hasMemberDot, hasBracketMemberOwner };
      };

      for (let i = 0; i < n; i++) {
        const sep = input[i];
        if (sep !== "=" && sep !== ":") continue;
        const blockStart = findEnclosingSpan(yamlBlockSpans, i);
        const minScanBound = blockStart >= 0 ? Math.max(cursor, blockStart) : cursor;
        const stmtBound = blockStart >= 0 ? blockStart : 0;
        let isDotenvLeadingDoubleEqOrArrow = false;
        if (sep === "=") {
          if (i > minScanBound && input[i - 1] === "=") continue;
          if (input[i + 1] === "=" || input[i + 1] === ">") {
            let kLook = i - 1;
            while (kLook >= minScanBound && isHorizontalSpace(input[kLook]!)) kLook--;
            const idEndLook = kLook + 1;
            while (kLook >= minScanBound && isIdent(input[kLook]!)) kLook--;
            const idStartLook = kLook + 1;
            let solLook = kLook;
            while (solLook >= minScanBound && isHorizontalSpace(input[solLook]!)) solLook--;
            let hadExport = false;
            if (
              solLook >= minScanBound + 5
              && input.slice(solLook - 5, solLook + 1) === "export"
              && solLook < idStartLook - 1
            ) {
              let expPre = solLook - 6;
              while (expPre >= minScanBound && isHorizontalSpace(input[expPre]!)) expPre--;
              if (expPre < minScanBound || isLineBreak(input[expPre]!)) {
                hadExport = true;
              }
            }
            const atSol = idEndLook > idStartLook
              && ((input[idStartLook]! >= "a" && input[idStartLook]! <= "z")
                || (input[idStartLook]! >= "A" && input[idStartLook]! <= "Z")
                || input[idStartLook] === "_")
              && (hadExport || solLook < minScanBound || isLineBreak(input[solLook]!));
            let eqEnd = i + 1;
            if (input[eqEnd] === "=") {
              while (eqEnd < n && input[eqEnd] === "=") eqEnd++;
            } else {
              eqEnd = i + 2; // "=>"
            }
            const rhsStart = eqEnd;
            let rhsFirstNonWs = rhsStart;
            while (rhsFirstNonWs < n && isHorizontalSpace(input[rhsFirstNonWs]!)) rhsFirstNonWs++;
            const rhsCh = input[rhsStart] ?? "";
            const rhsValCh = input[rhsFirstNonWs] ?? "";
            const validUnexportedRhs =
              rhsCh !== ""
              && !isHorizontalSpace(rhsCh)
              && !isLineBreak(rhsCh)
              && rhsCh !== "{"
              && (rhsCh !== "(")
              && rhsCh !== "'"
              && rhsCh !== '"';
            const validExportedRhs = hadExport && rhsValCh !== "" && !isLineBreak(rhsValCh) && rhsValCh !== "{";
            if ((validExportedRhs || validUnexportedRhs) && atSol && flowAt(i).braceDepth === 0 && !hasCurrentStmtKeyword(idStartLook, stmtBound)) {
              let lineEndCheck = rhsFirstNonWs;
              while (lineEndCheck < n && !isLineBreak(input[lineEndCheck]!)) lineEndCheck++;
              let cmtPos = rhsFirstNonWs;
              let qInRhs: string | null = null;
              while (cmtPos < lineEndCheck) {
                const rc = input[cmtPos]!;
                if (qInRhs) {
                  if (rc === "\\" && cmtPos + 1 < lineEndCheck) { cmtPos += 2; continue; }
                  if (rc === qInRhs) qInRhs = null;
                } else if (rc === '"' || rc === "'") {
                  qInRhs = rc;
                } else if (rc === "#" && cmtPos > rhsFirstNonWs && isHorizontalSpace(input[cmtPos - 1]!)) {
                  break;
                }
                cmtPos++;
              }
              const rhsLine = input.slice(rhsFirstNonWs, Math.min(cmtPos, rhsFirstNonWs + 256));
              if (hadExport ? !/[{}]/.test(rhsLine) : !/[;{}]/.test(rhsLine)) isDotenvLeadingDoubleEqOrArrow = true;
            }
            if (!isDotenvLeadingDoubleEqOrArrow) continue;
          }
        }
        let opStart = i;
        let isCompoundJsAssign = false;
        if (sep === "=" && i > minScanBound) {
          const prevChar = input[i - 1]!;
          const endsCommentRightAtEq = findEnclosingSpanEnd(commentSpans, i - 1) === i;
          if (!endsCommentRightAtEq) {
            if (prevChar === "!" || prevChar === "<" || prevChar === ">") continue;
            const op2 = i >= minScanBound + 2 ? input.slice(i - 2, i) : "";
            if (op2 === "||" || op2 === "??" || op2 === "&&") {
              isCompoundJsAssign = true;
              opStart = i - 2;
            } else if (prevChar === "+" && !(i >= minScanBound + 2 && input[i - 2] === "+")) {
              isCompoundJsAssign = true;
              opStart = i - 1;
            } else if ("-*/%&|^~".includes(prevChar)) {
              continue;
            }
          }
        }

        let keyEnd = opStart;
        while (keyEnd > minScanBound && isHorizontalSpace(input[keyEnd - 1]!)) keyEnd--;
        let sawNewlineBeforeOp = false;
        let sawCommentBeforeOp = false;
        let wsBack = keyEnd - 1;
        while (wsBack >= minScanBound && (isHorizontalSpace(input[wsBack]!) || isLineBreak(input[wsBack]!))) wsBack--;
        const cmtEndsBeforeSep = wsBack >= minScanBound && findEnclosingSpanEnd(commentSpans, wsBack) === wsBack + 1;
        if (!isDotenvLeadingDoubleEqOrArrow && keyEnd > minScanBound && (
          cmtEndsBeforeSep
          || isLineBreak(input[keyEnd - 1]!)
        )) {
          const skippedKeyEnd = skipBackwardWsAndComments(keyEnd - 1, minScanBound) + 1;
          if (skippedKeyEnd > minScanBound) {
            const chBefore = input[skippedKeyEnd - 1]!;
            if (chBefore === '"' || chBefore === "'" || chBefore === "]" || isIdent(chBefore)) {
              sawNewlineBeforeOp = input.slice(skippedKeyEnd, keyEnd).includes("\n") || input.slice(skippedKeyEnd, keyEnd).includes("\r");
              sawCommentBeforeOp = cmtEndsBeforeSep;
              if (sep === ":" || isCompoundJsAssign || sawCommentBeforeOp) {
                keyEnd = skippedKeyEnd;
              } else {
                const lvalChain = traceEqLvalueChain(skippedKeyEnd, stmtBound);
                const candidateFlow = flowAt(lvalChain.stmtStart);
                if (hasCurrentStmtKeyword(lvalChain.stmtStart, stmtBound)
                  || candidateFlow.isJsBlock
                  || lvalChain.hasMemberDot
                  || lvalChain.hasBracketMemberOwner
                  || (isIdent(chBefore) && hasPriorScopeDecl(input.slice(Math.max(minScanBound, skippedKeyEnd - 130), skippedKeyEnd).match(/[A-Za-z0-9_$-]+$/)?.[0] ?? "", lvalChain.stmtStart, stmtBound))) {
                  keyEnd = skippedKeyEnd;
                }
              }
            }
          }
        }
        let keyName = "";
        let keyBoundaryStart = keyEnd;
        let keyWasQuoted = false;
        let isBracketMemberLhs = false;
        const closeQ = keyEnd > minScanBound ? input[keyEnd - 1] : "";
        if (closeQ === '"' || closeQ === "'") {
          let p = keyEnd - 2;
          while (p >= minScanBound && p >= keyEnd - 512 && input[p] !== closeQ && !isLineBreak(input[p]!)) p--;
          if (p >= minScanBound && input[p] === closeQ) {
            keyName = unescapeQuotedKey(input.slice(p + 1, keyEnd - 1));
            keyBoundaryStart = p;
            keyWasQuoted = true;
          }
        } else if (closeQ === "]") {
          const computed = resolveStaticComputedKey(keyEnd - 1, minScanBound, sep === ":");
          if (computed) {
            if (sep === ":") {
              keyName = computed.keyName;
              keyBoundaryStart = computed.openBr;
              keyWasQuoted = true;
            } else {
              const ownerEnd = skipBackwardWsAndComments(computed.openBr - 1, stmtBound);
              if (ownerEnd >= stmtBound && (isIdent(input[ownerEnd]!) || input[ownerEnd] === "$" || input[ownerEnd] === "]" || input[ownerEnd] === ")")) {
                keyName = computed.keyName;
                keyBoundaryStart = computed.openBr;
                keyWasQuoted = true;
                isBracketMemberLhs = true;
              }
            }
          }
        } else {
          let p = keyEnd;
          while (p > minScanBound && p > keyEnd - 130 && isIdent(input[p - 1]!)) p--;
          keyName = input.slice(p, keyEnd);
          keyBoundaryStart = p;
        }
        if (!keyName || !isSensitiveKey(keyName)) continue;
        if (!keyWasQuoted && keyBoundaryStart > minScanBound && isIdent(input[keyBoundaryStart - 1]!)) continue;

        const inBracedStructuredColon = sep === ":" && isInsideFlowBraces(keyBoundaryStart);
        const keyFlowCtx = sep === "=" ? flowAt(keyBoundaryStart) : null;
        let explicitCodeEq = false;
        if (sep === "=" && !isDotenvLeadingDoubleEqOrArrow) {
          const lval = traceEqLvalueChain(keyEnd, stmtBound);
          const stmtKeyStart = lval.stmtStart;
          const hasMemberOwner = stmtKeyStart < keyBoundaryStart;
          const notInStr = findEnclosingSpan(stringSpans, keyBoundaryStart) < 0;
          const prevNonWs = skipBackwardWsAndComments(stmtKeyStart - 1, stmtBound);
          const prevChStmt = prevNonWs >= stmtBound ? input[prevNonWs]! : "";
          const insideJsBlock = Boolean(keyFlowCtx?.isJsBlock && notInStr);
          const sameLineAfterSemi = prevChStmt === ";" && prevNonWs >= stmtBound && !/[\r\n]/.test(input.slice(prevNonWs + 1, stmtKeyStart));
          explicitCodeEq = isCompoundJsAssign
            || isBracketMemberLhs
            || isInsideFlowBraces(keyBoundaryStart)
            || insideJsBlock
            || (notInStr && (
              hasCurrentStmtKeyword(stmtKeyStart, stmtBound)
              || hasPriorScopeDecl(keyName, stmtKeyStart, stmtBound)
              || sameLineAfterSemi
              || (hasMemberOwner && (sawNewlineBeforeOp || sawCommentBeforeOp || prevChStmt === ";" || prevChStmt === "}"))
            ));
          if (!explicitCodeEq && notInStr) {
            let rhsProbe = i + 1;
            while (rhsProbe < n && isHorizontalSpace(input[rhsProbe]!)) rhsProbe++;
            const rhsQ = rhsProbe < n ? input[rhsProbe]! : "";
            if (rhsQ === "'" || rhsQ === '"' || rhsQ === "`") {
              const qEnd = rhsQ === "`"
                ? scanTemplateLiteral(rhsProbe).end
                : (() => {
                  let k = rhsProbe + 1;
                  while (k < n) {
                    const c = input[k]!;
                    if (c === "\\" && k + 1 < n) { k += 2; continue; }
                    if (isLineBreak(c)) return -1;
                    if (c === rhsQ) return k + 1;
                    k++;
                  }
                  return -1;
                })();
              if (qEnd > rhsProbe) {
                let afterQ = qEnd;
                while (afterQ < n && isHorizontalSpace(input[afterQ]!)) afterQ++;
                if (afterQ < n && (input[afterQ] === "+" || input[afterQ] === ".")) {
                  explicitCodeEq = true;
                }
              }
            }
          }
        }
        const needYamlIndent = sep === ":" && !inBracedStructuredColon;
        const keyInfo = needYamlIndent ? lineLeadingSpaces(keyBoundaryStart) : null;
        const keyBaseIndent = keyInfo
          ? (isBeforeKeySeqOnly(keyInfo.lineStart, keyBoundaryStart) ? keyBoundaryStart - keyInfo.lineStart : keyInfo.spaces)
          : 0;
        const skipInlineProps = (pos: number): number => {
          if (sep !== ":") return pos;
          let p = pos;
          while (p < n) {
            const propLen = matchYamlPropLen(p);
            if (propLen <= 0) break;
            p += propLen;
            while (p < n && isHorizontalSpace(input[p]!)) p++;
          }
          return p;
        };

        let valStart = i + 1;
        while (valStart < n && isHorizontalSpace(input[valStart]!)) valStart++;
        if (sep === ":" && !inBracedStructuredColon) {
          let p = valStart;
          let resolved = false;
          let nestedCollectionStart: { lineStart: number; spaces: number; minIndent: number; allowSameIndentSeq: boolean } | null = null;
          let crossedLine = false;
          while (p < n) {
            while (p < n && isHorizontalSpace(input[p]!)) p++;
            const beforeProps = p;
            p = skipInlineProps(p);
            if (p < n && input[p] === "#" && (p === i + 1 || p > beforeProps || isHorizontalSpace(input[p - 1]!) || crossedLine)) {
              while (p < n && !isLineBreak(input[p]!)) p++;
            }
            if (p < n && isLineBreak(input[p]!)) {
              const peek = skipCommentAndBlanks(p);
              if (peek >= n) break;
              const peekInfo = lineLeadingSpaces(peek);
              if (looksLikeYamlEntryStart(peek)) {
                const isSeqDash = /^-(?:[ \t\r\n]|$)/.test(input.slice(peek, Math.min(n, peek + 8)));
                const isNested = isSeqDash
                  ? peekInfo.spaces >= keyBaseIndent
                  : peekInfo.spaces > keyBaseIndent;
                if (isNested) {
                  const seqAtBase = isSeqDash && peekInfo.spaces === keyBaseIndent;
                  nestedCollectionStart = {
                    lineStart: peekInfo.lineStart,
                    spaces: peekInfo.spaces,
                    minIndent: seqAtBase ? keyBaseIndent : keyBaseIndent + 1,
                    allowSameIndentSeq: seqAtBase,
                  };
                }
                break;
              }
              const isBlockHead = input[peek] === "|" || input[peek] === ">";
              if (!isBlockHead && peekInfo.spaces <= keyBaseIndent) break;
              if (isBlockHead && peekInfo.spaces < keyInfo!.spaces) break;
              crossedLine = true;
              p = peek;
              continue;
            }
            if (p < n) {
              valStart = p;
              resolved = true;
            }
            break;
          }
          if (nestedCollectionStart) {
            let scanPos = nestedCollectionStart.lineStart;
            let lastContentEnd = -1;
            while (scanPos < n) {
              let spaces = 0;
              while (scanPos + spaces < n && input[scanPos + spaces] === " ") spaces++;
              let contentStart = scanPos + spaces;
              while (contentStart < n && isHorizontalSpace(input[contentStart]!)) contentStart++;
              let lineEnd = contentStart;
              while (lineEnd < n && !isLineBreak(input[lineEnd]!)) lineEnd++;
              const nextPos = lineEnd < n ? (input[lineEnd] === "\r" && input[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1) : n;
              if (lineEnd === contentStart || input[contentStart] === "#") {
                scanPos = nextPos;
                continue;
              }
              const sameSeqAtBase = nestedCollectionStart.allowSameIndentSeq
                && spaces === nestedCollectionStart.minIndent
                && /^-(?:[ \t\r\n]|$)/.test(input.slice(contentStart, Math.min(n, contentStart + 8)));
              if (!sameSeqAtBase && spaces < (nestedCollectionStart.allowSameIndentSeq ? nestedCollectionStart.minIndent + 1 : nestedCollectionStart.minIndent)) {
                break;
              }
              lastContentEnd = lineEnd;
              scanPos = nextPos;
            }
            if (lastContentEnd > nestedCollectionStart.lineStart) {
              const colRaw = input.slice(nestedCollectionStart.lineStart, lastContentEnd).trim();
              if (colRaw && !REDACTED_EXACT_RE.test(colRaw)) {
                out += input.slice(cursor, nestedCollectionStart.lineStart) + " ".repeat(nestedCollectionStart.spaces) + "[REDACTED:env_secret]";
                cursor = lastContentEnd;
                i = lastContentEnd - 1;
                count += 1;
              } else {
                i = lastContentEnd - 1;
              }
              continue;
            }
          }
          if (!resolved) continue;
        } else if (sep === ":" && inBracedStructuredColon) {
          const explicitJsColon = inspectFlowContext(i).isExplicitJs;
          let p = valStart;
          let propMatched = false;
          while (p < n) {
            while (p < n && isHorizontalSpace(input[p]!)) p++;
            const beforeProps = p;
            p = skipInlineProps(p);
            if (p > beforeProps) propMatched = true;
            if (p + 1 < n && input[p] === "/" && input[p + 1] === "*") {
              const closeIdx = input.indexOf("*/", p + 2);
              if (closeIdx >= 0) {
                let afterCmt = closeIdx + 2;
                while (afterCmt < n && (isHorizontalSpace(input[afterCmt]!) || isLineBreak(input[afterCmt]!))) afterCmt++;
                const nextCmtCh = afterCmt < n ? input[afterCmt]! : "";
                if (explicitJsColon || nextCmtCh === "[" || nextCmtCh === "{" || nextCmtCh === '"' || nextCmtCh === "'" || nextCmtCh === "`") {
                  p = closeIdx + 2;
                  propMatched = true;
                  continue;
                }
              }
            }
            if (explicitJsColon && p + 1 < n && input[p] === "/" && input[p + 1] === "/") {
              p += 2;
              while (p < n && !isLineBreak(input[p]!)) p++;
              propMatched = true;
              continue;
            }
            if (p < n && input[p] === "#" && (p > beforeProps || p === i + 1 || isHorizontalSpace(input[p - 1]!))) {
              while (p < n && !isLineBreak(input[p]!)) p++;
            }
            if (p < n && isLineBreak(input[p]!)) {
              p = skipCommentAndBlanks(p);
              continue;
            }
            break;
          }
          if (p < n && input[p] !== "," && input[p] !== "}" && input[p] !== "]") {
            valStart = p;
          } else if (!propMatched) {
            continue;
          }
        } else if (sep === "=" && explicitCodeEq) {
          let peek = valStart;
          while (peek < n) {
            while (peek < n && (isHorizontalSpace(input[peek]!) || isLineBreak(input[peek]!))) peek++;
            if (peek + 1 < n && input[peek] === "/") {
              if (input[peek + 1] === "/") { peek += 2; while (peek < n && !isLineBreak(input[peek]!)) peek++; continue; }
              if (input[peek + 1] === "*") { const ec = input.indexOf("*/", peek + 2); peek = ec >= 0 ? ec + 2 : n; continue; }
            }
            break;
          }
          if (peek < n && !/^(?:export|const|let|var|function|class|return|if|for|while)[ \t\b]/.test(input.slice(peek, peek + 16))) {
            valStart = peek;
          }
        } else if (valStart < n && isLineBreak(input[valStart]!)) {
          let peek = valStart;
          while (peek < n && (isHorizontalSpace(input[peek]!) || isLineBreak(input[peek]!))) peek++;
          if (quotedLiteralPrefixLen(peek) !== null) {
            valStart = peek;
          }
        }
        if (valStart >= n || (isLineBreak(input[valStart]!) && !inBracedStructuredColon)) continue;

        const yamlBlock = sep === ":" && !inBracedStructuredColon
          ? scanYamlBlockScalar(valStart, keyBoundaryStart)
          : null;
        if (yamlBlock) {
          if (yamlBlock.kind === "empty") {
            i = yamlBlock.afterHeader - 1;
            continue;
          }
          const blockRaw = input.slice(yamlBlock.afterHeader, yamlBlock.end).trim();
          if (!blockRaw || REDACTED_EXACT_RE.test(blockRaw)
            || (!blockRaw.includes("\n") && ENV_PLACEHOLDER_SAFE_VALUE_RE.test(blockRaw))) {
            i = yamlBlock.end - 1;
            continue;
          }
          out += input.slice(cursor, yamlBlock.afterHeader) + " ".repeat(yamlBlock.indent) + "[REDACTED:env_secret]";
          cursor = yamlBlock.end;
          i = yamlBlock.end - 1;
          count += 1;
          continue;
        }

      const isJsMemberContinuationAfter = (pos: number, explicitJs: boolean): boolean => {
        let p = pos;
        while (p < n) {
          while (p < n && (isHorizontalSpace(input[p]!) || isLineBreak(input[p]!))) p++;
          if (explicitJs && p + 1 < n && input[p] === "/") {
            if (input[p + 1] === "/") {
              p += 2;
              while (p < n && !isLineBreak(input[p]!)) p++;
              continue;
            }
            if (input[p + 1] === "*") {
              const endC = input.indexOf("*/", p + 2);
              p = endC >= 0 ? endC + 2 : n;
              continue;
            }
          }
          break;
        }
        if (p >= n) return false;
        const ch = input[p]!;
        if (ch === "," || ch === "}" || ch === "]" || ch === ";") return false;
        if (ch === "+" || ch === "(" || ch === "[" || ch === "?" || ch === "&" || ch === "|" || ch === "*" || ch === "%" || ch === "`") {
          return true;
        }
        if (ch === "." && input.slice(p, p + 3) !== "...") return true;
        if (ch === "/" && input[p + 1] !== "/" && input[p + 1] !== "*") return true;
        return explicitJs && ch !== "#";
      };
      const validPrefixedStringClose = (afterQ: number, explicitCode: boolean): boolean => {
        if (explicitCode) return true;
        let wsEnd = afterQ;
        while (wsEnd < n && isHorizontalSpace(input[wsEnd]!)) wsEnd++;
        if (wsEnd === afterQ) {
          return afterQ >= n || isLineBreak(input[afterQ]!);
        }
        return wsEnd >= n || isLineBreak(input[wsEnd]!) || input[wsEnd] === "#" || startsWithEnvAssignment(wsEnd);
      };
      const isYamlFlowQuoteClose = (backslashPos: number, quoteOriginPos: number): boolean => {
        const flowCtx = inspectFlowContext(quoteOriginPos);
        return isYamlFlowQuoteCloseWithCtx(backslashPos, flowCtx.directOpener, flowCtx.isExplicitJs);
      };
      const explicitJsMember = inBracedStructuredColon && inspectFlowContext(valStart).isExplicitJs;
      const scanCompositeValue = (pos: number, allowJsRegex: boolean): { end: number; closed: boolean } | null => {
        if (pos >= n || (input[pos] !== "[" && input[pos] !== "{")) return null;
        const stack: string[] = [];
        let j = pos;
        while (j < n) {
          const ch = input[j]!;
          if (ch === "`") {
            j = scanTemplateLiteral(j).end;
            continue;
          }
          if (ch === '"' || ch === "'") {
            const qChar = ch;
            const qOrigin = j;
            j++;
            while (j < n) {
              const c = input[j]!;
              if (c === "\\" && j + 1 < n) {
                if (qChar === "'" && input[j + 1] === "'" && isYamlFlowQuoteClose(j, qOrigin)) {
                  j++;
                  continue;
                }
                if (input[j + 1] === "\r" && input[j + 2] === "\n") { j += 3; continue; }
                j += 2;
                continue;
              }
              if (qChar === "'" && c === "'" && input[j + 1] === "'") { j += 2; continue; }
              if (c === qChar) { j++; break; }
              j++;
            }
            continue;
          }
          if (ch === "/" && j + 1 < n) {
            if (input[j + 1] === "/") {
              j += 2;
              while (j < n && !isLineBreak(input[j]!)) j++;
              continue;
            }
            if (input[j + 1] === "*") {
              j += 2;
              while (j + 1 < n && !(input[j] === "*" && input[j + 1] === "/")) j++;
              j = j + 1 < n ? j + 2 : n;
              continue;
            }
            if (allowJsRegex && isRegexPrecedingCharOrKeyword(j, pos)) {
              const rxEnd = scanRegexLiteral(j);
              if (rxEnd !== null) { j = rxEnd; continue; }
            }
          }
          if (ch === "#" && j > pos && (isHorizontalSpace(input[j - 1]!) || isLineBreak(input[j - 1]!))) {
            while (j < n && !isLineBreak(input[j]!)) j++;
            continue;
          }
          if (ch === "[" || ch === "{") { stack.push(ch); j++; continue; }
          if (ch === "]" || ch === "}") {
            const expected = ch === "]" ? "[" : "{";
            if (stack.length > 0 && stack[stack.length - 1] === expected) {
              stack.pop();
              j++;
              if (stack.length === 0) return { end: j, closed: true };
              continue;
            }
            return { end: n, closed: false };
          }
          j++;
        }
        return { end: n, closed: false };
      };
      const composite = scanCompositeValue(valStart, explicitJsMember || explicitCodeEq);
      if (composite) {
        const afterComp = composite.end < n ? input[composite.end]! : "";
        const allowStructuredTerm = sep === ":" || explicitCodeEq;
        let wsAfterComp = composite.end;
        while (wsAfterComp < n && isHorizontalSpace(input[wsAfterComp]!)) wsAfterComp++;
        const envWsTerminated = wsAfterComp > composite.end && (
          wsAfterComp >= n
          || isLineBreak(input[wsAfterComp]!)
          || input[wsAfterComp] === "#"
          || startsWithEnvAssignment(wsAfterComp)
        );
        const validCompEnd = !composite.closed
          || composite.end >= n
          || isLineBreak(afterComp)
          || envWsTerminated
          || (allowStructuredTerm && (
            isHorizontalSpace(afterComp)
            || afterComp === ","
            || afterComp === "}"
            || afterComp === "]"
            || afterComp === ";"
            || (afterComp === "/" && (input[composite.end + 1] === "/" || input[composite.end + 1] === "*"))
          ));
        const jsContAfterComposite = (inBracedStructuredColon || explicitCodeEq) && composite.closed
          && isJsMemberContinuationAfter(composite.end, explicitJsMember || explicitCodeEq);
        if (validCompEnd && !jsContAfterComposite) {
          const compositeRaw = input.slice(valStart, composite.end).trim();
          if (REDACTED_EXACT_RE.test(compositeRaw)) {
            if (composite.closed) i = composite.end - 1;
            continue;
          }
          const innerComposite = composite.closed ? input.slice(valStart + 1, composite.end - 1).trim() : compositeRaw;
          if (!innerComposite) {
            i = composite.end - 1;
            continue;
          }
          out += input.slice(cursor, valStart) + "[REDACTED:env_secret]";
          cursor = composite.end;
          i = composite.closed ? composite.end - 1 : composite.end;
          count += 1;
          continue;
        }
      }

      // Python raw/f-string/byte prefixes apply only to `=` assignments; YAML (`:`) requires quote at offset 0.
      const valChar = valStart < n ? input[valStart] : undefined;
      const qPrefixLen = sep === ":"
        ? (valChar === '"' || valChar === "'" || (inBracedStructuredColon && valChar === "`") ? 0 : null)
        : quotedLiteralPrefixLen(valStart);
        const quotePos = qPrefixLen !== null ? valStart + qPrefixLen : -1;
        const q = quotePos >= 0 ? input[quotePos] : undefined;
        const tripleDelim =
          sep === "=" && qPrefixLen !== null && !(qPrefixLen === 0 && q === "`")
          && (q === '"' || q === "'") && quotePos + 2 < n && input[quotePos + 1] === q && input[quotePos + 2] === q
            ? q.repeat(3)
            : null;
        if (tripleDelim && q) {
          let j = quotePos + 3;
          let closed = false;
          while (j < n) {
            const ch = input[j]!;
            if (ch === "\\" && j + 1 < n) {
              if (input[j + 1] === "\r" && input[j + 2] === "\n") { j += 3; continue; }
              j += 2;
              continue;
            }
            if (ch === q && input[j + 1] === q && input[j + 2] === q) { closed = true; break; }
            j++;
          }
          const inner = input.slice(quotePos + 3, j);
          const trimmed = inner.trim();
          const allowQuotedPlaceholder = !inBracedStructuredColon && ENV_PLACEHOLDER_SAFE_VALUE_RE.test(trimmed);
          if (!trimmed || REDACTED_EXACT_RE.test(trimmed) || allowQuotedPlaceholder) {
            if (closed) { i = j + 2; }
            continue;
          }
          if (closed) {
            out += input.slice(cursor, quotePos + 3) + "[REDACTED:env_secret]" + tripleDelim;
            cursor = j + 3;
            i = j + 2;
            count += 1;
          } else {
            out += input.slice(cursor, quotePos + 3) + "[REDACTED:env_secret]";
            cursor = j;
            i = j - 1;
            count += 1;
          }
          continue;
        } else if (q === "`" && qPrefixLen === 0) {
          const tpl = scanTemplateLiteral(quotePos);
          const j = tpl.closed ? tpl.end - 1 : tpl.end;
          const closed = tpl.closed;
          const jsContAfterTpl = (inBracedStructuredColon || explicitCodeEq) && closed
            && isJsMemberContinuationAfter(j + 1, explicitJsMember || explicitCodeEq);
          const tplAttachedTail = sep === "=" && !explicitCodeEq && (
            !closed
            || (j + 1 < n && (() => {
              const nextC = input[j + 1]!;
              return !isHorizontalSpace(nextC) && !isLineBreak(nextC) && !"#;,}])".includes(nextC);
            })())
          );
          if (!jsContAfterTpl && !tplAttachedTail) {
            const inner = input.slice(quotePos + 1, j);
            const trimmed = inner.trim();
            const allowQuotedPlaceholder = !inBracedStructuredColon && ENV_PLACEHOLDER_SAFE_VALUE_RE.test(trimmed);
            if (!trimmed || REDACTED_EXACT_RE.test(trimmed) || allowQuotedPlaceholder) {
              if (closed) { i = j; }
              continue;
            }
            if (closed) {
              out += input.slice(cursor, quotePos + 1) + "[REDACTED:env_secret]" + "`";
              cursor = j + 1;
              i = j;
              count += 1;
            } else {
              out += input.slice(cursor, quotePos + 1) + "[REDACTED:env_secret]";
              cursor = j;
              i = j - 1;
              count += 1;
            }
            continue;
          }
        } else if (q === '"' || q === "'") {
          let j = quotePos + 1;
          let closed = false;
          const isYamlBlockSingleQuote = sep === ":" && !inBracedStructuredColon && q === "'";
          const isYamlFlowSingleQuote = sep === ":" && inBracedStructuredColon && q === "'";
          while (j < n) {
            const ch = input[j]!;
            if (isYamlBlockSingleQuote) {
              if (ch === "'") {
                if (input[j + 1] === "'") { j += 2; continue; }
                closed = true;
                break;
              }
              j++;
              continue;
            }
            if (isYamlFlowSingleQuote) {
              if (ch === "'") {
                if (input[j + 1] === "'") { j += 2; continue; }
                closed = true;
                break;
              }
              if (ch === "\\" && j + 1 < n) {
                const nextCh = input[j + 1]!;
                if (nextCh === "'") {
                  if (isYamlFlowQuoteClose(j, quotePos)) {
                    j += 1;
                    continue;
                  }
                  j += 2;
                  continue;
                }
                if (nextCh === "\r" && input[j + 2] === "\n") { j += 3; continue; }
                j += 2;
                continue;
              }
              j++;
              continue;
            }
            if (ch === "\\" && j + 1 < n) {
              if (input[j + 1] === "\r" && input[j + 2] === "\n") { j += 3; continue; }
              j += 2;
              continue;
            }
            if (ch === q) { closed = true; break; }
            j++;
          }
          const jsContAfterQuote = (inBracedStructuredColon || explicitCodeEq) && closed
            && isJsMemberContinuationAfter(j + 1, explicitJsMember || explicitCodeEq);
          const hasAttachedTail = sep === "=" && !explicitCodeEq && (
            !closed
            || (j + 1 < n && (() => {
              const nextC = input[j + 1]!;
              return !isHorizontalSpace(nextC) && !isLineBreak(nextC) && !"#;,}])".includes(nextC);
            })())
          );
          const prefixedUnclosedOrTrailing = qPrefixLen !== null && qPrefixLen > 0
            && (!closed || !validPrefixedStringClose(j + 1, explicitCodeEq));
          if (!jsContAfterQuote && !hasAttachedTail && !prefixedUnclosedOrTrailing) {
            const inner = input.slice(quotePos + 1, j);
            const trimmed = inner.trim();
            const allowQuotedPlaceholder = !inBracedStructuredColon && ENV_PLACEHOLDER_SAFE_VALUE_RE.test(trimmed);
            if (!trimmed || REDACTED_EXACT_RE.test(trimmed) || allowQuotedPlaceholder) {
              if (closed) { i = j; }
              continue;
            }
            if (closed) {
              out += input.slice(cursor, quotePos + 1) + "[REDACTED:env_secret]" + q;
              cursor = j + 1;
              i = j;
              count += 1;
            } else {
              out += input.slice(cursor, quotePos + 1) + "[REDACTED:env_secret]";
              cursor = j;
              i = j - 1;
              count += 1;
            }
            continue;
          }
        }
        if (true) {
          let j = valStart;
          let hitInlineComment = false;
          const isYamlPlain = sep === ":" && !inBracedStructuredColon;
          let isDotenvExportLine = false;
          if (sep === "=" && !inBracedStructuredColon && !explicitCodeEq) {
            let ls = keyBoundaryStart;
            while (ls > minScanBound && !isLineBreak(input[ls - 1]!)) ls--;
            let pExp = ls;
            while (pExp < keyBoundaryStart && isHorizontalSpace(input[pExp]!)) pExp++;
            if (pExp + 7 <= keyBoundaryStart && input.slice(pExp, pExp + 6) === "export" && isHorizontalSpace(input[pExp + 6]!)) {
              let afterExp = pExp + 7;
              while (afterExp < keyBoundaryStart && isHorizontalSpace(input[afterExp]!)) afterExp++;
              isDotenvExportLine = afterExp === keyBoundaryStart;
            }
          }
          if (inBracedStructuredColon || explicitCodeEq) {
            const codeMode = !inBracedStructuredColon && explicitCodeEq;
            const explicitJsExpr = codeMode || inspectFlowContext(valStart).isExplicitJs;
            const exprStack: string[] = [];
            let ternaryDepth = 0;
            let contEnd = j;
            let lastCodeTokEnd = j;
            while (j < n) {
              const ch = input[j]!;
              if (exprStack.length === 0) {
                if (codeMode && (ch === ";" || ch === "," || ch === "}" || ch === "]")) break;
                if (!codeMode && (ch === "," || ch === "}" || ch === "]")) break;
                if (!explicitJsExpr && ch === "#" && j > valStart && isHorizontalSpace(input[j - 1]!)) break;
              }
              if (ch === "`") {
                j = scanTemplateLiteral(j).end;
                contEnd = j;
                lastCodeTokEnd = j;
                continue;
              }
              if (ch === '"' || ch === "'") {
                const qChar = ch;
                const qOrigin = j;
                j++;
                while (j < n) {
                  const c = input[j]!;
                  if (c === "\\" && j + 1 < n) {
                    if (qChar === "'" && input[j + 1] === "'" && isYamlFlowQuoteClose(j, qOrigin)) {
                      j++;
                      continue;
                    }
                    if (input[j + 1] === "\r" && input[j + 2] === "\n") { j += 3; continue; }
                    j += 2;
                    continue;
                  }
                  if (qChar === "'" && c === "'" && input[j + 1] === "'") { j += 2; continue; }
                  if (c === qChar) { j++; break; }
                  j++;
                }
                contEnd = j;
                lastCodeTokEnd = j;
                continue;
              }
              if (explicitJsExpr && ch === "/" && j + 1 < n) {
                if (input[j + 1] === "/") {
                  j += 2;
                  while (j < n && !isLineBreak(input[j]!)) j++;
                  continue;
                }
                if (input[j + 1] === "*") {
                  const closeCmt = input.indexOf("*/", j + 2);
                  if (closeCmt >= 0) {
                    j = closeCmt + 2;
                    contEnd = j;
                    continue;
                  }
                  j = n;
                  contEnd = n;
                  break;
                }
                if (isRegexPrecedingCharOrKeyword(j, valStart)) {
                  const rxEnd = scanRegexLiteral(j);
                  if (rxEnd !== null) {
                    j = rxEnd;
                    contEnd = j;
                    lastCodeTokEnd = j;
                    continue;
                  }
                }
              }
              if (explicitJsExpr && ch === "?") {
                if (input[j + 1] === "?" || input[j + 1] === ".") {
                  j += input[j + 1] === "?" && input[j + 2] === "=" ? 3 : 2;
                  contEnd = j;
                  lastCodeTokEnd = j;
                  continue;
                }
                ternaryDepth += 1;
                j++;
                contEnd = j;
                lastCodeTokEnd = j;
                continue;
              }
              if (explicitJsExpr && ch === ":" && ternaryDepth > 0) {
                ternaryDepth -= 1;
                j++;
                contEnd = j;
                lastCodeTokEnd = j;
                continue;
              }
              if (ch === "(" || ch === "[" || ch === "{") {
                exprStack.push(ch);
                j++;
                contEnd = j;
                lastCodeTokEnd = j;
                continue;
              }
              if (ch === ")" || ch === "]" || ch === "}") {
                const expected = ch === ")" ? "(" : ch === "]" ? "[" : "{";
                if (exprStack.length > 0 && exprStack[exprStack.length - 1] === expected) {
                  exprStack.pop();
                  j++;
                  contEnd = j;
                  lastCodeTokEnd = j;
                  continue;
                }
              }
              if (isLineBreak(ch)) {
                if (exprStack.length > 0 || ternaryDepth > 0) {
                  j++;
                  continue;
                }
                let nextLine = ch === "\r" && input[j + 1] === "\n" ? j + 2 : j + 1;
                while (nextLine < n) {
                  while (nextLine < n && (isHorizontalSpace(input[nextLine]!) || isLineBreak(input[nextLine]!))) {
                    nextLine++;
                  }
                  if (explicitJsExpr && nextLine + 1 < n && input[nextLine] === "/") {
                    if (input[nextLine + 1] === "/") {
                      nextLine += 2;
                      while (nextLine < n && !isLineBreak(input[nextLine]!)) nextLine++;
                      continue;
                    }
                    if (input[nextLine + 1] === "*") {
                      const ec = input.indexOf("*/", nextLine + 2);
                      nextLine = ec >= 0 ? ec + 2 : n;
                      continue;
                    }
                  }
                  break;
                }
                if (nextLine >= n) break;
                const nextCh = input[nextLine]!;
                if (codeMode) {
                  const prevCh = lastCodeTokEnd > valStart ? input[lastCodeTokEnd - 1]! : "";
                  const prevOp = "+-*/%&|^=<>?:.".includes(prevCh);
                  let prevUnaryKw = false;
                  if (lastCodeTokEnd > valStart && isIdent(prevCh)) {
                    let wStart = lastCodeTokEnd - 1;
                    while (wStart >= valStart && isIdent(input[wStart]!)) wStart--;
                    const word = input.slice(wStart + 1, lastCodeTokEnd);
                    if ((wStart < valStart || input[wStart] !== ".")
                      && /^(?:await|typeof|void|yield|delete|new|in|instanceof)$/.test(word)) {
                      prevUnaryKw = true;
                    }
                  }
                  const nextOp = nextCh === "." || nextCh === "+" || nextCh === "-" || nextCh === "*" || nextCh === "/" || nextCh === "?"
                    || nextCh === ":" || nextCh === "(" || nextCh === "[" || nextCh === "`"
                    || input.slice(nextLine, nextLine + 2) === "&&" || input.slice(nextLine, nextLine + 2) === "||"
                    || input.slice(nextLine, nextLine + 2) === "??";
                  if (!prevOp && !prevUnaryKw && !nextOp) break;
                } else if (!explicitJsExpr) {
                  const nextLineRest = input.slice(nextLine, Math.min(n, nextLine + 512));
                  const looksFlowEntry = /^(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\r\n]|'')*'|[A-Za-z0-9_.-]+)[ \t]*:(?:[ \t\r\n]|$)/.test(nextLineRest);
                  if (nextCh === "," || nextCh === "}" || nextCh === "]" || nextCh === "#" || looksFlowEntry) {
                    break;
                  }
                } else if (nextCh === "," || nextCh === "}" || nextCh === "]") {
                  break;
                }
                j = nextLine;
                contEnd = j;
                continue;
              }
              j++;
              if (!isHorizontalSpace(ch)) {
                contEnd = j;
                lastCodeTokEnd = j;
              }
            }
            j = contEnd;
          } else {
            while (j < n) {
              const ch = input[j]!;
              if (isLineBreak(ch)) break;
              if (!isYamlPlain && (ch === '"' || ch === "'" || ch === "`")) {
                if (ch === "`") {
                  j = scanTemplateLiteral(j).end;
                } else {
                  const qc = ch;
                  j++;
                  while (j < n) {
                    const c = input[j]!;
                    if (c === "\\" && j + 1 < n) { j += 2; continue; }
                    if (isLineBreak(c)) break;
                    if (c === qc) { j++; break; }
                    j++;
                  }
                }
                continue;
              }
              if ((isYamlPlain || isDotenvExportLine) && ch === "#" && j > valStart && isHorizontalSpace(input[j - 1]!)) {
                hitInlineComment = true;
                break;
              }
              if (isDotenvExportLine && ch === ";") break;
              if (isHorizontalSpace(ch)) {
                let endWs = j;
                while (endWs < n && isHorizontalSpace(input[endWs]!)) endWs++;
                if (!isYamlPlain && startsWithEnvAssignment(endWs)) break;
                if (endWs >= n || isLineBreak(input[endWs]!) || ((isYamlPlain || isDotenvExportLine) && input[endWs] === "#") || (isDotenvExportLine && input[endWs] === ";")) {
                  if (endWs < n && input[endWs] === "#") hitInlineComment = true;
                  break;
                }
                j = endWs;
                continue;
              }
              j++;
            }
          }
          let eolAfterFirst = j;
          while (eolAfterFirst < n && isHorizontalSpace(input[eolAfterFirst]!)) eolAfterFirst++;
          const firstLineRaw = input.slice(valStart, j).trim();
          if (
            isYamlPlain
            && !hitInlineComment
            && eolAfterFirst < n
            && isLineBreak(input[eolAfterFirst]!)
            && firstLineRaw.length > 0
            && firstLineRaw !== "{"
            && firstLineRaw !== "["
          ) {
            let contEnd = j;
            let p = input[eolAfterFirst] === "\r" && input[eolAfterFirst + 1] === "\n" ? eolAfterFirst + 2 : eolAfterFirst + 1;
            const minPlainIndent = keyBaseIndent + 1;
            while (p < n) {
              let spaces = 0;
              while (p + spaces < n && input[p + spaces] === " ") spaces++;
              let scan = p + spaces;
              while (scan < n && isHorizontalSpace(input[scan]!)) scan++;
              let lineEnd = scan;
              while (lineEnd < n && !isLineBreak(input[lineEnd]!)) lineEnd++;
              const nextPos = lineEnd < n ? (input[lineEnd] === "\r" && input[lineEnd + 1] === "\n" ? lineEnd + 2 : lineEnd + 1) : n;
              if (lineEnd === scan) {
                p = nextPos;
                continue;
              }
              if (spaces < minPlainIndent || input[scan] === "#") break;
              let cEnd = scan;
              let cComment = false;
              while (cEnd < lineEnd) {
                if (input[cEnd] === "#" && cEnd > scan && isHorizontalSpace(input[cEnd - 1]!)) {
                  cComment = true;
                  break;
                }
                cEnd++;
              }
              while (cEnd > scan && isHorizontalSpace(input[cEnd - 1]!)) cEnd--;
              if (cEnd > scan) contEnd = cEnd;
              if (cComment) break;
              p = nextPos;
            }
            j = contEnd;
          }
          const rawVal = input.slice(valStart, j);
          const trimmed = rawVal.trim();
          if (!trimmed || REDACTED_EXACT_RE.test(trimmed) || ENV_UNQUOTED_SAFE_VALUE_RE.test(trimmed)) continue;
          if (!inBracedStructuredColon && (trimmed === "{" || trimmed === "[")) continue;
          out += input.slice(cursor, valStart) + "[REDACTED:env_secret]";
          cursor = j;
          i = j - 1;
          count += 1;
        }
      }
      if (count === 0) return { text: input, count: 0 };
      return { text: out + input.slice(cursor), count };
    },
  },
];

export function redactPortableHandoffSecrets(
  text: string,
  field = "text",
): Readonly<{ text: string; redactions: readonly PortableHandoffRedactionRecord[] }> {
  let current = text;
  const redactions: PortableHandoffRedactionRecord[] = [];
  for (const rule of PORTABLE_SECRET_RULES) {
    const res = rule.apply(current);
    current = res.text;
    if (res.count > 0) {
      redactions.push({
        field,
        kind: rule.kind,
        placeholder: rule.placeholder,
        reason: rule.reason,
        count: res.count,
      });
    }
  }
  return { text: current, redactions };
}

export type PortableHandoffV1Shape = Readonly<{
  schemaVersion: "portable-handoff-v1";
  handoffId: string;
  matterId: string;
  matterRevision: number;
  from: { engine: SchedulerEngineId; computerId: string; sessionId: string };
  to: { engine: SchedulerEngineId; computerId: string; sessionId?: string };
  reason: PortableHandoffReason;
  tokenBudget: number;
  estimatedTokens: number;
  sections: PortableHandoffSections;
  fidelity: PortableHandoffPacketV2["fidelity"];
  redactions: readonly PortableHandoffRedactionRecord[];
  createdAtMs: number;
}>;

// Handoff and native admission

export type HandoffPortableTokenReceipt = Readonly<{
  receiptId: string;
  taskId: string;
  operationId: string;
  stepId: string;
  participantId: string;
  reservationId: string | null;
  dispatchAdmittedSeq: number | null;
  budgetGeneration: number;
  category: BudgetCategory;
  phaseTag: BudgetPhaseTag;
  engine: SchedulerEngineId | "deterministic_rule";
  nativeSessionId: string | null;
  nativeUsageRef: string | null;
  rawUsage: PortableRawUsageBreakdown | null;
  tokens: number | null;
  usageIncomplete?: true;
  incurredBeforeHaltHint?: boolean;
  at: number;
}>;

export type HandoffBudgetEventRecord =
  | Readonly<{ seq: number; at: number; type: "budget.configured"; taskId: string; maxTokens: number; budgetGeneration: number }>
  | Readonly<{ seq: number; at: number; type: "budget.reserved"; dispatchId?: string; executorDigest?: string; taskId: string; operationId: string; reservationId: string; reservedSeq: number; budgetGeneration: number; reservedTokens: number }>
  | Readonly<{ seq: number; at: number; type: "budget.operation_cancelled" | "budget.handoff_accepted" | "budget.handoff_rejected"; taskId: string; operationId: string; dispatchId: string }>
  | Readonly<{ seq: number; at: number; type: "budget.queue_revoked"; taskId: string; operationId: string; previousDispatchId: string; queueTicketDigest: string; reason?: "cancelled" | "stale_revision" }>
  | Readonly<{ seq: number; at: number; type: "budget.queue_enqueued"; taskId: string; operationId: string; previousDispatchId: string; queueTicketDigest: string }>
  | Readonly<{ seq: number; at: number; type: "budget.execution_claimed"; previousExecutorDigest?: string; taskId: string; operationId: string; reservationId: string; executorDigest: string }>
  | Readonly<{ seq: number; at: number; type: "budget.send_admitted"; executorDigest?: string; pendingBridgeConfirmation?: boolean; taskId: string; operationId: string; dispatchId: string; reservationId: string; dispatchAdmittedSeq: number; budgetGeneration: number }>
  | Readonly<{ seq: number; at: number; type: "budget.send_confirmed"; pendingPreWrite?: boolean; executorDigest?: string; taskId: string; operationId: string; reservationId: string; dispatchAdmittedSeq: number }>
  | Readonly<{ seq: number; at: number; type: "budget.send_finalized"; executorDigest?: string; taskId: string; operationId: string; reservationId: string; dispatchAdmittedSeq: number }>
  | Readonly<{ seq: number; at: number; type: "budget.released"; executorDigest?: string;
      /** One durable release also reissues the original ticket at seq + 1. */
      reissue?: Readonly<{ previousDispatchId: string; queueTicketDigest: string }>;
      taskId: string; operationId: string; reservationId: string; reason: "cancelled" | "refused" | "settled" | "queue_expired" }>
  | (HandoffPortableTokenReceipt & { seq: number; type: "budget.receipt"; admittedPostHaltLateSettlement: boolean })
  | Readonly<{ seq: number; at: number; type: "budget.halted"; operationId?: string; taskId: string; haltSeq: number; budgetGeneration: number; reason: "budget_exceeded"; usedTokens: number; maxTokens: number }>
  | Readonly<{ seq: number; at: number; type: "budget.refused"; operationId: string; taskId: string; budgetGeneration: number }>
  | Readonly<{ seq: number; at: number; type: "budget.resumed_approved"; taskId: string; overrideGrantId: string; budgetGeneration: number; oldMaxTokens: number; newMaxTokens: number; approvedByUserId: string }>;

export interface HandoffTaskBudgetPort {
  configureTask(taskId: string, maxTokens: number): TaskBudgetReadonlyView;
  readonlyView(taskId: string): TaskBudgetReadonlyView;
  reserveBudget(taskId: string, operationId: string, estimatedTokens: number,
    owner?: Readonly<{ dispatchId: string; executorId: string }>):
    | { allowed: true; reservationId: string; reservedSeq: number; budgetGeneration: number; remainingAfterReserve: number }
    | { allowed: false; reason: "budget_exceeded" | "task_halted" | "operation_already_reserved"; usedTokens: number; reservedTokens: number; maxTokens: number };
  /** Runtime identity shared only by controllers using the same live ledger. */
  readonly budgetAuthority: object;
  beginInitialDispatch(taskId: string, operationId: string, dispatchId: string, executorId: string): (() => void) | null;
  reserveControlledBudget(request: Readonly<{ taskId: string; operationId: string; estimatedTokens: number;
    dispatchId: string; executorId: string }>): ReturnType<HandoffTaskBudgetPort["reserveBudget"]>;
  /** Run stillPending after injected callbacks and immediately before the atomic ledger check. */
  acceptDelivered(request: DeliveryOwner, stillPending?: () => boolean): boolean;
  rejectDelivered?(request: DeliveryOwner): boolean;
  cancelDelivered(request: DeliveryOwner): boolean;
  cancelBeforeReserve(taskId: string, operationId: string, dispatchId: string, executorId: string): void;
  revokeQueueTicket?(taskId: string, operationId: string, previousDispatchId: string, queueTicket: string, reason?: "cancelled" | "stale_revision"): boolean;
  recordQueueEnqueue?(taskId: string, operationId: string, previousDispatchId: string, queueTicket: string, executorId?: string): boolean;
  recoverSettlementOwner?(taskId: string, operationId: string, reservationId: string, executorId: string): boolean;
  claimReadyReservation?(taskId: string, operationId: string, reservationId: string, executorId: string, successorOwner?: string): boolean;
  /** Tentative until the owner confirms and finalizes the native write. */
  admitBridgeSend(
    taskId: string,
    operationId: string,
    dispatchId: string,
    reservationId: string,
    expectedBudgetGeneration: number,
    executorId?: string,
  ):
    | { admitted: true; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { admitted: false; reason: "task_halted" | "reservation_missing_or_released" | "generation_mismatch" | "budget_exceeded" };
  confirmBridgeSend(taskId: string, operationId: string, reservationId: string, seq: number, executorId?: string, pendingPreWrite?: boolean): boolean;
  /** Confirmation always leaves settlement blocked until this explicit commit. */
  finalizeBridgeSend(taskId: string, operationId: string, reservationId: string, seq: number, executorId?: string): boolean;
  settleBudget(receipt: HandoffPortableTokenReceipt, settlementOwner?: string): {
    duplicate: boolean;
    haltedNow: boolean;
    settledAs: "active" | "admitted_late_in_flight" | "rejected_unreserved_or_unadmitted_post_halt";
  };
  verifyReservationActive(taskId: string, operationId: string, reservationId: string): boolean;
  releaseControlledReservation(request: Readonly<{ taskId: string; operationId: string; reservationId: string;
    reason: "cancelled" | "refused" | "queue_expired"; executorId: string }>): void;
  releaseReservation(taskId: string, operationId: string, reservationId: string, reason: "cancelled" | "refused" | "queue_expired", executorId?: string): void;
  approveBudgetResume(
    taskId: string,
    grant: BudgetOverrideGrant,
    hostAuth: HostAuthContext,
    now: number,
  ): { resumed: boolean; maxTokens: number; budgetGeneration: number; reason?: string };
  listEvents(taskId: string): readonly HandoffBudgetEventRecord[];
}

export type HandoffAuthorizedStepExecutionContractV2 = Readonly<{
  planId: string;
  matterId: string;
  matterRevision: number;
  stepId: string;
  operationId: string;
  index: number;
  act: string;
  kind: PortableStepKind;
  size: PortableStepSize;
  role: "owner" | "worker" | "reviewer";
  participantId: string;
  workspaceDir: string;
  brief: string;
  acceptanceCriteria: readonly string[];
  hardConstraints: readonly string[];
  forbiddenActions: readonly string[];
  touchScope: readonly string[];
  readOnly: boolean;
  clarified: true;
  requiresConfirmBeforeSideEffect: boolean;
  expectedAuthorizationRevision: number;
  approvalGrant: ApprovalGrant | null;
  excludeEngines: readonly SchedulerEngineId[];
  pinnedEngine?: SchedulerEngineId;
  requiresPledge: boolean;
  inputs: readonly number[];
  requiredForAcceptance: boolean;
  cancelledInRevision?: number;
}>;

export type HandoffDispatchDecisionPacketV2 = Readonly<{
  /** On dequeue the issued decision carries the same reservation as the port result. */
  dequeue?: Readonly<{ reservationId: string; budgetGeneration: number }>;
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  taskId: string;
  snapshotDigest: string;
  authorizationRevision: number;
  policyVersion: string;
  decidedAt: number;
  decisionKind: DispatchDecisionKind;
  stepContract: HandoffAuthorizedStepExecutionContractV2;
  requestedTarget: Readonly<{
    accountScope: string | null;
    computerId: string | null;
    engine: SchedulerEngineId | null;
    sessionId: string | null;
    pinLevel: "none" | "computer" | "engine" | "session";
    allowEngineFallback: boolean;
    allowCrossComputer: boolean;
    defaultComputerId: string | null;
  }>;
  selectedTarget: Readonly<{
    accountScope: string | null;
    computerId: string;
    engine: SchedulerEngineId;
    model: string | null;
    sessionId: string | null;
    action: PortableDispatchAction;
    substitutedFrom?: SchedulerEngineId;
    substitutedReason?: string;
    substitutedQuotaPercent?: number;
    userVisibleAuditNote?: string;
  }> | null;
  candidates: readonly PortableCandidateSnapshot[];
  clarification?: Readonly<{ reasonCode: "ambiguous_tie" | "insufficient_evidence"; question: string; candidateRefs: readonly SessionRef[] }>;
  refusal?: Readonly<{
    status: "target_unavailable" | "budget_exceeded" | "contract_cancelled" | "approval_required";
    cause: PortableUnavailableCause | "budget_exceeded" | "cancelled" | "missing_approval_grant" | "policy_auto_not_allowed" | "authorization_revision_stale";
  }>;
  costEstimate: Readonly<{
    budget1xTokens: number;
    billing8xTokens: number | null;
    threeWay?: SessionCostComparison;
    shadowAdvice?: PortableShadowAdviceSummary | null;
  }>;
  handoffMode: "delta_only" | "hot_brief" | "portable_packet";
  reason: string;
}>;

export type HandoffAcceptanceCredential = Readonly<{
  acceptedWorkspaceDir?: string;
  handoffId: string;
  matterId: string;
  acknowledgedRevision: number;
  acceptedBy: SessionRef;
  operationId: string;
  acceptedAt: number;
}>;

export interface HandoffLifecyclePort {
  bindDeliveredHandoff(handoffId: string, proof: HandoffDeliveryProof): boolean;
  bindOperation(handoffId: string, operationId: string, store: HandoffDispatchOperationStorePort, dispatchId: string,
    previousDispatchId?: string, queuedAtBudgetSeq?: number, initialPacket?: PortableHandoffPacketV2): boolean;
  isPendingDispatch(handoffId: string, operationId: string, dispatchId: string): boolean;
  ownsPending(handoffId: string, operationId: string, store: HandoffDispatchOperationStorePort, dispatchId: string): boolean;
  readMatterState?(matterId: string): { matterRevision: number; cancelled: boolean } | null;
  bindOpenNewNativeSession?(id: string, sessionId: string): boolean;
  persistPending(packet: PortableHandoffPacketV2): Promise<void>;
  markAccepted(
    credential: HandoffAcceptanceCredential,
    currentMatterRevision: number,
    matterCancelled: boolean,
  ): Promise<
    | { accepted: true; packet: PortableHandoffPacketV2 }
    | { accepted: false; reason: "not_found" | "not_delivered" | "already_resolved_or_cancelled" | "stale_revision" | "operation_mismatch" | "target_mismatch" | "self_target" }
  >;
  markRejected(handoffId: string, currentMatterRevision: number, reason: string, at: number): Promise<boolean>;
  markCancelled(handoffId: string, reason: string, at: number, ownsPending?: () => boolean): Promise<boolean>;
  recoverPending(handoffId: string): Promise<{ status: PortableMatterHandoffStatus; packet: PortableHandoffPacketV2 } | null>;
}

export type HandoffSourceEvidenceBundle =
  | Readonly<{ evidenceStatus: "not_applicable_open_new_no_prior_history" }>
  | Readonly<{
      evidenceStatus: "from_source_snapshot";
      sourceRef: SessionRef;
      sourceConstraintsHeadCount: number;
      sourceTotalConstraintsCount: number;
      expectedProtectedItemHashes?: readonly string[];
      evidenceResult: SessionEvidenceResultV2;
      snapshotPort?: SessionSnapshotPortV2;
      retrievalHint?: RetrievalHintFrom03;
    }>;

export type HandoffDispatchOperationStorePort = Readonly<{
  /** Bind the private executor before any reservation or claim can notify observers. */
  reserveAttempt(packet: HandoffDispatchDecisionPacketV2, budget?: HandoffTaskBudgetPort, executorId?: string): Promise<{ outcome: "reserved"; dequeueReservation?: DequeueReservation; successorOwner?: string } | { outcome: "conflict_existing"; existing: DeliveryReceiptV2 }>;
  bindExecutor(decision: HandoffDispatchDecisionPacketV2, budget: HandoffTaskBudgetPort, executorId: string): boolean;
  commitAttemptResult(
    dispatchId: string,
    operationId: string,
    receipt: DeliveryReceiptV2,
  ): Promise<{ committed: boolean; recordedLateFactAfterCancel: boolean }>;
  enqueueAtomic(
    packet: HandoffDispatchDecisionPacketV2,
    targetRef: SessionRef,
    queueOwner: "local_session_queue" | "bridge_native_queue",
    queueTicket: string,
    contentDigest?: string,
  ): Promise<DeliveryReceiptV2>;
  reReserveOnDequeue(
    targetRef: SessionRef,
    refreshedDecision: HandoffDispatchDecisionPacketV2,
    budget: HandoffTaskBudgetPort,
    proof?: DequeueProof,
    /** Required at runtime before consuming a ticket. Older ports may omit the argument. */
    liveInput?: Pick<DispatchExecutionInputV2, "handoff" | "hostAuth" | "trustedRecord" | "provenanceLabel">,
  ): Promise<DequeueReservation | { ok: false; reason: string }>;
  isOperationCancelled(operationId: string): boolean;
  linkHandoff(operationId: string, handoffId: string, lifecycle: HandoffLifecyclePort, packetDigest: string,
    sourceSession?: SessionRef, registerOwnership?: (ownsPending: () => boolean) => void, initialPacket?: PortableHandoffPacketV2, preparedBrief?: string): boolean;
  ownsReservation(operationId: string, reservationId: string, budget: HandoffTaskBudgetPort): boolean;
  deliveryProof(operationId: string, handoffId: string): HandoffDeliveryProof | null;
  deliveryResolution(operationId: string, dispatchId: string): "accepted" | "rejected" | "cancelled" | null;
  /** Undefined only before delivery, where no shared terminal is needed. */
  commitHandoffRejection?(operationId: string, handoffId: string, dispatchId: string): boolean | undefined;
  /** Forward the lifecycle binding guard to the final acceptance check. */
  commitHandoffAcceptance(credential: HandoffAcceptanceCredential, proof: HandoffDeliveryProof, stillPending?: () => boolean): boolean;
  /** Keep the executor capability inside the owning attempt for private checkpoint recovery. */
  admit(decision: HandoffDispatchDecisionPacketV2, seq: number, reservationId: string, executorId: string): boolean;
  recordAck(decision: HandoffDispatchDecisionPacketV2, ack: RawBridgeDeliveryAck): void;
  recordAcceptance?(receipt: DeliveryReceiptV2): void;
  markOperationCancelled(operationId: string, matterId: string, matterRevision: number, at: number): Promise<void>;
  isAuthorizedAndActive(
    contract: HandoffAuthorizedStepExecutionContractV2,
    decision: HandoffDispatchDecisionPacketV2,
    hostAuth: HostAuthContext,
    budget: HandoffTaskBudgetPort,
    reservationId: string | null,
    now: number,
    contentDigest?: string,
  ):
    | { ok: true }
    | { ok: false; cause: "cancelled" | "revoked" | "approval_missing" | "policy_auto_not_allowed" | "revision_stale" | "reservation_inactive" };
  lookupOperation(operationId: string): Promise<RawBridgeDeliveryAck | null>;
}>;

export interface DispatchExecutionInputV2 {
  dequeueReservation?: DequeueReservation;
  hostAuth: HostAuthContext;
  decision: HandoffDispatchDecisionPacketV2;
  handoff: HandoffPayloadInput;
  budget: HandoffTaskBudgetPort;
  provenanceLabel?: string;
  operationStore: HandoffDispatchOperationStorePort;
  /** Host-owned frozen evidence, separate from the untrusted handoff bundle. */
  trustedRecord?: TrustedProtectedSnapshotRecord;
  /** Forward all gate arguments. All controlled transports must register and run the commit immediately before writing. */
  transportDeliver: (payload: PreparedDeliveryPayload, admitWrite: (
    checkBridge?: () => boolean,
    registerUnwritten?: (rollback: () => void) => void,
    registerCommit?: (commit: () => boolean) => void,
  ) => boolean) => Promise<RawBridgeDeliveryAck>;
}

export type PreparedDeliveryPayload = Readonly<{
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  reservationId: string;
  dispatchAdmittedSeq: number;
  stepContract: HandoffAuthorizedStepExecutionContractV2;
  target: { accountScope: string | null; computerId: string; engine: SchedulerEngineId; sessionId: string | null; action: PortableDispatchAction };
  admissionPrecondition: HandoffBridgeAdmissionPrecondition;
  provenanceBanner: string;
  handoffPacket:
    | { mode: "delta_only"; stepBrief: string; revisionDelta?: string; hardConstraints: readonly string[]; forbiddenActions: readonly string[] }
    | { mode: "hot_brief"; briefText: string; briefTokens: number; preservesNegations: true }
    | { mode: "portable_packet"; packet: PortableHandoffPacketV2; handoffId: string };
  decoratedPrompt: string;
  expectedPromptSha256: string;
  redactionsApplied: readonly PortableHandoffRedactionRecord[];
}>;

export type RawBridgeDeliveryAck = Readonly<{
  operationId: string;
  dispatchId: string;
  transportStatus: "acked" | "queued" | "busy" | "waiting_user" | "revoked" | "cancelled" | "lease_conflict" | "target_unavailable" | "uncertain";
  deliveryId?: string | null;
  queueTicket?: string | null;
  nativeAccountScopePresent?: boolean;
  nativeAccountScope?: string | null;
  nativeComputerId?: string | null;
  nativeEngine?: SchedulerEngineId | null;
  nativeSessionId?: string | null;
  nativeTurnId?: string | null;
  handoffAcceptance?: HandoffAcceptanceCredential | null;
  lateDeliveredAfterCancel?: boolean;
  detail?: string;
}>;

/** Keep the forbidden action on its own line for exact evidence matching. */
export function handoffConstraintLines(hard: readonly string[], forbidden: readonly string[]) {
  return [...hard, ...forbidden.flatMap(action => ["Forbidden:", action])];
}

export function portableHandoffLines(s: PortableHandoffSections) {
  return [s.goal, ...s.hardConstraints, ...s.verifiedFacts, ...s.openQuestions,
    ...s.touchedFiles.map(f => [f.status, f.path, f.sha256].filter(Boolean).join(" ")),
    ...s.failedAttempts, ...s.verificationCommands, ...s.remainingSteps, ...s.evidenceRefs];
}

/** The two ledgers have different reservation IDs and banner spacing.
 * Bind the actual wire body after redaction, including protected history. */
export function handoffContentDigest(p: Pick<PreparedDeliveryPayload, "decoratedPrompt" | "handoffPacket" | "stepContract">) {
  const { hardConstraints, forbiddenActions } = p.stepContract;
  const h = p.handoffPacket;
  const content = h.mode === "portable_packet" ? { sections: h.packet.sections, source: h.packet.sourceEvidenceDigest }
    : h.mode === "hot_brief" ? h.briefText : h;
  const prompt = p.decoratedPrompt.replace(/\r\n?/g, "\n").replace(/^([^\n]+)\n\n/, "$1\n");
  return sha256Utf8Hex(canonicalJsonStringify({ prompt, mode: h.mode, content, hardConstraints, forbiddenActions }));
}

export type DeliveryReceiptV2 = Readonly<{
  sentContentDigest?: string;
  dispatchId: string;
  operationId: string;
  userRequestId: string;
  matterRevision: number;
  stepId: string;
  reservationId: string | null;
  dispatchAdmittedSeq: number | null;
  verifiedAt: number;
  status: "confirmed" | "queued" | "cancelled" | "delivery_uncertain" | "target_unavailable";
  queueOwner: "none" | "local_session_queue" | "bridge_native_queue";
  queueTicket: string | null;
  requestedTarget: HandoffDispatchDecisionPacketV2["requestedTarget"];
  selectedTarget: NonNullable<HandoffDispatchDecisionPacketV2["selectedTarget"]>;
  nativeDelivered: Readonly<{
    accountScopePresent: boolean;
    accountScope: string | null;
    computerId: string | null;
    engine: SchedulerEngineId | null;
    sessionId: string | null;
    nativeTurnId: string | null;
    deliveryId: string | null;
  }> | null;
  identityMismatchAlert: Readonly<{ mismatched: boolean; diffs: readonly string[] }>;
  lateDeliveredAfterCancel?: boolean;
  handoffId?: string;
  twoPhaseHandoffStatus: PortableMatterHandoffStatus | "not_applicable";
  handoffAcceptance?: HandoffAcceptanceCredential | null;
  handoffTelemetry: Readonly<{
    mode: PreparedDeliveryPayload["handoffPacket"]["mode"];
    injectedTokens: number;
    truncated: boolean;
    omittedItems: readonly string[];
    redactionCount: number;
    preservesNegations: true;
  }>;
  checkBeforeRetryHint?: { operationId: string; lookupPath: string };
}>;

// --- Shared 7-Way Step Authorization & Target Authorization ---

function normalizeHandoffScopePath(p: string): string {
  const trimmed = p.trim().replace(/\\/g, "/");
  if (trimmed.split("/").includes("..")) return "";
  if (trimmed === "/" || trimmed === "*") return trimmed;
  return trimmed.replace(/^\.\//, "").replace(/\/+$/, "");
}

export function isProvenanceBannerLine(line: string, labels: readonly string[] = []): boolean {
  return provenanceDispatchId(line, labels) !== null;
}

function stripApprovedBanners(text: string, allowedLabels: readonly string[] = []): Readonly<{
  strippedText: string;
  strippedCount: number;
  strippedHeaders: readonly string[];
}> {
  if (!text) {
    return { strippedText: "", strippedCount: 0, strippedHeaders: [] };
  }
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const strippedHeaders: string[] = [];
  let start = 0;
  for (const line of lines) {
    if (line.trim()) {
      if (!isProvenanceBannerLine(line, allowedLabels)) break;
      strippedHeaders.push(line.trim());
    }
    start++;
  }
  return {
    strippedText: lines.slice(start).join("\n").trim(),
    strippedCount: strippedHeaders.length,
    strippedHeaders,
  };
}

export function stripProvenanceBanners(text: string): string;
export function stripProvenanceBanners(text: string, labels: readonly string[]): ReturnType<typeof stripApprovedBanners>;
export function stripProvenanceBanners(text: string, labels?: readonly string[]) {
  if (labels !== undefined) return stripApprovedBanners(text, labels);
  return stripSnapshotBanners(stripRoutingBanners(text));
}

export type PortableDispatchStatus =
  | "dispatched"
  | "queued"
  | "target_unavailable"
  | "delivery_uncertain"
  | "budget_exceeded"
  | "clarify"
  | "cancelled"
  | "approval_required";

export type PortableHandoffTouchedFile = Readonly<{ path: string; sha256?: string; status: PortableHandoffFileStatus }>;

export type DeliveryOwner = Readonly<{ taskId: string; operationId: string; dispatchId: string;
  reservationId: string; executorId: string }>;

export type HandoffDeliveryProof = Readonly<{
  operationId: string; dispatchId: string; matterId: string; matterRevision: number;
  targetRef: SessionRef; packetDigest: string;
}>;

export type TrustedProtectedSnapshotRecord = Readonly<{
  snapshotDigest: string; sourceRef: SessionRef; authorizationRevision: number;
  totalConstraintsCount: number; itemHashes: readonly string[];
}>;

export type DequeueProof = Readonly<{
  previousDispatchId: string; queueOwner: "local_session_queue" | "bridge_native_queue"; queueTicket: string;
}>;

export type DequeueReservation = Readonly<{
  ok: true; reservationId: string; dispatchId: string; refreshedDecision: HandoffDispatchDecisionPacketV2; budgetGeneration: number;
}>;

export const LEGACY_PROVENANCE_LABEL = "Dispatched by Next" as const;

export type HandoffBridgeAdmissionPrecondition = Readonly<{
  idleOnly: boolean;
  expectedMatterRevision: number;
  expectedAuthorizationRevision: number;
  expectedBudgetGeneration: number;
  expectedReservationId: string;
  approvalGrant: ApprovalGrant | null;
  leaseToken?: string;
}>;

// ========== 9. Pure Shared Helpers (Identity, Usage, Authorization, Banners, Handoff v1/v2) ==========

export function formatSessionRefKey(ref: Pick<SessionRef, "accountScope" | "computerId" | "engine" | "sessionId">): string {
  return `${ref.accountScope ?? ""}::${ref.computerId}::${ref.engine}::${ref.sessionId}`;
}

export function sessionRefsEqual(a: SessionRef | null | undefined, b: SessionRef | null | undefined): boolean {
  if (!a || !b) return false;
  return (
    (a.accountScope ?? null) === (b.accountScope ?? null) &&
    a.computerId === b.computerId &&
    a.engine === b.engine &&
    a.sessionId === b.sessionId
  );
}

export function computeEffectiveOutputTokens(raw: PortableRawUsageBreakdown): number {
  const baseOut = Math.max(0, raw.output);
  if (raw.reasoningIncludedInOutput) return baseOut;
  return baseOut + Math.max(0, raw.reasoning ?? 0);
}

export function computeBudgetTokens1x(raw: PortableRawUsageBreakdown): number {
  const uncachedInput = Math.max(0, raw.uncachedInput);
  const cacheRead = Math.max(0, raw.cacheRead);
  const cacheWrite = Math.max(0, raw.cacheWrite);
  const effectiveOutput = computeEffectiveOutputTokens(raw);
  return Math.round(uncachedInput + 0.1 * cacheRead + cacheWrite + effectiveOutput);
}

export function computeBillingTokens8x(engine: SchedulerEngineId | "deterministic_rule", raw: PortableRawUsageBreakdown): number | null {
  if (engine !== "codex") return null;
  const uncachedInput = Math.max(0, raw.uncachedInput);
  const cacheRead = Math.max(0, raw.cacheRead);
  const cacheWrite = Math.max(0, raw.cacheWrite);
  const effectiveOutput = computeEffectiveOutputTokens(raw);
  return Math.round(uncachedInput + 0.1 * cacheRead + cacheWrite + 8 * effectiveOutput);
}

export function normalizeRawUsageToCo17(raw: PortableRawUsageBreakdown): Readonly<{
  input: number;
  cached: number;
  output: number;
  reasoning: number;
}> {
  const uncachedInput = Math.max(0, raw.uncachedInput);
  const cacheRead = Math.max(0, raw.cacheRead);
  const cacheWrite = Math.max(0, raw.cacheWrite);
  const input = uncachedInput + cacheRead + cacheWrite;
  const output = computeEffectiveOutputTokens(raw);
  const reasoning = Math.min(output, Math.max(0, raw.reasoning ?? 0));
  return {
    input,
    cached: Math.min(input, cacheRead),
    output,
    reasoning,
  };
}

// --- Provenance Banner Formatting & Dual-Format Stripping ---

const LEGACY_LINE = /^\[Dispatched by Next \| id=([^|｜\]\s]+) \| task=[^|｜\]\r\n]+ \| engine=[^|｜\]\s]+ \| action=[^|｜\]\s]+ \| target=[^|｜\]\r\n]+\]$/;

const PROVENANCE_LINE_RE = /^\[([^|｜\]\r\n]+)｜id=([^|｜\]\s]+)｜matter=[^|｜\]\r\n]+@r[1-9]\d*｜op=[^|｜\]\r\n]+\]$/;

export function provenanceDispatchId(line: string, allowedLabels: readonly string[] = []): string | null {
  const legacy = LEGACY_LINE.exec(line.trim());
  if (legacy) return legacy[1]!;
  const v2 = PROVENANCE_LINE_RE.exec(line.trim());
  return v2 && (v2[1] === DEFAULT_PROVENANCE_LABEL || allowedLabels.includes(v2[1]!)) ? v2[2]! : null;
}

export function decoratePromptWithProvenanceV2(
  meta: {
    dispatchId: string;
    matterId: string;
    matterRevision: number;
    operationId: string;
    label?: string;
  },
  rawPrompt: string,
):
  | Readonly<{ ok: true; banner: string; decoratedPrompt: string; strippedExistingHeaders: number }>
  | Readonly<{ ok: false; error: "empty_prompt_after_banner" | "invalid_provenance_meta" }> {
  if (!meta.dispatchId?.trim() || !meta.matterId?.trim() || !meta.operationId?.trim() || !Number.isSafeInteger(meta.matterRevision) || meta.matterRevision < 1) {
    return { ok: false, error: "invalid_provenance_meta" };
  }
  const { strippedText, strippedCount } = stripProvenanceBanners(rawPrompt, meta.label ? [meta.label.trim()] : []);
  if (!strippedText) {
    return { ok: false, error: "empty_prompt_after_banner" };
  }
  const banner = formatProvenanceBannerV2(meta);
  if (provenanceDispatchId(banner, meta.label ? [meta.label.trim()] : []) !== meta.dispatchId) {
    return { ok: false, error: "invalid_provenance_meta" };
  }
  return {
    ok: true,
    banner,
    decoratedPrompt: `${banner}\n\n${strippedText}`,
    strippedExistingHeaders: strippedCount,
  };
}

export function isPathWithinScope(targetPath: string, allowedScope: readonly string[]): boolean {
  const normTarget = normalizeHandoffScopePath(targetPath);
  if (!normTarget) return false;
  for (const rawAllowed of allowedScope) {
    const allowed = normalizeHandoffScopePath(rawAllowed);
    if (!allowed) continue;
    if (allowed === "*" || allowed === "**") return true;
    if (allowed === normTarget) return true;
    const prefix = allowed.endsWith("/**")
      ? allowed.slice(0, -3)
      : allowed.endsWith("/*")
        ? allowed.slice(0, -2)
        : allowed;
    if (prefix && (normTarget === prefix || normTarget.startsWith(`${prefix}/`))) {
      return true;
    }
  }
  return false;
}

export type StepAuthorizationFailureCause =
  | "cancelled"
  | "revoked"
  | "approval_missing"
  | "policy_auto_not_allowed"
  | "revision_stale"
  | "reservation_inactive";

export function verifyStepAuthorization7Way(
  contract: HandoffAuthorizedStepExecutionContractV2,
  hostAuth: Pick<HostAuthContext, "accountScope" | "currentAuthorizationRevision">,
  reservationActive: boolean,
  now: number,
): { ok: true } | { ok: false; cause: StepAuthorizationFailureCause; detail: string } {
  if (contract.cancelledInRevision !== undefined && contract.cancelledInRevision <= contract.matterRevision) {
    return { ok: false, cause: "cancelled", detail: `step ${contract.stepId} cancelled at revision ${contract.cancelledInRevision}` };
  }
  if (contract.expectedAuthorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return {
      ok: false,
      cause: "revision_stale",
      detail: `expected authorizationRevision ${contract.expectedAuthorizationRevision} !== current ${hostAuth.currentAuthorizationRevision}`,
    };
  }
  const grant = contract.approvalGrant;
  if (contract.readOnly && contract.touchScope.length !== 0)
    return { ok: false, cause: "revoked", detail: "readOnly step declares writable scope" };
  if (!contract.readOnly || contract.requiresConfirmBeforeSideEffect || grant !== null) {
    if (!grant || grant.grantKind !== "step_execution" || !grant.grantId?.trim() || !Array.isArray(grant.allowedScope)) {
      return { ok: false, cause: "approval_missing", detail: "missing user step_execution approval grant" };
    }
    if (grant.grantedBy !== "user") {
      return { ok: false, cause: "policy_auto_not_allowed", detail: `grant.grantedBy=${grant.grantedBy} cannot authorize controlled step` };
    }
    if (grant.expiresAt !== null && now >= grant.expiresAt) {
      return { ok: false, cause: "revoked", detail: `approval grant ${grant.grantId} expired at ${grant.expiresAt}` };
    }
    if (
      grant.matterId !== contract.matterId ||
      grant.matterRevision !== contract.matterRevision ||
      grant.operationId !== contract.operationId
    ) {
      return { ok: false, cause: "revision_stale", detail: "approval grant matter/revision/operationId mismatch" };
    }
    if ((grant.accountScope ?? null) !== (hostAuth.accountScope ?? null)) {
      return { ok: false, cause: "revoked", detail: "approval grant accountScope mismatch" };
    }
    if (contract.readOnly) {
      const readAllowed = !grant.allowedScope.length || grant.allowedScope.includes("(read-only)") || grant.allowedScope.includes("*");
      if (!readAllowed) {
        return { ok: false, cause: "revoked", detail: "approval grant does not permit readOnly scope" };
      }
    } else if (contract.touchScope.length === 0) {
      return { ok: false, cause: "revoked", detail: "write step has empty touchScope" };
    } else {
      for (const p of contract.touchScope) {
        if (!isPathWithinScope(p, grant.allowedScope)) {
          return { ok: false, cause: "revoked", detail: `touchScope path ${p} is outside grant allowedScope` };
        }
      }
    }
    if (
      grant.authorizationRevision !== contract.expectedAuthorizationRevision ||
      grant.authorizationRevision !== hostAuth.currentAuthorizationRevision
    ) {
      return { ok: false, cause: "revision_stale", detail: "approval grant authorizationRevision mismatch" };
    }
  }
  if (!reservationActive) {
    return { ok: false, cause: "reservation_inactive", detail: "pre-halt reservation is missing or inactive" };
  }
  return { ok: true };
}

export type BridgeLiveSessionState = Readonly<{
  busy: boolean;
  waitingUser: boolean;
  cancelled: boolean;
  currentMatterRevision: number;
  currentAuthorizationRevision: number;
  currentAccountScope: string | null;
  currentBudgetGeneration: number;
  activeReservationId: string | null;
  expectedLeaseToken?: string;
  requiresConfirmBeforeSideEffect: boolean;
  touchScope: readonly string[];
  readOnly: boolean;
  matterId: string;
  operationId: string;
  now: number;
}>;

export function verifyBridgeAdmissionPrecondition7Way(
  pre: HandoffBridgeAdmissionPrecondition,
  live: BridgeLiveSessionState,
):
  | { admitted: true }
  | {
      admitted: false;
      transportStatus: "busy" | "waiting_user" | "revoked" | "cancelled" | "lease_conflict" | "target_unavailable";
      detail: string;
    } {
  if (live.cancelled) {
    return { admitted: false, transportStatus: "cancelled", detail: "operation_cancelled" };
  }
  if (live.waitingUser && pre.idleOnly) {
    return { admitted: false, transportStatus: "waiting_user", detail: "session_waiting_user" };
  }
  if (live.busy && pre.idleOnly) {
    return { admitted: false, transportStatus: "busy", detail: "session_busy" };
  }
  if (live.expectedLeaseToken && pre.leaseToken !== live.expectedLeaseToken) {
    return { admitted: false, transportStatus: "lease_conflict", detail: "lease_token_conflict" };
  }
  if (pre.expectedMatterRevision !== live.currentMatterRevision) {
    return { admitted: false, transportStatus: "revoked", detail: "matter_revision_stale" };
  }
  if (pre.expectedAuthorizationRevision !== live.currentAuthorizationRevision) {
    return { admitted: false, transportStatus: "revoked", detail: "authorization_revision_stale" };
  }
  if (pre.expectedBudgetGeneration !== live.currentBudgetGeneration) {
    return { admitted: false, transportStatus: "revoked", detail: "budget_generation_mismatch" };
  }
  if (!live.activeReservationId || live.activeReservationId !== pre.expectedReservationId) {
    return { admitted: false, transportStatus: "revoked", detail: "reservation_missing_or_released" };
  }
  if (live.readOnly && live.touchScope.length !== 0)
    return { admitted: false, transportStatus: "revoked", detail: "read_only_scope_exceeded" };
  if (!live.readOnly || live.requiresConfirmBeforeSideEffect || pre.approvalGrant !== null) {
    const grant = pre.approvalGrant;
    if (!grant || grant.grantKind !== "step_execution" || !grant.grantId?.trim() || !Array.isArray(grant.allowedScope)) {
      return { admitted: false, transportStatus: "revoked", detail: "approval_missing" };
    }
    if (grant.grantedBy !== "user") {
      return { admitted: false, transportStatus: "revoked", detail: "policy_auto_not_allowed" };
    }
    if (grant.expiresAt !== null && live.now >= grant.expiresAt) {
      return { admitted: false, transportStatus: "revoked", detail: "approval_grant_expired" };
    }
    if (
      grant.matterId !== live.matterId ||
      grant.matterRevision !== live.currentMatterRevision ||
      grant.operationId !== live.operationId
    ) {
      return { admitted: false, transportStatus: "revoked", detail: "approval_grant_contract_mismatch" };
    }
    if ((grant.accountScope ?? null) !== (live.currentAccountScope ?? null)) {
      return { admitted: false, transportStatus: "revoked", detail: "approval_grant_account_mismatch" };
    }
    if (live.readOnly && grant.allowedScope.length && !grant.allowedScope.includes("(read-only)") && !grant.allowedScope.includes("*")) {
      return { admitted: false, transportStatus: "revoked", detail: "approval_grant_scope_exceeded" };
    }
    if (!live.readOnly) {
      if (live.touchScope.length === 0 || live.touchScope.some((p) => !isPathWithinScope(p, grant.allowedScope))) {
        return { admitted: false, transportStatus: "revoked", detail: "approval_grant_scope_exceeded" };
      }
    }
    if (grant.authorizationRevision !== live.currentAuthorizationRevision) {
      return { admitted: false, transportStatus: "revoked", detail: "approval_grant_revision_stale" };
    }
  }
  return { admitted: true };
}

export function verifyDispatchTargetAuthorization(
  decision: HandoffDispatchDecisionPacketV2,
  hostAuth: HostAuthContext,
):
  | { ok: true }
  | {
      ok: false;
      cause:
        | PortableUnavailableCause
        | "authorization_revision_stale"
        | "cancelled"
        | "missing_approval_grant"
        | "policy_auto_not_allowed";
      reason: string;
    } {
  if (decision.authorizationRevision !== hostAuth.currentAuthorizationRevision) {
    return {
      ok: false,
      cause: "authorization_revision_stale",
      reason: `decision authorizationRevision ${decision.authorizationRevision} !== host ${hostAuth.currentAuthorizationRevision}`,
    };
  }
  const selected = decision.selectedTarget;
  if (!selected) {
    return { ok: false, cause: "target_unavailable" as unknown as PortableUnavailableCause, reason: "selectedTarget is null" };
  }
  if ((decision.requestedTarget.accountScope ?? null) !== (hostAuth.accountScope ?? null)) {
    return { ok: false, cause: "unauthorized_scope", reason: "requestedTarget.accountScope mismatch" };
  }
  if ((selected.accountScope ?? null) !== (hostAuth.accountScope ?? null)) {
    return { ok: false, cause: "unauthorized_scope", reason: "selectedTarget.accountScope mismatch" };
  }
  if (!hostAuth.authorizedComputerIds.includes(selected.computerId)) {
    return { ok: false, cause: "unauthorized_scope", reason: `computer ${selected.computerId} is not in authorizedComputerIds` };
  }
  if (!hostAuth.authorizedEngines.includes(selected.engine)) {
    return { ok: false, cause: "unauthorized_scope", reason: `engine ${selected.engine} is not in authorizedEngines` };
  }

  const req = decision.requestedTarget;
  if ((req.defaultComputerId ?? null) !== (hostAuth.defaultComputerId ?? null))
    return { ok: false, cause: "unauthorized_scope", reason: "untrusted default computer" };
  if (req.pinLevel === "session" && (!selected.sessionId || req.sessionId !== selected.sessionId ||
      req.engine !== selected.engine || req.computerId !== selected.computerId))
    return { ok: false, cause: "unauthorized_scope", reason: "session pin hard-lock violated" };
  if (req.pinLevel === "engine" && req.engine !== selected.engine)
    return { ok: false, cause: "unauthorized_scope", reason: "engine pin hard-lock violated" };
  if (req.pinLevel === "computer" && req.computerId !== selected.computerId)
    return { ok: false, cause: "unauthorized_scope", reason: "computer pin hard-lock violated" };
  const machinePinned = req.pinLevel === "computer" || req.pinLevel === "session";
  const baselineComputerId = machinePinned ? req.computerId : hostAuth.defaultComputerId;
  if (!machinePinned && req.allowCrossComputer !== true &&
      (!baselineComputerId || !hostAuth.authorizedComputerIds.includes(baselineComputerId) ||
       (req.computerId !== null && req.computerId !== baselineComputerId) || selected.computerId !== baselineComputerId))
    return { ok: false, cause: "unauthorized_scope", reason: "unpinned target must use the trusted default computer" };
  const switchedComputer = selected.computerId !== baselineComputerId ||
    selected.computerId !== (req.computerId ?? hostAuth.defaultComputerId);
  const switchedEngine = req.engine !== null && req.engine !== selected.engine;
  if (switchedEngine) {
    if (!req.allowEngineFallback) {
      return { ok: false, cause: "unauthorized_scope", reason: "engine substitution disallowed by allowEngineFallback=false" };
    }
    if (!selected.substitutedFrom || selected.substitutedFrom !== req.engine || !selected.userVisibleAuditNote?.trim()) {
      return { ok: false, cause: "unauthorized_scope", reason: "engine substitution requires substitutedFrom and userVisibleAuditNote" };
    }
  }
  if (switchedComputer) {
    if (req.allowCrossComputer !== true || !selected.userVisibleAuditNote?.trim()) {
      return { ok: false, cause: "unauthorized_scope", reason: "computer switch requires allowCrossComputer=true and userVisibleAuditNote" };
    }
  }
  if (selected.substitutedFrom && !selected.userVisibleAuditNote?.trim()) {
    return { ok: false, cause: "unauthorized_scope", reason: "substitution audit requires userVisibleAuditNote" };
  }

  return { ok: true };
}

export function verifyNativeDeliveryIdentity(input: {
  sourceSession?: SessionRef | null;
  expectedAction: PortableDispatchAction;
  requestedOperationId: string;
  requestedDispatchId: string;
  selectedTarget: NonNullable<HandoffDispatchDecisionPacketV2["selectedTarget"]>;
  hostAuthAccountScope: string | null;
  ack: RawBridgeDeliveryAck;
}): Readonly<{
  verified: boolean;
  nativeDelivered: NonNullable<DeliveryReceiptV2["nativeDelivered"]>;
  identityMismatchAlert: DeliveryReceiptV2["identityMismatchAlert"];
  failureDetail: string | null;
}> {
  const { expectedAction, requestedOperationId, requestedDispatchId, selectedTarget, hostAuthAccountScope, ack } = input;
  const diffs: string[] = [];

  if (ack.operationId !== requestedOperationId) {
    diffs.push(`operationId:${ack.operationId}!=${requestedOperationId}`);
  }
  if (ack.dispatchId !== requestedDispatchId) {
    diffs.push(`dispatchId:${ack.dispatchId}!=${requestedDispatchId}`);
  }

  const accountScopePresent = ack.nativeAccountScopePresent === true && ack.nativeAccountScope !== undefined;
  const deliveredAccountScope = accountScopePresent ? (ack.nativeAccountScope ?? null) : null;
  if (!accountScopePresent) {
    diffs.push("nativeAccountScopePresent:missing");
  } else if (deliveredAccountScope !== hostAuthAccountScope || deliveredAccountScope !== (selectedTarget.accountScope ?? null)) {
    diffs.push(`accountScope:${String(deliveredAccountScope)}!=${String(hostAuthAccountScope)}`);
  }

  const deliveredComputerId = ack.nativeComputerId?.trim() || null;
  if (!deliveredComputerId) {
    diffs.push("nativeComputerId:missing");
  } else if (deliveredComputerId !== selectedTarget.computerId) {
    diffs.push(`computerId:${deliveredComputerId}!=${selectedTarget.computerId}`);
  }

  const deliveredEngine = ack.nativeEngine ?? null;
  if (!deliveredEngine) {
    diffs.push("nativeEngine:missing");
  } else if (deliveredEngine !== selectedTarget.engine) {
    diffs.push(`engine:${deliveredEngine}!=${selectedTarget.engine}`);
  }

  const deliveredSessionId = ack.nativeSessionId?.trim() || null;
  const deliveredTurnId = ack.nativeTurnId?.trim() || null;

  if (expectedAction === "resume_hot" || expectedAction === "resume_cold") {
    if (!selectedTarget.sessionId) {
      diffs.push("selectedTarget.sessionId:missing_for_resume");
    } else if (!deliveredSessionId) {
      diffs.push("nativeSessionId:missing");
    } else if (deliveredSessionId !== selectedTarget.sessionId) {
      diffs.push(`sessionId:${deliveredSessionId}!=${selectedTarget.sessionId}`);
    }
    if (!deliveredTurnId) {
      diffs.push("nativeTurnId:missing_for_resume");
    }
  } else {
    // open_new: selectedTarget.sessionId must remain null; ack must provide a real non-empty newly created nativeSessionId.
    if (selectedTarget.sessionId !== null) {
      diffs.push("selectedTarget.sessionId:must_be_null_for_open_new");
    }
    if (!deliveredSessionId) {
      diffs.push("nativeSessionId:missing_for_open_new");
    } else if (input.sourceSession && deliveredComputerId === input.sourceSession.computerId &&
        deliveredEngine === input.sourceSession.engine && deliveredSessionId === input.sourceSession.sessionId) {
      diffs.push("nativeSessionId:matches_source_for_open_new");
    }
    if (!deliveredTurnId) {
      diffs.push("nativeTurnId:missing_for_open_new");
    }
  }

  const nativeDelivered: NonNullable<DeliveryReceiptV2["nativeDelivered"]> = {
    accountScopePresent,
    accountScope: deliveredAccountScope,
    computerId: deliveredComputerId,
    engine: deliveredEngine,
    sessionId: deliveredSessionId,
    nativeTurnId: deliveredTurnId,
    deliveryId: ack.deliveryId?.trim() || null,
  };

  return {
    verified: diffs.length === 0,
    nativeDelivered,
    identityMismatchAlert: {
      mismatched: diffs.length > 0,
      diffs,
    },
    failureDetail: diffs.length > 0 ? diffs.join("; ") : null,
  };
}

// ========== 10. Secret Hygiene (12 Classes), Negation Preservation & Portable Handoff v1 <-> v2 ==========

export const PORTABLE_HANDOFF_V2_SCHEMA_VERSION = "portable-handoff-v2" as const;

export const PORTABLE_HANDOFF_V1_SCHEMA_VERSION = "portable-handoff-v1" as const;

export const DEFAULT_HANDOFF_TOKEN_BUDGET_V2 = 12_000;

export const HARD_MAX_HANDOFF_TOKEN_BUDGET_V2 = 16_000;

export const MIN_HANDOFF_TOKEN_BUDGET_V2 = 256;

export const REDACTION_TOKEN_RE = /^\[REDACTED:[a-z0-9_]+\]$/;

export const ENV_SAFE_VALUE_RE =
  /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|process\.env\.[A-Za-z0-9_]+|<[A-Z0-9_-]+>|true|false|null|undefined|none|required|optional|missing)$/i;

type SecretRuleV2 = Readonly<{
  kind: PortableHandoffSecretKind;
  placeholder: string;
  reason: string;
  apply: (input: string, report?: (start: number, end: number) => void) => { text: string; count: number };
}>;

// A short standalone JSON header value needs a decoded user/password separator.
// Keep this portable in runtimes without atob or Buffer.
function shortBasicCredential(token: string) {
  if (!/^[A-Za-z0-9+/]{2,}={0,2}$/.test(token)) return false;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let bits = 0, buffer = 0;
  for (const ch of token.replace(/=+$/, "")) {
    buffer = (buffer << 6) | alphabet.indexOf(ch);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (((buffer >>> bits) & 255) === 58) return true;
    }
  }
  return false;
}

const SECRET_RULES_V2: readonly SecretRuleV2[] = [
  {
    kind: "pem_private_key",
    placeholder: "[REDACTED:pem_private_key]",
    reason: "Suspected PEM private key material redacted",
    apply(input: string, report) {
      let count = 0;
      // Match closed and unterminated blocks against the same source offsets.
      const keyBlock = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g;
      const next = input.replace(keyBlock, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:pem_private_key]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "bearer_token",
    placeholder: "[REDACTED:bearer_token]",
    reason: "Suspected HTTP Authorization (Bearer/Basic) credential redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\b(Bearer|Basic)([ \t]+)([A-Za-z0-9._~+/=-]{2,})/gi;
      const next = input.replace(re, (full, scheme: string, space: string, token: string, at: number) => {
        if (/^(?:credentials?|authorization|authentication|scheme|header|tokens?)$/i.test(token)) return full;
        if (token.length < 8 && !(scheme.toLowerCase() === "basic" &&
            (/\bauthorization["']?\s*:\s*["']?$/i.test(input.slice(0, at)) || shortBasicCredential(token)))) return full;
        report?.(at + scheme.length + space.length, at + full.length);
        count += 1;
        return `${scheme}${space}[REDACTED:bearer_token]`;
      });
      return { text: next, count };
    },
  },
  {
    kind: "api_secret_key",
    placeholder: "[REDACTED:api_secret_key]",
    reason: "Suspected sk- prefixed API secret key redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\b(?:sk-(?:proj-|ant-(?:api\d{2}-)?|live-|test-|svcacct-)?|sk_(?:live|test)_)[A-Za-z0-9_-]{12,}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:api_secret_key]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "github_token",
    placeholder: "[REDACTED:github_token]",
    reason: "Suspected GitHub access token redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\b(?:gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,})\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:github_token]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "aws_access_key",
    placeholder: "[REDACTED:aws_access_key]",
    reason: "Suspected AWS access key ID redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:aws_access_key]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "slack_token",
    placeholder: "[REDACTED:slack_token]",
    reason: "Suspected Slack API token redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:slack_token]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "google_api_key",
    placeholder: "[REDACTED:google_api_key]",
    reason: "Suspected Google API key redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\bAIza[0-9A-Za-z_-]{35}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:google_api_key]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "jwt_token",
    placeholder: "[REDACTED:jwt_token]",
    reason: "Suspected JWT credential redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:jwt_token]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "proxy_key",
    placeholder: "[REDACTED:proxy_key]",
    reason: "Suspected proxy API key redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\bpxk_[A-Za-z0-9_-]{12,}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:proxy_key]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "webhook_secret",
    placeholder: "[REDACTED:webhook_secret]",
    reason: "Suspected webhook signing secret redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /\bwhsec_[A-Za-z0-9_-]{10,}\b/g;
      const next = input.replace(re, (match: string, at: number) => {
        report?.(at, at + match.length);
        count += 1;
        return "[REDACTED:webhook_secret]";
      });
      return { text: next, count };
    },
  },
  {
    kind: "url_credential",
    placeholder: "[REDACTED:url_credential]",
    reason: "Suspected password/secret embedded in URL redacted",
    apply(input: string, report) {
      let count = 0;
      const re =
        /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^/\s:@]{0,64}:)([^@\s/]{1,256})(@)/gi;
      const next = input.replace(re, (full, prefix: string, secret: string, at: string, offset: number) => {
        if (REDACTION_TOKEN_RE.test(secret)) return full;
        report?.(offset + prefix.length, offset + prefix.length + secret.length);
        count += 1;
        return `${prefix}[REDACTED:url_credential]${at}`;
      });
      return { text: next, count };
    },
  },
  {
    kind: "env_secret",
    placeholder: "[REDACTED:env_secret]",
    reason: "Suspected secret assignment or auth value redacted",
    apply(input: string, report) {
      let count = 0;
      const re = /(?<![\w-])(["'\x60]?)([\w.-]+)\1(\s*[=:]\s*)(["'\x60]?)(?!\\)([^\s"'\x60,;)]+)\4/g;
      const next = input.replace(
        re,
        (full, keyQuote: string, key: string, sep: string, valQuote: string, val: string) => {
          if (!sensitiveKey(key) || REDACTION_TOKEN_RE.test(val) || ENV_SAFE_VALUE_RE.test(val)) return full;
          count += 1;
          return `${keyQuote}${key}${keyQuote}${sep}${valQuote}[REDACTED:env_secret]${valQuote}`;
        },
      );
      return { text: next, count };
    },
  },
];

export function redactHandoffTextV2(
  text: string,
  field = "text",
): Readonly<{ text: string; redactions: readonly PortableHandoffRedactionRecord[] }> {
  let current = text;
  const redactions: PortableHandoffRedactionRecord[] = [];
  for (const rule of SECRET_RULES_V2) {
    const res = rule.apply(current);
    if (res.count > 0) {
      current = res.text;
      redactions.push({
        field,
        kind: rule.kind,
        placeholder: rule.placeholder,
        reason: rule.reason,
        count: res.count,
      });
    }
  }
  return { text: current, redactions };
}

export function detectUnredactedSecretsV2(text: string): readonly PortableHandoffSecretKind[] {
  const found: PortableHandoffSecretKind[] = [];
  for (const rule of SECRET_RULES_V2) {
    if (rule.apply(text).count > 0) {
      found.push(rule.kind);
    }
  }
  return found;
}

function boundedText(text: string) {
  if (text.length > 64_000) throw new Error("unsafe_unredactable_payload");
  return text;
}

// Match complete credential segments, never substrings of business metadata.
function sensitiveKey(key: string) {
  const segments = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase().replace(/[-.]/g, "_").replace(/\d+(?=_|$)/g, "").replace(/_+$/, "");
  if (/^(?:is|has|uses|requires|supports)_/.test(segments) ||
      /_(?:id|required|enabled|count|budget|length|mode|hint|usage|stats|price|cost|limit|rate|size|type|estimate)$/.test(segments))
    return false;
  if (/(?:^|_)(?:password|passwd|secret|api_?key|private_?key|encryption_key|service_role_key|(?:access|auth|refresh|session|api|bearer)_?token)(?:_|$)/.test(segments))
    return true;
  if (/(?:^|_)(?:per|price|pricing|cost|usage|count|stats|billing|input|output|total|max|min)(?:_|$)/.test(segments))
    return false;
  return /(?:^|_)token(?:_|$)/.test(segments);
}

type Redactions = PortableHandoffRedactionRecord[];

function redactValue(value: unknown, field: string, records: Redactions) {
  if (typeof value === "string" && (REDACTION_TOKEN_RE.test(value) || ENV_SAFE_VALUE_RE.test(value))) return value;
  const placeholder = "[REDACTED:env_secret]";
  records.push({ field, kind: "env_secret", placeholder, reason: "Sensitive assignment", count: 1 });
  return placeholder;
}

// In an escaped JSON fragment a delimiter quote is preceded by 2^n - 1
// backslashes. A literal quote inside a value has another layer of escaping.
function readFragment(text: string, start: number, depth: number) {
  const stack: string[] = [];
  let quoted = false, slashes = 0, scale = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") { slashes++; continue; }
    const unicodeQuote = slashes > 0 && text.startsWith("u0022", i);
    if (ch === '"' || unicodeQuote) {
      if (unicodeQuote) slashes = 2 * slashes - 1;
      scale ||= slashes + 1;
      if ((slashes + 1) % (2 * scale) === scale) quoted = !quoted;
    }
    slashes = 0;
    if (quoted) continue;
    if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    if (stack.length > 8) throw new Error("unsafe_unredactable_payload");
    if (ch !== "}" && ch !== "]") continue;
    if (stack.pop() !== ch) break;
    if (stack.length) continue;

    const layers = Math.log2(scale || 1);
    if (!Number.isInteger(layers) || layers + depth > 8) throw new Error("unsafe_unredactable_payload");
    const source = text.slice(start, i + 1);
    let raw = source;
    let offsets: number[] | undefined;
    try {
      for (let n = 0; n < layers; n++) {
        // Map decoded UTF-16 offsets back to the original spelling of each escape.
        const positions: number[] = [];
        for (let at = 0; at < raw.length; at++) {
          positions.push(offsets?.[at] ?? at);
          if (raw[at] === "\\") at += raw[at + 1] === "u" ? 5 : 1;
        }
        positions.push(source.length);
        offsets = positions;
        raw = JSON.parse('"' + raw + '"');
      }
      JSON.parse(raw); // Validate grammar only. Numeric values never pass through a serializer.
      return { raw, source, offsets, end: i + 1, layers };
    } catch {
      if (looksSensitive(raw)) throw new Error("unsafe_unredactable_payload");
      return null;
    }
  }
  if (looksSensitive(text.slice(start))) throw new Error("unsafe_unredactable_payload");
  return null;
}

function looksSensitive(raw: string) {
  return [...raw.replace(/\\+[nrt]/g, " ").matchAll(/(?<![\w-])([\w-]+)[\\"']*\s*[:=]/g)].some(match => sensitiveKey(match[1]!));
}

function sensitiveDecodedKey(key: string, depth: number): boolean {
  for (const { view } of decodedLayers(key, depth)) {
    if (sensitiveKey(view)) return true;
  }
  return false;
}

// Walk validated JSON tokens rather than materializing objects. This retains
// duplicate keys, whitespace, numeric precision and escapes outside edited spans.
function sanitizeJson(fragment: NonNullable<ReturnType<typeof readFragment>>, records: Redactions, depth: number,
  field: string, origin: number, protectedStarts: ReadonlySet<number>) {
  const { raw, source, offsets, layers } = fragment;
  const tokens = /"(?:\\[\s\S]|[^"\\])*"|[{}[\],:]|[^\s{}[\],:"]+/g;
  let result = "", cursor = 0;
  function next() {
    const token = tokens.exec(raw);
    if (!token) throw new Error("unsafe_unredactable_payload");
    return token;
  }
  function replace(start: number, value: string) {
    let literal = JSON.stringify(value);
    for (let n = 0; n < layers; n++) literal = boundedText(JSON.stringify(literal).slice(1, -1));
    result += source.slice(cursor, offsets?.[start] ?? start) + literal;
    cursor = offsets?.[tokens.lastIndex] ?? tokens.lastIndex;
  }
  function visit(token: RegExpExecArray, level: number, sensitive: boolean) {
    if (level > 8) throw new Error("unsafe_unredactable_payload");
    const text = token[0], object = text === "{", array = text === "[";
    if (sensitive || protectedStarts.has(origin + (offsets?.[token.index] ?? token.index))) {
      let nesting = object || array ? 1 : 0;
      while (nesting) {
        const part = next()[0];
        if (part === "{" || part === "[") nesting++;
        if (part === "}" || part === "]") nesting--;
      }
      const value = text.startsWith('"') ? JSON.parse(text) as string : null;
      const safe = redactValue(value, field, records);
      if (safe !== value) replace(token.index, safe);
      return;
    }
    if (object || array) {
      let item = next();
      while (item[0] !== "}" && item[0] !== "]") {
        let protectedKey = false;
        if (object) {
          const key = JSON.parse(item[0]) as string;
          protectedKey = sensitiveDecodedKey(key, level);
          const safe = redactValueDeepV2(key, records, level + 1, field) as string;
          if (safe !== key) replace(item.index, safe);
          next(); // colon
          item = next();
        }
        visit(item, level + 1, protectedKey);
        item = next();
        if (item[0] === ",") item = next();
      }
    } else if (text.startsWith('"')) {
      const value = JSON.parse(text) as string;
      const safe = redactValueDeepV2(value, records, level, field) as string;
      if (safe !== value) replace(token.index, safe);
    }
  }
  visit(next(), depth, false);
  return result + source.slice(cursor);
}

// Decode one layer at a time and map each decoded character back to its
// original span. Escaped assignments may appear in prose without a JSON object.
function* decodedLayers(source: string, depth: number) {
  let view = source;
  let offsets: number[] | undefined;
  for (let layer = depth; ; layer++) {
    yield { view, offsets, layer };
    if (!/\\(?:["'\x60\\\/bfnrt]|u[\da-f]{4})/i.test(view)) break;
    if (layer >= 8) {
      throw new Error("unsafe_unredactable_payload");
    }
    const positions: number[] = [];
    let next = "";
    for (let i = 0; i < view.length; i++) {
      positions.push(offsets?.[i] ?? i);
      const ch = view[i];
      if (ch !== "\\") { next += ch; continue; }
      const code = view[i + 1];
      if (code === "u" && /^[\da-f]{4}$/i.test(view.slice(i + 2, i + 6))) {
        next += String.fromCharCode(parseInt(view.slice(i + 2, i + 6), 16));
        i += 5;
      } else if (code && '"\\\'\x60/bfnrt'.includes(code)) {
        next += /[bfnrt]/.test(code) ? JSON.parse('"\\' + code + '"') as string : code;
        i++;
      } else next += ch;
    }
    positions.push(source.length);
    offsets = positions;
    view = next;
  }
}

function redactDecodedLayers(source: string, records: Redactions, depth: number, field: string) {
  let offsets: number[] | undefined;
  const spans = new Map<number, { end: number; rule?: SecretRuleV2 }>();
  function mark(start: number, end: number, rule?: SecretRuleV2) {
    const left = offsets?.[start] ?? start, right = offsets?.[end] ?? end;
    const old = spans.get(left);
    if (!old || old.end < right) spans.set(left, { end: right, rule });
  }
  for (const decoded of decodedLayers(source, depth)) {
    const { view, layer } = decoded;
    offsets = decoded.offsets;
    // Assignments need quote-aware boundaries. All other rules report
    // offsets in this decoded view, including an encoded scheme separator.
    for (const rule of SECRET_RULES_V2)
      if (rule.kind !== "env_secret") rule.apply(view, (start, end) => mark(start, end, rule));
    const assignment = /(?<![\w-])(["'\x60]?)([\w.-]+)\1\s*[:=]\s*/g;
    let match;
    while ((match = assignment.exec(view))) {
      if (!sensitiveKey(match[2]!)) continue;
      const at = assignment.lastIndex, quote = view[at];
      if (quote !== '"' && quote !== "'" && quote !== "\x60") {
        if (quote === "\\" && /^\\+(?:["'\x60nrt]|u[\da-f]{4})/i.test(view.slice(at))) continue;
        const literal = /^[^\s"'\x60,;)]+/.exec(view.slice(at))?.[0];
        if (literal && (REDACTION_TOKEN_RE.test(literal) || ENV_SAFE_VALUE_RE.test(literal))) continue;
        if (quote === "{" || quote === "[") {
          const fragment = readFragment(view, at, layer);
          if (!fragment) throw new Error("unsafe_unredactable_payload");
          mark(at, fragment.end);
          assignment.lastIndex = fragment.end;
          continue;
        }
        if (quote === "\\") throw new Error("unsafe_unredactable_payload");
        if (literal) mark(at, at + literal.length);
        continue;
      }
      let end = at + 1;
      while (end < view.length && view[end] !== quote) {
        if (view[end] === "\\") end++;
        end++;
      }
      if (end >= view.length) throw new Error("unsafe_unredactable_payload");
      const value = view.slice(at + 1, end);
      if (!REDACTION_TOKEN_RE.test(value) && !ENV_SAFE_VALUE_RE.test(value)) {
        // A deeper decode may turn a literal escaped quote into a delimiter.
        // Never shorten an already identified secret.
        mark(at + 1, end);
      }
      assignment.lastIndex = end + 1;
    }
  }
  let result = "", cursor = 0;
  for (const [start, { end, rule }] of [...spans].sort(([a], [b]) => a - b)) {
    if (start < cursor && end <= cursor) continue;
    if (start < cursor) throw new Error("unsafe_unredactable_payload");
    if (rule) records.push({ field, kind: rule.kind, reason: rule.reason, placeholder: rule.placeholder, count: 1 });
    result += source.slice(cursor, start) + (rule?.placeholder ?? redactValue(null, field, records));
    cursor = end;
  }
  return result + source.slice(cursor);
}

function sanitizeFragments(text: string, records: Redactions, depth: number, field: string) {
  // Determine ownership before slicing prose away from the structured value.
  // Only the original span is replaced, preserving unrelated JSON spellings.
  const protectedStarts = new Set<number>();
  if (/[{\[]/.test(text)) {
    for (const { view, offsets } of decodedLayers(text, depth)) {
      const keys = /(?<![\w.-])(["'\x60]?)([\w.-]+)\1\s*[:=]\s*(?=[{\[])/g;
      let key;
      while ((key = keys.exec(view))) {
        if (sensitiveKey(key[2]!)) protectedStarts.add(offsets?.[keys.lastIndex] ?? keys.lastIndex);
      }
    }
  }
  const start = /\{(?:\s|\\+[nrt])*(?=\\*"|\\+u0022|['\w-]+\s*:)|\[(?:\s|\\+[nrt])*(?=\\*"|\\+u0022|\{|\[)/g;
  let result = "", cursor = 0, match;
  while ((match = start.exec(text))) {
    const prefix = text.slice(cursor, match.index);
    const sensitive = protectedStarts.has(match.index);
    const fragment = readFragment(text, match.index, depth);
    if (sensitive && !fragment) throw new Error("unsafe_unredactable_payload");
    if (!fragment) continue;
    const safe = sensitive ? redactValue(null, field, records) : sanitizeJson(fragment, records, depth + 1 + fragment.layers, field, match.index, protectedStarts);
    result += redactDecodedLayers(prefix, records, depth, field) + safe;
    cursor = start.lastIndex = fragment.end;
  }
  return result + redactDecodedLayers(text.slice(cursor), records, depth, field);
}

// Inspect JSON encoded inside a string before the outer serializer escapes its keys.
export function redactValueDeepV2(value: unknown, records: PortableHandoffRedactionRecord[],
  depth = 0, field = "delivery"): unknown {
  if (depth > 8) throw new Error("unsafe_unredactable_payload");
  if (typeof value === "string") {
    let text = boundedText(value);
    let encodedString = false;
    if (/^\s*"/.test(text) && !/[{\[]/.test(text)) {
      let decoded: unknown;
      try { decoded = JSON.parse(text); } catch { /* ordinary text */ }
      if (decoded !== undefined) {
        encodedString = true;
        const safe = redactValueDeepV2(decoded, records, depth + 1, field);
        if (safe !== decoded) text = boundedText(JSON.stringify(safe));
      }
    }
    if (!encodedString) text = sanitizeFragments(text, records, depth, field);
    const result = redactHandoffTextV2(text, field);
    records.push(...result.redactions);
    if (detectUnredactedSecretsV2(result.text).length) throw new Error("unsafe_unredactable_payload");
    return result.text;
  }
  if (Array.isArray(value))
    return value.map((item, i) => redactValueDeepV2(item, records, depth + 1, field + "[" + i + "]"));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      const safeKey = redactValueDeepV2(key, records, depth + 1, field) as string;
      const path = field + "." + safeKey;
      return [safeKey, sensitiveDecodedKey(key, depth) ? redactValue(child, path, records) : redactValueDeepV2(child, records, depth + 1, path)];
    }));
  return value;
}

export function redactTextDeepV2(text: string, field = "text"): ReturnType<typeof redactHandoffTextV2> {
  const redactions: Redactions = [];
  const safe = redactValueDeepV2(text, redactions, 0, field) as string;
  return { text: safe, redactions };
}

export function detectUnredactedSecretsDeepV2(text: string): readonly PortableHandoffSecretKind[] {
  try { return [...new Set(redactTextDeepV2(text).redactions.map(record => record.kind))]; }
  catch { return ["env_secret"]; }
}

function isCjkCodePoint(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0x3040 && code <= 0x30ff) ||
    (code >= 0xac00 && code <= 0xd7af)
  );
}

export function estimateHandoffTokensV2(text: string): number {
  if (!text) return 0;
  let units = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
      units += 0.15;
    } else if (isCjkCodePoint(code)) {
      units += 1.5;
    } else {
      units += 0.28;
    }
  }
  return Math.max(1, Math.ceil(units));
}

export type PortableHandoffV2ErrorCode =
  | "invalid_handoff_input"
  | "handoff_self_target"
  | "token_budget_out_of_range"
  | "token_budget_exceeds_hard_limit"
  | "protected_sections_exceed_budget"
  | "missing_protected_constraint_or_negation"
  | "invalid_handoff_packet";

function normalizeStringList(items: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items ?? []) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function estimateHandoffPacketTokens(packet: {
  matterId: string;
  matterRevision: number;
  operationId: string;
  reason: string;
  sections: PortableHandoffSections;
  confidenceBoundary: string;
}): number {
  const lines = [
    `[Portable Handoff] matter=${packet.matterId} rev=${packet.matterRevision} op=${packet.operationId} reason=${packet.reason}`,
    `goal: ${packet.sections.goal}`,
    ...packet.sections.hardConstraints,
    ...packet.sections.verifiedFacts,
    ...packet.sections.openQuestions,
    ...packet.sections.touchedFiles.map((f) => `${f.status} ${f.path}${f.sha256 ? ` ${f.sha256}` : ""}`),
    ...packet.sections.failedAttempts,
    ...packet.sections.verificationCommands,
    ...packet.sections.remainingSteps,
    ...packet.sections.evidenceRefs,
    packet.confidenceBoundary,
  ];
  return estimateHandoffTokensV2(lines.join("\n"));
}

const DEFAULT_CONFIDENCE_BOUNDARY_V2 =
  "Complete handoff within token budget; all supplied constraints, facts, failed attempts, and references are included without omission. Receiver must still verify live workspace state and unexecuted checks.";

const TRUNCATED_CONFIDENCE_BOUNDARY_V2 =
  "Partial context handoff: lower-priority non-protected items were omitted whole-item by priority to stay within tokenBudget; goal, hardConstraints, failedAttempts, and negation-bearing statements were preserved intact.";

export function buildPortableHandoffPacketV2(
  input: PortableHandoffInput,
): { ok: true; packet: PortableHandoffPacketV2 } | { ok: false; code: PortableHandoffV2ErrorCode; message: string } {
  try {
    const built = buildPacket(input);
    if (!built.ok || validatePortableHandoffPacketV2(built.packet).valid) return built;
  } catch { /* Uninspectable input is never persisted. */ }
  return { ok: false, code: "invalid_handoff_input", message: "unsafe handoff content" };
}

function buildPacket(input: PortableHandoffInput): ReturnType<typeof buildPortableHandoffPacketV2> {
  if (!input.handoffId.trim() || !input.matterId.trim() || !input.operationId.trim()) {
    return { ok: false, code: "invalid_handoff_input", message: "handoffId, matterId, and operationId are required" };
  }
  if (!Number.isSafeInteger(input.matterRevision) || input.matterRevision < 1) {
    return { ok: false, code: "invalid_handoff_input", message: "matterRevision must be a positive integer" };
  }
  if (!Number.isFinite(input.createdAtMs) || input.createdAtMs <= 0) {
    return { ok: false, code: "invalid_handoff_input", message: "createdAtMs must be a positive timestamp" };
  }
  const sameSession =
    (input.from.ref.accountScope ?? null) === (input.to.accountScope ?? null) &&
    input.from.ref.computerId === input.to.computerId &&
    input.from.ref.engine === input.to.engine &&
    input.to.sessionId !== null &&
    input.from.ref.sessionId === input.to.sessionId;
  if (sameSession) {
    return { ok: false, code: "handoff_self_target", message: "source and target endpoints cannot refer to the same session" };
  }

  const tokenBudget = input.tokenBudget ?? DEFAULT_HANDOFF_TOKEN_BUDGET_V2;
  if (!Number.isFinite(tokenBudget) || tokenBudget < MIN_HANDOFF_TOKEN_BUDGET_V2) {
    return { ok: false, code: "token_budget_out_of_range", message: `tokenBudget must be >= ${MIN_HANDOFF_TOKEN_BUDGET_V2}` };
  }
  if (tokenBudget > HARD_MAX_HANDOFF_TOKEN_BUDGET_V2) {
    return { ok: false, code: "token_budget_exceeds_hard_limit", message: `tokenBudget exceeds hard max ${HARD_MAX_HANDOFF_TOKEN_BUDGET_V2}` };
  }

  const redactions: PortableHandoffRedactionRecord[] = [];
  const redactField = (text: string, field: string): string => {
    // Oversized optional items can be dropped as a whole. Final validation
    // rejects any retained field that exceeds the inspection limit.
    if (text.length > 64_000) return text;
    const res = redactTextDeepV2(text, field);
    redactions.push(...res.redactions);
    return res.text;
  };

  const goal = redactField(input.sections.goal.trim(), "sections.goal");
  if (!goal) {
    return { ok: false, code: "invalid_handoff_input", message: "sections.goal is required" };
  }

  const hardConstraints = normalizeStringList(input.sections.hardConstraints).map((item, idx) =>
    redactField(item, `sections.hardConstraints[${idx}]`),
  );
  const failedAttempts = normalizeStringList(input.sections.failedAttempts).map((item, idx) =>
    redactField(item, `sections.failedAttempts[${idx}]`),
  );
  const verifiedFacts = normalizeStringList(input.sections.verifiedFacts).map((item, idx) =>
    redactField(item, `sections.verifiedFacts[${idx}]`),
  );
  const openQuestions = normalizeStringList(input.sections.openQuestions).map((item, idx) =>
    redactField(item, `sections.openQuestions[${idx}]`),
  );
  const verificationCommands = normalizeStringList(input.sections.verificationCommands).map((item, idx) =>
    redactField(item, `sections.verificationCommands[${idx}]`),
  );
  const remainingSteps = normalizeStringList(input.sections.remainingSteps).map((item, idx) =>
    redactField(item, `sections.remainingSteps[${idx}]`),
  );
  const evidenceRefs = normalizeStringList(input.sections.evidenceRefs).map((item, idx) =>
    redactField(item, `sections.evidenceRefs[${idx}]`),
  );
  const touchedFiles: PortableHandoffTouchedFile[] = input.sections.touchedFiles.map((f, idx) => ({
    path: redactField(f.path.trim(), `sections.touchedFiles[${idx}].path`),
    ...(f.sha256 ? { sha256: f.sha256 } : {}),
    status: f.status,
  }));

  // Ensure caller-supplied protected constraints/negations are redacted with the same rules and present in protected pool.
  const requiredProtected = normalizeStringList(input.protectedConstraintsAndNegations).map((item, idx) =>
    redactField(item, `protectedConstraintsAndNegations[${idx}]`),
  );
  for (const prot of requiredProtected) {
    const present =
      hardConstraints.includes(prot) ||
      failedAttempts.includes(prot) ||
      goal.includes(prot) ||
      verifiedFacts.includes(prot) ||
      openQuestions.includes(prot) ||
      remainingSteps.includes(prot);
    if (!present) {
      hardConstraints.push(prot);
    }
  }

  // Whole-item priority pruning without ever removing goal, hardConstraints, failedAttempts, or negation-bearing items.
  let working: PortableHandoffSections = {
    goal,
    hardConstraints,
    verifiedFacts,
    openQuestions,
    touchedFiles,
    failedAttempts,
    verificationCommands,
    remainingSteps,
    evidenceRefs,
  };
  const omittedItems: string[] = [];

  const measure = (truncated: boolean): number =>
    estimateHandoffPacketTokens({
      matterId: input.matterId,
      matterRevision: input.matterRevision,
      operationId: input.operationId,
      reason: input.reason,
      sections: working,
      confidenceBoundary: truncated ? TRUNCATED_CONFIDENCE_BOUNDARY_V2 : DEFAULT_CONFIDENCE_BOUNDARY_V2,
    });

  if (measure(false) > tokenBudget) {
    const dropFromArray = (
      arr: readonly string[],
      sectionName: string,
    ): { kept: string[]; droppedOne: boolean } => {
      for (let i = arr.length - 1; i >= 0; i -= 1) {
        const candidate = arr[i]!;
        if (containsNegationOrBoundary(candidate) || requiredProtected.includes(candidate)) {
          continue;
        }
        omittedItems.push(`${sectionName}#${i + 1} [len=${candidate.length}]`);
        return { kept: [...arr.slice(0, i), ...arr.slice(i + 1)], droppedOne: true };
      }
      return { kept: [...arr], droppedOne: false };
    };

    while (measure(omittedItems.length > 0) > tokenBudget) {
      let dropped = false;
      for (const key of ["evidenceRefs", "verificationCommands", "verifiedFacts", "openQuestions", "remainingSteps"] as const) {
        const res = dropFromArray(working[key], key);
        if (res.droppedOne) {
          working = { ...working, [key]: res.kept };
          dropped = true;
          break;
        }
      }
      if (!dropped && working.touchedFiles.length > 0) {
        for (let i = working.touchedFiles.length - 1; i >= 0; i -= 1) {
          const tf = working.touchedFiles[i]!;
          if (containsNegationOrBoundary(tf.path)) continue;
          omittedItems.push(`touchedFiles#${i + 1} [len=${tf.path.length}]`);
          working = {
            ...working,
            touchedFiles: [...working.touchedFiles.slice(0, i), ...working.touchedFiles.slice(i + 1)],
          };
          dropped = true;
          break;
        }
      }
      if (!dropped) break;
    }

    if (measure(omittedItems.length > 0) > tokenBudget) {
      return {
        ok: false,
        code: "protected_sections_exceed_budget",
        message: "protected sections (goal, hardConstraints, failedAttempts, negations) exceed tokenBudget; refusing silent truncation",
      };
    }
  }

  const truncated = omittedItems.length > 0;
  const estimatedTokens = measure(truncated);
  return {
    ok: true,
    packet: {
      schemaVersion: PORTABLE_HANDOFF_V2_SCHEMA_VERSION,
      handoffId: input.handoffId.trim(),
      matterId: input.matterId.trim(),
      matterRevision: input.matterRevision,
      operationId: input.operationId.trim(),
      createdAtMs: input.createdAtMs,
      from: input.from,
      to: input.to,
      reason: input.reason,
      sections: working,
      ...(input.sourceEvidenceDigest ? { sourceEvidenceDigest: input.sourceEvidenceDigest } : {}),
      tokenBudget,
      estimatedTokens,
      redactions,
      fidelity: {
        truncated,
        omittedItems,
        confidenceBoundary: truncated ? TRUNCATED_CONFIDENCE_BOUNDARY_V2 : DEFAULT_CONFIDENCE_BOUNDARY_V2,
        preservesNegations: true,
      },
    },
  };
}

export function validatePortableHandoffPacketV2(packet: PortableHandoffPacketV2): Readonly<{
  valid: boolean;
  estimatedTokens: number;
  issues: readonly { code: string; field: string; message: string }[];
}> {
  const issues: { code: string; field: string; message: string }[] = [];
  if (packet.schemaVersion !== PORTABLE_HANDOFF_V2_SCHEMA_VERSION) {
    issues.push({ code: "invalid_schema_version", field: "schemaVersion", message: "expected portable-handoff-v2" });
  }
  if (!packet.handoffId.trim() || !packet.matterId.trim() || !packet.operationId.trim()) {
    issues.push({ code: "missing_required_field", field: "identity", message: "handoffId/matterId/operationId required" });
  }
  if (!Number.isFinite(packet.createdAtMs) || packet.createdAtMs <= 0) {
    issues.push({ code: "invalid_timestamp", field: "createdAtMs", message: "createdAtMs must be positive" });
  }
  if (packet.tokenBudget < MIN_HANDOFF_TOKEN_BUDGET_V2 || packet.tokenBudget > HARD_MAX_HANDOFF_TOKEN_BUDGET_V2) {
    issues.push({ code: "budget_out_of_range", field: "tokenBudget", message: "tokenBudget out of bounds" });
  }
  const estimatedTokens = estimateHandoffPacketTokens({
    matterId: packet.matterId,
    matterRevision: packet.matterRevision,
    operationId: packet.operationId,
    reason: packet.reason,
    sections: packet.sections,
    confidenceBoundary: packet.fidelity.confidenceBoundary,
  });
  if (estimatedTokens > packet.tokenBudget) {
    issues.push({ code: "exceeds_token_budget", field: "estimatedTokens", message: `${estimatedTokens} > ${packet.tokenBudget}` });
  }
  for (const r of packet.redactions) {
    if (!REDACTION_TOKEN_RE.test(r.placeholder) || r.count < 1 || !r.field || !r.reason) {
      issues.push({ code: "invalid_redaction_record", field: "redactions", message: "malformed redaction record" });
    }
  }
  function inspect(value: unknown, field: string, depth: number) {
    if (depth > 8) throw new Error("unsafe_unredactable_payload");
    if (typeof value === "string") {
      const leaks = detectUnredactedSecretsDeepV2(value);
      if (leaks.length)
        issues.push({ code: "unredacted_secret_detected", field, message: "unredacted handoff secret" });
    } else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        if (detectUnredactedSecretsDeepV2(key).length || (sensitiveKey(key) &&
            !(typeof child === "string" && (REDACTION_TOKEN_RE.test(child) || ENV_SAFE_VALUE_RE.test(child)))))
          throw new Error("unsafe_unredactable_payload");
        inspect(child, Array.isArray(value) ? field + "[" + key + "]" : field ? field + "." + key : key, depth + 1);
      }
    }
  }
  try { inspect(packet, "", 0); }
  catch { issues.push({ code: "unredacted_secret_detected", field: "packet", message: "unsafe handoff content" }); }
  return { valid: issues.length === 0, estimatedTokens, issues };
}

export type PortableHandoffPacketV1Shape = Readonly<{
  schemaVersion: "portable-handoff-v1";
  handoffId: string;
  matterId: string;
  matterRevision: number;
  from: Readonly<{ engine: SchedulerEngineId; computerId: string; sessionId: string }>;
  to: Readonly<{ engine: SchedulerEngineId; computerId: string; sessionId?: string }>;
  reason: PortableHandoffReason;
  tokenBudget: number;
  estimatedTokens: number;
  sections: PortableHandoffSections;
  fidelity: Readonly<{ truncated: boolean; omittedItems: readonly string[]; confidenceBoundary: string; preservesNegations: true }>;
  redactions: readonly PortableHandoffRedactionRecord[];
  createdAtMs: number;
}>;

export function portableHandoffV2ToV1(packet: PortableHandoffPacketV2): PortableHandoffPacketV1Shape {
  return {
    schemaVersion: PORTABLE_HANDOFF_V1_SCHEMA_VERSION,
    handoffId: packet.handoffId,
    matterId: packet.matterId,
    matterRevision: packet.matterRevision,
    from: {
      engine: packet.from.ref.engine,
      computerId: packet.from.ref.computerId,
      sessionId: packet.from.ref.sessionId,
    },
    to: {
      engine: packet.to.engine,
      computerId: packet.to.computerId,
      ...(packet.to.sessionId ? { sessionId: packet.to.sessionId } : {}),
    },
    reason: packet.reason,
    tokenBudget: packet.tokenBudget,
    estimatedTokens: packet.estimatedTokens,
    sections: packet.sections,
    fidelity: packet.fidelity,
    redactions: packet.redactions,
    createdAtMs: packet.createdAtMs,
  };
}

export function portableHandoffV1ToV2(
  packet: PortableHandoffPacketV1Shape,
  envelope: Readonly<{
    operationId: string;
    fromAccountScope: string | null;
    toAccountScope: string | null;
    fromWorkspaceDir: string;
    toWorkspaceDir?: string;
    fromRole?: string;
    toRole?: string;
    sourceEvidenceDigest?: string;
  }>,
): PortableHandoffPacketV2 {
  return {
    schemaVersion: PORTABLE_HANDOFF_V2_SCHEMA_VERSION,
    handoffId: packet.handoffId,
    matterId: packet.matterId,
    matterRevision: packet.matterRevision,
    operationId: envelope.operationId,
    createdAtMs: packet.createdAtMs,
    from: {
      ref: {
        accountScope: envelope.fromAccountScope,
        computerId: packet.from.computerId,
        engine: packet.from.engine,
        sessionId: packet.from.sessionId,
      },
      workspaceDir: envelope.fromWorkspaceDir,
      role: envelope.fromRole ?? "owner",
    },
    to: {
      accountScope: envelope.toAccountScope,
      computerId: packet.to.computerId,
      engine: packet.to.engine,
      sessionId: packet.to.sessionId ?? null,
      ...(envelope.toWorkspaceDir ? { workspaceDir: envelope.toWorkspaceDir } : {}),
      role: envelope.toRole ?? "worker",
    },
    reason: packet.reason,
    sections: packet.sections,
    ...(envelope.sourceEvidenceDigest ? { sourceEvidenceDigest: envelope.sourceEvidenceDigest } : {}),
    tokenBudget: packet.tokenBudget,
    estimatedTokens: packet.estimatedTokens,
    redactions: packet.redactions,
    fidelity: packet.fidelity,
  };
}

// ========== 11. HandoffSourceEvidenceBundle Fail-Closed Evaluator ==========

export function evaluateHandoffSourceEvidenceBundle(
  bundle: HandoffSourceEvidenceBundle,
  decision: HandoffDispatchDecisionPacketV2,
  hostAuth: HostAuthContext,
  selectedAction: PortableDispatchAction,
  handoffMode: "delta_only" | "hot_brief" | "portable_packet",
  trustedRecord?: TrustedProtectedSnapshotRecord,
):
  | Readonly<{ ok: true; verifiedSlice: SessionEvidenceSlice | null; refillCallsUsed: 0 | 1 }>
  | Readonly<{ ok: false; reason: string; detail: string }> {
  if (bundle.evidenceStatus === "not_applicable_open_new_no_prior_history") {
    if (selectedAction !== "open_new" || handoffMode === "portable_packet") {
      return {
        ok: false,
        reason: "source_evidence_required",
        detail: `mode=${handoffMode}, action=${selectedAction} requires from_source_snapshot evidence bundle`,
      };
    }
    return { ok: true, verifiedSlice: null, refillCallsUsed: 0 };
  }

  if ((bundle.sourceRef.accountScope ?? null) !== (hostAuth.accountScope ?? null)) {
    return { ok: false, reason: "evidence_account_scope_mismatch", detail: "sourceRef.accountScope !== hostAuth.accountScope" };
  }
  if (
    !hostAuth.authorizedComputerIds.includes(bundle.sourceRef.computerId) ||
    !hostAuth.authorizedEngines.includes(bundle.sourceRef.engine)
  ) {
    return { ok: false, reason: "evidence_source_unauthorized", detail: "sourceRef computer or engine is unauthorized" };
  }

  const validateSlice = (res: SessionEvidenceResultV2): { ok: true; slice: SessionEvidenceSlice } | { ok: false; reason: string; detail: string } => {
    if (res.status !== "ok") {
      return {
        ok: false,
        reason: res.status === "digest_conflict" ? "evidence_digest_conflict" : "evidence_unauthorized",
        detail: res.status === "digest_conflict" ? `expected ${res.expectedDigest}, got ${res.currentDigest}` : res.reason,
      };
    }
    const { slice } = res;
    if (!sessionRefsEqual(slice.ref, bundle.sourceRef)) {
      return { ok: false, reason: "evidence_ref_mismatch", detail: "slice.ref does not match sourceRef" };
    }
    if (slice.snapshotDigest !== decision.snapshotDigest) {
      return { ok: false, reason: "evidence_digest_mismatch", detail: `slice digest ${slice.snapshotDigest} !== decision ${decision.snapshotDigest}` };
    }
    if (
      slice.authorizationRevision !== decision.authorizationRevision ||
      slice.authorizationRevision !== hostAuth.currentAuthorizationRevision
    ) {
      return { ok: false, reason: "evidence_authorization_revision_stale", detail: "slice authorizationRevision mismatch" };
    }
    const limit = Math.min(16000, bundle.retrievalHint?.maxEvidenceTokens ?? 1500);
    const unique = new Map<string, PortableSessionEvidenceItem>();
    let estimatedTokens = 0;
    for (const item of slice.items) {
      if (!item.itemId?.trim() || !item.text?.trim() || !/^[a-f0-9]{64}$/i.test(item.sha256) ||
          evidenceSha256(item.text) !== item.sha256.toLowerCase() || unique.has(item.itemId))
        return { ok: false, reason: "invalid_evidence_item", detail: "duplicate id or invalid content digest" };
      unique.set(item.itemId, item);
      estimatedTokens += estimateHandoffTokensV2(item.text);
    }
    if (!(estimatedTokens <= limit) || slice.unreadableNotice)
      return { ok: false, reason: "invalid_evidence_slice", detail: "unreadable or over budget" };
    return { ok: true, slice: { ...slice, estimatedTokens } };
  };

  const { sourceTotalConstraintsCount: total, sourceConstraintsHeadCount: head } = bundle;
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(head) || head < 0 || head > total)
    return { ok: false, reason: "invalid_evidence_counts", detail: "inconsistent constraint counts" };
  const initial = validateSlice(bundle.evidenceResult);
  if (!initial.ok) return initial;

  let activeSlice = initial.slice;
  let refillCallsUsed: 0 | 1 = 0;

  const isIncomplete = (slice: SessionEvidenceSlice): boolean => {
    const recovered = new Set(slice.items.filter(i => i.protected && (i.kind === "constraint" || i.kind === "negation"))
      .map(i => i.sha256.toLowerCase()));
    const expected = trustedRecord?.itemHashes;
    return slice.protectedItemsOmitted !== false || recovered.size !== total ||
      !!expected && (new Set(expected).size !== total || expected.length !== total || expected.some(hash => !recovered.has(hash)));
  };

  if (head < total && !bundle.snapshotPort)
    return { ok: false, reason: "snapshot_port_required_for_truncated_head", detail: "a truncated constraint head requires an authoritative refill" };
  if (trustedRecord !== undefined && (!trustedRecord || trustedRecord.snapshotDigest !== decision.snapshotDigest ||
      !sessionRefsEqual(trustedRecord.sourceRef, bundle.sourceRef) ||
      trustedRecord.authorizationRevision !== hostAuth.currentAuthorizationRevision ||
      trustedRecord.totalConstraintsCount !== total || !Array.isArray(trustedRecord.itemHashes) ||
      trustedRecord.itemHashes.length !== total))
    return { ok: false, reason: "frozen_record_mismatch", detail: "frozen evidence does not match the requested source" };
  if (!bundle.snapshotPort && !trustedRecord)
    return { ok: false, reason: "snapshot_port_required_for_protected_evidence", detail: "protected items require a trusted frozen source" };
  if (head < total || isIncomplete(activeSlice) || bundle.snapshotPort) {
    if (!bundle.snapshotPort) {
      return {
        ok: false,
        reason: "protected_evidence_omitted_without_snapshot_port",
        detail: "protected items omitted or head truncated without snapshotPort for bounded refill",
      };
    }
    const authScope: TrustedSnapshotAuthScope = {
      userId: hostAuth.userId,
      accountScope: hostAuth.accountScope,
      authorizedComputerIds: hostAuth.authorizedComputerIds,
      authorizedEngines: hostAuth.authorizedEngines,
      currentAuthorizationRevision: hostAuth.currentAuthorizationRevision,
    };
    const hint: RetrievalHintFrom03 = bundle.retrievalHint ?? {
      accountScope: hostAuth.accountScope,
    };
    refillCallsUsed = 1;
    const refilled = bundle.snapshotPort.getEvidenceSlice(
      authScope,
      bundle.sourceRef,
      hint,
      decision.snapshotDigest,
      hostAuth.currentAuthorizationRevision,
    );
    const refilledCheck = validateSlice(refilled);
    if (!refilledCheck.ok) return refilledCheck;
    const authoritative = new Map(refilledCheck.slice.items.map(item => [item.itemId, item]));
    for (const item of initial.slice.items) {
      if (!item.protected && item.kind !== "constraint" && item.kind !== "negation") continue;
      const source = authoritative.get(item.itemId);
      if (!source || source.sha256 !== item.sha256 || source.kind !== item.kind || source.protected !== item.protected)
        return { ok: false, reason: "evidence_source_conflict", detail: "protected evidence differs from the frozen source" };
    }
    activeSlice = refilledCheck.slice;

    if (isIncomplete(activeSlice)) {
      return {
        ok: false,
        reason: "protected_evidence_incomplete_after_bounded_refill",
        detail: "protected evidence remains omitted or incomplete after single bounded refill",
      };
    }
  }

  return { ok: true, verifiedSlice: activeSlice, refillCallsUsed };
}

// String iteration combines valid UTF-16 pairs. Encode each remaining
// surrogate as one replacement character, as required by standard UTF-8.
function evidenceUtf8(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length * 3);
  let i = 0;
  for (const char of text) {
    let code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) {
      bytes[i++] = code;
      continue;
    }
    if (code < 0x800) bytes[i++] = 0xc0 | (code >> 6);
    else {
      if (code < 0x10000) bytes[i++] = 0xe0 | (code >> 12);
      else {
        bytes[i++] = 0xf0 | (code >> 18);
        bytes[i++] = 0x80 | ((code >> 12) & 0x3f);
      }
      bytes[i++] = 0x80 | ((code >> 6) & 0x3f);
    }
    bytes[i++] = 0x80 | (code & 0x3f);
  }
  return bytes.subarray(0, i);
}

function evidenceSha256(text: string): string { return sha256Utf8Hex(text); }

// Planning and approval

export type PlanningPortableTokenReceipt = Readonly<{
  receiptId: string; taskId: string; operationId: string; stepId: string; participantId: string;
  reservationId: string | null; dispatchAdmittedSeq: number | null; budgetGeneration: number;
  category: BudgetCategory; phaseTag: BudgetPhaseTag; engine: SchedulerEngineId | "deterministic_rule";
  nativeSessionId: string | null; nativeUsageRef: string | null; rawUsage: PortableRawUsageBreakdown | null;
  tokens: number | null; usageIncomplete?: true; incurredBeforeHaltHint?: boolean; at: number;
}>;

export type PlanningBudgetEventRecord =
  | BudgetEvent<"budget.configured", { maxTokens: number; budgetGeneration: number }>
  | BudgetEvent<"budget.reserved", { operationId: string; reservationId: string; reservedSeq: number; budgetGeneration: number; reservedTokens: number }>
  | BudgetEvent<"budget.send_admitted", { operationId: string; dispatchId: string; reservationId: string; dispatchAdmittedSeq: number; budgetGeneration: number }>
  | BudgetEvent<"budget.released", { operationId: string; reservationId: string; reason: "cancelled" | "refused" | "settled" | "queue_expired" }>
  | (PlanningPortableTokenReceipt & { seq: number; type: "budget.receipt"; admittedPostHaltLateSettlement: boolean })
  | BudgetEvent<"budget.halted", { haltSeq: number; budgetGeneration: number; reason: "budget_exceeded"; usedTokens: number; maxTokens: number }>
  | BudgetEvent<"budget.resumed_approved", { overrideGrantId: string; budgetGeneration: number; oldMaxTokens: number; newMaxTokens: number; approvedByUserId: string }>;

export interface PlanningTaskBudgetPort {
  configureTask(taskId: string, maxTokens: number): TaskBudgetReadonlyView;
  readonlyView(taskId: string): TaskBudgetReadonlyView;
  reserveBudget(taskId: string, operationId: string, estimatedTokens: number):
    | { allowed: true; reservationId: string; reservedSeq: number; budgetGeneration: number; remainingAfterReserve: number }
    | { allowed: false; reason: "budget_exceeded" | "task_halted"; usedTokens: number; reservedTokens: number; maxTokens: number };
  admitBridgeSend(taskId: string, operationId: string, dispatchId: string, reservationId: string, expectedBudgetGeneration: number):
    | { admitted: true; dispatchAdmittedSeq: number; budgetGeneration: number }
    | { admitted: false; reason: "task_halted" | "reservation_missing_or_released" | "generation_mismatch" | "budget_exceeded" };
  settleBudget(receipt: PlanningPortableTokenReceipt): {
    duplicate: boolean; haltedNow: boolean; settledAs: "active" | "admitted_late_in_flight" | "rejected_unreserved_or_unadmitted_post_halt";
  };
  verifyReservationActive(taskId: string, operationId: string, reservationId: string): boolean;
  releaseReservation(taskId: string, operationId: string, reservationId: string, reason: "cancelled" | "refused" | "queue_expired"): void;
  approveBudgetResume(taskId: string, grant: BudgetOverrideGrant, hostAuth: HostAuthContext, now: number):
    { resumed: boolean; maxTokens: number; budgetGeneration: number; reason?: string };
  listEvents(taskId: string): readonly PlanningBudgetEventRecord[];
}

export interface PlannerContextFromHost {
  taskId: string; hostAuth: HostAuthContext; engineCapabilities: EngineCapabilityRegistry;
  availablePlannerEngines: ReadonlyArray<{
    engine: SchedulerEngineId; healthy: boolean; authStatus: "ok" | "oauth_expired" | "rate_limited" | "down"; detail?: string;
  }>;
  activePledges: readonly { pledgeId: string; lockedPaths: Strings; holderStepId: string; expiresAt: number | null }[];
  currentMatter?: { matterId: string; currentRevision: number; activePlanId: string | null; activeStepIds: Strings } | null;
  reworkTicket?: ReworkTicketV2 | null; reworkCount: number; maxRedoLimit: number; budget: PlanningTaskBudgetPort;
}

export type PlanningAuthorizedStepExecutionContractV2 = Readonly<{
  planId: string; matterId: string; matterRevision: number; stepId: string; operationId: string;
  index: number; act: string; kind: PortableStepKind; size: PortableStepSize; role: "owner" | "worker" | "reviewer";
  participantId: string; workspaceDir: string; brief: string; acceptanceCriteria: Strings; hardConstraints: Strings;
  forbiddenActions: Strings; touchScope: Strings; readOnly: boolean; clarified: true;
  requiresConfirmBeforeSideEffect: boolean; expectedAuthorizationRevision: number; approvalGrant: ApprovalGrant | null;
  excludeEngines: Engines; pinnedEngine?: SchedulerEngineId; requiresPledge: boolean; inputs: readonly number[];
  requiredForAcceptance: boolean; cancelledInRevision?: number;
}>;

export type PlanningAcceptanceStepSpec = Readonly<{
  stepId: string; operationId: string; participantId: string; role: "owner" | "worker" | "reviewer";
  matterRevision: number; requiredForAcceptance: boolean; acceptanceCriteria: Strings; touchScope: Strings;
  hardConstraints: Strings; forbiddenActions: Strings; requiresHeterogeneousReviewer: boolean;
  readOnly: boolean; requiresIndependentReview: boolean; minIndependentJudgments: number; excludeReviewerEngines: Engines;
  requiredEvidenceKinds: readonly ("external_verifier_script" | "independent_reviewer_agent" | "clean_workspace_check" | "artifact_digest" | "export_gate")[];
}>;

export type ExecutionPlanV2 = Readonly<{
  planId: string; matterId: string; matterRevision: number; acceptancePlanDigest: string; topology: PlanTopology;
  title: string; workOrder: PortableWorkOrder; steps: readonly PlanningAuthorizedStepExecutionContractV2[];
  acceptanceSteps: readonly PlanningAcceptanceStepSpec[]; expectedParticipants: Strings; reworkCount: number;
  stopConditions: Readonly<{ maxRedo: number; maxBudgetTokens: number; stopOnScopeViolation: true }>;
  aggregationMode: "single_summary" | "direct_reply"; requiresIndependentReview: boolean;
  plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null; plannerReceipts: readonly PlanningPortableTokenReceipt[];
  clarificationQuestions?: Strings; blockedDetail?: Readonly<{ failedEngine: SchedulerEngineId; reason: string; triedEngines: Engines }>;
}>;

export function toPortableHandoffV1(packet: PortableHandoffPacketV2): PortableHandoffPacketV1 {
  const { from, to, operationId, sourceEvidenceDigest, ...common } = packet;
  const { accountScope, ...source } = from.ref;
  const { computerId, engine, sessionId, ...target } = to;
  return { ...common, schemaVersion: "portable-handoff-v1", from: source,
    to: { computerId, engine, ...(sessionId !== null && { sessionId }) },
    executionIdentity: { operationId, ...(sourceEvidenceDigest !== undefined && { sourceEvidenceDigest }),
      from: { accountScope, role: from.role, workspaceDir: from.workspaceDir }, to: target } };
}

export function fromPortableHandoffV1(packet: PortableHandoffPacketV1, identity: PortableHandoffPacketV1["executionIdentity"] | Parameters<typeof upgradeLegacyHandoff>[1] = packet.executionIdentity): PortableHandoffPacketV2 {
  if (identity && !("from" in identity)) return upgradeLegacyHandoff(packet, identity);
  if (!identity?.operationId) throw Error("missing_handoff_identity");
  const { from, to, executionIdentity, ...common } = packet;
  const { accountScope, ...source } = identity.from;
  const { operationId, sourceEvidenceDigest } = identity;
  return { ...common, schemaVersion: "portable-handoff-v2", operationId,
    ...(sourceEvidenceDigest !== undefined && { sourceEvidenceDigest }),
    from: { ...source, ref: { ...from, accountScope } },
    to: { ...identity.to, ...to, sessionId: to.sessionId ?? null } };
}

export type BridgeAdmissionPrecondition = Readonly<{ idleOnly: true; computerId?: string; step: Contract; plan?: ExecutionPlanV2 }>;

type Strings = readonly string[];

type Engines = readonly SchedulerEngineId[];

type BudgetEvent<T extends string, Fields> = Readonly<{ seq: number; at: number; type: T; taskId: string } & Fields>;

export type CompletedStep = Readonly<{ stepId: string; evidenceDigest: string; output: string;
  accepted?: boolean; files?: readonly (readonly [string, string])[] }>;

export function canonicalJsonStringify(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJsonStringify).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return "{" + Object.keys(obj).sort().filter(k => obj[k] !== undefined)
      .map(k => JSON.stringify(k) + ":" + canonicalJsonStringify(obj[k])).join(",") + "}";
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined || (typeof value === "number" && !Number.isFinite(value))) throw Error("invalid_json");
  return encoded;
}

// SHA-256 round constants and 32-bit rotations.
const K = [
  0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
  0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
  0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
  0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
  0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
  0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
  0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
  0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2,
];

const rotate = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256Hex(text: string): string { return sha256Utf8Hex(text); }

export function computeAcceptancePlanDigest(plan: Pick<ExecutionPlanV2, "matterId" | "matterRevision" | "expectedParticipants" | "acceptanceSteps">) {
  const { matterId, matterRevision, expectedParticipants, acceptanceSteps } = plan;
  return sha256Hex(canonicalJsonStringify({ matterId, matterRevision, expectedParticipants, acceptanceSteps }));
}

export function buildCo17UsageFromPortableRaw(raw: PortableRawUsageBreakdown) {
  const { uncachedInput, cacheRead, cacheWrite, reasoning = 0 } = raw;
  const input = uncachedInput + cacheRead + cacheWrite;
  const output = raw.output + (raw.reasoningIncludedInOutput ? 0 : reasoning);
  if (![uncachedInput, cacheRead, cacheWrite, raw.output, reasoning, input, output].every(n => Number.isSafeInteger(n) && n >= 0)
      || reasoning > output) throw Error("invalid_usage");
  return { input, cached: cacheRead, output, reasoning };
}

export function computePortableUsage1x8x(engine: SchedulerEngineId, raw: PortableRawUsageBreakdown) {
  const { output } = buildCo17UsageFromPortableRaw(raw);
  const base = raw.uncachedInput + 0.1 * raw.cacheRead + raw.cacheWrite;
  return { budget1x: Math.round(base + output), billing8x: engine === "codex" ? Math.round(base + 8 * output) : null };
}

export function plannerReceipt(taskId: string, key: string, engine: PlanningPortableTokenReceipt["engine"], at: number,
  budgetGeneration: number, rawUsage: PortableRawUsageBreakdown | null = null): PlanningPortableTokenReceipt {
  const operationId = "op-plan-" + key;
  const tokens = engine === "deterministic_rule" ? 0 : rawUsage ? computePortableUsage1x8x(engine, rawUsage).budget1x : null;
  return {
    taskId, operationId, receiptId: operationId + ":" + engine, stepId: "plan", participantId: "planner:" + engine,
    reservationId: null, dispatchAdmittedSeq: null, budgetGeneration, category: "scheduler", phaseTag: "plan",
    engine, nativeSessionId: null, nativeUsageRef: null, rawUsage, tokens, at, ...(tokens === null ? { usageIncomplete: true } : {}),
  };
}

export function compileScopePattern(pattern: string): RegExp {
  if (/[\\/]\.{1,2}$/.test(pattern)) throw Error("invalid_scope");
  const parts: string[] = ["^"];
  let idx = 0;
  while (idx < pattern.length) {
    const ch = pattern[idx]!;
    if (ch === "\\" && idx + 1 < pattern.length) {
      const next = pattern[idx + 1]!;
      parts.push(".+^${}()|[]\\*?".includes(next) ? `\\${next}` : next);
      idx += 2;
      continue;
    }
    if (ch === "*" && pattern[idx + 1] === "*") {
      if (pattern[idx + 2] === "/") {
        parts.push("(?:.+/)?");
        idx += 3;
      } else {
        parts.push(".*");
        idx += 2;
      }
      continue;
    }
    if (ch === "*") parts.push((idx === 0 || pattern[idx-1] === "/") &&
      (idx + 1 === pattern.length || pattern[idx+1] === "/") ? "[^/\\0]+" : "[^/\\0]*");
    else if (ch === "?") parts.push("[^/\\0]");
    else if (".+^${}()|[]\\".includes(ch)) parts.push(`\\${ch}`);
    else parts.push(ch);
    idx += 1;
  }
  parts.push(pattern.endsWith("/") ? ".+$" : "$");
  return new RegExp(parts.join(""), "s");
}

export function normalizeScope(path: string): string {
  if (/\\[*?]/.test(path)) throw Error("ambiguous_scope_escape");
  const p = path.replace(/\\/g, "/");
  const parts = p.split("/").filter(v => v && v !== ".");
  if (p.endsWith("/.") || !parts.length || p.trim() !== p || p.startsWith("~") || p.startsWith("/") || /[:\x00-\x1f]/.test(p) || parts.includes("..")) throw Error("invalid_scope");
  return parts.join("/") + (p.endsWith("/") ? "/" : "");
}

// For conflict detection an uncertain glob intersection counts as a conflict.
export function scopesConflict(left: Strings, right: Strings): boolean {
  const pattern = (p: string) => normalizeScope(p).normalize("NFC").replace(/\/$/, "").toLowerCase();
  return left.map(pattern).some(a => right.map(pattern).some(b => {
    const x = a.split(/[*?]/, 1)[0]!, y = b.split(/[*?]/, 1)[0]!;
    return x === y || x.startsWith(y + "/") || y.startsWith(x + "/")
      || (x.startsWith(y) && y !== b) || (y.startsWith(x) && x !== a);
  }));
}

type Contract = PlanningAuthorizedStepExecutionContractV2;

function logicalOperationId(step: Contract): string {
  return "op-" + sha256Hex(canonicalJsonStringify([step.matterId, step.matterRevision, step.participantId]));
}

function consistentPermissions(s: Contract): boolean {
  if (s.kind === "external" && (s.readOnly || s.touchScope.length !== 1 || s.touchScope[0] !== "(external)")) return false;
  if (s.kind !== "external" && s.touchScope.includes("(external)")) return false;
  if (s.role === "reviewer" && (!s.readOnly || s.kind !== "review")) return false;
  if (s.readOnly) return s.touchScope.length === 0;
  return s.requiresConfirmBeforeSideEffect && s.requiresPledge && s.touchScope.length > 0 && !s.touchScope.includes("(read-only)");
}

// Keep the acceptance digest interoperable. The operation separately binds all immutable execution fields.
function executionStepId(step: Contract, auth: HostAuthContext): string {
  const { stepId, operationId, expectedAuthorizationRevision, approvalGrant, ...execution } = step;
  const { userId, accountScope, projectKey, defaultComputerId } = auth;
  return "step-" + sha256Hex(canonicalJsonStringify({ userId, accountScope, projectKey, defaultComputerId, execution }));
}

export function assertPlanIntegrity(plan: ExecutionPlanV2, auth: HostAuthContext): void {
  const active = plan.steps.filter(s => s.cancelledInRevision === undefined);
  if (computeAcceptancePlanDigest(plan) !== plan.acceptancePlanDigest || plan.steps.length !== plan.acceptanceSteps.length
    || new Set(plan.steps.map(s => s.stepId)).size !== plan.steps.length
    || new Set(plan.steps.map(s => s.operationId)).size !== plan.steps.length
    || new Set(plan.expectedParticipants).size !== active.length
    || canonicalJsonStringify(active.map(s => s.participantId)) !== canonicalJsonStringify(plan.expectedParticipants))
    throw Error("invalid_plan_digest");
  const workers = active.filter(s => s.role !== "reviewer");
  const reviewers = active.filter(s => s.role === "reviewer");
  const excluded = [...new Set(workers.map(s => s.pinnedEngine))];
  if (reviewers.length !== new Set(reviewers.map(s => s.pinnedEngine)).size
      || reviewers.some(s => excluded.includes(s.pinnedEngine)
        || canonicalJsonStringify(s.inputs) !== canonicalJsonStringify(workers.map(w => w.index))))
    throw Error("invalid_review_assignment");
  plan.steps.forEach((s, i) => {
    const spec = plan.acceptanceSteps[i]!;
    if (s.index !== i || s.stepId !== spec.stepId || s.operationId !== spec.operationId || s.participantId !== spec.participantId
      || s.matterId !== plan.matterId || s.matterRevision !== spec.matterRevision || s.role !== spec.role
      || s.requiredForAcceptance !== spec.requiredForAcceptance || s.readOnly !== spec.readOnly
      || canonicalJsonStringify(s.hardConstraints) !== canonicalJsonStringify(spec.hardConstraints)
      || canonicalJsonStringify(s.forbiddenActions) !== canonicalJsonStringify(spec.forbiddenActions)
      || canonicalJsonStringify(s.touchScope) !== canonicalJsonStringify(spec.touchScope)
      || canonicalJsonStringify(s.acceptanceCriteria) !== canonicalJsonStringify(spec.acceptanceCriteria))
      throw Error("step_spec_mismatch");
    if (s.cancelledInRevision !== undefined) {
      if (s.requiredForAcceptance || s.cancelledInRevision > plan.matterRevision) throw Error("invalid_retired_step");
      return;
    }
    const review = s.role !== "reviewer" && plan.requiresIndependentReview;
    if (spec.requiresIndependentReview !== review || spec.minIndependentJudgments !== (review ? reviewers.length : 0)
        || !spec.requiredEvidenceKinds.includes("artifact_digest")
        || (review && (!reviewers.length || !spec.requiredEvidenceKinds.includes("independent_reviewer_agent")
          || excluded.some(e => !e || !spec.excludeReviewerEngines.includes(e))))
        || (s.role === "reviewer" && excluded.some(e => !e || !s.excludeEngines.includes(e))))
      throw Error("invalid_review_spec");
    if (!s.requiredForAcceptance || s.planId !== plan.planId || s.matterRevision !== plan.matterRevision
      || s.stepId !== executionStepId(s, auth) || s.operationId !== logicalOperationId(s) || !consistentPermissions(s)
      || s.inputs.some(index => !Number.isSafeInteger(index) || index < 0 || index >= i || !plan.steps[index]!.requiredForAcceptance))
      throw Error("invalid_execution_step");
  });
}

export function validateStepApprovalGrant7Checks(step: Contract, grant: ApprovalGrant | null, hostAuth: HostAuthContext, now: number): boolean {
  if (!consistentPermissions(step) || !grant || grant.grantKind !== "step_execution" || typeof grant.grantId !== "string" || !grant.grantId.trim() || grant.grantedBy !== "user"
    || !Number.isSafeInteger(grant.grantedAt) || !Number.isSafeInteger(now) || !Number.isSafeInteger(grant.authorizationRevision)
    || (grant.expiresAt !== null && !Number.isSafeInteger(grant.expiresAt))
    || !(grant.grantedAt <= now && (grant.expiresAt === null || now < grant.expiresAt))
    || grant.matterId !== step.matterId || grant.matterRevision !== step.matterRevision || grant.operationId !== step.operationId
    || grant.accountScope !== hostAuth.accountScope || grant.authorizationRevision !== step.expectedAuthorizationRevision
    || grant.authorizationRevision !== hostAuth.currentAuthorizationRevision || step.cancelledInRevision !== undefined) return false;
  try {
    const key = normalizeScope;
    const allowed = grant.allowedScope.map(key);
    const paths = step.touchScope.map(key);
    if (step.readOnly) return allowed.length === 0 || allowed.includes("(read-only)");
    if (step.kind === "external") return allowed.length === 1 && allowed[0] === "(external)" && paths.length === 1 && paths[0] === "(external)";
    return paths.length > 0 && paths.every(p => p !== "(read-only)" && allowed.some(a =>
      a !== "(read-only)" && (a === p || a === "**" ||
        (!/[*?]/.test(p) && !p.endsWith("/") && compileScopePattern(a).test(p)) ||
        (a.endsWith("/") && !/[*?]/.test(a) && p.startsWith(a)) ||
        (a.endsWith("/**") && !/[*?]/.test(a.slice(0, -3)) && p.startsWith(a.slice(0, -2))))));
  } catch { return false; }
}

export function buildBridgeAdmissionPrecondition(step: Contract, plan?: ExecutionPlanV2, computerId?: string): BridgeAdmissionPrecondition {
  return Object.freeze({ idleOnly: true, step, plan, computerId });
}

export function verifyBridgeAdmissionPrecondition(pre: BridgeAdmissionPrecondition, auth: HostAuthContext, now: number, idle: boolean): boolean {
  if (!auth.defaultComputerId || !auth.authorizedComputerIds.includes(auth.defaultComputerId)
      || (pre?.computerId !== undefined && pre.computerId !== auth.defaultComputerId) || pre?.idleOnly !== true || idle !== true || !pre.step) return false;
  const { step: s, plan } = pre;
  if (!plan || !["direct_single", "single_with_review", "serial_pipeline", "parallel_dag"].includes(plan.topology)
      || canonicalJsonStringify(plan.steps[s.index]) !== canonicalJsonStringify(s)) return false;
  try { assertPlanIntegrity(plan, auth); } catch { return false; }
  if (plan.steps.some(item => item.requiredForAcceptance && item.requiresConfirmBeforeSideEffect
    && !validateStepApprovalGrant7Checks(item, item.approvalGrant, auth, now))) return false;
  if (s.stepId !== executionStepId(s, auth) || s.operationId !== logicalOperationId(s) || !consistentPermissions(s) || typeof s.readOnly !== "boolean" || typeof s.requiresConfirmBeforeSideEffect !== "boolean"
      || s.clarified !== true || !s.requiredForAcceptance || s.cancelledInRevision !== undefined || s.expectedAuthorizationRevision !== auth.currentAuthorizationRevision
      || (s.pinnedEngine && (!auth.authorizedEngines.includes(s.pinnedEngine) || s.excludeEngines.includes(s.pinnedEngine)))) return false;
  return (s.readOnly && !s.requiresConfirmBeforeSideEffect && !s.approvalGrant)
    || validateStepApprovalGrant7Checks(s, s.approvalGrant, auth, now);
}

function freezeSnapshot<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freezeSnapshot(child);
    Object.freeze(value);
  }
  return value;
}

function executableTopology(steps: readonly Contract[], direct: boolean): PlanTopology {
  const active = steps.filter(s => s.cancelledInRevision === undefined);
  if (active.some(s => s.requiresConfirmBeforeSideEffect && !s.approvalGrant)) return "awaiting_user_confirmation";
  const workers = active.filter(s => s.role !== "reviewer");
  if (workers.length > 1) return workers.some(s => s.inputs.length) ? "serial_pipeline" : "parallel_dag";
  return active.length > 1 ? "single_with_review" : direct ? "direct_single" : "serial_pipeline";
}

export function attachApprovalGrantAndResume(plan: ExecutionPlanV2, grant: ApprovalGrant | readonly ApprovalGrant[],
  nextHostAuth: HostAuthContext, now: number = Date.now()): ExecutionPlanV2 {
  assertPlanIntegrity(plan, nextHostAuth);
  const grants: readonly ApprovalGrant[] = Array.isArray(grant) ? grant : [grant as ApprovalGrant];
  const rev = nextHostAuth.currentAuthorizationRevision;
  const active = plan.steps.filter(s => s.cancelledInRevision === undefined);
  const targets = active.filter(s => s.requiresConfirmBeforeSideEffect);
  if (!grants.length || grants.some(g => !g) || new Set(grants.map(g => g.grantId)).size !== grants.length
      || new Set(grants.map(g => g.operationId)).size !== grants.length) throw Error("invalid_approval_batch");
  for (const g of grants) {
    const target = targets.find(s => s.operationId === g.operationId);
    if (!target || !validateStepApprovalGrant7Checks({ ...target, expectedAuthorizationRevision: rev }, g, nextHostAuth, now))
      throw Error("invalid_approval");
  }
  if (grants.every(g => targets.some(s => canonicalJsonStringify(s.approvalGrant) === canonicalJsonStringify(g)))) return plan;
  if (plan.topology !== "awaiting_user_confirmation" || active.some(s => rev <= s.expectedAuthorizationRevision)
      || targets.some(s => s.approvalGrant && !grants.some(g => g.operationId === s.operationId)))
    throw Error("invalid_approval_revision");
  // The host reissues earlier approvals together with the new confirmation, at one current revision.
  const steps = plan.steps.map(s => {
    if (s.cancelledInRevision !== undefined) return s;
    const g = grants.find(g => g.operationId === s.operationId);
    return { ...s, expectedAuthorizationRevision: rev, approvalGrant: g ? { ...g, allowedScope: [...g.allowedScope] } : null };
  });
  return freezeSnapshot({ ...plan, steps, topology: executableTopology(steps, false) });
}

/** Rebind a proven unsent operation without creating a new revision or reusing execution evidence. */
export function rerouteUnsentStep(plan: ExecutionPlanV2, operationId: string, engine: SchedulerEngineId, auth: HostAuthContext) {
  assertPlanIntegrity(plan, auth);
  const target = plan.steps.find(s => s.operationId === operationId && s.requiredForAcceptance);
  if (!target || !target.readOnly || target.requiresConfirmBeforeSideEffect || !auth.authorizedEngines.includes(engine)
      || plan.steps.some(s => s.requiredForAcceptance && s.pinnedEngine === engine)) throw Error("unsafe_reroute");
  const workers = [...new Set(plan.steps.filter(s => s.requiredForAcceptance && s.role !== "reviewer")
    .map(s => s === target ? engine : s.pinnedEngine!))];
  const steps = plan.steps.map(s => {
    if (!s.requiredForAcceptance || (s !== target && s.role !== "reviewer")) return s;
    const next = { ...s, pinnedEngine: s === target ? engine : s.pinnedEngine,
      excludeEngines: s.role === "reviewer" ? workers : s.excludeEngines };
    return { ...next, stepId: executionStepId(next, auth) };
  });
  const acceptanceSteps = plan.acceptanceSteps.map((spec, i) => ({ ...spec, stepId: steps[i]!.stepId,
    excludeReviewerEngines: spec.requiredForAcceptance && (spec.requiresIndependentReview || spec.role === "reviewer") ? workers : spec.excludeReviewerEngines }));
  const next = { ...plan, steps, acceptanceSteps };
  next.acceptancePlanDigest = computeAcceptancePlanDigest(next);
  assertPlanIntegrity(next, auth);
  return freezeSnapshot(next);
}

// Host-supplied decomposition is separate from the intent wire format.
export type PlanningInputs = {
  workspaceDir?: string;
  executionEngines?: Engines;
  reviewerEngines?: Engines;
  targetScope?: Strings;
  assignments?: readonly { act: string; touchScope: Strings; kind?: PortableStepKind; brief?: string; acceptanceCriteria?: Strings }[];
  previousPlan?: ExecutionPlanV2;
  completed?: readonly CompletedStep[];
};

export function planDeterministicExecutionV2(intent: StructuredIntentFrom03, ctx: Omit<PlannerContextFromHost, "budget"> & { budget: Pick<PlanningTaskBudgetPort, "readonlyView"> },
  now = 0, inputs: PlanningInputs = {}): ExecutionPlanV2 {
  const { currentMatter: current, reworkTicket: ticket, hostAuth: auth } = ctx;
  const collab = intent.explicitCollaboration;
  const judgments = Math.max(collab?.requiresIndependentReview || collab?.requiresHeterogeneousReviewer ? 1 : 0,
    collab?.minIndependentJudgments ?? 0);
  const matterId = current?.matterId ?? ticket?.matterId ?? intent.parentMatterId ??
    "matter-" + sha256Hex(canonicalJsonStringify([intent.accountScope, intent.originSessionKey, intent.userRequestId]));
  const matterRevision = (current?.currentRevision ?? ticket?.fromMatterRevision ?? 0) + 1;
  const planId = "plan-" + sha256Hex(canonicalJsonStringify([matterId, matterRevision, intent.intentId, intent.userRequestId, intent.rawText, intent.goal, intent.deliverable, judgments]));
  const view = constrainIntentBudgetV2(ctx.budget.readonlyView(ctx.taskId), intent.budgetCeilingTokens);
  const receipts: PlanningPortableTokenReceipt[] = [];
  const steps: Contract[] = [];
  const scope: string[] = [];
  const excluded: SchedulerEngineId[] = [];
  let plannerEngineUsed: ExecutionPlanV2["plannerEngineUsed"] = null;
  function finish(topology: PlanTopology, question?: string, blockedDetail?: ExecutionPlanV2["blockedDetail"]): ExecutionPlanV2 {
    const acceptanceSteps = steps.map((s): PlanningAcceptanceStepSpec => {
      const review = s.requiredForAcceptance && s.role !== "reviewer" && judgments > 0;
      return {
        stepId: s.stepId, operationId: s.operationId, participantId: s.participantId, role: s.role,
        matterRevision: s.matterRevision, requiredForAcceptance: s.requiredForAcceptance,
        acceptanceCriteria: s.acceptanceCriteria, touchScope: s.touchScope, readOnly: s.readOnly,
        hardConstraints: s.hardConstraints, forbiddenActions: s.forbiddenActions,
        requiresHeterogeneousReviewer: review && !!collab?.requiresHeterogeneousReviewer,
        requiresIndependentReview: review, minIndependentJudgments: review ? judgments : 0,
        excludeReviewerEngines: review || s.role === "reviewer" ? excluded : [],
        requiredEvidenceKinds: !s.requiredForAcceptance ? [] : review ? ["artifact_digest", "independent_reviewer_agent"] : ["artifact_digest"],
      };
    });
    const expectedParticipants = steps.filter(s => s.requiredForAcceptance).map(s => s.participantId);
    return freezeSnapshot({
      planId, matterId, matterRevision, topology, title: intent.goal, steps, acceptanceSteps, expectedParticipants,
      acceptancePlanDigest: computeAcceptancePlanDigest({ matterId, matterRevision, expectedParticipants, acceptanceSteps }),
      workOrder: { goal: intent.goal, deliverable: intent.deliverable, done: [...intent.acceptanceCriteria], scope, askWhen: [...intent.hardConstraints] },
      reworkCount: ctx.reworkCount, stopConditions: { maxRedo: ctx.maxRedoLimit,
        maxBudgetTokens: view.maxTokens, stopOnScopeViolation: true },
      aggregationMode: topology === "direct_single" ? "direct_reply" : "single_summary",
      requiresIndependentReview: judgments > 0, plannerEngineUsed, plannerReceipts: receipts,
      ...(question ? { clarificationQuestions: [question] } : {}), ...(blockedDetail ? { blockedDetail } : {}),
    });
  }
  const clarify = (why: string) => finish("clarify_needed", why);
  if (ctx.reworkCount >= ctx.maxRedoLimit) return finish("blocked_max_redo");
  if (intent.accountScope !== auth.accountScope || (intent.parentMatterId && intent.parentMatterId !== matterId)
    || (ticket && (ticket.matterId !== matterId || ticket.fromMatterRevision !== matterRevision - 1 || !ticket.requiresNewOperationIds))
    || (intent.followUpKind === "rework" && !ticket)) return clarify("事项或修订版不匹配");
  if (intent.pinnedComputerId && !auth.authorizedComputerIds.includes(intent.pinnedComputerId)) return clarify("电脑未授权");

  const base = {
    matterId, planId, matterRevision, workspaceDir: inputs.workspaceDir ?? ".", clarified: true as const,
    acceptanceCriteria: [...intent.acceptanceCriteria], hardConstraints: [...intent.hardConstraints],
    forbiddenActions: [...intent.forbiddenActions], expectedAuthorizationRevision: auth.currentAuthorizationRevision,
    size: "S" as const, approvalGrant: null, excludeEngines: [], requiresPledge: false,
  };
  if (inputs.previousPlan && (inputs.previousPlan.matterId !== matterId || inputs.previousPlan.matterRevision !== matterRevision - 1))
    return clarify("上一个计划与当前修订版不匹配");
  const oldSteps = inputs.previousPlan?.steps ?? [];
  if (current && (ticket || intent.followUpKind === "constraint_update" || intent.followUpKind === "cancel" || intent.followUpKind === "new_requirement")) {
    for (const stepId of current.activeStepIds) {
      const old = oldSteps.find(s => s.stepId === stepId);
      const previous: Contract = old ?? {
        ...base, planId: current.activePlanId ?? planId, matterRevision: current.currentRevision,
        stepId, operationId: "op-" + stepId, index: steps.length, participantId: "retired:" + stepId,
        act: "", brief: "", role: "worker", kind: "research", readOnly: true, touchScope: [], inputs: [],
        requiresConfirmBeforeSideEffect: false, requiredForAcceptance: false,
      };
      steps.push({ ...previous, index: steps.length, inputs: [], cancelledInRevision: matterRevision, requiredForAcceptance: false });
    }
  }
  if (intent.followUpKind === "cancel" || intent.status === "cancel") return finish("cancelled_by_revision");
  if (!intent.clarified || resolveIntentSessionV2(intent) === null) {
    if (intent.status === "wait") return clarify("请等待指定会话或其他执行条件就绪");
    if (intent.status === "blocked") return clarify("当前限制不允许执行，请核对预算和授权范围");
    return clarify(intent.question?.text ?? "请明确目标和验收条件");
  }
  // The legacy host must still replan while halted to replace its budget
  // challenge after a follow-up. It checks the budget again before dispatch.
  if (intent.status !== undefined && (view.halted || view.hasUnresolvedRiskHold || !(view.remainingTokens > 0)))
    return clarify("可用预算不足或已暂停");
  const team = collab?.requestedTopology === "team";
  const prior = ticket ? oldSteps.filter(s => s.requiredForAcceptance && s.role !== "reviewer") : [];
  const affected = new Set(ticket?.failedStepIds);
  if (ticket) {
    if (!current || !affected.size || [...affected].some(id => !current.activeStepIds.includes(id)
        || (inputs.previousPlan && !prior.some(s => s.stepId === id)))) return clarify("返工步骤不属于当前计划");
    if (!inputs.previousPlan && current.activeStepIds.length !== 1) return clarify("返工缺少原计划");
    if (inputs.previousPlan) {
      if (current.activePlanId !== inputs.previousPlan.planId || !prior.length
          || inputs.previousPlan.steps.some(s => s.requiredForAcceptance && !current.activeStepIds.includes(s.stepId))
          || inputs.previousPlan.acceptanceSteps.some(s => s.minIndependentJudgments > judgments))
        return clarify("返工缺少验收项");
      for (const step of prior) {
        if (step.inputs.some(i => affected.has(oldSteps[i]!.stepId))) affected.add(step.stepId);
        if (step.kind === "external" && !affected.has(step.stepId) && !inputs.completed?.some(e => e.stepId === step.stepId))
          return clarify("缺少外部动作回执");
      }
    }
  }
  const retained = prior.map(s => !affected.has(s.stepId) ? inputs.completed?.find(e => e.stepId === s.stepId) : undefined);
  if (intent.isReadOnly && prior.some((s, i) => !s.readOnly && !retained[i]))
    return clarify("当前只读限制不允许重做写入步骤");
  const targets = inputs.targetScope ?? [];
  const jobs = prior.length ? prior.map((s, i) => ({
    act: retained[i] ? "只读核验原交付 " + s.stepId : s.act,
    touchScope: s.touchScope, kind: retained[i] ? "research" as const : s.kind,
    brief: retained[i] ? "仅核验已完成交付，禁止重复执行。回执摘要 " + retained[i]!.evidenceDigest + "\n原交付 " + retained[i]!.output : s.brief,
  })) : inputs.assignments ?? (team ? [
    { act: intent.goal, touchScope: targets.slice(0,1) },
    { act: intent.deliverable, touchScope: targets.length > 1 ? targets.slice(1) : targets },
  ] : [{ act: intent.goal, touchScope: targets }]);
  if (!jobs.length || (team && jobs.length < 2) || !Number.isSafeInteger(judgments) || judgments > 32) return clarify("请明确分工和复核人数");
  if (jobs.some(job => "kind" in job && (job.kind === "review" || (job.kind === "external" && intent.isReadOnly))))
    return clarify("执行步骤类型与授权不匹配");
  const direct = !collab && jobs.length === 1 && !ticket;
  const triedEngines: SchedulerEngineId[] = [];
  const candidates = [...new Set([...(intent.pinnedEngine ? [intent.pinnedEngine] : []), ...ctx.availablePlannerEngines.map(e => e.engine)])];
  const eligible = (e: SchedulerEngineId) => auth.authorizedEngines.includes(e) && ctx.engineCapabilities.schedulerEngines.includes(e);
  const healthy = candidates.filter(engine => eligible(engine) && ctx.availablePlannerEngines.some(e => e.engine === engine && e.healthy && e.authStatus === "ok"));
  const named = inputs.reviewerEngines ?? [];
  const priorReviewers = ticket ? oldSteps.filter(s => s.requiredForAcceptance && s.role === "reviewer") : [];
  if (priorReviewers.length && named.some((engine, i) => priorReviewers[i]?.pinnedEngine !== engine))
    return clarify("返工复核者与原计划不一致");
  const requested = priorReviewers.length ? priorReviewers.map(s => s.pinnedEngine!) : named;
  if (requested.length > judgments || new Set(requested).size !== requested.length ||
      requested.some(e => !e || e === intent.pinnedEngine || (named.includes(e) && !healthy.includes(e)))) return clarify("指定复核引擎无法执行");
  for (const engine of candidates) {
    triedEngines.push(engine);
    if (healthy.includes(engine)) { plannerEngineUsed = engine; break; }
    const failed = ctx.availablePlannerEngines.find(e => e.engine === engine);
    receipts.push(plannerReceipt(ctx.taskId, planId, engine, now, view.budgetGeneration));
    if (intent.pinnedEngine === engine && !intent.allowEngineFallback) {
      const reason = !eligible(engine) ? "unauthorized_scope" : failed?.authStatus === "ok" ? "down" : failed?.authStatus ?? "down";
      return finish("blocked_no_planner", undefined, { failedEngine: engine, reason, triedEngines });
    }
  }
  if (!plannerEngineUsed && !direct) {
    const failedEngine = inputs.executionEngines?.[0] ?? candidates[0];
    const reason = !failedEngine || !eligible(failedEngine) ? "unauthorized_scope" :
      ctx.availablePlannerEngines.find(e => e.engine === failedEngine && e.authStatus !== "ok")?.authStatus ?? "down";
    return finish("blocked_no_planner", undefined, failedEngine ? { failedEngine, reason, triedEngines } : undefined);
  }
  plannerEngineUsed ??= "deterministic_rule";
  receipts.push(plannerReceipt(ctx.taskId, planId, "deterministic_rule", now, view.budgetGeneration));
  const execution = inputs.executionEngines ?? [...healthy, ...ctx.engineCapabilities.deliverableEngines.filter(e =>
    !ctx.availablePlannerEngines.some(row => row.engine === e))];
  const available = [...new Set(execution)].filter(e => eligible(e) && ctx.engineCapabilities.deliverableEngines.includes(e)
    && ctx.availablePlannerEngines.every(row => row.engine !== e || (row.healthy && row.authStatus === "ok")));
  if (!available.length) {
    const failedEngine = execution[0] ?? candidates[0] ?? auth.authorizedEngines[0];
    const row = ctx.availablePlannerEngines.find(e => e.engine === failedEngine);
    const reason = !failedEngine || !eligible(failedEngine) ? "unauthorized_scope" : row?.authStatus !== "ok"
      ? row?.authStatus ?? "no_execution_engine" : !row.healthy ? "down" : "no_execution_engine";
    return finish("blocked_no_planner", undefined, failedEngine ? { failedEngine, reason, triedEngines } : undefined);
  }
  if (intent.pinnedEngine && available.includes(intent.pinnedEngine))
    available.unshift(...available.splice(available.indexOf(intent.pinnedEngine), 1));
  const workerPool = available.filter(e => !requested.includes(e));
  if (!workerPool.length || requested.some(e => !available.includes(e) || excluded.includes(e)))
    return clarify("指定复核引擎无法与执行者独立分工");
  if (prior.length && !intent.pinnedEngine) {
    const original = [...new Set(prior.map(s => s.pinnedEngine))];
    for (const engine of original.reverse()) {
      if (engine && workerPool.includes(engine)) workerPool.unshift(...workerPool.splice(workerPool.indexOf(engine), 1));
    }
  }
  const owner = workerPool[0];
  if (intent.pinnedEngine && !intent.allowEngineFallback && owner !== intent.pinnedEngine) return clarify("指定引擎无法执行");
  const workersAvailable = intent.pinnedEngine ? workerPool.slice(0, 1)
    : workerPool.slice(0, Math.max(1, Math.min(jobs.length, available.length - judgments)));
  if (team && (workersAvailable.length < 2 || workersAvailable.slice(0, 2).some(e => !healthy.includes(e)))) return clarify("缺少两位可独立执行的参与者");
  excluded.push(...workersAvailable);
  const reviewers = [...requested, ...available.filter(e => !excluded.includes(e) && !requested.includes(e))];
  if (judgments > reviewers.length) return clarify("缺少独立复核引擎");
  const paths: string[][] = [];
  let serial = false;
  try {
    for (const [i, job] of jobs.entries()) {
      const readOnly = !!retained[i] || (prior[i]?.readOnly ?? intent.isReadOnly);
      const files = readOnly ? [] : job.touchScope.map(normalizeScope);
      if (("kind" in job && job.kind === "external") ? (files.length !== 1 || files[0] !== "(external)") : files.includes("(external)"))
        return clarify("外部动作与文件范围必须分别确认");
      if (!readOnly && (!files.length || files.includes("(read-only)"))) return clarify("请指定可写路径");
      for (const lock of ctx.activePledges) {
        if (lock.expiresAt !== null && lock.expiresAt <= now) continue;
        const file = files.find(p => scopesConflict([p], lock.lockedPaths));
        if (file) return clarify(file + " 已由 " + lock.pledgeId + " 锁定");
      }
      if (("kind" in job && job.kind === "external" && jobs.length > 1) || paths.some(prev => scopesConflict(prev, files))) serial = true;
      paths.push(files);
      for (const p of files) if (!scope.includes(p)) scope.push(p);
    }
  } catch { return clarify("路径不合法"); }
  if (scope.length > 200 || scope.some(p => p.length > 4096)) return clarify("写入范围超过审批协议容量");
  const workers: number[] = [];
  for (let i = 0; i < jobs.length + judgments; i++) {
    const review = i >= jobs.length;
    const job: NonNullable<PlanningInputs["assignments"]>[number] | undefined = jobs[i];
    const role = review ? "reviewer" : i === 0 ? "owner" : "worker";
    const readOnly = review || !!retained[i] || (prior[i]?.readOnly ?? intent.isReadOnly);
    const touchScope = readOnly ? [] : paths[i]!;
    const act = job?.act ?? "独立复核";
    const brief = [job?.brief ?? intent.deliverable, ticket?.counterexample, ...(ticket?.failedCriteria ?? [])].filter(Boolean).join("\n");
    const pinnedEngine = review ? reviewers[i-jobs.length]
      : workersAvailable.length ? workersAvailable[i % workersAvailable.length] : undefined;
    const step: Contract = {
      ...base, stepId: "", operationId: "", index: steps.length, act, brief,
      kind: review ? "review" : job?.kind ?? (readOnly ? "research" : "write"), role, participantId: role + ":" + i,
      readOnly, touchScope, requiresPledge: !readOnly, requiredForAcceptance: true,
      requiresConfirmBeforeSideEffect: !review && !retained[i] && (!readOnly || !!collab?.requiresConfirmBeforeWrite),
      pinnedEngine,
      acceptanceCriteria: prior[i]?.acceptanceCriteria ?? job?.acceptanceCriteria ?? base.acceptanceCriteria,
      excludeEngines: review ? excluded : [], inputs: review ? [...workers] :
        prior[i] ? prior[i]!.inputs.map(idx => workers[prior.findIndex(s => s.index === idx)]!) : serial && i ? [workers[i-1]!] : [],
    };
    // Only a later host confirmation may turn this frozen operation into a runnable write.
    const stepId = executionStepId(step, auth);
    steps.push({ ...step, stepId, operationId: logicalOperationId(step) });
    if (!review) workers.push(step.index);
  }
  return finish(executableTopology(steps, direct));
}

export type PortableHandoffMode = "delta_only" | "hot_brief" | "portable_packet";

// The older wire shape lacks execution identity. Preserve it in an optional extension
// for round trips, or require explicit host metadata when importing a legacy packet.
type HandoffIdentity = Readonly<{
  operationId: string;
  sourceEvidenceDigest?: string;
  from: Pick<PortableHandoffEndpoint, "workspaceDir" | "role"> & { accountScope: string | null };
  to: Pick<PortableHandoffTargetEndpoint, "workspaceDir" | "role" | "accountScope">;
}>;

export type PortableHandoffPacketV1 = Omit<PortableHandoffPacketV2,
  "schemaVersion" | "operationId" | "sourceEvidenceDigest" | "from" | "to"> & Readonly<{
  schemaVersion: "portable-handoff-v1";
  from: Omit<SessionRef, "accountScope">;
  to: Omit<SessionRef, "accountScope" | "sessionId"> & { sessionId?: string };
  executionIdentity?: HandoffIdentity;
}>;

// Snapshot evidence

/** Strips one or more leading Nexting dispatch provenance banners from human message text. */
export function stripSnapshotBanners(raw: string): string {
  let current = raw;
  while (PROVENANCE_BANNER_HEAD_RE.test(current)) {
    current = current.replace(PROVENANCE_BANNER_HEAD_RE, "");
  }
  if (PROVENANCE_BARE_LINE_RE.test(current)) {
    return "";
  }
  return current.trim();
}

/** Upgrades a portable-handoff-v1 packet into PortableHandoffPacketV2 with explicit host metadata. */
function upgradeLegacyHandoff(
  v1: PortableHandoffPacketV1Compat,
  context: {
    operationId: string;
    accountScope?: string | null;
    fromWorkspaceDir?: string;
    fromRole?: string;
    toWorkspaceDir?: string;
    toRole?: string;
    sourceEvidenceDigest?: string;
  },
): PortableHandoffPacketV2 {
  const accountScope = context.accountScope ?? null;
  return {
    schemaVersion: "portable-handoff-v2",
    handoffId: v1.handoffId,
    matterId: v1.matterId,
    matterRevision: v1.matterRevision,
    operationId: context.operationId,
    createdAtMs: v1.createdAtMs,
    from: {
      ref: {
        accountScope,
        computerId: v1.from.computerId,
        engine: v1.from.engine,
        sessionId: v1.from.sessionId,
      },
      workspaceDir: context.fromWorkspaceDir ?? "",
      role: context.fromRole ?? "owner",
    },
    to: {
      accountScope,
      computerId: v1.to.computerId,
      engine: v1.to.engine,
      sessionId: v1.to.sessionId ?? null,
      ...(context.toWorkspaceDir !== undefined ? { workspaceDir: context.toWorkspaceDir } : {}),
      role: context.toRole ?? "worker",
    },
    reason: v1.reason,
    sections: v1.sections,
    ...(context.sourceEvidenceDigest !== undefined ? { sourceEvidenceDigest: context.sourceEvidenceDigest } : {}),
    tokenBudget: v1.tokenBudget,
    estimatedTokens: v1.estimatedTokens,
    redactions: v1.redactions,
    fidelity: v1.fidelity,
  };
}

/** Validates whether a SessionRef falls strictly inside the host-trusted authorization scope. */
export function isTrustedScopeAuthorizedForRef(
  auth: TrustedSnapshotAuthScope,
  ref: SessionRef,
): { ok: true } | { ok: false; reason: "account_scope_mismatch" | "computer_unauthorized" | "engine_unauthorized" } {
  if (ref.accountScope !== auth.accountScope) {
    return { ok: false, reason: "account_scope_mismatch" };
  }
  if (!auth.authorizedComputerIds.includes(ref.computerId)) {
    return { ok: false, reason: "computer_unauthorized" };
  }
  if (!auth.authorizedEngines.includes(ref.engine)) {
    return { ok: false, reason: "engine_unauthorized" };
  }
  return { ok: true };
}

/** Evaluates admission policy for a SnapshotCardV2 according to SNAPSHOT_ELIGIBILITY_MATRIX. */
export function getCardEligibilityDecision(
  card: SessionCardV2,
  mode: "auto_select" | "explicit_pin" | "cost_switch",
): "allow" | "refresh_first" | "deny" {
  if (card.readStatus === "unreadable") return "deny";
  if (card.readStatus === "fresh") return "allow";
  if (card.readStatus === "stale") {
    return mode === "cost_switch" ? "deny" : "refresh_first";
  }
  // partial card
  if (mode === "explicit_pin" && card.hasReliableRuntimeLifecycle) return "allow";
  return "deny";
}

const PROVENANCE_BANNER_HEAD_RE = /^\s*\[(?:Next 派来的任务(?=\s*[|｜\]])|Next 派来(?=\s*[|｜\]])|Dispatched by Next(?=\s*[|｜\]])|来自 Nexting [^\r\n\]]+ 的任务)[^\r\n\]]*\][^\S\r\n]*(?:\r?\n|$)+/u;

const PROVENANCE_BARE_LINE_RE = /^\s*\[(?:Next 派来的任务(?=\s*[|｜\]])|Next 派来(?=\s*[|｜\]])|Dispatched by Next(?=\s*[|｜\]])|来自 Nexting [^\r\n\]]+ 的任务)[^\r\n\]]*\]\s*$/u;

/** Produces canonical deterministic digest lines (UTF-8 ready for SHA-256 hashing by runtimes). */
export function canonicalizeSnapshotDigestRows(cards: readonly SessionCardV2[]): string {
  return [...cards]
    .sort((a, b) => formatSessionRefKey(a.ref).localeCompare(formatSessionRefKey(b.ref)))
    .map(card => {
      const key = formatSessionRefKey(card.ref);
      if (card.readStatus === "unreadable") {
        return `${key}:${card.readStatus}:${card.readError}:${card.lastKnown?.contextTokens ?? "null"}:${card.lastKnown?.lifecycle ?? "none"}`;
      }
      const cursor = card.provenance.cursorOffsetBytes ?? -1;
      const lastAct = card.lastActivityAt ?? "null";
      const turns = card.turnCount ?? "null";
      const tokens = card.contextTokens ?? "null";
      return JSON.stringify([
        key, card.readStatus, card.lifecycle, card.cacheState, turns, tokens, lastAct,
        card.constraintsHead, card.totalConstraintsCount, card.compressedSummary ?? null,
        card.lastHumanMessage ?? null, card.touchedFiles, card.mentionedFiles, card.ambiguousFiles.length, cursor,
      ]);
    })
    .join("|");
}

/** Computes normalized 1x/8x usage metrics and CO-17 input accounting from PortableRawUsageBreakdown. */
export function reconcilePortableRawUsage(
  raw: PortableRawUsageBreakdown,
  engine: SchedulerEngineId | "deterministic_rule",
): Readonly<{
  totalInput: number;
  cachedInput: number;
  effectiveOutput: number;
  reasoning: number;
  budget1xTokens: number;
  billing8xTokens: number | null;
}> {
  const uncachedInput = Math.max(0, Math.round(raw.uncachedInput));
  const cacheRead = Math.max(0, Math.round(raw.cacheRead));
  const cacheWrite = Math.max(0, Math.round(raw.cacheWrite));
  const output = Math.max(0, Math.round(raw.output));
  const reasoning = Math.max(0, Math.round(raw.reasoning ?? 0));
  const effectiveOutput = raw.reasoningIncludedInOutput ? output : output + reasoning;
  const normalizedReasoning = Math.min(effectiveOutput, reasoning);
  const totalInput = uncachedInput + cacheRead + cacheWrite;
  const cachedWeight = 0.1 * cacheRead;
  const budget1xTokens = Math.round(uncachedInput + cachedWeight + cacheWrite + effectiveOutput);
  const billing8xTokens = engine === "codex"
    ? Math.round(uncachedInput + cachedWeight + cacheWrite + 8 * effectiveOutput)
    : null;
  return {
    totalInput,
    cachedInput: cacheRead,
    effectiveOutput,
    reasoning: normalizedReasoning,
    budget1xTokens,
    billing8xTokens,
  };
}

/** Verifies the seven authorization invariants shared across planning, dispatch, and bridge admission. */
export function verifyStepApprovalGrant(
  step: AuthorizedStepExecutionContractV2,
  grant: ApprovalGrant | null,
  hostAuth: HostAuthContext,
  now: number,
): { ok: true } | { ok: false; reason: "approval_missing" | "policy_auto_not_allowed" | "grant_expired" | "matter_or_operation_mismatch" | "account_scope_mismatch" | "scope_exceeded" | "authorization_revision_stale" } {
  if (!grant || grant.grantKind !== "step_execution") {
    return { ok: false, reason: "approval_missing" };
  }
  if (grant.grantedBy !== "user") {
    return { ok: false, reason: "policy_auto_not_allowed" };
  }
  if (grant.expiresAt !== null && now >= grant.expiresAt) {
    return { ok: false, reason: "grant_expired" };
  }
  if (
    grant.matterId !== step.matterId
    || grant.matterRevision !== step.matterRevision
    || grant.operationId !== step.operationId
  ) {
    return { ok: false, reason: "matter_or_operation_mismatch" };
  }
  if (grant.accountScope !== hostAuth.accountScope) {
    return { ok: false, reason: "account_scope_mismatch" };
  }
  const allowedSet = new Set(grant.allowedScope);
  if (step.readOnly) {
    if (step.touchScope.length !== 0) return { ok: false, reason: "scope_exceeded" };
  } else if (allowedSet.has("(read-only)") || step.touchScope.some(p => !allowedSet.has(p))) {
    return { ok: false, reason: "scope_exceeded" };
  }
  if (
    grant.authorizationRevision !== step.expectedAuthorizationRevision
    || grant.authorizationRevision !== hostAuth.currentAuthorizationRevision
  ) {
    return { ok: false, reason: "authorization_revision_stale" };
  }
  return { ok: true };
}

/** Compatibility shape matching the closed-source portable-handoff-v1 packet layout. */
export type PortableHandoffPacketV1Compat = Readonly<{
  schemaVersion: "portable-handoff-v1";
  handoffId: string;
  matterId: string;
  matterRevision: number;
  from: { engine: SchedulerEngineId; computerId: string; sessionId: string };
  to: { engine: SchedulerEngineId; computerId: string; sessionId?: string };
  reason: PortableHandoffReason;
  tokenBudget: number;
  estimatedTokens: number;
  sections: PortableHandoffSections;
  fidelity: Readonly<{ truncated: boolean; omittedItems: readonly string[]; confidenceBoundary: string; preservesNegations: true }>;
  redactions: readonly PortableHandoffRedactionRecord[];
  createdAtMs: number;
}>;
