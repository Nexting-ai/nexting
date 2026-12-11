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
  | "verification_failed"
  | "execution_failed"
  | "budget_exceeded";
export type BenchTaskEvent =
  | Readonly<{ type: "task.status"; taskId: string; status: string; at: number }>
  | Readonly<{ type: "task.report"; taskId: string; reportId: string; at: number }>
  | Readonly<{ type: "task.intervention"; taskId: string; kind: HumanInterventionKind; detail: string; at: number }>
  | Readonly<{
    type: "execution.receipt"; taskId: string; dispatchId: string; sessionId: string; engine: SchedulerEngineId;
    computerId: string | null; outcome: ExecutionOutcome; at: number;
  }>;
export type BenchBudgetEvent =
  | Readonly<{ type: "budget.configured"; taskId: string; maxTokens: number; at: number; seq: number | null }>
  | Readonly<{ type: "budget.receipt"; taskId: string; receiptId: string; tokens: number; at: number; seq: number | null }>
  | Readonly<{ type: "budget.halted"; taskId: string; at: number; seq: number | null }>;

export type BenchRun = {
  dispatches: BenchDispatch[]; deliveries: BenchDelivery[]; taskEvents: BenchTaskEvent[]; budget: BenchBudgetEvent[];
  /** Vendor-reported tokens per task; null when no vendor usage was supplied. */
  vendorUsageByTask: Record<string, number> | null;
};

const DISPATCH_STATUSES = new Set<string>(["dispatched", "queued", "target_unavailable", "delivery_uncertain", "budget_exceeded"]);
const OUTCOMES = new Set<string>(["success", "failed", "cancelled"]);
const INTERVENTION_KINDS = new Set<string>([
  "waiting_user", "target_unavailable", "delivery_uncertain", "verification_failed", "execution_failed", "budget_exceeded",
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
  if (r.type === "task.report") return { type: "task.report", taskId: f.str(r, "taskId"), reportId: f.str(r, "reportId"), at: f.num(r, "at") };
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
  const seq = typeof r.seq === "number" && Number.isFinite(r.seq) ? r.seq : null;
  if (r.type === "budget.configured") {
    const maxTokens = f.num(r, "maxTokens");
    if (maxTokens <= 0) throw new ArtifactError(`${where}: "maxTokens" must be positive`);
    return { type: "budget.configured", taskId: f.str(r, "taskId"), maxTokens, at: f.num(r, "at"), seq };
  }
  if (r.type === "budget.receipt") return { type: "budget.receipt", taskId: f.str(r, "taskId"), receiptId: f.str(r, "receiptId"), tokens: f.num(r, "tokens"), at: f.num(r, "at"), seq };
  if (r.type === "budget.halted") return { type: "budget.halted", taskId: f.str(r, "taskId"), at: f.num(r, "at"), seq };
  return null;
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
  return { dispatches: [...latest.values()], deliveries, taskEvents, budget, vendorUsageByTask };
}

export { ArtifactError as RunArtifactError };
