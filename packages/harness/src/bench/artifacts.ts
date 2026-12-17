import { SUPPORTED_DISPATCH_STATUSES_V2 } from "../portable/contracts-v2.js";
import type { PortableRawUsageBreakdown } from "../portable/contracts-v2.js";
import fs from "node:fs";
import path from "node:path";
import type { DispatchStatus } from "../dispatch.js";
import { isSchedulerEngine, type SchedulerEngineId } from "../scheduler/types.js";

/** Normalized benchmark run artifacts. See "Benchmark Run Artifacts" in packages/harness/README.md. */
export const RUN_ARTIFACT_FILES = {
  dispatches: "dispatches.jsonl",
  deliveries: "deliveries.jsonl",
  taskEvents: "task-events.jsonl",
  budget: "budget.jsonl",
  vendorUsage: "vendor-usage.json",
  rawUsage: "vendor-raw-usage.json",
} as const;

export type BenchDispatch = Readonly<{
  dispatchId: string; taskId: string; createdAt: number; engine: SchedulerEngineId;
  selectedSessionId: string | null; computerId: string | null; status: DispatchStatus;
  /** Dispatch this record replaces; only legitimate when `userVisible` is true or the target is unchanged. */
  redispatchOf: string | null; userVisible: boolean;
  /** Idempotency key of the underlying request; defaults to the root of the re-dispatch chain. */
  requestId: string | null;
}>;
export type BenchDelivery = Readonly<{
  deliveryId: string | null; dispatchId: string; taskId: string; requestId: string | null;
  sessionId: string; engine: SchedulerEngineId; computerId: string | null; at: number;
}>;
export type ExecutionOutcome = "success" | "failed" | "cancelled";
export type HumanInterventionKind =
  | "waiting_user"
  | "target_unavailable"
  | "delivery_uncertain"
  | "clarify_needed"
  | "verification_failed"
  | "execution_failed"
  | "budget_exceeded";
export type BenchTaskEvent =
  | Readonly<{ type: "task.status"; taskId: string; status: string; at: number }>
  | Readonly<{ type: "task.report"; taskId: string; reportId: string; nativeMessageId?: string; actualMessageCountForReportId?: number; at: number }>
  | Readonly<{ type: "task.intervention"; taskId: string; kind: HumanInterventionKind; detail: string; at: number }>
  | Readonly<{
    type: "execution.receipt"; taskId: string; dispatchId: string; sessionId: string; engine: SchedulerEngineId;
    computerId: string | null; outcome: ExecutionOutcome; at: number;
  }>;
export type BenchBudgetEvent = Readonly<{ taskId: string; at: number; seq: number | null; budgetGeneration?: number }> & (
  | { type: "budget.operation_cancelled" | "budget.handoff_accepted" | "budget.handoff_rejected"; operationId: string; dispatchId: string }
  | { type: "budget.queue_enqueued" | "budget.queue_revoked"; reason?: "stale_revision" | "cancelled"; operationId: string; previousDispatchId: string; queueTicketDigest: string }
  | { type: "budget.configured"; maxTokens: number }
  | { type: "budget.receipt"; receiptId: string; tokens: number | null; usageIncomplete?: boolean;
      operationId?: string | null; reservationId?: string | null; dispatchAdmittedSeq?: number | null }
  | { type: "budget.halted"; haltSeq?: number }
  | { type: "budget.send_admitted"; operationId: string; reservationId: string; dispatchId: string;
      dispatchAdmittedSeq: number; pendingBridgeConfirmation: boolean }
  | { type: "budget.send_confirmed"; pendingPreWrite?: boolean; operationId: string; reservationId: string; dispatchAdmittedSeq: number }
  | { type: "budget.send_finalized"; operationId: string; reservationId: string; dispatchAdmittedSeq: number }
  | { type: "budget.released"; reservationId: string }
  | { type: "budget.resumed_approved"; oldMaxTokens: number; newMaxTokens: number; overrideGrantId: string }
);

export type BenchRawUsage = {
  engine: SchedulerEngineId;
  ledger: PortableRawUsageBreakdown | null;
  vendor: PortableRawUsageBreakdown | null;
};

export type BenchRun = {
  dispatches: BenchDispatch[]; deliveries: BenchDelivery[]; taskEvents: BenchTaskEvent[]; budget: BenchBudgetEvent[];
  /** Vendor-reported tokens per task; null when no vendor usage was supplied. */
  vendorUsageByTask: Record<string, number> | null;
  rawUsageByTask?: Record<string, BenchRawUsage | readonly BenchRawUsage[]>;
  originMessages?: readonly { reportId: string; nativeMessageId: string }[];
};

const DISPATCH_STATUSES = new Set<string>(SUPPORTED_DISPATCH_STATUSES_V2);
const OUTCOMES = new Set<string>(["success", "failed", "cancelled"]);
const INTERVENTION_KINDS = new Set<string>([
  "waiting_user", "target_unavailable", "delivery_uncertain", "clarify_needed", "verification_failed", "execution_failed", "budget_exceeded",
]);
type Rec = Record<string, unknown>;

class ArtifactError extends Error {}

function field(where: string) {
  const fail = (key: string, want: string): never => { throw new ArtifactError(`${where}: "${key}" must be ${want}`); };
  return {
    str: (r: Rec, k: string): string => (typeof r[k] === "string" && (r[k] as string).length > 0 ? r[k] as string : fail(k, "a non-empty string")),
    optStr: (r: Rec, k: string): string | null => (r[k] === undefined || r[k] === null ? null : typeof r[k] === "string" && (r[k] as string).length > 0 ? r[k] as string : fail(k, "a non-empty string or null")),
    num: (r: Rec, k: string): number => (typeof r[k] === "number" && Number.isFinite(r[k]) && (r[k] as number) >= 0 ? r[k] as number : fail(k, "a finite non-negative number")),
    engine: (r: Rec, k: string): SchedulerEngineId => (typeof r[k] === "string" && isSchedulerEngine(r[k] as string) ? r[k] as SchedulerEngineId : fail(k, "a known engine id")),
    oneOf: <T extends string>(r: Rec, k: string, set: Set<string>): T => (typeof r[k] === "string" && set.has(r[k] as string) ? r[k] as T : fail(k, `one of ${[...set].join("/")}`)),
  };
}

function readJsonl(file: string, required: boolean): { rec: Rec; where: string }[] {
  if (!fs.existsSync(file)) {
    if (required) throw new ArtifactError(`missing run artifact ${path.basename(file)}`);
    return [];
  }
  const out: { rec: Rec; where: string }[] = [];
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach((line, idx) => {
    if (!line.trim()) return;
    const where = `${path.basename(file)}:${idx + 1}`;
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { throw new ArtifactError(`${where}: invalid JSON`); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new ArtifactError(`${where}: expected a JSON object`);
    out.push({ rec: parsed as Rec, where });
  });
  return out;
}

export function parseDispatch(r: Rec, where = "dispatch"): BenchDispatch {
  const f = field(where);
  return {
    dispatchId: f.str(r, "dispatchId"), taskId: f.str(r, "taskId"), createdAt: f.num(r, "createdAt"), engine: f.engine(r, "engine"),
    selectedSessionId: f.optStr(r, "selectedSessionId"), computerId: f.optStr(r, "computerId"),
    status: f.oneOf<DispatchStatus>(r, "status", DISPATCH_STATUSES), redispatchOf: f.optStr(r, "redispatchOf"),
    userVisible: r.userVisible === true, requestId: f.optStr(r, "requestId"),
  };
}

export function parseDelivery(r: Rec, where = "delivery"): BenchDelivery {
  const f = field(where);
  return {
    deliveryId: f.optStr(r, "deliveryId"), dispatchId: f.str(r, "dispatchId"), taskId: f.str(r, "taskId"), requestId: f.optStr(r, "requestId"),
    sessionId: f.str(r, "sessionId"), engine: f.engine(r, "engine"), computerId: f.optStr(r, "computerId"), at: f.num(r, "at"),
  };
}

export function parseTaskEvent(r: Rec, where = "task event"): BenchTaskEvent {
  const f = field(where);
  if (r.type === "task.status") return { type: "task.status", taskId: f.str(r, "taskId"), status: f.str(r, "status"), at: f.num(r, "at") };
  if (r.type === "task.report") return { type: "task.report", taskId: f.str(r, "taskId"), reportId: f.str(r, "reportId"),
    ...(r.nativeMessageId !== undefined && { nativeMessageId: f.str(r, "nativeMessageId") }),
    ...(r.actualMessageCountForReportId !== undefined && { actualMessageCountForReportId: f.num(r, "actualMessageCountForReportId") }), at: f.num(r, "at") };
  if (r.type === "task.intervention") {
    return {
      type: "task.intervention", taskId: f.str(r, "taskId"),
      kind: f.oneOf<HumanInterventionKind>(r, "kind", INTERVENTION_KINDS),
      detail: typeof r.detail === "string" ? r.detail : "", at: f.num(r, "at"),
    };
  }
  if (r.type === "execution.receipt") {
    return {
      type: "execution.receipt", taskId: f.str(r, "taskId"), dispatchId: f.str(r, "dispatchId"), sessionId: f.str(r, "sessionId"),
      engine: f.engine(r, "engine"), computerId: f.optStr(r, "computerId"), outcome: f.oneOf<ExecutionOutcome>(r, "outcome", OUTCOMES), at: f.num(r, "at"),
    };
  }
  throw new ArtifactError(`${where}: unknown type ${JSON.stringify(r.type)}`);
}

/** Returns null for non-budget ledger events so a full harness ledger file can be used as-is. */
export function parseBudgetEvent(r: Rec, where = "budget event"): BenchBudgetEvent | null {
  const f = field(where);
  // The shared ledger also numbers unrelated events. Compare task-local sequences.
  const sequence = r.budgetSeq ?? r.seq;
  const seq = typeof sequence === "number" && Number.isFinite(sequence) ? sequence : null;
  const base = () => ({ taskId: f.str(r, "taskId"), at: f.num(r, "at"), seq,
    ...(r.budgetGeneration === undefined ? {} : { budgetGeneration: f.num(r, "budgetGeneration") }) });
  const admission = () => ({ operationId: f.str(r, "operationId"), reservationId: f.str(r, "reservationId"),
    dispatchAdmittedSeq: f.num(r, "dispatchAdmittedSeq") });
  const type = r.type;
  switch (type) {
    case "budget.handoff_rejected":
    case "budget.handoff_accepted":
    case "budget.operation_cancelled": return { type, ...base(), operationId: f.str(r, "operationId"), dispatchId: f.str(r, "dispatchId") };
    case "budget.queue_revoked":
    case "budget.queue_enqueued": return { type, ...base(), operationId: f.str(r, "operationId"),
      ...(type === "budget.queue_revoked" && r.reason !== undefined
        ? { reason: f.oneOf<"stale_revision" | "cancelled">(r, "reason", new Set(["stale_revision", "cancelled"])) } : {}),
      previousDispatchId: f.str(r, "previousDispatchId"), queueTicketDigest: f.str(r, "queueTicketDigest") };
    case "budget.configured": {
      const maxTokens = f.num(r, "maxTokens");
      if (maxTokens <= 0) throw new ArtifactError(`${where}: "maxTokens" must be positive`);
      return { type, ...base(), maxTokens };
    }
    case "budget.receipt": return { type, ...base(), receiptId: f.str(r, "receiptId"),
      tokens: r.tokens === null ? null : f.num(r, "tokens"), usageIncomplete: r.tokens === null || r.usageIncomplete === true,
      operationId: f.optStr(r, "operationId"), reservationId: f.optStr(r, "reservationId"),
      dispatchAdmittedSeq: r.dispatchAdmittedSeq == null ? null : f.num(r, "dispatchAdmittedSeq") };
    case "budget.halted": return { type, ...base(), haltSeq: r.haltSeq === undefined ? undefined : f.num(r, "haltSeq") };
    case "budget.send_admitted": return { type, ...base(), ...admission(), dispatchId: f.str(r, "dispatchId"),
      pendingBridgeConfirmation: r.pendingBridgeConfirmation === true };
    case "budget.send_confirmed": return { type, ...base(), ...admission(), pendingPreWrite: r.pendingPreWrite === true };
    case "budget.send_finalized": return { type, ...base(), ...admission() };
    case "budget.released": return { type, ...base(), reservationId: f.str(r, "reservationId") };
    case "budget.resumed_approved": return { type, ...base(), oldMaxTokens: f.num(r, "oldMaxTokens"),
      newMaxTokens: f.num(r, "newMaxTokens"), overrideGrantId: f.str(r, "overrideGrantId") };
    default: return null;
  }
}

export function parseVendorUsage(raw: unknown, where = RUN_ARTIFACT_FILES.vendorUsage): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ArtifactError(`${where}: expected an object of taskId -> tokens`);
  const out: Record<string, number> = {};
  for (const [taskId, tokens] of Object.entries(raw as Rec)) {
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) throw new ArtifactError(`${where}: tokens for ${JSON.stringify(taskId)} must be a finite non-negative number`);
    out[taskId] = tokens;
  }
  return out;
}

/** Loads a run directory. All JSONL files are required (may be empty); vendor-usage.json is optional. */
export function loadRunArtifacts(dir: string): BenchRun {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new ArtifactError(`run directory not found: ${dir}`);
  const at = (name: string) => path.join(dir, name);
  // Dispatch records may be re-emitted as their status changes; the last line per dispatchId wins.
  const latest = new Map<string, BenchDispatch>();
  for (const { rec, where } of readJsonl(at(RUN_ARTIFACT_FILES.dispatches), true)) {
    const d = parseDispatch(rec, where);
    latest.delete(d.dispatchId); latest.set(d.dispatchId, d);
  }
  const deliveries = readJsonl(at(RUN_ARTIFACT_FILES.deliveries), true).map(({ rec, where }) => parseDelivery(rec, where));
  const taskEvents = readJsonl(at(RUN_ARTIFACT_FILES.taskEvents), true).map(({ rec, where }) => parseTaskEvent(rec, where));
  const budget = readJsonl(at(RUN_ARTIFACT_FILES.budget), true).map(({ rec, where }) => parseBudgetEvent(rec, where)).filter((e): e is BenchBudgetEvent => e !== null);
  let vendorUsageByTask: Record<string, number> | null = null;
  const vendorFile = at(RUN_ARTIFACT_FILES.vendorUsage);
  if (fs.existsSync(vendorFile)) {
    let raw: unknown;
    try { raw = JSON.parse(fs.readFileSync(vendorFile, "utf8")); } catch { throw new ArtifactError(`${RUN_ARTIFACT_FILES.vendorUsage}: invalid JSON`); }
    vendorUsageByTask = parseVendorUsage(raw);
  }
  const run: BenchRun = { dispatches: [...latest.values()], deliveries, taskEvents, budget, vendorUsageByTask };
  const rawFile = at(RUN_ARTIFACT_FILES.rawUsage);
  if (fs.existsSync(rawFile)) {
    const rows = JSON.parse(fs.readFileSync(rawFile, "utf8"));
    if (!rows || typeof rows !== "object" || Array.isArray(rows)) throw new ArtifactError("invalid raw usage ledger");
    run.rawUsageByTask = rows;
  }
  return run;
}

export { ArtifactError as RunArtifactError };
