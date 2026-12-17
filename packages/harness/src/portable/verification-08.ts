import { isSchedulerEngine, type SchedulerEngineId } from "./engines.js";
import {
  isDeepStrictPlainData, isDenseArrayWith, isPlainDataObject, isValidDeliveryReceiptUnionStruct,
  sameSessionRef, serializeCanonicalAcceptancePlanDigestInput, serializeCanonicalNonExecutablePlanDigestInput,
  sha256Utf8Hex, sha256Utf8NormalizedHex, snapshotPlainDataStrict, VALID_BUDGET_ADMISSION_KINDS,
  VALID_BUDGET_RELEASE_REASONS, VALID_REQUIRED_EVIDENCE_KINDS, verifyRequestedToSelectedAuth,
  stepExecutionConstraint, verifyStepEngineConstraints,
  type AcceptanceStepSpec, type BudgetEventRecord, type CanonicalStepExecutionConstraintInput,
  type VerifiedDeliveryReceiptV2 as DeliveryReceiptV2, type VerifiedExecutionPlanV2 as ExecutionPlanV2, type NonExecutablePlanTopology,
  type PortableHandoffPacketV2, type PortableHumanInterventionKind, type PortableRawUsageBreakdown,
  type PortableRedLineResult, type PortableReservationAttribution, type PortableTokenReceipt,
  type ReworkTicketV2, type StructuredIntentFrom03, type TrustedPlanRecordV2,
} from "./contracts-v2.js";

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

  checkedArtifactDigests?: readonly { path: string; sha256: string }[];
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
      reviewOperationId: string;
      reviewStepId: string;
      reviewReceiptId: string;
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

type VerificationAndDeliveryBaseV2 = Readonly<{
  planId: string;
  matterId: string;
  latestMatterRevision: number;

  expectedUsageParticipants: readonly string[];
  originSessionKey: string;

  reportId: string;
  requirements: Pick<StructuredIntentFrom03, "goal" | "acceptanceCriteria" | "hardConstraints" | "forbiddenActions">;
  budgetEvents: readonly BudgetEventRecord[];
  vendorUsageReadings: readonly VendorUsageReadingV2[];
  deliveries: readonly DeliveryReceiptV2[];
  independentChecks: readonly IndependentCheckResultV2[];
  plannerEngineUsed: SchedulerEngineId | "deterministic_rule" | null;
  plannerBudget1xTokens: number | null;
  plannerReceipts: readonly PortableTokenReceipt[];
  briefSummaries?: ReadonlyArray<Readonly<{
    operationId: string;
    targetOperationId?: string;
    stepId: string;
    participantId: string;
    engine: SchedulerEngineId;
    receiptId: string;
    nativeSessionId: string;
  }>>;
  planBudgetCeilingTokens: number;
  reportSink: OriginReportSinkPort;
}>;

export type VerificationAndDeliveryInputV2 =
  | (VerificationAndDeliveryBaseV2 & Readonly<{
      executionKind: "planned_execution";
      acceptancePlanDigest: string;
      sourcePlanDigest?: string;
      expectedExecutionParticipants: readonly string[];
      acceptanceSteps: readonly AcceptanceStepSpec[];
      planTopology: "direct_single" | "single_with_review" | "serial_pipeline" | "parallel_dag";
      planRequiresIndependentReview: boolean;
      stepExecutionConstraints: readonly CanonicalStepExecutionConstraintInput[];
      portableHandoffs?: readonly PortableHandoffPacketV2[];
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
        artifactRefs: readonly { path: string; sha256: string; readable: boolean; rawText?: string }[];
        ledgerReceiptIds: readonly string[];
        currencyCost?: { amount: number; currency: string } | null;
        interventions: readonly { kind: PortableHumanInterventionKind; isNormalApproval: boolean; humanMinutes?: number }[];
      }>;

      reviewExecutions?: ReadonlyArray<{
        reviewOperationId: string;
        reviewStepId: string;
        reviewReceiptId: string;
        reviewerParticipantId: string;
        reviewerEngine: SchedulerEngineId;
        sessionId: string;
        nativeTurnId: string;
        reviewedAt: number;
        reviewedArtifactSha256s?: readonly string[];
        reviewedArtifactDigests?: readonly { path: string; sha256: string }[];
      }>;
    }>)
  | (VerificationAndDeliveryBaseV2 & Readonly<{
      executionKind: "planning_halted_zero_execution";
      acceptancePlanDigest: null;

      topology: NonExecutablePlanTopology;

      planningOutcomeDigest: string;
      requiresIndependentReview: boolean;
      expectedExecutionParticipants: readonly [];
      acceptanceSteps: readonly [];
      executions: readonly [];
      planningFailureReason: string;
      clarificationQuestions?: readonly string[];

      blockedDetail?: Readonly<{ failedEngine: SchedulerEngineId; reason: string; triedEngines: readonly SchedulerEngineId[] }>;

      allowedVerdicts: readonly ("blocked" | "unverified")[];
    }>);

export interface OriginReportSinkPort {

  getTrustedFrozenPlan(planId: string, matterId: string, matterRevision: number): TrustedPlanRecordV2 | null;

  verifyBarrierReady(matterId: string, matterRevision: number, requiredSteps: readonly AcceptanceStepSpec[], now: number): Promise<{ ready: boolean; status: "all_terminal" | "timeout_partial" | "pending" }>;

  writeOriginReportOnce(report: SingleDeliveryReportV2): Promise<{ written: boolean; nativeMessageId: string; actualMessageCountForReportId: number }>;
  listOriginMessagesByReport(
    originSessionKey: string,
    reportId: string,
  ): Promise<readonly { nativeMessageId: string; reportId: string; sentAt: number; reportDigest?: string; finalVerdict?: DeliveryVerdict }[]>;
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

export function deriveOriginReportId(originSessionKey: string, matterId: string, matterRevision: number): string {
  if (
    typeof originSessionKey !== "string" ||
    originSessionKey.trim().length === 0 ||
    typeof matterId !== "string" ||
    matterId.trim().length === 0 ||
    !Number.isSafeInteger(matterRevision) ||
    matterRevision < 1
  ) {
    throw new Error("deriveOriginReportId requires non-empty originSessionKey, matterId, and positive integer matterRevision");
  }
  return `rep-${sha256Utf8Hex(JSON.stringify([originSessionKey, matterId, matterRevision])).slice(0, 24)}`;
}

type Input = VerificationAndDeliveryInputV2;
type Planned = Extract<Input, { executionKind: "planned_execution" }>;
type EventOf<K extends BudgetEventRecord["type"]> = Extract<BudgetEventRecord, { type: K }>;
type Receipt = EventOf<"budget.receipt">;
type Raw = PortableRawUsageBreakdown;

function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const id = (x: unknown): x is string => typeof x === "string" && !!x.trim();
const nat = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const positive = (x: unknown): x is number => nat(x) && x > 0;
const strings = (x: unknown): x is readonly string[] => isDenseArrayWith<string>(x, id);
const unique = <T>(xs: readonly T[]) => new Set(xs).size === xs.length;
const sameSet = (a: readonly string[], b: readonly string[]) =>
  strings(a) && strings(b) && unique(a) && unique(b) && a.length === b.length && a.every(x => b.includes(x));

function validRaw(raw: Raw | null): raw is Raw {
  return !!raw && isPlainDataObject(raw) && [raw.uncachedInput, raw.cacheRead, raw.cacheWrite, raw.output].every(nat) &&
    (!("reasoning" in raw) || nat(raw.reasoning)) && typeof raw.reasoningIncludedInOutput === "boolean" &&
    (!raw.reasoningIncludedInOutput || (raw.reasoning ?? 0) <= raw.output) &&
    ["cumulative_thread_delta", "message_or_turn_delta", "raw_event"].includes(raw.dedupStrategy) &&
    nat(raw.uncachedInput + raw.cacheRead + raw.cacheWrite) && nat(effectiveOutput(raw));
}

function effectiveOutput(raw: Raw) {
  return raw.output + (raw.reasoningIncludedInOutput ? 0 : raw.reasoning ?? 0);
}

export function canonicalRawUsageJson(raw: Raw | null): string {
  if (raw === null) return "null";
  ensure(validRaw(raw), "invalid_raw_usage");
  const { uncachedInput, cacheRead, cacheWrite, output, reasoning, reasoningIncludedInOutput, dedupStrategy } = raw;
  return JSON.stringify({ uncachedInput, cacheRead, cacheWrite, output, reasoning, reasoningIncludedInOutput, dedupStrategy });
}

export function computeExpected1xAnd8xFromRaw(engine: PortableTokenReceipt["engine"], raw: Raw) {
  ensure(validRaw(raw), "invalid_raw_usage");
  const base = raw.uncachedInput + 0.1 * raw.cacheRead + raw.cacheWrite;
  const output = effectiveOutput(raw);
  const expected1x = Math.round(base + output);
  const expected8x = engine === "codex" ? Math.round(base + 8 * output) : null;
  ensure(nat(expected1x) && (expected8x === null || nat(expected8x)), "usage_overflow");
  return { expected1x, expected8x };
}

export function validateRawUsageSummaryMatch(
  engine: PortableTokenReceipt["engine"], raw: Raw | null, tokens: number | null, billing8x?: number | null,
): boolean {
  if (raw === null) return (tokens === null || nat(tokens)) && billing8x == null;
  if (!validRaw(raw)) return false;
  try {
    const expected = computeExpected1xAnd8xFromRaw(engine, raw);
    return tokens === expected.expected1x && (billing8x === undefined || billing8x === expected.expected8x);
  } catch { return false; }
}

export function toCo17UsageFromPortableRaw(raw: Raw) {
  ensure(validRaw(raw), "invalid_raw_usage");
  return { input: raw.uncachedInput + raw.cacheRead + raw.cacheWrite, cached: raw.cacheRead,
    output: effectiveOutput(raw), reasoning: raw.reasoning ?? 0 };
}

type Reservation = {
  start: EventOf<"budget.reserved">;
  admission?: EventOf<"budget.send_admitted">;
  bound?: EventOf<"budget.native_session_bound">;
  pending?: Receipt;
  final?: Receipt;
  released?: boolean;
};

function matchesAttribution(a: PortableReservationAttribution, b: PortableTokenReceipt | PortableReservationAttribution) {
  return a.participantId === b.participantId && a.stepId === b.stepId && a.engine === b.engine &&
    a.phaseTag === b.phaseTag && a.category === b.category && a.nativeSessionId === b.nativeSessionId;
}

export function validateAttribution(e: Pick<Reservation["start"], "callKind">, a: PortableReservationAttribution) {
  const roles = {
    bridge_dispatch: "execution:dispatch", planner_call: "scheduler:plan",
    brief_summary: "scheduler:handoff", independent_review: "verification:review",
  };
  ensure(isPlainDataObject(a) && id(a.participantId) && id(a.stepId) && isSchedulerEngine(a.engine) &&
    (id(a.nativeSessionId) || (a.nativeSessionId === null && e.callKind === "bridge_dispatch")) &&
    (roles[e.callKind] === a.category + ":" + a.phaseTag ||
      (e.callKind === "brief_summary" && a.category === "scheduler" && a.phaseTag === "drain") ||
      (e.callKind === "bridge_dispatch" && a.category === "execution" && a.phaseTag === "rework")), "invalid_attribution");
}

// Replay in ledger order. Settlement can cross generations, but never changes
// the original admission or the identity established by the session binding.
function replayBudget(input: Input) {
  return replayTaskBudgetEvents(input.budgetEvents, input);
}

/** During operation a journal can have outstanding calls. Acceptance also checks plan limits and closure. */
export function replayTaskBudgetEvents(events: readonly BudgetEventRecord[], input?: Input) {
  const reservations = new Map<string, Reservation>();
  const calls = new Map<string, Reservation>();
  const halts = new Map<number, number>();
  const receipts = new Map<string, Receipt>();
  const refs = new Map<string, string>();
  const grants = new Set<string>();
  const invocationIds = new Set<string>();
  const operations = new Set<string>();
  const rules: Receipt[] = [];
  let seq = 0, generation = -1, ceiling = 0, used = 0, held = 0;
  let planCeiling = input?.planBudgetCeilingTokens;
  const taskId = events[0]?.taskId;
  ensure(id(taskId), "missing_budget_events");
  for (const e of events) {
    ensure(e && e.taskId === taskId && nat(e.at) && positive(e.seq) && e.seq > seq, "invalid_budget_sequence");
    ensure(seq || e.type === "budget.configured", "missing_budget_configuration");
    const halted = halts.has(generation);
    if (!halted && ceiling && used >= ceiling) ensure(e.type === "budget.halted", "missing_budget_halt");
    seq = e.seq;
    switch (e.type) {
      case "budget.configured":
        ensure(generation < 0 && positive(e.budgetGeneration) && positive(e.maxTokens) &&
          (!input || positive(planCeiling)), "invalid_budget_configuration");
        ceiling = e.maxTokens;
        generation = e.budgetGeneration;
        break;
      case "budget.reserved": {
        ensure(!halted && e.budgetGeneration === generation && e.reservedSeq === seq &&
          VALID_BUDGET_ADMISSION_KINDS.includes(e.callKind) && positive(e.reservedTokens) &&
          [e.operationId, e.invocationId, e.reservationId].every(id) && !reservations.has(e.reservationId) &&
          used + held + e.reservedTokens <= ceiling, "invalid_reservation");
        if (e.attribution !== undefined) validateAttribution(e, e.attribution);
        ensure(!invocationIds.has(e.invocationId) &&
          (!operations.has(e.operationId) || (e.callKind === "bridge_dispatch" &&
            [...reservations.values()].every(r => r.start.operationId !== e.operationId || r.released))) &&
          !calls.has(e.operationId), "reservation_identity_conflict");
        invocationIds.add(e.invocationId);
        operations.add(e.operationId);
        reservations.set(e.reservationId, { start: e });
        held += e.reservedTokens;
        break;
      }
      case "budget.released": {
        const r = reservations.get(e.reservationId);
        ensure(r && !r.released && !r.admission && r.start.operationId === e.operationId &&
          e.at >= r.start.at && e.reason !== "settled" && VALID_BUDGET_RELEASE_REASONS.includes(e.reason), "invalid_release");
        r.released = true;
        held -= r.start.reservedTokens;
        break;
      }
      case "budget.send_admitted": {
        const r = reservations.get(e.reservationId);
        ensure(r && !halted && !r.released && !r.admission && !calls.has(e.operationId) &&
          e.budgetGeneration === generation && r.start.budgetGeneration === generation &&
          e.dispatchAdmittedSeq === seq && e.operationId === r.start.operationId &&
          e.invocationId === r.start.invocationId && e.callKind === r.start.callKind &&
          e.at >= r.start.at && used + held <= Math.min(ceiling, planCeiling ?? ceiling), "invalid_admission");
        validateAttribution(e, e.attribution);
        if (r.start.attribution) {
          const before = r.start.attribution;
          ensure(matchesAttribution({ ...before, nativeSessionId: before.nativeSessionId ?? e.attribution.nativeSessionId },
            e.attribution), "attribution_mismatch");
        }
        if (input && e.callKind === "bridge_dispatch") {
          const step = input.acceptanceSteps.find(s => s.operationId === e.operationId);
          ensure(step && step.stepId === e.attribution.stepId && step.participantId === e.attribution.participantId &&
            r.start.reservedTokens >= step.budget1xTokens, "bridge_reservation_underfunded");
        } else if (input && e.callKind === "planner_call") {
          ensure(positive(input.plannerBudget1xTokens) && r.start.reservedTokens >= input.plannerBudget1xTokens,
            "planner_reservation_underfunded");
        }
        r.admission = e;
        calls.set(e.operationId, r);
        break;
      }
      case "budget.native_session_bound": {
        const r = reservations.get(e.reservationId);
        ensure(r?.admission && !r.bound && !r.final && r.start.callKind === "bridge_dispatch" &&
          r.admission.attribution.nativeSessionId === null && e.engine === r.admission.attribution.engine &&
          e.operationId === r.start.operationId && e.invocationId === r.start.invocationId &&
          id(e.nativeSessionId) && id(e.computerId) && e.at >= r.admission.at, "invalid_session_binding");
        r.bound = e;
        break;
      }
      case "budget.receipt": {
        ensure([e.receiptId, e.participantId, e.invocationId, e.stepId, e.operationId].every(id) &&
          (e.nativeUsageRef === null || id(e.nativeUsageRef)) &&
          (e.tokens === null ? e.usageIncomplete === true : nat(e.tokens) && e.usageIncomplete === undefined) &&
          (e.rawUsage === null || validRaw(e.rawUsage)), "invalid_receipt");
        if (e.callKind === "deterministic_rule") {
          ensure(e.engine === "deterministic_rule" && e.tokens === 0 && (e.nativeSessionId === null || id(e.nativeSessionId)) && e.nativeUsageRef === null &&
            e.reservationId === null && e.dispatchAdmittedSeq === null && e.budgetGeneration === generation &&
            e.originalAdmitGeneration === generation && e.admittedPostHaltLateSettlement === false &&
            !receipts.has(e.receiptId) && e.reconcilesReceiptId === undefined &&
            (e.rawUsage === null || toCo17UsageFromPortableRaw(e.rawUsage).input + effectiveOutput(e.rawUsage) === 0) &&
            ((e.phaseTag === "plan" && e.category === "scheduler") ||
              (e.phaseTag === "review" && e.category === "verification")), "invalid_deterministic_rule");
          ensure(!invocationIds.has(e.invocationId), "duplicate_invocation");
          invocationIds.add(e.invocationId);
          rules.push(e);
        } else {
          const r = calls.get(e.operationId);
          const a = r?.admission;
          ensure(r && a && !r.final && e.reservationId === a.reservationId && e.invocationId === a.invocationId &&
            e.callKind === a.callKind && e.dispatchAdmittedSeq === a.seq && e.at >= a.at &&
            e.budgetGeneration === a.budgetGeneration && e.originalAdmitGeneration === a.budgetGeneration &&
            matchesAttribution({ ...a.attribution, nativeSessionId: r.bound?.nativeSessionId ?? a.attribution.nativeSessionId }, e),
            "receipt_admission_mismatch");
          const halt = halts.get(a.budgetGeneration);
          ensure((halt === undefined || halt > a.seq) && e.admittedPostHaltLateSettlement === (halt !== undefined),
            "invalid_late_settlement");
          const p = r.pending;
          ensure((!receipts.has(e.receiptId) || receipts.get(e.receiptId) === p) &&
            (p ? e.at >= p.at && (p.nativeUsageRef === null || e.nativeUsageRef === p.nativeUsageRef) &&
              (e.reconcilesReceiptId === p.receiptId || (e.receiptId === p.receiptId && e.reconcilesReceiptId === undefined))
              : e.reconcilesReceiptId === undefined), "invalid_reconciliation");
          if (e.nativeUsageRef !== null) {
            ensure(!refs.has(e.nativeUsageRef) || refs.get(e.nativeUsageRef) === e.reservationId, "duplicate_usage_ref");
            refs.set(e.nativeUsageRef, e.reservationId);
          }
          if (e.tokens === null) {
            ensure(!p, "duplicate_pending");
            r.pending = e;
          } else {
            ensure(id(e.nativeSessionId) && e.at >= (r.bound?.at ?? a.at) &&
              validateRawUsageSummaryMatch(e.engine, e.rawUsage, e.tokens), "invalid_settlement");
            r.final = e;
            held -= r.start.reservedTokens;
            used += e.tokens;
            ensure(nat(used), "usage_overflow");
          }
        }
        receipts.set(e.receiptId, e);
        break;
      }
      case "budget.halted":
        ensure(!halted && e.budgetGeneration === generation && e.reason === "budget_exceeded" &&
          e.haltSeq === seq && e.usedTokens === used && e.maxTokens === ceiling, "invalid_budget_halt");
        halts.set(generation, seq);
        break;
      case "budget.resumed_approved":
        ensure(halted && e.oldMaxTokens === ceiling && e.budgetGeneration === generation + 1 &&
          positive(e.newMaxTokens) && e.newMaxTokens > ceiling && e.newMaxTokens > used + held &&
          id(e.approvedByUserId) && id(e.overrideGrantId) && !grants.has(e.overrideGrantId), "invalid_budget_resume");
        grants.add(e.overrideGrantId);
        generation++;
        if (planCeiling === e.oldMaxTokens) planCeiling = e.newMaxTokens;
        ceiling = e.newMaxTokens;
        break;
      default: throw new Error("unknown_budget_event");
    }
  }
  ensure(used < ceiling || halts.has(generation), "missing_budget_halt");
  if (planCeiling !== undefined) ensure(used + held <= planCeiling, "plan_budget_exceeded");
  if (input) for (const r of reservations.values()) ensure(r.released || r.final || r.pending, "unclosed_reservation");
  const charges = [...calls.values()].flatMap(r => r.final ?? r.pending ?? []);
  ensure(unique([...charges, ...rules].map(r => r.invocationId)), "duplicate_invocation");
  return { reservations, calls, charges, rules, receipts, refs, halts, seq, generation, ceiling, used, held, taskId, halted: halts.has(generation) };
}
type Ledger = ReturnType<typeof replayBudget>;

function verifyLedgerLinks(i: Input, ledger: Ledger) {
  const { rules, charges, receipts } = ledger;
  const expected = i.expectedUsageParticipants;
  ensure(strings(expected) && expected.length && unique(expected) &&
    [...charges, ...rules].every(r => expected.includes(r.participantId)) &&
    i.expectedExecutionParticipants.every(p => expected.includes(p)), "usage_participant_mismatch");
  const planners = [...charges.filter(r => r.callKind === "planner_call"), ...rules.filter(r => r.phaseTag === "plan")];
  ensure(i.plannerReceipts.length && sameSet(i.plannerReceipts.map(r => r.invocationId), planners.map(r => r.invocationId)),
    "planner_receipts_mismatch");
  for (const r of i.plannerReceipts) {
    // A frozen plan can predate a final settlement that reused the pending receipt ID.
    const e = r.tokens === null ? ledger.calls.get(r.operationId)?.pending : receipts.get(r.receiptId);
    ensure(e && e.receiptId === r.receiptId && e.phaseTag === "plan" && planners.some(p => p.invocationId === e.invocationId &&
      (p.receiptId === e.receiptId || p.reconcilesReceiptId === e.receiptId)) &&
      canonicalRawUsageJson(e.rawUsage) === canonicalRawUsageJson(r.rawUsage) &&
      (["taskId", "operationId", "stepId", "participantId", "callKind", "invocationId", "reservationId",
        "dispatchAdmittedSeq", "budgetGeneration", "category", "phaseTag", "engine", "nativeSessionId",
        "nativeUsageRef", "tokens", "usageIncomplete", "reconcilesReceiptId", "at"] as const)
        .every(k => r[k] === e[k]), "planner_receipt_mismatch");
  }
  const last = planners[planners.length - 1];
  ensure(last && (last.engine === "deterministic_rule" ? planners.length === 1 && i.plannerBudget1xTokens === null :
    positive(i.plannerBudget1xTokens)), "invalid_planner_budget");
  if (i.executionKind === "planned_execution") {
    ensure(last.engine === i.plannerEngineUsed, "planner_engine_mismatch");
  } else {
    ensure(charges.length + rules.length === planners.length &&
      (i.plannerEngineUsed === null || last.engine === i.plannerEngineUsed), "invalid_zero_execution");
    if (i.topology === "blocked_no_planner" && last.engine !== "deterministic_rule") {
      const detail = i.blockedDetail;
      ensure(detail && detail.failedEngine === last.engine &&
        planners.every(p => p.engine !== "deterministic_rule" && detail.triedEngines.includes(p.engine)), "invalid_blocked_detail");
    }
  }
  if (i.executionKind === "planned_execution") {
    const billedReviews = charges.filter(r => r.callKind === "independent_review");
    const reviews = i.reviewExecutions ?? [];
    ensure(sameSet(billedReviews.map(r => r.operationId), reviews.map(v => v.reviewOperationId)) &&
      reviews.every(v => billedReviews.some(r => r.operationId === v.reviewOperationId &&
        v.reviewReceiptId === r.receiptId && v.reviewStepId === r.stepId &&
        v.reviewerParticipantId === r.participantId && v.reviewerEngine === r.engine &&
        v.sessionId === r.nativeSessionId)), "review_receipt_mismatch");
  }
  const checks = i.independentChecks.filter(c => c.checkerKind !== "independent_reviewer_agent");
  const reviewRules = rules.filter(r => r.phaseTag === "review");
  ensure(sameSet(reviewRules.map(r => r.invocationId), checks.map(c => "rule:" + c.checkId)) &&
    reviewRules.every(r => checks.some(c => r.invocationId === "rule:" + c.checkId && r.stepId === c.stepId)),
    "deterministic_check_mismatch");
  const briefs = charges.filter(r => r.callKind === "brief_summary");
  if (i.briefSummaries !== undefined) {
    ensure(sameSet(i.briefSummaries.map(b => b.operationId), briefs.map(b => b.operationId)), "brief_summary_mismatch");
  }
  const targets = new Set<string>();
  for (const r of briefs) {
    const b = i.briefSummaries?.find(x => x.operationId === r.operationId);
    const ds = i.deliveries.filter(d => d.stepId === r.stepId && d.status === "confirmed" &&
      d.handoffTelemetry.mode === "hot_brief");
    ensure(ds.length === 1 && !targets.has(ds[0]!.operationId) && (!b ||
      (b.stepId === r.stepId && b.participantId === r.participantId && b.engine === r.engine &&
        b.receiptId === r.receiptId && b.nativeSessionId === r.nativeSessionId &&
        (b.targetOperationId === undefined || b.targetOperationId === ds[0]!.operationId))), "invalid_hot_brief");
    targets.add(ds[0]!.operationId);
  }
}

// Count all identities before comparing any pair. A duplicate invalidates
// both candidates even if the earlier one happened to match the ledger.
function compareVendor(i: Input, { charges, calls, taskId }: Ledger) {
  const rows = i.vendorUsageReadings;
  let unchecked = !isDenseArrayWith(rows, isPlainDataObject);
  let max: number | null = null;
  const ids = new Map<string, number>(), refs = new Map<string, number>(), ops = new Map<string, number>();
  const byOp = new Map<string, VendorUsageReadingV2>();
  for (const row of Array.isArray(rows) ? rows as readonly VendorUsageReadingV2[] : []) {
    if (!isPlainDataObject(row)) continue;
    for (const [map, key] of [[ids, row.readingId], [refs, row.nativeUsageRef], [ops, row.operationId]] as const) {
      if (id(key)) map.set(key, (map.get(key) ?? 0) + 1);
      else unchecked = true;
    }
    byOp.set(row.operationId, row);
  }
  if (rows?.length !== charges.length) unchecked = true;
  function compare(actual: number, vendor: number) {
    const pct = vendor === 0 ? (actual === 0 ? 0 : 100) : Math.abs(actual - vendor) * 100 / vendor;
    max = max === null ? pct : Math.max(max, pct);
  }
  for (const r of charges) {
    const v = byOp.get(r.operationId);
    const admission = calls.get(r.operationId)?.admission;
    if (!v || !admission || !nat(v.measuredAt) || v.measuredAt < admission.at ||
        !id(r.nativeUsageRef) || ids.get(v.readingId) !== 1 || refs.get(r.nativeUsageRef) !== 1 ||
        ops.get(r.operationId) !== 1 || v.status !== "ok" ||
        v.nativeUsageRef !== r.nativeUsageRef || v.engine !== r.engine || v.participantId !== r.participantId ||
        v.nativeSessionId !== r.nativeSessionId || !validRaw(v.rawUsage) || !validRaw(r.rawUsage) ||
        !nat(r.tokens) || !nat(v.vendorBudget1xTokens) || (v.vendorBilling8xTokens !== null && !nat(v.vendorBilling8xTokens)) ||
        !validateRawUsageSummaryMatch(v.engine, v.rawUsage, v.vendorBudget1xTokens, v.vendorBilling8xTokens)) {
      unchecked = true;
      continue;
    }
    const { expected1x, expected8x } = computeExpected1xAnd8xFromRaw(r.engine, r.rawUsage);
    compare(expected1x, v.vendorBudget1xTokens);
    if (expected8x !== null && v.vendorBilling8xTokens !== null) compare(expected8x, v.vendorBilling8xTokens);
  }
  return { vendorReconcileMaxErrorPct: max as number | null, vendorUsageUncheckedTasks: unchecked ? [taskId] : [] };
}

function summarize(i: Input, ledger: Ledger): CostLedgerSummaryV2 {
  const categories = { execution: 0, scheduler: 0, verification: 0, handoffBreakdown: 0, reworkBreakdown: 0 };
  const incomplete = new Set<string>(), unknownCurrency = new Set<string>();
  const currencies = new Map<string, number>();
  let billing = 0, codex = false, unknownBilling = false;
  let normal = 0, rescues = 0, minutes: number | null = 0;
  const perParticipantUsage = i.expectedUsageParticipants.map(participantId => {
    const rows = [...ledger.charges, ...ledger.rules].filter(r => r.participantId === participantId);
    let input = 0, output = 0, total = 0, ioUnknown = !rows.length, tokensUnknown = !rows.length;
    for (const r of rows) {
      if (r.tokens === null) tokensUnknown = true;
      else {
        total += r.tokens;
        categories[r.category] += r.tokens;
        if (r.callKind === "brief_summary") categories.handoffBreakdown += r.tokens;
        if (r.phaseTag === "rework") categories.reworkBreakdown += r.tokens;
      }
      if (r.callKind === "deterministic_rule") continue;
      if (r.engine === "codex") {
        codex = true;
        if (!r.rawUsage || r.tokens === null) unknownBilling = true;
        else billing += computeExpected1xAnd8xFromRaw(r.engine, r.rawUsage).expected8x!;
      }
      if (!r.rawUsage) ioUnknown = true;
      else {
        const io = toCo17UsageFromPortableRaw(r.rawUsage);
        input += io.input;
        output += io.output;
      }
      if (r.callKind !== "bridge_dispatch") unknownCurrency.add(participantId);
    }
    if (ioUnknown || tokensUnknown) incomplete.add(participantId);
    return { participantId, inputTokens: ioUnknown ? null : input, outputTokens: ioUnknown ? null : output,
      budget1xTokens: tokensUnknown ? null : total };
  });
  for (const x of i.executions) {
    const cost = x.currencyCost;
    if (cost == null) unknownCurrency.add(x.participantId);
    else {
      ensure(id(cost.currency) && Number.isFinite(cost.amount) && cost.amount >= 0, "invalid_currency");
      currencies.set(cost.currency, (currencies.get(cost.currency) ?? 0) + cost.amount);
    }
    ensure(isDenseArrayWith(x.interventions, isPlainDataObject), "invalid_interventions");
    for (const h of x.interventions) {
      ensure(["unnecessary_rescue", "user_correction_reroute", "normal_approval", "budget_exceeded",
        "delivery_uncertain", "target_unavailable"].includes(h.kind) &&
        h.isNormalApproval === (h.kind === "normal_approval"), "invalid_intervention");
      if (h.isNormalApproval) normal++;
      if (h.kind === "unnecessary_rescue") rescues++;
      if (h.humanMinutes === undefined) minutes = null;
      else {
        ensure(Number.isFinite(h.humanMinutes) && h.humanMinutes >= 0, "invalid_human_minutes");
        if (minutes !== null) minutes += h.humanMinutes;
      }
    }
  }
  return { tokensByCategory: categories, perParticipantUsage,
    totalKnownBudgetTokens1x: categories.execution + categories.scheduler + categories.verification,
    totalKnownBillingTokens8x: codex && !unknownBilling ? billing : null,
    currencyTotals: Array.from(currencies, ([currency, amount]) => ({ currency, amount })),
    usageIncompleteParticipants: [...incomplete], unknownCurrencyParticipants: [...unknownCurrency],
    humanEffort: { normalApprovalsCount: normal, unnecessaryRescuesCount: rescues, totalHumanMinutes: minutes },
    ...compareVendor(i, ledger) };
}

export type ReconcileBudgetVendorResult = Readonly<{
  costSummary: CostLedgerSummaryV2;
  confirmedToleranceExceeded: boolean;
  vendorReconcilePass: boolean;
  budgetPass: boolean;
}>;

function reconcile(i: Input, ledger: Ledger): ReconcileBudgetVendorResult {
  verifyLedgerLinks(i, ledger);
  const costSummary = summarize(i, ledger);
  const confirmedToleranceExceeded = costSummary.vendorReconcileMaxErrorPct !== null &&
    costSummary.vendorReconcileMaxErrorPct > 5;
  return { costSummary, confirmedToleranceExceeded, budgetPass: !ledger.halted,
    vendorReconcilePass: !confirmedToleranceExceeded && !costSummary.vendorUsageUncheckedTasks.length &&
      !costSummary.usageIncompleteParticipants.length };
}

export function reconcileBudgetAndVendorShared(input: Input): ReconcileBudgetVendorResult {
  const ledger = replayBudget(input);
  const result = reconcile(input, ledger);
  if (input.executionKind === "planned_execution") verifyDeliveryLinks(input, ledger);
  return result;
}

export type VerificationRuntimeV2 = Pick<Planned, "originSessionKey" | "reportSink" | "budgetEvents" |
  "vendorUsageReadings" | "deliveries" | "independentChecks" | "executions" | "reviewExecutions" |
  "portableHandoffs" | "briefSummaries"> & {
    latestMatterRevision?: number;
    planningFailureReason?: string;
    allowedVerdicts?: readonly ("blocked" | "unverified")[];
  };

function freezeWithSink<T extends Input | VerificationRuntimeV2>(source: T): T {
  ensure(isPlainDataObject(source), "invalid_input");
  const { reportSink, vendorUsageReadings, ...data } = source;
  // Vendor data is independent evidence. An unusable feed leaves reconciliation unchecked.
  const readings = isDeepStrictPlainData(vendorUsageReadings) && Array.isArray(vendorUsageReadings)
    ? snapshotPlainDataStrict(vendorUsageReadings) : Object.freeze([]);
  ensure(reportSink && typeof reportSink.getTrustedFrozenPlan === "function" &&
    typeof reportSink.writeOriginReportOnce === "function" && typeof reportSink.verifyBarrierReady === "function" &&
    typeof reportSink.listOriginMessagesByReport === "function", "invalid_report_sink");
  return Object.freeze({ ...snapshotPlainDataStrict(data), vendorUsageReadings: readings, reportSink }) as unknown as T;
}

type DigestFields =
  | Omit<Extract<TrustedPlanRecordV2, { planKind: "executable" }>, "issuedBy04Planner" | "frozenAt">
  | Omit<Extract<TrustedPlanRecordV2, { planKind: "non_executable_outcome" }>, "issuedBy04Planner" | "frozenAt">;

function checkDigest(plan: DigestFields) {
  const executable = plan.planKind === "executable";
  const result = executable ? serializeCanonicalAcceptancePlanDigestInput(plan)
    : serializeCanonicalNonExecutablePlanDigestInput(plan);
  if (!result.ok) throw new Error(result.reason);
  ensure(sha256Utf8Hex(result.canonicalJson) === (executable ? plan.acceptancePlanDigest : plan.planningOutcomeDigest),
    "invalid_plan_digest");
}

function validatePlanner(p: ExecutionPlanV2 | Input) {
  ensure(p.plannerEngineUsed === null || p.plannerEngineUsed === "deterministic_rule" ||
    isSchedulerEngine(p.plannerEngineUsed), "invalid_planner_engine");
  ensure(isDenseArrayWith(p.plannerReceipts, isPlainDataObject) && p.plannerReceipts.length, "missing_planner_receipts");
  ensure(strings(p.expectedUsageParticipants) && unique(p.expectedUsageParticipants) &&
    p.plannerReceipts.every(r => p.expectedUsageParticipants.includes(r.participantId) &&
      (r.callKind === "planner_call" || r.callKind === "deterministic_rule") && r.phaseTag === "plan"),
    "invalid_usage_participants");
}

function planFields(p: ExecutionPlanV2) {
  ensure(isDeepStrictPlainData(p) && isPlainDataObject(p), "invalid_plan");
  ensure(positive(p.matterRevision), "invalid_matter_revision");
  validatePlanner(p);
  ensure(isPlainDataObject(p.stopConditions) && p.stopConditions.maxBudgetTokens === p.planBudgetCeilingTokens && p.stopConditions.stopOnScopeViolation === true &&
    nat(p.reworkCount) && nat(p.stopConditions.maxRedo) && p.reworkCount <= p.stopConditions.maxRedo, "invalid_stop_conditions");
  ensure(isDenseArrayWith(p.steps, isPlainDataObject) && strings(p.workOrder?.done) &&
    strings(p.workOrder.scope) && strings(p.workOrder.askWhen), "invalid_work_order");
  const steps = p.steps;
  const combine = (k: "acceptanceCriteria" | "hardConstraints" | "forbiddenActions", initial: readonly string[] = []) => {
    ensure(steps.every(s => strings(s[k])), "invalid_plan_requirements");
    return [...new Set([...initial, ...steps.flatMap(s => s[k])])];
  };
  const requirements = { goal: p.workOrder.goal, acceptanceCriteria: combine("acceptanceCriteria", p.workOrder.done),
    hardConstraints: combine("hardConstraints"), forbiddenActions: combine("forbiddenActions") };
  const base = { planId: p.planId, matterId: p.matterId, matterRevision: p.matterRevision,
    requirements, expectedUsageParticipants: p.expectedUsageParticipants, plannerEngineUsed: p.plannerEngineUsed,
    plannerBudget1xTokens: p.plannerBudget1xTokens, planBudgetCeilingTokens: p.planBudgetCeilingTokens };
  if (p.planKind === "non_executable_outcome") {
    ensure(!steps.length && p.acceptancePlanDigest === null && strings(p.expectedExecutionParticipants) &&
      !p.expectedExecutionParticipants.length && Array.isArray(p.acceptanceSteps) && !p.acceptanceSteps.length,
      "invalid_non_executable_plan");
    const fields = { ...base, planKind: p.planKind, acceptancePlanDigest: null, planningOutcomeDigest: p.planningOutcomeDigest,
      topology: p.topology, requiresIndependentReview: p.requiresIndependentReview,
      ...("clarificationQuestions" in p && { clarificationQuestions: p.clarificationQuestions }),
      ...("blockedDetail" in p && { blockedDetail: p.blockedDetail }) };
    checkDigest(fields);
    return fields;
  }
  ensure(p.planKind === "executable" && p.topology !== "awaiting_user_confirmation" && p.topology !== "blocked_max_redo",
    "invalid_plan_topology_or_review");
  const stepExecutionConstraints = steps.map(stepExecutionConstraint);
  const fields = { ...base, planKind: p.planKind, planTopology: p.topology, planRequiresIndependentReview: p.requiresIndependentReview,
    ...(p.sourcePlanDigest !== undefined && { sourcePlanDigest: p.sourcePlanDigest }),
    acceptancePlanDigest: p.acceptancePlanDigest, acceptanceSteps: p.acceptanceSteps,
    expectedExecutionParticipants: p.expectedExecutionParticipants, stepExecutionConstraints };
  checkDigest(fields);
  for (const s of steps) {
    const spec = p.acceptanceSteps.find(a => a.stepId === s.stepId && a.operationId === s.operationId);
    ensure(spec && s.planId === p.planId && s.matterId === p.matterId && s.matterRevision === p.matterRevision &&
      s.role === spec.role && s.participantId === spec.participantId && s.readOnly === spec.readOnly &&
      s.requiredForAcceptance === spec.requiredForAcceptance && sameSet(s.touchScope, spec.touchScope) &&
      sameSet(s.acceptanceCriteria, spec.acceptanceCriteria) && p.expectedUsageParticipants.includes(s.participantId),
      "execution_step_mismatch");
  }
  return fields;
}

export function verifyPlanStructurePure(plan: ExecutionPlanV2): void {
  planFields(plan);
}

function validateInput(i: Input) {
  validatePlanner(i);
  ensure(i.reportId === deriveOriginReportId(i.originSessionKey, i.matterId, i.latestMatterRevision), "invalid_report_id");
  for (const a of [i.budgetEvents, i.deliveries, i.executions, i.independentChecks, i.acceptanceSteps]) {
    ensure(isDenseArrayWith(a, isPlainDataObject), "invalid_input_array");
  }
  if (i.briefSummaries !== undefined) ensure(isDenseArrayWith(i.briefSummaries, isPlainDataObject), "invalid_brief_summaries");
  const common = { planId: i.planId, matterId: i.matterId,
    matterRevision: i.latestMatterRevision, requirements: i.requirements, expectedUsageParticipants: i.expectedUsageParticipants,
    plannerEngineUsed: i.plannerEngineUsed, plannerBudget1xTokens: i.plannerBudget1xTokens,
    planBudgetCeilingTokens: i.planBudgetCeilingTokens };
  if (i.executionKind === "planning_halted_zero_execution") {
    ensure(i.acceptancePlanDigest === null && !i.executions.length && !i.acceptanceSteps.length &&
      !i.deliveries.length && !i.independentChecks.length && !("reviewExecutions" in i) && !("portableHandoffs" in i) &&
      !("stepExecutionConstraints" in i) && !i.briefSummaries?.length && strings(i.expectedExecutionParticipants) && !i.expectedExecutionParticipants.length &&
      id(i.planningFailureReason) && (!i.blockedDetail || i.planningFailureReason === i.blockedDetail.reason) &&
      strings(i.allowedVerdicts) && i.allowedVerdicts.length && unique(i.allowedVerdicts) &&
      i.allowedVerdicts.every(v => v === "blocked" || v === "unverified"), "invalid_non_executable_plan");
    checkDigest({ ...common, planKind: "non_executable_outcome", acceptancePlanDigest: null,
      planningOutcomeDigest: i.planningOutcomeDigest, topology: i.topology, requiresIndependentReview: i.requiresIndependentReview,
      ...("clarificationQuestions" in i && { clarificationQuestions: i.clarificationQuestions }),
      ...("blockedDetail" in i && { blockedDetail: i.blockedDetail }) });
  } else {
    ensure(i.executionKind === "planned_execution", "invalid_execution_kind");
    checkDigest({ ...common, planKind: "executable", acceptancePlanDigest: i.acceptancePlanDigest,
      sourcePlanDigest: i.sourcePlanDigest, planTopology: i.planTopology, planRequiresIndependentReview: i.planRequiresIndependentReview,
      acceptanceSteps: i.acceptanceSteps, stepExecutionConstraints: i.stepExecutionConstraints,
      expectedExecutionParticipants: i.expectedExecutionParticipants });
    for (const a of [i.reviewExecutions, i.portableHandoffs]) {
      if (a !== undefined) ensure(isDenseArrayWith(a, isPlainDataObject), "invalid_input_array");
    }
    for (const x of i.executions) {
      ensure(strings(x.changedFiles) && strings(x.ledgerReceiptIds) && isDenseArrayWith(x.artifactRefs, isPlainDataObject) &&
        isDenseArrayWith(x.interventions, isPlainDataObject), "invalid_execution_arrays");
    }
  }
}

export function mapPlanTo08Input(plan: ExecutionPlanV2, runtime: VerificationRuntimeV2): Input {
  const { matterRevision, planKind: _kind, ...fields } = planFields(plan);
  const r = freezeWithSink(runtime);
  ensure(r.latestMatterRevision === undefined || r.latestMatterRevision === matterRevision, "invalid_matter_revision");
  const base = { latestMatterRevision: matterRevision, originSessionKey: r.originSessionKey, reportSink: r.reportSink,
    reportId: deriveOriginReportId(r.originSessionKey, plan.matterId, matterRevision), plannerReceipts: plan.plannerReceipts,
    budgetEvents: r.budgetEvents, vendorUsageReadings: r.vendorUsageReadings, deliveries: r.deliveries,
    independentChecks: r.independentChecks, ...(r.briefSummaries !== undefined && { briefSummaries: r.briefSummaries }) };
  let input: Input;
  if ("planningOutcomeDigest" in fields) {
    ensure(Array.isArray(r.executions) && !r.executions.length &&
      [r.reviewExecutions, r.portableHandoffs].every(a => a === undefined || (Array.isArray(a) && !a.length)), "invalid_non_executable_plan");
    input = { ...fields, ...base, executionKind: "planning_halted_zero_execution", acceptanceSteps: [],
      executions: [], expectedExecutionParticipants: [], allowedVerdicts: r.allowedVerdicts ?? ["blocked", "unverified"],
      planningFailureReason: r.planningFailureReason ?? fields.blockedDetail?.reason ?? fields.topology };
  } else {
    input = { ...fields, ...base, executionKind: "planned_execution", executions: r.executions,
      ...(r.reviewExecutions !== undefined && { reviewExecutions: r.reviewExecutions }),
      ...(r.portableHandoffs !== undefined && { portableHandoffs: r.portableHandoffs }) };
  }
  const result = freezeWithSink(input);
  validateInput(result);
  const ledger = replayBudget(result);
  verifyLedgerLinks(result, ledger);
  if (result.executionKind === "planned_execution") verifyDeliveryLinks(result, ledger);
  return result;
}

export function verifyPlanCoherenceBefore08Mapping(plan: ExecutionPlanV2, runtime: VerificationRuntimeV2): void {
  mapPlanTo08Input(plan, runtime);
}

function verifyHandoff(i: Planned, d: DeliveryReceiptV2, sc: CanonicalStepExecutionConstraintInput) {
  const a = d.handoffAcceptance;
  const packet = i.portableHandoffs?.find(p => p.handoffId === d.handoffId);
  const n = d.nativeDelivered!;
  const selected = d.selectedTarget;
  ensure(d.twoPhaseHandoffStatus === "accepted" && a && packet && id(d.handoffId) &&
    packet.schemaVersion === "portable-handoff-v2" && packet.operationId === d.operationId &&
    packet.matterRevision === i.latestMatterRevision && packet.matterId === i.matterId &&
    a.handoffId === d.handoffId && a.operationId === d.operationId && a.matterId === i.matterId &&
    a.acknowledgedRevision === i.latestMatterRevision && a.acceptedWorkspaceDir === sc.workspaceDir &&
    nat(a.acceptedAt) && nat(packet.createdAtMs) && a.acceptedAt >= packet.createdAtMs &&
    packet.to.computerId === selected.computerId && packet.to.engine === selected.engine &&
    packet.to.sessionId === selected.sessionId && packet.to.accountScope === sc.accountScope &&
    (packet.to.workspaceDir === undefined || packet.to.workspaceDir === sc.workspaceDir) &&
    a.acceptedBy.sessionId === n.sessionId && a.acceptedBy.accountScope === n.accountScope &&
    a.acceptedBy.engine === n.engine && a.acceptedBy.computerId === n.computerId &&
    !sameSessionRef(packet.from.ref, a.acceptedBy) &&
    (selected.action !== "open_new" || n.sessionId !== packet.from.ref.sessionId), "invalid_handoff_acceptance");
}

function verifyDeliveryLinks(i: Planned, ledger: Ledger) {
  const confirmed = new Set<string>();
  const deliveryIds = new Set<string>();
  const usedReservations = new Set<string>();
  const packets: string[] = [];
  ensure(unique(i.deliveries.map(d => d.dispatchId)) && unique(i.executions.map(x => x.operationId)), "duplicate_dispatch");
  for (const d of i.deliveries) {
    ensure(isValidDeliveryReceiptUnionStruct(d) && d.matterRevision === i.latestMatterRevision, "invalid_delivery");
    const sc = i.stepExecutionConstraints.find(s => s.stepId === d.stepId && s.operationId === d.operationId);
    const { requestedTarget, selectedTarget: sel } = d;
    // The frozen step supplies scope and engine restrictions. Recheck the routing policy
    // without treating a delivery as a fresh host authorization.
    ensure(sc && verifyStepEngineConstraints(sc, sel, requestedTarget).ok &&
      verifyRequestedToSelectedAuth({ requestedTarget, selectedTarget: sel, authorizationRevision: i.latestMatterRevision },
        { accountScope: sc.accountScope, currentAuthorizationRevision: i.latestMatterRevision,
          defaultComputerId: requestedTarget.defaultComputerId, authorizedComputerIds: [sel.computerId],
          authorizedEngines: [sel.engine] }).ok, "unauthorized_target");
    const r = d.reservationId === null ? undefined : ledger.reservations.get(d.reservationId);
    if (d.reservationId !== null) {
      ensure(r && !usedReservations.has(d.reservationId) && r.start.operationId === d.operationId && r.start.callKind === "bridge_dispatch" &&
        d.dispatchId === r.start.invocationId && (d.invocationId == null || d.invocationId === d.dispatchId), "delivery_reservation_mismatch");
      usedReservations.add(d.reservationId);
    }
    if (d.dispatchAdmittedSeq === null) {
      ensure(!r || r.released, "unreleased_delivery");
      continue;
    }
    const a = r?.admission;
    ensure(a && a.invocationId === d.dispatchId && a.seq === d.dispatchAdmittedSeq && a.budgetGeneration === d.admittedBudgetGeneration &&
      a.attribution.engine === sel.engine && a.attribution.nativeSessionId === sel.sessionId &&
      a.at <= d.verifiedAt, "delivery_admission_mismatch");
    ensure(d.status === "confirmed" && !confirmed.has(d.operationId), "duplicate_or_unconfirmed_delivery");
    ensure(!d.lateAdmittedAfterCancel && !d.lateDeliveredAfterCancel, "delivery_after_cancel");
    confirmed.add(d.operationId);
    const n = d.nativeDelivered!;
    ensure(n.deliveryId && !deliveryIds.has(n.deliveryId), "duplicate_delivery_id");
    deliveryIds.add(n.deliveryId);
    ensure(n.computerId === sel.computerId && n.engine === sel.engine && n.accountScope === sc.accountScope &&
      (sel.action === "open_new" ? r.bound && r.bound.nativeSessionId === n.sessionId &&
        r.bound.accountScope === n.accountScope && r.bound.computerId === n.computerId &&
        (!requestedTarget.sessionId || requestedTarget.sessionId !== n.sessionId)
        : !r.bound && n.sessionId === sel.sessionId), "native_identity_mismatch");
    if (d.handoffTelemetry.mode === "portable_packet") {
      verifyHandoff(i, d, sc);
      packets.push(d.handoffId!);
    } else ensure(!d.handoffAcceptance && d.twoPhaseHandoffStatus === "not_applicable", "unexpected_handoff");
    const x = i.executions.find(x => x.operationId === d.operationId);
    const receipt = r.final ?? r.pending;
    ensure(x && receipt && x.stepId === d.stepId && x.dispatchId === d.dispatchId &&
      x.matterRevision === d.matterRevision && x.participantId === receipt.participantId && x.engine === n.engine &&
      x.computerId === n.computerId && x.sessionId === n.sessionId && x.nativeTurnId === n.nativeTurnId &&
      x.ledgerReceiptIds.length === 1 && x.ledgerReceiptIds[0] === receipt.receiptId, "execution_identity_mismatch");
  }
  ensure(sameSet(packets, (i.portableHandoffs ?? []).map(p => p.handoffId)), "orphan_handoff");
  ensure(sameSet([...confirmed], i.executions.map(x => x.operationId)) &&
    sameSet([...confirmed], ledger.charges.filter(r => r.callKind === "bridge_dispatch").map(r => r.operationId)),
    "orphan_bridge_call");
}

type Execution = Planned["executions"][number];
type Digest = { path: string; sha256: string };
const hash = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/i.test(s);
function covered(x: Execution, hashes?: readonly string[], digests?: readonly Digest[]) {
  if (hashes !== undefined && (!strings(hashes) || !hashes.length || !hashes.every(hash))) return false;
  if (digests !== undefined && (!isDenseArrayWith(digests, isPlainDataObject) ||
    !digests.every(d => id(d.path) && hash(d.sha256)))) return false;
  if (!x.artifactRefs.length) return !!x.outputContentSha256 && !!hashes?.includes(x.outputContentSha256);
  return x.artifactRefs.every(a => (!hashes || hashes.includes(a.sha256)) &&
    digests?.some(d => d.path === a.path && d.sha256 === a.sha256));
}

function verifyEvidence(i: Planned, ledger: Ledger) {
  const reviews = i.reviewExecutions ?? [];
  const agents = i.independentChecks.filter(c => c.checkerKind === "independent_reviewer_agent");
  const assignments = i.acceptanceSteps.filter(s => s.role === "reviewer");
  if (assignments.length) {
    ensure(sameSet(assignments.map(s => s.operationId), reviews.map(r => r.reviewOperationId)) &&
      assignments.every(s => {
        const v = reviews.find(r => r.reviewOperationId === s.operationId);
        const sc = i.stepExecutionConstraints.find(c => c.operationId === s.operationId);
        const call = ledger.calls.get(s.operationId);
        return v && sc && v.reviewStepId === s.stepId && v.reviewerParticipantId === s.participantId &&
          (!sc.pinnedEngine || v.reviewerEngine === sc.pinnedEngine) && !sc.excludeEngines.includes(v.reviewerEngine) &&
          call?.start.callKind === "independent_review" && call.start.reservedTokens >= s.budget1xTokens;
      }), "frozen_reviewer_mismatch");
  }
  ensure(sameSet([...new Set(agents.map(c => c.reviewOperationId))], reviews.map(r => r.reviewOperationId)) &&
    unique(agents.map(c => JSON.stringify([c.operationId, c.reviewOperationId]))) &&
    unique(reviews.map(r => JSON.stringify([r.reviewerEngine, r.sessionId]))) &&
    unique(i.independentChecks.map(c => c.checkId)), "invalid_review_executions");
  for (const c of i.independentChecks) {
    const x = i.executions.find(x => x.operationId === c.operationId);
    ensure(x && id(c.checkId) && x.stepId === c.stepId && c.dispatchId === x.dispatchId &&
      c.matterRevision === i.latestMatterRevision && c.reviewedExecutionTurnId === x.nativeTurnId &&
      c.executionReceiptId === x.ledgerReceiptIds[0] && VALID_REQUIRED_EVIDENCE_KINDS.has(c.checkerKind) &&
      typeof c.passed === "boolean" && strings(c.coveredCriteria) && strings(c.checkedArtifactSha256s) &&
      isDenseArrayWith(c.findings, isPlainDataObject) && c.findings.every(f => id(f.criterion) &&
        (f.severity === "blocking" || f.severity === "advisory")), "invalid_independent_check");
    const spec = i.acceptanceSteps.find(s => s.operationId === x.operationId)!;
    ensure(c.passed && !c.findings.some(f => f.severity === "blocking") &&
      covered(x, c.checkedArtifactSha256s, c.checkedArtifactDigests), "insufficient_check_coverage");
    switch (c.checkerKind) {
      case "external_verifier_script":
        ensure(positive(c.executedAssertionsCount) && id(c.verifierRunId), "invalid_verifier_run");
        break;
      case "clean_workspace_check":
        ensure(positive(c.executedAssertionsCount) && c.cleanWorkspaceVerified === true, "workspace_not_verified");
        break;
      case "export_gate":
        ensure(c.privateFindingsCount === 0 && positive(c.checkedFilesCount), "export_gate_failed");
        break;
      case "artifact_digest":
        ensure(x.artifactRefs.length && covered(x, undefined, c.verifiedDigests), "invalid_artifact_digest");
        break;
      case "independent_reviewer_agent": {
        const v = reviews.find(v => v.reviewOperationId === c.reviewOperationId)!;
        const r = ledger.calls.get(c.reviewOperationId)!;
        const receipt = r.final ?? r.pending!;
        ensure(c.reviewStepId === v.reviewStepId && c.reviewStepId === receipt.stepId &&
          c.reviewReceiptId === v.reviewReceiptId && c.reviewReceiptId === receipt.receiptId &&
          c.reviewerParticipantId === v.reviewerParticipantId && c.reviewerParticipantId === receipt.participantId &&
          c.reviewerParticipantId !== x.participantId && c.reviewerEngine === v.reviewerEngine &&
          v.reviewerEngine === receipt.engine && id(v.sessionId) && v.sessionId === receipt.nativeSessionId &&
          !i.executions.some(ex => ex.engine === v.reviewerEngine && ex.sessionId === v.sessionId) &&
          id(v.nativeTurnId) && v.nativeTurnId === c.reviewerNativeTurnId && v.nativeTurnId !== x.nativeTurnId &&
          !spec.excludeReviewerEngines.includes(v.reviewerEngine) &&
          (!spec.requiresHeterogeneousReviewer || v.reviewerEngine !== x.engine) &&
          nat(v.reviewedAt) && nat(x.nativeExecutedAt) && v.reviewedAt >= x.nativeExecutedAt &&
          v.reviewedAt >= r.admission!.at && v.reviewedAt <= receipt.at &&
          covered(x, v.reviewedArtifactSha256s, v.reviewedArtifactDigests), "invalid_independent_review");
        break;
      }
    }
  }
  const planCoverage = new Set<string>();
  for (const s of i.acceptanceSteps) {
    // A frozen reviewer completes through its independent review, never a second worker dispatch.
    if (s.role === "reviewer") continue;
    const x = i.executions.find(x => x.operationId === s.operationId);
    if (x) {
      ensure(["success", "failed", "cancelled", "timed_out", "awaiting_user"].includes(x.terminalStatus) &&
        nat(x.dispatchedAt) && (x.nativeExecutedAt === null || nat(x.nativeExecutedAt)) &&
        (s.readOnly ? x.changedFiles.length === 0 : x.changedFiles.every(path => s.touchScope.includes(path))),
        "invalid_execution_or_scope");
    }
    if (!s.requiredForAcceptance) continue;
    const r = ledger.calls.get(s.operationId);
    ensure(x && r?.admission && x.terminalStatus === "success" && nat(x.nativeExecutedAt) &&
      r.admission.at <= x.dispatchedAt && x.dispatchedAt <= x.nativeExecutedAt &&
      x.nativeExecutedAt <= (r.final ?? r.pending)!.at, "invalid_execution_timeline");
    ensure((x.outputContentSha256 === null || (hash(x.outputContentSha256) && x.outputContentSha256 !== sha256Utf8Hex(""))) &&
      (x.replyText === undefined || (id(x.replyText) && sha256Utf8NormalizedHex(x.replyText) === x.outputContentSha256)) &&
      (x.outputContentSha256 || x.artifactRefs.length) && unique(x.artifactRefs.map(a => a.path)) &&
      x.artifactRefs.every(a => a.readable === true && id(a.path) && hash(a.sha256) &&
        (a.rawText === undefined || (typeof a.rawText === "string" && sha256Utf8NormalizedHex(a.rawText) === a.sha256))),
      "invalid_execution_output");
    const checks = i.independentChecks.filter(c => c.operationId === s.operationId);
    const stepCoverage = new Set(checks.flatMap(c => c.coveredCriteria));
    ensure(s.acceptanceCriteria.every(a => stepCoverage.has(a)), "insufficient_step_coverage");
    for (const criterion of stepCoverage) planCoverage.add(criterion);
    const reviewers = new Set(agents.filter(c => c.operationId === s.operationId).map(c => c.reviewerParticipantId));
    ensure(s.requiredEvidenceKinds.every(kind => checks.some(c => c.checkerKind === kind)) &&
      reviewers.size >= s.minIndependentJudgments, "missing_required_evidence");
  }
  ensure(i.requirements.acceptanceCriteria.every(a => planCoverage.has(a)), "insufficient_plan_coverage");
}

function verifyTrust(i: Input) {
  const p = i.reportSink.getTrustedFrozenPlan(i.planId, i.matterId, i.latestMatterRevision);
  ensure(p && isDeepStrictPlainData(p) && p.issuedBy04Planner === true && nat(p.frozenAt) &&
    p.planId === i.planId && p.matterId === i.matterId && p.matterRevision === i.latestMatterRevision &&
    p.plannerEngineUsed === i.plannerEngineUsed && p.plannerBudget1xTokens === i.plannerBudget1xTokens &&
    p.planBudgetCeilingTokens === i.planBudgetCeilingTokens && sameSet(p.expectedUsageParticipants, i.expectedUsageParticipants) &&
    p.acceptancePlanDigest === i.acceptancePlanDigest &&
    (i.executionKind === "planned_execution" ? p.planKind === "executable" :
      p.planKind === "non_executable_outcome" && p.planningOutcomeDigest === i.planningOutcomeDigest),
    "untrusted_plan");
  checkDigest(p);
}

function emptySummary(): CostLedgerSummaryV2 {
  return { tokensByCategory: { execution: 0, scheduler: 0, verification: 0, handoffBreakdown: 0, reworkBreakdown: 0 },
    totalKnownBudgetTokens1x: 0, totalKnownBillingTokens8x: null, perParticipantUsage: [], currencyTotals: [],
    usageIncompleteParticipants: [], vendorUsageUncheckedTasks: [], unknownCurrencyParticipants: [],
    vendorReconcileMaxErrorPct: null, humanEffort: { normalApprovalsCount: 0, unnecessaryRescuesCount: 0, totalHumanMinutes: null } };
}

function outcomes(i: Input): SingleDeliveryReportV2["participantOutcomes"] {
  if (i.executionKind === "planning_halted_zero_execution") {
    return i.plannerReceipts.map(r => ({ stepId: r.stepId, participantId: r.participantId,
      engine: r.engine === "deterministic_rule" ? "planner_unassigned" : r.engine, sessionId: r.nativeSessionId,
      status: "failed", artifacts: [], gaps: [i.planningFailureReason] }));
  }
  return i.acceptanceSteps.map(s => {
    if (s.role === "reviewer") {
      const review = i.reviewExecutions?.find(r => r.reviewOperationId === s.operationId &&
        r.reviewStepId === s.stepId && r.reviewerParticipantId === s.participantId);
      return { stepId: s.stepId, participantId: s.participantId, engine: review?.reviewerEngine ?? "planner_unassigned",
        sessionId: review?.sessionId ?? null, status: review ? "completed" : "unverified",
        artifacts: [], gaps: review ? [] : ["missing_review"] };
    }
    const x = i.executions.find(x => x.operationId === s.operationId);
    const done = x?.terminalStatus === "success" && x.nativeExecutedAt !== null;
    return { stepId: s.stepId, participantId: s.participantId, engine: x?.engine ?? "planner_unassigned",
      sessionId: x?.sessionId ?? null, status: done ? "completed" : x?.terminalStatus === "cancelled" ? "cancelled" :
        !x || x.terminalStatus === "awaiting_user" ? "unverified" : "failed",
      artifacts: x?.artifactRefs.map(a => a.path) ?? [], gaps: done ? [] : [x?.terminalStatus ?? "missing_execution"] };
  });
}

export async function evaluate08Acceptance(input: Input, now = Date.now()): Promise<SingleDeliveryReportV2> {
  const lines = (["single_delivery", "causal_evidence", "target_identity", "budget", "vendor_usage"] as const)
    .map((name, n) => ({ line: (n + 1) as PortableRedLineResult["line"], name,
      violations: [] as Array<PortableRedLineResult["violations"][number]>, unchecked: [] as string[] }));
  let taskId: string | null = null;
  let reportId = "", originSessionKey = "", matterId = "", matterRevision = 0;
  let costSummary = emptySummary(), vendorReconcilePass = false;
  let participantOutcomes: SingleDeliveryReportV2["participantOutcomes"] = [];
  let blockingFindings: IndependentCheckFindingV2[] = [];
  let stage: PortableRedLineResult["line"] = 2;
  const fail = (line: PortableRedLineResult["line"], message: string) =>
    lines[line - 1]!.violations.push({ taskId, ids: reportId ? [reportId] : [], message });
  function report(verdict: DeliveryVerdict): SingleDeliveryReportV2 {
    const redLinePass = lines.every(l => !l.violations.length && !l.unchecked.length);
    const details = participantOutcomes.map(p => [p.participantId, p.stepId, p.status, ...p.gaps].join(" "));
    const problems = lines.flatMap(l => [...l.violations.map(v => v.message), ...l.unchecked]);
    const originMessageText = [matterId + " " + verdict, ...details, ...problems].join("\n");
    return snapshotPlainDataStrict({ reportId, originSessionKey, matterId, matterRevision, verdict,
      redLines: lines, participantOutcomes, blockingFindings, costSummary, originMessageText,
      outcomeSignalFor09: { verdict, redLinePass, vendorReconcilePass } });
  }
  try {
    ensure(nat(now), "invalid_time");
    const i = freezeWithSink(input);
    validateInput(i);
    ({ reportId, originSessionKey, matterId, latestMatterRevision: matterRevision } = i);
    verifyTrust(i);
    stage = 4;
    const ledger = replayBudget(i);
    taskId = ledger.taskId;
    const result = reconcile(i, ledger);
    ({ costSummary, vendorReconcilePass } = result);
    if (result.confirmedToleranceExceeded) fail(5, "vendor_reconcile_tolerance_exceeded");
    lines[4]!.unchecked.push(...costSummary.vendorUsageUncheckedTasks);
    lines[3]!.unchecked.push(...costSummary.usageIncompleteParticipants);
    if (!result.budgetPass) fail(4, "budget_halted");
    stage = 2;
    participantOutcomes = outcomes(i);
    blockingFindings = i.independentChecks.flatMap(c => c.findings.filter(f => f.severity === "blocking"));
    const required = Object.freeze(i.acceptanceSteps.filter(s => s.requiredForAcceptance));
    const barrier = await i.reportSink.verifyBarrierReady(matterId, matterRevision, required, now);
    ensure(barrier && ["pending", "timeout_partial", "all_terminal"].includes(barrier.status) &&
      barrier.ready === (barrier.status !== "pending"), "contradictory_barrier");
    if (barrier.status === "pending") {
      lines[1]!.unchecked.push("barrier_pending");
      return report(result.confirmedToleranceExceeded ? "rejected" : "unverified");
    }
    let verdict: DeliveryVerdict;
    if (i.executionKind === "planning_halted_zero_execution") {
      if (result.confirmedToleranceExceeded) return report("rejected");
      verdict = vendorReconcilePass && i.allowedVerdicts.includes("blocked") ? "blocked" : "unverified";
    } else {
      try {
        verifyDeliveryLinks(i, ledger);
        verifyEvidence(i, ledger);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "invalid_evidence";
        fail(reason.includes("duplicate") ? 1 : /target|identity|handoff/.test(reason) ? 3 : 2, reason);
      }
      verdict = lines.some(l => l.violations.length) ? "rejected" : !vendorReconcilePass ? "unverified" :
        barrier.status === "timeout_partial" ? "partial_accepted" : "accepted";
    }
    stage = 1;
    const candidate = report(verdict);
    const write = await i.reportSink.writeOriginReportOnce(candidate);
    const messages = await i.reportSink.listOriginMessagesByReport(originSessionKey, reportId);
    ensure(typeof write.written === "boolean" && write.actualMessageCountForReportId === 1 && isDenseArrayWith(messages, isPlainDataObject) &&
      messages.length === 1, "origin_message_count_mismatch");
    const message = messages[0]!;
    ensure(id(write.nativeMessageId) && message.nativeMessageId === write.nativeMessageId &&
      message.reportId === reportId && nat(message.sentAt) &&
      (write.written || message.reportDigest !== undefined || message.finalVerdict !== undefined) &&
      (message.finalVerdict === undefined || message.finalVerdict === verdict) &&
      (message.reportDigest === undefined || message.reportDigest === sha256Utf8Hex(JSON.stringify(candidate))),
      "origin_readback_mismatch");
    return candidate;
  } catch (error) {
    fail(stage, error instanceof Error ? error.message : "verification_failed");
    return report("rejected");
  }
}
