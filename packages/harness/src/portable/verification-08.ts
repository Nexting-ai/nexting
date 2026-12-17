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
type Input = { planBudgetCeilingTokens: number; plannerBudget1xTokens: number | null; acceptanceSteps: readonly AcceptanceStepSpec[] };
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
