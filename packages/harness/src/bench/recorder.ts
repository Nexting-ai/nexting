import fs from "node:fs";
import path from "node:path";
import type { AsyncDeliveryFn, DeliveryOutcome, DeliveryTarget, DispatchRecord } from "../dispatch.js";
import { Ledger, type LedgerEvent } from "../scheduler/ledger.js";
import type { SchedulerEngineId } from "../scheduler/types.js";
import { RUN_ARTIFACT_FILES, type BenchDelivery, type ExecutionOutcome, type HumanInterventionKind } from "./artifacts.js";

const DISPATCH_LEDGER_EVENT = "dispatch.commit";

/**
 * Writes a run directory in the "Benchmark Run Artifacts" format while the real dispatch path runs:
 * - `budget.jsonl` is the shared harness `Ledger`; pass `recorder.ledger` to `DispatchDecisionEngine` and `TaskBudgetController`.
 * - every `dispatch.commit` the engine writes to that ledger is mirrored to `dispatches.jsonl` (last line per id wins);
 * - `wrapDeliver` records what a native session actually received in `deliveries.jsonl`;
 * - task status, final reports and terminal execution receipts go to `task-events.jsonl`.
 */
export class RunRecorder {
  readonly dir: string;
  readonly ledger: Ledger;
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  private readonly vendorUsage = new Map<string, number>();

  constructor(dir: string, options: { now?: () => number } = {}) {
    this.dir = path.resolve(dir);
    this.now = options.now ?? Date.now;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const name of [RUN_ARTIFACT_FILES.dispatches, RUN_ARTIFACT_FILES.deliveries, RUN_ARTIFACT_FILES.taskEvents]) {
      const file = this.file(name);
      if (!fs.existsSync(file)) fs.writeFileSync(file, "", { mode: 0o600 });
    }
    this.ledger = new Ledger(this.file(RUN_ARTIFACT_FILES.budget));
    if (!fs.existsSync(this.ledger.file!)) fs.writeFileSync(this.ledger.file!, "", { mode: 0o600 });
    this.unsubscribe = this.ledger.subscribe(event => this.onLedger(event));
  }

  /**
   * Wraps a delivery function so every confirmed delivery is written with the session and computer that received it.
   * A `delivered` outcome that cannot name its session (an `open_new` without the new session id) is not provable and is
   * turned into `delivery_uncertain` instead of being recorded as done.
   */
  wrapDeliver(
    deliver: (target: DeliveryTarget) => DeliveryOutcome,
    onDelivered?: (delivery: BenchDelivery, target: DeliveryTarget) => void,
  ): (target: DeliveryTarget) => DeliveryOutcome {
    return target => this.handleDeliveryOutcome(deliver(target), target, onDelivered);
  }

  /** Async counterpart to `wrapDeliver` for real engines / bridges whose delivery acknowledgement takes time. */
  wrapDeliverAsync(
    deliver: AsyncDeliveryFn,
    onDelivered?: (delivery: BenchDelivery, target: DeliveryTarget) => void,
  ): (target: DeliveryTarget) => Promise<DeliveryOutcome> {
    return async target => this.handleDeliveryOutcome(await deliver(target), target, onDelivered);
  }

  private handleDeliveryOutcome(
    res: DeliveryOutcome,
    target: DeliveryTarget,
    onDelivered?: (delivery: BenchDelivery, target: DeliveryTarget) => void,
  ): DeliveryOutcome {
    if (res.status !== "delivered") return res;
    const sessionId = res.sessionId ?? target.sessionId;
    if (!sessionId) return { status: "delivery_uncertain", detail: "delivered without naming the receiving session" };
    const delivery = this.recordDelivery({
      deliveryId: res.deliveryId ?? null, dispatchId: target.dispatchId, taskId: target.taskId, requestId: null,
      sessionId, engine: target.engine, computerId: res.computerId ?? target.computerId, at: this.now(),
    });
    onDelivered?.(delivery, target);
    return res;
  }

  recordDelivery(delivery: BenchDelivery): BenchDelivery {
    this.append(RUN_ARTIFACT_FILES.deliveries, delivery);
    return delivery;
  }

  taskStatus(taskId: string, status: string): void {
    this.append(RUN_ARTIFACT_FILES.taskEvents, { type: "task.status", taskId, status, at: this.now() });
  }

  taskReport(taskId: string, reportId: string): void {
    this.append(RUN_ARTIFACT_FILES.taskEvents, { type: "task.report", taskId, reportId, at: this.now() });
  }

  humanIntervention(taskId: string, kind: HumanInterventionKind, detail: string): void {
    this.append(RUN_ARTIFACT_FILES.taskEvents, { type: "task.intervention", taskId, kind, detail, at: this.now() });
  }

  executionReceipt(receipt: {
    taskId: string; dispatchId: string; sessionId: string; engine: SchedulerEngineId; computerId: string | null; outcome: ExecutionOutcome;
  }): void {
    this.append(RUN_ARTIFACT_FILES.taskEvents, { type: "execution.receipt", ...receipt, at: this.now() });
  }

  /** Adds vendor-reported tokens for a task; written to vendor-usage.json by `close()` when any were reported. */
  addVendorUsage(taskId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens < 0) throw new RangeError("vendor tokens must be a finite non-negative number");
    this.vendorUsage.set(taskId, (this.vendorUsage.get(taskId) ?? 0) + tokens);
  }

  close(): void {
    this.unsubscribe();
    if (this.vendorUsage.size > 0) {
      fs.writeFileSync(this.file(RUN_ARTIFACT_FILES.vendorUsage), `${JSON.stringify(Object.fromEntries(this.vendorUsage), null, 2)}\n`, { mode: 0o600 });
    }
  }

  private onLedger(event: LedgerEvent): void {
    if (event.type !== DISPATCH_LEDGER_EVENT) return;
    const record = (event as unknown as { record?: DispatchRecord }).record;
    if (record && typeof record.dispatchId === "string") this.append(RUN_ARTIFACT_FILES.dispatches, record);
  }

  private file(name: string): string { return path.join(this.dir, name); }

  private append(name: string, value: unknown): void {
    fs.appendFileSync(this.file(name), `${JSON.stringify(value)}\n`, { mode: 0o600 });
  }
}
